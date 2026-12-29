// WebGPU path tracer driver for the neural section of the page. It reuses the
// WGSL of ../webgpuRenderer.js for radiance, and adds passes of its own: albedo
// and normal for the denoiser, and the light transport matrix.
import { createScene, packSceneForWebGPU } from '../sceneDef.js';
import { computeShaderCode } from '../webgpuRenderer.js';

function loadTracerWGSL() {
    const wgsl = computeShaderCode;
    // Start a fresh image without clearing textures: the first pass ignores
    // whatever the accumulation texture held.
    const prev = 'let previous = textureLoad(accumulationTexture, coord, 0).rgb;';
    if (!wgsl.includes(prev)) throw new Error('path tracer shader changed: accumulation line not found');
    let out = wgsl.replace(prev,
        'let previous = select(textureLoad(accumulationTexture, coord, 0).rgb, vec3<f32>(0.0), params.accumulationCount == 0u);');
    // The tracer has one fixed camera written into it. Read it from a uniform
    // instead, so the camera can move; the default values are the same camera.
    const eye = 'vec3<f32>(0.0, 7.0, -36.0)', look = 'normalize(vec3<f32>(0.0, -0.1, 1.0))';
    if (out.split(eye).length !== 4 || out.split(look).length !== 3) throw new Error('path tracer shader changed: camera lines not found');
    out = out.split(eye).join('cam.origin.xyz').split(look).join('normalize(cam.lookAt.xyz - cam.origin.xyz)');
    return CAMERA_WGSL + out;
}

const CAMERA_WGSL = `
struct CameraParams { origin: vec4<f32>, lookAt: vec4<f32>, orbit: vec4<f32>, orbit2: vec4<f32> };
@group(0) @binding(12) var<uniform> cam: CameraParams;
`;
export const STOCK_CAMERA = { origin: [0, 7, -36], target: [0, 3.4, 0] };
// A camera on an orbit around the scene: azimuth in radians (0 is the stock
// view), height above the floor, distance as a multiple of the stock distance.
export const ORBIT_PIVOT = [0, 3, 6];
export function orbitCamera(azimuth, height = 7, distance = 1) {
    const r = 42 * distance, s = Math.sin(azimuth), c = Math.cos(azimuth);
    return { origin: [r * s, height, 6 - r * c], target: [6 * s, 3.4, 6 - 6 * c] };
}

const AOV_ENTRY = `
@group(0) @binding(8) var albedoOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(9) var normalOut: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8)
fn aov(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    var state = hash(params.seed ^ ((gid.x * 1973u) ^ (gid.y * 9277u) ^ params.frameSeed));
    let origin = vec3<f32>(0.0, 7.0, -36.0);
    var alb = vec3<f32>(0.0);
    var nrm = vec3<f32>(0.0);
    for (var s = 0u; s < params.samples; s++) {
        let jitter = vec2<f32>(rand(&state) - 0.5, rand(&state) - 0.5);
        let rd = cameraRay(vec2<f32>(f32(gid.x), f32(gid.y)) + jitter);
        let h = intersectScene(origin, rd);
        if (!h.hit) { alb += vec3<f32>(200.0 / 255.0); continue; }
        let mat = h.material;
        if (mat.refractive > 0.5) {
            alb += vec3<f32>(1.0);
        } else {
            let l = materialLobes(mat);
            let t = max(l.total, 0.000001);
            alb += mat.color * (l.diffuse / t) + mat.subsurfaceColor * (l.subsurface / t) + vec3<f32>(l.specular / t);
        }
        nrm += h.n;
    }
    let inv = 1.0 / f32(params.samples);
    let coord = vec2<i32>(i32(gid.x), i32(params.height - 1u - gid.y));
    textureStore(albedoOut, coord, vec4<f32>(alb * inv, 1.0));
    textureStore(normalOut, coord, vec4<f32>(nrm * inv, 1.0));
}
`;


const PACK_WGSL = `
struct PackParams { width: u32, height: u32, count: f32, scale: f32 };
@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var albedoTex: texture_2d<f32>;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> pp: PackParams;
@group(0) @binding(4) var<storage, read_write> packed: array<f32>;

fn pu(y: f32) -> f32 {
    if (y <= 1.57945760e-06) { return 1.41283765e+03 * y; }
    if (y <= 3.22087631e-02) { return 1.64593172 * pow(y, 4.31384981e-01) - 2.94139609e-03; }
    return 1.92653254e-01 * log(y + 6.26026094e-03) + 9.98620152e-01;
}

@compute @workgroup_size(8, 8)
fn pack(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= pp.width || gid.y >= pp.height) { return; }
    let coord = vec2<i32>(gid.xy);
    let n = pp.width * pp.height;
    let i = gid.y * pp.width + gid.x;
    let norm = 1.0 / pu(65504.0);
    let c = max(textureLoad(colorTex, coord, 0).rgb / pp.count, vec3<f32>(0.0)) * pp.scale;
    let a = clamp(textureLoad(albedoTex, coord, 0).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    let nr = textureLoad(normalTex, coord, 0).rgb * 0.5 + 0.5;
    packed[i] = pu(c.r) * norm; packed[n + i] = pu(c.g) * norm; packed[2u * n + i] = pu(c.b) * norm;
    packed[3u * n + i] = a.r; packed[4u * n + i] = a.g; packed[5u * n + i] = a.b;
    packed[6u * n + i] = nr.r; packed[7u * n + i] = nr.g; packed[8u * n + i] = nr.b;
}
`;

// Lighting as a vector: 64 equal-solid-angle sky cells, then one RGB scale per
// area light. LIT_WGSL is appended to a copy of the tracer in which the sky
// and the lights read that vector, and adds two passes: `transport` renders
// the light transport matrix (one image per lighting entry, all at once, by
// sending each path's contribution to the entry it came from), and `relight`
// multiplies that matrix by a lighting vector on the GPU.
export const NUM_ENV = 64;
const LIT_WGSL = `
const NUM_ENV = 64u;
@group(0) @binding(10) var<storage, read> lighting: array<vec4<f32>>;
@group(0) @binding(11) var<storage, read_write> tacc: array<f32>;

fn envCell(d: vec3<f32>) -> u32 {
    let t = min(u32(clamp(d.y * 0.5 + 0.5, 0.0, 1.0) * 8.0), 7u);
    let p = min(u32((atan2(d.z, d.x) / 6.28318530718 + 0.5) * 8.0), 7u);
    return t * 8u + p;
}

fn envRadiance(d: vec3<f32>) -> vec3<f32> {
    return lighting[envCell(d)].rgb;
}

fn addBin(pix: u32, k: u32, v: vec3<f32>) {
    let n = params.width * params.height;
    let K = arrayLength(&lighting);
    tacc[k * n + pix] += v.r;
    tacc[(K + k) * n + pix] += v.g;
    tacc[(2u * K + k) * n + pix] += v.b;
}

// One sample of one area light at its authored colour, as the tracer's own
// direct lighting does it.
fn lightSample(lIdx: u32, p: vec3<f32>, n: vec3<f32>, kd: f32, state: ptr<function, u32>) -> vec3<f32> {
    let light = lights[lIdx];
    let lightNormal = normalize(cross(light.u, light.v));
    let area = length(cross(light.u, light.v));
    let lightPoint = light.center + light.u * (rand(state) - 0.5) + light.v * (rand(state) - 0.5);
    let toLight = lightPoint - p;
    let dist2 = dot(toLight, toLight);
    let dist = sqrt(dist2);
    let l = toLight / dist;
    let surfaceCos = max(0.0, dot(n, l));
    let lightCos = max(0.0, dot(-lightNormal, l));
    if (surfaceCos > 0.0 && lightCos > 0.0) {
        if (visibleToLight(offsetOrigin(p, n, l), l, dist)) {
            return light.color * (light.intensity * area * lightCos / max(dist2, 0.000001)) * surfaceCos * kd / 3.14159265359;
        }
    }
    return vec3<f32>(0.0);
}

// The same walk as pathTrace, but every contribution goes to the bin of the
// lighting entry it came from instead of into one radiance value.
fn transportTrace(ro0: vec3<f32>, rd0: vec3<f32>, pix: u32, state: ptr<function, u32>) {
    var ro = ro0;
    var rd = rd0;
    var throughput = vec3<f32>(1.0);
    let numLights = arrayLength(&lights);

    for (var depth = 0u; depth < params.maxDepth; depth++) {
        let h = intersectScene(ro, rd);
        if (!h.hit) {
            addBin(pix, envCell(rd), throughput);
            return;
        }
        let mat = h.material;
        let lobes = materialLobes(mat);
        let surfaceKd = lobes.diffuse;
        if (mat.refractive <= 0.5) {
            for (var l = 0u; l < numLights; l++) {
                addBin(pix, NUM_ENV + l, throughput * mat.color * lightSample(l, h.p, h.n, surfaceKd, state));
            }
        }

        if (mat.refractive > 0.5) {
            let entering = h.frontFace == 1u;
            let eta = select(mat.ior, 1.0 / mat.ior, entering);
            let n = h.n;
            let cosTheta = clamp(-dot(rd, n), 0.0, 1.0);
            let f = fresnel(cosTheta, eta);
            if (rand(state) < f) {
                rd = reflectDir(n, rd);
                ro = offsetOrigin(h.p, h.n, rd);
            } else {
                let k = 1.0 - eta * eta * (1.0 - cosTheta * cosTheta);
                if (k < 0.0) {
                    rd = reflectDir(n, rd);
                    ro = offsetOrigin(h.p, h.n, rd);
                } else {
                    rd = normalize(rd * eta - n * (eta * cosTheta + sqrt(k)));
                    ro = offsetOrigin(h.p, h.n, rd);
                    if (entering) {
                        throughput *= transmissionTint(transmissionColor(mat));
                    }
                }
            }
        } else {
            let subsurface = lobes.subsurface;
            let total = lobes.total;
            if (total <= 0.0) {
                addBin(pix, envCell(rd), throughput);
                return;
            }
            let diffuseProbability = surfaceKd / total;
            let specularProbability = lobes.specular / total;
            let bounceChoice = rand(state);
            if (bounceChoice < diffuseProbability) {
                rd = sampleDiffuse(h.n, state);
                ro = offsetOrigin(h.p, h.n, rd);
                throughput *= mat.color * (surfaceKd / max(diffuseProbability, 0.0001));
            } else if (bounceChoice < diffuseProbability + specularProbability) {
                rd = reflectDir(h.n, rd);
                ro = offsetOrigin(h.p, h.n, rd);
                throughput *= lobes.specular / max(specularProbability, 0.0001);
            } else {
                let exitHit = sampleSubsurfaceExit(h, mat.subsurfaceDepth, state);
                if (!exitHit.hit) {
                    rd = sampleDiffuse(h.n, state);
                    ro = offsetOrigin(h.p, h.n, rd);
                    throughput *= mat.color * (subsurface / max(subsurface / total, 0.0001));
                    continue;
                }
                let tc = subsurfaceTransmittance(mat.subsurfaceColor, exitHit.t, mat.subsurfaceDepth);
                for (var l = 0u; l < numLights; l++) {
                    addBin(pix, NUM_ENV + l, throughput * tc * lightSample(l, exitHit.p, exitHit.n, 1.0, state));
                }
                return;
            }
        }
    }
}

@compute @workgroup_size(8, 8)
fn transport(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    var state = hash(params.seed ^ ((gid.x * 1973u) ^ (gid.y * 9277u) ^ params.frameSeed));
    let origin = vec3<f32>(0.0, 7.0, -36.0);
    let pix = (params.height - 1u - gid.y) * params.width + gid.x;
    for (var s = 0u; s < params.samples; s++) {
        let jitter = vec2<f32>(rand(&state) - 0.5, rand(&state) - 0.5);
        transportTrace(origin, cameraRay(vec2<f32>(f32(gid.x), f32(gid.y)) + jitter), pix, &state);
    }
}

@compute @workgroup_size(8, 8)
fn relight(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    let n = params.width * params.height;
    let K = arrayLength(&lighting);
    let pix = gid.y * params.width + gid.x;
    var c = vec3<f32>(0.0);
    for (var k = 0u; k < K; k++) {
        c += vec3<f32>(tacc[k * n + pix], tacc[(K + k) * n + pix], tacc[(2u * K + k) * n + pix]) * lighting[k].rgb;
    }
    textureStore(outputTexture, vec2<i32>(gid.xy), vec4<f32>(c / f32(params.accumulationCount), 1.0));
}
`;

function replaceIn(text, startMark, endMark, from, to, expected) {
    const a = text.indexOf(startMark);
    const b = text.indexOf(endMark, a + startMark.length);
    if (a < 0 || b < 0) throw new Error('path tracer shader changed: ' + startMark + ' not found');
    const body = text.slice(a, b);
    const parts = body.split(from);
    if (parts.length - 1 !== expected) throw new Error('path tracer shader changed: expected ' + expected + ' of "' + from + '"');
    return text.slice(0, a) + parts.join(to) + text.slice(b);
}

function litShader(wgsl) {
    let s = replaceIn(wgsl, 'fn pathTrace(', '\nfn rayTrace(', 'throughput * bg', 'throughput * envRadiance(rd)', 2);
    s = replaceIn(s, 'fn evaluateAreaLight(', '\nfn connectPathVertices(', 'light.color * factor',
        '(light.color * lighting[NUM_ENV + lIdx].rgb) * factor', 2);
    return s + LIT_WGSL;
}

// --- Neural radiance cache --------------------------------------------------
// The cache is a small network that answers "how much light leaves this
// surface point in this direction". nrcWalk follows a path the way pathTrace
// does and stops where the cache takes over:
//   mode 0  after the first diffuse bounce (the cache is seen through a bounce)
//   mode 1  at the first opaque surface (the cache is seen directly)
//   mode 2  at the first opaque surface for everything but its mirror
//           reflection, which is followed to the next surface and asked there
// With `full` the walk carries on to the end and returns what the cache should
// have said at the first surface and after the first bounce: training targets.
export const NRC_RECORD = 21;        // 14 features, target RGB, target RGB without the mirror lobe, valid
export const NRC_FRAME = 40;         // features A, features B, prefix, weight A full, weight A no-mirror, weight B
export const NRC_CHANNELS = 60;      // what the network graph receives per pixel
export const NRC_SINGLE = 36;        // ... of which modes 0 and 1 use the first 36
export const NRC_GRID = { levels: [16, 32, 64, 128], features: 2 };
export const NRC_BOUNDS = { wide: [[-60, -1, -50], [60, 20, 80]], tight: [[-12, -0.2, -6], [12, 10.5, 18]] };
const NRC_WGSL = `
struct NrcParams { bmin: vec4<f32>, binv: vec4<f32>, tmin: vec4<f32>, tinv: vec4<f32> };
@group(0) @binding(13) var<storage, read_write> nrcOut: array<f32>;
@group(0) @binding(14) var<uniform> nrcU: NrcParams;
@group(0) @binding(15) var<storage, read> nrcIn: array<f32>;
@group(0) @binding(16) var<storage, read_write> nrcPacked: array<u32>;
@group(0) @binding(17) var aovAlbedoTex: texture_2d<f32>;
@group(0) @binding(18) var aovNormalTex: texture_2d<f32>;
@group(0) @binding(19) var<storage, read> nrcGrid: array<f32>;

struct NrcVertex { p: vec3<f32>, wo: vec3<f32>, n: vec3<f32>, alb: vec3<f32>, spec: f32, sss: f32 };
struct NrcResult {
    prefix: vec3<f32>,
    a: NrcVertex, wa: vec3<f32>, wan: vec3<f32>,
    b: NrcVertex, wb: vec3<f32>,
    hasV1: u32, v1: NrcVertex, full1: vec3<f32>, ns1: vec3<f32>,
    hasQ: u32, q: NrcVertex, fullQ: vec3<f32>, nsQ: vec3<f32>,
};

fn nrcVertex(h: Hit, rd: vec3<f32>, mat: Material, lobes: MaterialLobes) -> NrcVertex {
    let t = max(lobes.total, 0.000001);
    let alb = mat.color * (lobes.diffuse / t) + mat.subsurfaceColor * (lobes.subsurface / t);
    return NrcVertex(h.p, -rd, h.n, alb, lobes.specular / t, lobes.subsurface / t);
}

fn nrcWalk(ro0: vec3<f32>, rd0: vec3<f32>, state: ptr<function, u32>, full: bool, mode: u32) -> NrcResult {
    var r: NrcResult;
    var ro = ro0;
    var rd = rd0;
    var throughput = vec3<f32>(1.0);
    // multipliers from the two recorded vertices onwards (full, and without the mirror lobe)
    var t1 = vec3<f32>(0.0); var t1n = vec3<f32>(0.0);
    var tq = vec3<f32>(0.0); var tqn = vec3<f32>(0.0);
    var spread = false;
    var chained = false;
    var live = true;       // false once the cache has taken over (only reached with full)
    let bg = vec3<f32>(200.0 / 255.0);

    for (var depth = 0u; depth < params.maxDepth; depth++) {
        let h = intersectScene(ro, rd);
        if (!h.hit) {
            if (live) { r.prefix += throughput * bg; }
            r.full1 += t1 * bg; r.ns1 += t1n * bg; r.fullQ += tq * bg; r.nsQ += tqn * bg;
            break;
        }
        let mat = h.material;
        let lobes = materialLobes(mat);
        let surfaceKd = lobes.diffuse;
        var isV1 = false;
        var isQ = false;
        var forceMirror = false;
        if (mat.refractive <= 0.5) {
            let v = nrcVertex(h, rd, mat, lobes);
            if (r.hasV1 == 0u) { r.hasV1 = 1u; r.v1 = v; t1 = vec3<f32>(1.0); t1n = t1; isV1 = true; }
            if (spread && r.hasQ == 0u) { r.hasQ = 1u; r.q = v; tq = vec3<f32>(1.0); tqn = tq; isQ = true; }
            if (!full) {
                if (mode == 0u && isQ) { r.a = v; r.wa = throughput; break; }
                if (mode == 1u) { r.a = v; r.wa = throughput; break; }
                if (mode == 2u) {
                    if (chained) { r.b = v; r.wb = throughput; break; }
                    r.a = v; r.wan = throughput;
                    if (lobes.specular <= 0.0) { break; }
                    chained = true; forceMirror = true;
                }
            }
            if (!forceMirror) {
                let litMat = makeMaterial(mat.color, surfaceKd, lobes.specular, mat.ior, mat.refractive, mat.ka, mat.subsurfaceColor, 0.0);
                let dl = mat.color * evaluateAreaLight(h.p, h.n, vec3<f32>(0.0), litMat, 1u, state);
                if (live) { r.prefix += throughput * dl; }
                r.full1 += t1 * dl; r.ns1 += t1n * dl; r.fullQ += tq * dl; r.nsQ += tqn * dl;
            }
        }

        var f = vec3<f32>(1.0);
        if (mat.refractive > 0.5) {
            let entering = h.frontFace == 1u;
            let eta = select(mat.ior, 1.0 / mat.ior, entering);
            let n = h.n;
            let cosTheta = clamp(-dot(rd, n), 0.0, 1.0);
            let fr = fresnel(cosTheta, eta);
            if (rand(state) < fr) {
                rd = reflectDir(n, rd);
                ro = offsetOrigin(h.p, h.n, rd);
            } else {
                let k = 1.0 - eta * eta * (1.0 - cosTheta * cosTheta);
                if (k < 0.0) {
                    rd = reflectDir(n, rd);
                    ro = offsetOrigin(h.p, h.n, rd);
                } else {
                    rd = normalize(rd * eta - n * (eta * cosTheta + sqrt(k)));
                    ro = offsetOrigin(h.p, h.n, rd);
                    if (entering) { f = transmissionTint(transmissionColor(mat)); }
                }
            }
        } else if (forceMirror) {
            rd = reflectDir(h.n, rd);
            ro = offsetOrigin(h.p, h.n, rd);
            f = vec3<f32>(lobes.specular);
        } else {
            let subsurface = lobes.subsurface;
            let total = lobes.total;
            if (total <= 0.0) {
                if (live) { r.prefix += throughput * bg; }
                r.full1 += t1 * bg; r.ns1 += t1n * bg; r.fullQ += tq * bg; r.nsQ += tqn * bg;
                break;
            }
            let diffuseProbability = surfaceKd / total;
            let specularProbability = lobes.specular / total;
            let bounceChoice = rand(state);
            if (bounceChoice < diffuseProbability) {
                rd = sampleDiffuse(h.n, state);
                ro = offsetOrigin(h.p, h.n, rd);
                f = mat.color * (surfaceKd / max(diffuseProbability, 0.0001));
                spread = true;
            } else if (bounceChoice < diffuseProbability + specularProbability) {
                rd = reflectDir(h.n, rd);
                ro = offsetOrigin(h.p, h.n, rd);
                f = vec3<f32>(lobes.specular / max(specularProbability, 0.0001));
                if (isV1) { t1n = vec3<f32>(0.0); }
                if (isQ) { tqn = vec3<f32>(0.0); }
            } else {
                let exitHit = sampleSubsurfaceExit(h, mat.subsurfaceDepth, state);
                if (!exitHit.hit) {
                    rd = sampleDiffuse(h.n, state);
                    ro = offsetOrigin(h.p, h.n, rd);
                    f = mat.color * (subsurface / max(subsurface / total, 0.0001));
                    spread = true;
                } else {
                    let tc = subsurfaceTransmittance(mat.subsurfaceColor, exitHit.t, mat.subsurfaceDepth);
                    let exitMat = makeMaterial(mat.subsurfaceColor, 1.0, 0.0, mat.ior, 0.0, mat.ka, mat.subsurfaceColor, 0.0);
                    let dl2 = tc * evaluateAreaLight(exitHit.p, exitHit.n, vec3<f32>(0.0), exitMat, 1u, state);
                    if (live) { r.prefix += throughput * dl2; }
                    r.full1 += t1 * dl2; r.ns1 += t1n * dl2; r.fullQ += tq * dl2; r.nsQ += tqn * dl2;
                    break;
                }
            }
        }
        throughput *= f; t1 *= f; t1n *= f; tq *= f; tqn *= f;
    }
    return r;
}

fn nrcStoreVertex(base: u32, v: NrcVertex) {
    nrcOut[base] = v.p.x; nrcOut[base + 1u] = v.p.y; nrcOut[base + 2u] = v.p.z;
    nrcOut[base + 3u] = v.wo.x; nrcOut[base + 4u] = v.wo.y; nrcOut[base + 5u] = v.wo.z;
    nrcOut[base + 6u] = v.n.x; nrcOut[base + 7u] = v.n.y; nrcOut[base + 8u] = v.n.z;
    nrcOut[base + 9u] = v.alb.x; nrcOut[base + 10u] = v.alb.y; nrcOut[base + 11u] = v.alb.z;
    nrcOut[base + 12u] = v.spec; nrcOut[base + 13u] = v.sss;
}
fn nrcStore3(base: u32, v: vec3<f32>) { nrcOut[base] = v.x; nrcOut[base + 1u] = v.y; nrcOut[base + 2u] = v.z; }

// Training samples: a random camera on the orbit and a random pixel for every
// slot; two records per slot (first opaque surface, and after the first bounce).
@compute @workgroup_size(8, 8)
fn nrcData(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    var state = hash(params.seed ^ ((gid.x * 1973u) ^ (gid.y * 9277u) ^ params.frameSeed));
    let az = mix(cam.orbit.x, cam.orbit.y, rand(&state));
    let height = mix(cam.orbit.z, cam.orbit.w, rand(&state));
    let rr = 42.0 * mix(cam.orbit2.x, cam.orbit2.y, rand(&state));
    let origin = vec3<f32>(rr * sin(az), height, 6.0 - rr * cos(az));
    let lookAt = vec3<f32>(6.0 * sin(az), 3.4, 6.0 - 6.0 * cos(az));
    let direction = normalize(lookAt - origin);
    let right = cross(vec3<f32>(0.0, 1.0, 0.0), direction);
    let scale = 6.0 * atan(22.5 / 180.0 * 3.14159265359);
    let dx = (rand(&state) - 0.5) * scale;
    let dy = (rand(&state) - 0.5) * scale;
    let center = origin + direction * 6.0;
    let aspect = f32(params.width) / f32(params.height);
    let rd = normalize(center + right * dx * aspect + vec3<f32>(0.0, 1.0, 0.0) * dy - origin);
    let r = nrcWalk(origin, rd, &state, true, 0u);
    // The first surface is usually the same whatever happens afterwards, so its
    // target can be the average of several walks: far less noise to learn from.
    var full1 = r.full1;
    var ns1 = r.ns1;
    var walks = 1.0;
    if (r.hasV1 == 1u) {
        for (var s = 1u; s < params.samples; s++) {
            let again = nrcWalk(origin, rd, &state, true, 0u);
            if (again.hasV1 == 1u && distance(again.v1.p, r.v1.p) < 0.001) { full1 += again.full1; ns1 += again.ns1; walks += 1.0; }
        }
    }
    let base = (gid.y * params.width + gid.x) * 42u;
    nrcStoreVertex(base, r.v1); nrcStore3(base + 14u, full1 / walks); nrcStore3(base + 17u, ns1 / walks);
    nrcOut[base + 20u] = f32(r.hasV1);
    nrcStoreVertex(base + 21u, r.q); nrcStore3(base + 35u, r.fullQ); nrcStore3(base + 38u, r.nsQ);
    nrcOut[base + 41u] = f32(r.hasQ);
}

// One frame: per pixel, where to ask the cache and what to multiply its answers by.
@compute @workgroup_size(8, 8)
fn nrcFrame(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    var state = hash(params.seed ^ ((gid.x * 1973u) ^ (gid.y * 9277u) ^ params.frameSeed));
    let jitter = vec2<f32>(rand(&state) - 0.5, rand(&state) - 0.5);
    let rd = cameraRay(vec2<f32>(f32(gid.x), f32(gid.y)) + jitter);
    let r = nrcWalk(cam.origin.xyz, rd, &state, false, params._pad1);
    let base = ((params.height - 1u - gid.y) * params.width + gid.x) * 40u;
    nrcStoreVertex(base, r.a); nrcStoreVertex(base + 14u, r.b);
    nrcStore3(base + 28u, r.prefix); nrcStore3(base + 31u, r.wa); nrcStore3(base + 34u, r.wan); nrcStore3(base + 37u, r.wb);
}

// Trilinear lookups in the learned feature grids (the part of the network that
// is a table, so the GPU does it; the Neural Engine gets the matrix part).
fn nrcGridFeatures(p: vec3<f32>) -> array<f32, 8> {
    var out: array<f32, 8>;
    let t = clamp((p - nrcU.tmin.xyz) * nrcU.tinv.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    var offset = 0u;
    var res = 16u;
    for (var level = 0u; level < 4u; level++) {
        let g = t * f32(res - 1u);
        let i0 = min(vec3<u32>(g), vec3<u32>(res - 2u));
        let w = g - vec3<f32>(i0);
        for (var corner = 0u; corner < 8u; corner++) {
            let c = vec3<u32>(corner & 1u, (corner >> 1u) & 1u, (corner >> 2u) & 1u);
            let i = i0 + c;
            let wc = mix(vec3<f32>(1.0) - w, w, vec3<f32>(c));
            let weight = wc.x * wc.y * wc.z;
            let idx = offset + ((i.z * res + i.y) * res + i.x) * 2u;
            out[level * 2u] += nrcGrid[idx] * weight;
            out[level * 2u + 1u] += nrcGrid[idx + 1u] * weight;
        }
        offset += res * res * res * 2u;
        res *= 2u;
    }
    return out;
}

// 21 network inputs for one surface point; zero when nothing is asked there.
fn nrcVertexChannels(base: u32, asked: bool) -> array<f32, 21> {
    var c: array<f32, 21>;
    if (!asked) { return c; }
    let p = vec3<f32>(nrcIn[base], nrcIn[base + 1u], nrcIn[base + 2u]);
    let u = clamp((p - nrcU.bmin.xyz) * nrcU.binv.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    c[0] = u.x; c[1] = u.y; c[2] = u.z;
    let g = nrcGridFeatures(p);
    for (var k = 0u; k < 8u; k++) { c[3u + k] = g[k]; }
    for (var k = 3u; k < 13u; k++) { c[8u + k] = nrcIn[base + k]; }
    return c;
}

// Everything the network graph needs, planar [60, H, W], as half floats (two
// per u32, so each invocation handles two neighbouring pixels):
// A 0-20, prefix 21-23, weight A 24-26, weight A no-mirror 27-29, albedo 30-32,
// normal 33-35, B 36-56, weight B 57-59.
fn nrcChannels(i: u32, coord: vec2<i32>) -> array<f32, 60> {
    var c: array<f32, 60>;
    let base = i * 40u;
    let wa = vec3<f32>(nrcIn[base + 31u], nrcIn[base + 32u], nrcIn[base + 33u]);
    let wan = vec3<f32>(nrcIn[base + 34u], nrcIn[base + 35u], nrcIn[base + 36u]);
    let wb = vec3<f32>(nrcIn[base + 37u], nrcIn[base + 38u], nrcIn[base + 39u]);
    let a = nrcVertexChannels(base, (wa.x + wa.y + wa.z + wan.x + wan.y + wan.z) > 0.0);
    let b = nrcVertexChannels(base + 14u, (wb.x + wb.y + wb.z) > 0.0);
    for (var k = 0u; k < 21u; k++) { c[k] = a[k]; c[36u + k] = b[k]; }
    for (var k = 0u; k < 3u; k++) {
        c[21u + k] = min(nrcIn[base + 28u + k], 30000.0);
        c[24u + k] = min(wa[k], 30000.0); c[27u + k] = min(wan[k], 30000.0); c[57u + k] = min(wb[k], 30000.0);
    }
    let alb = clamp(textureLoad(aovAlbedoTex, coord, 0).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    let nr = textureLoad(aovNormalTex, coord, 0).rgb * 0.5 + 0.5;
    c[30] = alb.r; c[31] = alb.g; c[32] = alb.b; c[33] = nr.r; c[34] = nr.g; c[35] = nr.b;
    return c;
}

@compute @workgroup_size(8, 8)
fn nrcPack(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x * 2u >= params.width || gid.y >= params.height) { return; }
    let n = params.width * params.height;
    let i0 = gid.y * params.width + gid.x * 2u;
    let a = nrcChannels(i0, vec2<i32>(i32(gid.x * 2u), i32(gid.y)));
    let b = nrcChannels(i0 + 1u, vec2<i32>(i32(gid.x * 2u + 1u), i32(gid.y)));
    for (var c = 0u; c < 60u; c++) {
        nrcPacked[(c * n + i0) / 2u] = pack2x16float(vec2<f32>(a[c], b[c]));
    }
}
`;

// --- How much of the scene does a ray touch? ---------------------------------
// The tracer with counters in its BVH walk: rays, nodes visited, triangles tested.
function statsShader(wgsl) {
    const rules = [
        ['fn intersectScene(ro: vec3<f32>, rd: vec3<f32>) -> Hit {', 1, (m) => m + '\n    cRays += 1u;'],
        ['fn intersectSceneAny(ro: vec3<f32>, rd: vec3<f32>, maxDistance: f32) -> bool {', 1, (m) => m + '\n    cRays += 1u;'],
        ['let node = bvhNodes[nodeIndex];', 1, (m) => 'cNodes += 1u; ' + m],
        ['let node = bvhNodes[u32(stack[stackSize])];', 1, (m) => 'cNodes += 1u; ' + m],
        ['let triangle = triangles[triStart + triOffset];', 2, (m) => 'cTris += 1u; ' + m]
    ];
    let out = wgsl;
    for (const [find, count, to] of rules) {
        if (out.split(find).length - 1 !== count) throw new Error('path tracer shader changed: ' + find);
        out = out.split(find).join(to(find));
    }
    return out + `
var<private> cRays: u32;
var<private> cNodes: u32;
var<private> cTris: u32;
@group(0) @binding(20) var<storage, read_write> statsOut: array<u32>;
// Per pixel: the camera ray alone (nodes, triangles), then one whole path (rays, nodes, triangles).
@compute @workgroup_size(8, 8)
fn stats(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    var state = hash(params.seed ^ ((gid.x * 1973u) ^ (gid.y * 9277u) ^ params.frameSeed));
    let rd = cameraRay(vec2<f32>(f32(gid.x), f32(gid.y)));
    let first = intersectScene(cam.origin.xyz, rd);
    let base = (gid.y * params.width + gid.x) * 6u;
    statsOut[base] = cNodes; statsOut[base + 1u] = cTris; statsOut[base + 2u] = select(0u, 1u, first.hit);
    cRays = 0u; cNodes = 0u; cTris = 0u;
    let c = pathTrace(cam.origin.xyz, rd, &state);
    statsOut[base + 3u] = cRays; statsOut[base + 4u] = cNodes; statsOut[base + 5u] = cTris + u32(max(c.x, 0.0) * 0.0);
}
`;
}

export class PathTracer {
    static async create(opts) {
        const pt = new PathTracer();
        await pt.init(opts);
        return pt;
    }

    async init({ sceneId = 'current', width = 512, height = 512, maxDepth = 6, seed = 1 }) {
        if (!navigator.gpu) throw new Error('WebGPU is not available in this browser.');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter) throw new Error('No WebGPU adapter.');
        this.adapterInfo = adapter.info || {};
        const device = this.device = await adapter.requestDevice({ requiredLimits: {
            maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
            maxBufferSize: adapter.limits.maxBufferSize
        } });
        Object.assign(this, { width, height, maxDepth, seed, sceneId });

        const wgsl = this.wgsl = await loadTracerWGSL();
        const cut = wgsl.indexOf('@compute @workgroup_size');
        this.colorPipeline = await device.createComputePipelineAsync({
            layout: 'auto',
            compute: { module: device.createShaderModule({ code: wgsl }), entryPoint: 'main' }
        });
        this.aovPipeline = await device.createComputePipelineAsync({
            layout: 'auto',
            compute: { module: device.createShaderModule({ code: wgsl.slice(0, cut) + AOV_ENTRY }), entryPoint: 'aov' }
        });

        const tex = () => device.createTexture({
            size: [width, height], format: 'rgba32float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST
        });
        this.accum = [tex(), tex()];
        this.albedoTex = tex();
        this.normalTex = tex();

        this.uniform = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const scene = createScene(sceneId, { useBvh: true });
        const packed = packSceneForWebGPU(scene, { useBvh: true });
        const storage = (data) => {
            const buf = device.createBuffer({ size: Math.max(16, data.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            if (data.byteLength) device.queue.writeBuffer(buf, 0, data);
            return buf;
        };
        this.camBuffer = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.setCamera(STOCK_CAMERA);
        const sceneEntries = [
            { binding: 12, resource: { buffer: this.camBuffer } },
            { binding: 2, resource: { buffer: this.uniform } },
            { binding: 3, resource: { buffer: storage(packed.spheres) } },
            { binding: 4, resource: { buffer: storage(packed.materials) } },
            { binding: 5, resource: { buffer: storage(packed.lights) } },
            { binding: 6, resource: { buffer: storage(packed.triangles) } },
            { binding: 7, resource: { buffer: storage(packed.bvhNodes) } }
        ];
        this.sceneEntries = sceneEntries;
        this.lightSlots = Math.max(1, packed.lights.length / 16);
        const views = this.views = this.accum.map((t) => t.createView());
        const layout = this.colorPipeline.getBindGroupLayout(0);
        this.colorGroups = [0, 1].map((i) => device.createBindGroup({
            layout,
            entries: [{ binding: 0, resource: views[i] }, { binding: 1, resource: views[1 - i] }, ...sceneEntries]
        }));
        // The AOV pass never samples lights, so 'auto' layout drops binding 5.
        const aovLayout = this.aovPipeline.getBindGroupLayout(0);
        const aovEntries = [
            ...sceneEntries.filter((e) => e.binding !== 5),
            { binding: 8, resource: this.albedoTex.createView() },
            { binding: 9, resource: this.normalTex.createView() }
        ];
        this.aovGroup = device.createBindGroup({ layout: aovLayout, entries: aovEntries });

        this.packPipeline = await device.createComputePipelineAsync({
            layout: 'auto',
            compute: { module: device.createShaderModule({ code: PACK_WGSL }), entryPoint: 'pack' }
        });
        this.packUniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.packBytes = width * height * 9 * 4;
        this.packBuffer = device.createBuffer({ size: this.packBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        this.packGroups = views.map((view) => device.createBindGroup({
            layout: this.packPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: view },
                { binding: 1, resource: this.albedoTex.createView() },
                { binding: 2, resource: this.normalTex.createView() },
                { binding: 3, resource: { buffer: this.packUniform } },
                { binding: 4, resource: { buffer: this.packBuffer } }
            ]
        }));
        this.packReadBuffers = [];

        const rowBytes = Math.ceil(width * 16 / 256) * 256;
        this.rowBytes = rowBytes;
        this.readBuffers = [];
        this.read = 0;
        this.count = 0;
        this.pass = 0;
    }

    setCamera(camera) {
        this.camera = camera;
        const d = new Float32Array(16);
        d.set(camera.origin, 0); d.set(camera.target, 4);
        // orbit ranges used when the training pass draws random cameras
        d.set(camera.orbit || [0, 0, 7, 7], 8); d.set(camera.orbit2 || [1, 1, 0, 0], 12);
        this.device.queue.writeBuffer(this.camBuffer, 0, d);
    }

    getReadBuffer() {
        return this.readBuffers.pop() || this.device.createBuffer({
            size: this.rowBytes * this.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
    }

    writeParams(samples, frameSeed, mode = 0) {
        this.device.queue.writeBuffer(this.uniform, 0, new Uint32Array([
            this.width, this.height, samples, this.maxDepth, 1, 0, this.seed >>> 0, frameSeed >>> 0,
            this.count, 0, 0, this.width, this.height, 0, mode, 0, 0
        ]));
    }

    reset(seed) {
        if (seed !== undefined) this.seed = seed;
        this.count = 0;
    }

    // Queue `spp` more samples per pixel. Does not wait for the GPU.
    render(spp, sppPerPass = 1) {
        let left = spp;
        while (left > 0) {
            const n = Math.min(left, sppPerPass);
            this.pass++;
            this.writeParams(n, Math.imul(this.pass, 0x9e3779b1) ^ 0x85ebca6b);
            const enc = this.device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(this.lit ? this.litPipeline : this.colorPipeline);
            pass.setBindGroup(0, (this.lit ? this.litGroups : this.colorGroups)[this.read]);
            pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
            pass.end();
            this.device.queue.submit([enc.finish()]);
            this.read = 1 - this.read;
            // The shader adds the mean of the pass, so weight is one per pass.
            this.count += 1;
            left -= n;
        }
    }

    // Build the lit tracer, the transport pass and the GPU relight pass.
    async enableTransport() {
        if (this.K) return;
        const device = this.device, n = this.width * this.height;
        const K = this.K = NUM_ENV + this.lightSlots;
        const module = device.createShaderModule({ code: litShader(this.wgsl) });
        const make = (entryPoint) => device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
        [this.litPipeline, this.transportPipeline, this.relightPipeline] = await Promise.all([make('main'), make('transport'), make('relight')]);
        this.lightingBuffer = device.createBuffer({ size: K * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.taccBytes = 3 * K * n * 4;
        if (this.taccBytes > device.limits.maxStorageBufferBindingSize) throw new Error('the transport matrix does not fit in one GPU buffer here');
        this.tacc = device.createBuffer({ size: this.taccBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        this.tcount = 0;
        const lightingEntry = { binding: 10, resource: { buffer: this.lightingBuffer } };
        const taccEntry = { binding: 11, resource: { buffer: this.tacc } };
        this.litGroups = [0, 1].map((i) => device.createBindGroup({
            layout: this.litPipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: this.views[i] }, { binding: 1, resource: this.views[1 - i] }, ...this.sceneEntries, lightingEntry]
        }));
        this.transportGroup = device.createBindGroup({
            layout: this.transportPipeline.getBindGroupLayout(0), entries: [...this.sceneEntries, lightingEntry, taccEntry]
        });
        this.relightGroup = device.createBindGroup({
            layout: this.relightPipeline.getBindGroupLayout(0),
            entries: [{ binding: 1, resource: this.views[0] }, this.sceneEntries.find((e) => e.binding === 2), lightingEntry, taccEntry]
        });
        this.setLighting(stockLighting(K));
    }

    // lighting: Float32Array of K RGB triples (sky cells, then area lights).
    setLighting(lighting) {
        const data = new Float32Array(this.K * 4);
        for (let k = 0; k < this.K; k++) data.set(lighting.subarray(k * 3, k * 3 + 3), k * 4);
        this.device.queue.writeBuffer(this.lightingBuffer, 0, data);
    }

    // Queue `spp` more samples per pixel into the transport matrix.
    renderTransport(spp, sppPerPass = 4) {
        for (let left = spp; left > 0; left -= sppPerPass) {
            const nSamples = Math.min(left, sppPerPass);
            this.pass++;
            this.writeParams(nSamples, Math.imul(this.pass, 0x9e3779b1) ^ 0x27d4eb2f);
            const enc = this.device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(this.transportPipeline);
            pass.setBindGroup(0, this.transportGroup);
            pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
            pass.end();
            this.device.queue.submit([enc.finish()]);
            this.tcount += nSamples;
        }
    }

    // The matrix as [3K, H, W] float32, already divided by the sample count.
    async readTransport() {
        const buf = this.device.createBuffer({ size: this.taccBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = this.device.createCommandEncoder();
        enc.copyBufferToBuffer(this.tacc, 0, buf, 0, this.taccBytes);
        this.device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const out = new Float32Array(buf.getMappedRange()).slice();
        buf.unmap();
        buf.destroy();
        const inv = 1 / this.tcount;
        for (let i = 0; i < out.length; i++) out[i] *= inv;
        return out;
    }

    // Matrix times the current lighting, on the GPU. readColor() then returns it.
    relight() {
        const count = this.count;
        this.count = this.tcount;
        this.writeParams(1, 0);
        const enc = this.device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(this.relightPipeline);
        pass.setBindGroup(0, this.relightGroup);
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        pass.end();
        this.device.queue.submit([enc.finish()]);
        this.count = 1;
        this.read = 0;
    }

    // Build the radiance-cache passes. `grid` is the learned feature grid
    // (Float32Array, levels in order, [z][y][x][feature]); without one the
    // passes that make training data still work.
    async enableNrc(grid = null) {
        const device = this.device, n = this.width * this.height;
        if (this.width % 2) throw new Error('width must be even');
        if (!this.nrcReady) {
            const module = device.createShaderModule({ code: this.wgsl + NRC_WGSL });
            const make = (entryPoint) => device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
            [this.nrcDataPipeline, this.nrcFramePipeline, this.nrcPackPipeline] = await Promise.all([make('nrcData'), make('nrcFrame'), make('nrcPack')]);
            this.nrcDataBytes = n * 2 * NRC_RECORD * 4;
            this.nrcDataBuffer = device.createBuffer({ size: this.nrcDataBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            this.nrcFrameBuffer = device.createBuffer({ size: n * NRC_FRAME * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            this.nrcPackedBuffer = device.createBuffer({ size: n * NRC_CHANNELS * 2, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            this.nrcUniform = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            const d = new Float32Array(16);
            const put = (box, at) => { d.set(box[0], at); d.set(box[1].map((v, i) => 1 / (v - box[0][i])), at + 4); };
            put(NRC_BOUNDS.wide, 0); put(NRC_BOUNDS.tight, 8);
            device.queue.writeBuffer(this.nrcUniform, 0, d);
            const group = (pipeline, extra) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [...this.sceneEntries, ...extra] });
            this.nrcDataGroup = group(this.nrcDataPipeline, [{ binding: 13, resource: { buffer: this.nrcDataBuffer } }]);
            this.nrcFrameGroup = group(this.nrcFramePipeline, [{ binding: 13, resource: { buffer: this.nrcFrameBuffer } }]);
            this.nrcReadBuffers = {};
            this.nrcReady = true;
        }
        if (grid) {
            const expected = NRC_GRID.levels.reduce((a, r) => a + r * r * r * NRC_GRID.features, 0);
            if (grid.length !== expected) throw new Error(`feature grid has ${grid.length} values, expected ${expected}`);
            if (this.nrcGridBuffer) this.nrcGridBuffer.destroy();
            this.nrcGridBuffer = device.createBuffer({ size: grid.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(this.nrcGridBuffer, 0, grid);
            this.nrcPackGroup = device.createBindGroup({ layout: this.nrcPackPipeline.getBindGroupLayout(0), entries: [
                this.sceneEntries.find((e) => e.binding === 2),
                { binding: 14, resource: { buffer: this.nrcUniform } },
                { binding: 15, resource: { buffer: this.nrcFrameBuffer } },
                { binding: 16, resource: { buffer: this.nrcPackedBuffer } },
                { binding: 17, resource: this.albedoTex.createView() },
                { binding: 18, resource: this.normalTex.createView() },
                { binding: 19, resource: { buffer: this.nrcGridBuffer } }
            ] });
        }
    }

    runPass(pipeline, group, samples, salt, mode = 0, halfWidth = false) {
        this.pass++;
        this.writeParams(samples, Math.imul(this.pass, 0x9e3779b1) ^ salt, mode);
        const enc = this.device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(this.width / (halfWidth ? 16 : 8)), Math.ceil(this.height / 8));
        pass.end();
        return enc;
    }

    // One batch of training records: Float32Array of [2 * W * H, NRC_RECORD].
    async nrcTrainingBatch(walks = 16) {
        const enc = this.runPass(this.nrcDataPipeline, this.nrcDataGroup, walks, 0x165667b1);
        const buf = this.device.createBuffer({ size: this.nrcDataBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        enc.copyBufferToBuffer(this.nrcDataBuffer, 0, buf, 0, this.nrcDataBytes);
        this.device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const out = new Float32Array(buf.getMappedRange()).slice();
        buf.unmap(); buf.destroy();
        return out;
    }

    // Submit one cache frame (walk, albedo and normal for the denoiser, pack)
    // and return a promise for its planar half-float channels: the first 36
    // for modes 0 and 1, all 60 for mode 2. Call release() when done with it.
    nrcFrame(mode = 2, aovSpp = 1) {
        const device = this.device;
        device.queue.submit([this.runPass(this.nrcFramePipeline, this.nrcFrameGroup, 1, 0x3c6ef372, mode).finish()]);
        if (aovSpp > 0) this.renderAov(aovSpp);
        const channels = mode === 2 ? NRC_CHANNELS : NRC_SINGLE;
        const bytes = this.width * this.height * channels * 2;
        const pool = this.nrcReadBuffers[bytes] || (this.nrcReadBuffers[bytes] = []);
        const enc = this.runPass(this.nrcPackPipeline, this.nrcPackGroup, 1, 0, 0, true);
        const buf = pool.pop() || device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        enc.copyBufferToBuffer(this.nrcPackedBuffer, 0, buf, 0, bytes);
        device.queue.submit([enc.finish()]);
        return buf.mapAsync(GPUMapMode.READ).then(() => ({
            view: new Float16Array(buf.getMappedRange()),
            release: () => { buf.unmap(); pool.push(buf); }
        }));
    }

    // Average work per ray: BVH nodes visited and triangles tested, for camera
    // rays alone and over whole paths (which include the shadow rays).
    async traversalStats(seed = 1) {
        const device = this.device, n = this.width * this.height;
        if (!this.statsPipeline) {
            const module = device.createShaderModule({ code: statsShader(this.wgsl) });
            this.statsPipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'stats' } });
            this.statsBuffer = device.createBuffer({ size: n * 24, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            this.statsGroup = device.createBindGroup({ layout: this.statsPipeline.getBindGroupLayout(0), entries: [...this.sceneEntries, { binding: 20, resource: { buffer: this.statsBuffer } }] });
        }
        this.reset(seed);
        const enc = this.runPass(this.statsPipeline, this.statsGroup, 1, 0x2545f491);
        const buf = device.createBuffer({ size: n * 24, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        enc.copyBufferToBuffer(this.statsBuffer, 0, buf, 0, n * 24);
        device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const d = new Uint32Array(buf.getMappedRange());
        const sum = [0, 0, 0, 0, 0, 0];
        for (let i = 0; i < d.length; i++) sum[i % 6] += d[i];
        buf.unmap(); buf.destroy();
        return { pixels: n, cameraRay: { nodes: sum[0] / n, triangles: sum[1] / n, hitFraction: sum[2] / n },
            path: { rays: sum[3] / n, nodesPerRay: sum[4] / sum[3], trianglesPerRay: sum[5] / sum[3] } };
    }

    renderAov(spp = 1) {
        this.pass++;
        this.writeParams(spp, Math.imul(this.pass, 0x9e3779b1) ^ 0xc2b2ae35);
        const enc = this.device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(this.aovPipeline);
        pass.setBindGroup(0, this.aovGroup);
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        pass.end();
        this.device.queue.submit([enc.finish()]);
    }

    done() {
        return this.device.queue.onSubmittedWorkDone();
    }

    async readTexture(texture, scale) {
        const { width, height, rowBytes } = this;
        const buf = this.getReadBuffer();
        const enc = this.device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow: rowBytes }, { width, height });
        this.device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const src = new Float32Array(buf.getMappedRange());
        const out = new Float32Array(width * height * 3);
        const stride = rowBytes / 4;
        for (let y = 0, o = 0; y < height; y++) {
            let i = y * stride;
            for (let x = 0; x < width; x++, i += 4, o += 3) {
                out[o] = src[i] * scale; out[o + 1] = src[i + 1] * scale; out[o + 2] = src[i + 2] * scale;
            }
        }
        buf.unmap();
        this.readBuffers.push(buf);
        return out;
    }

    // Encode colour, albedo and normal for the denoiser on the GPU and read the
    // result back as one planar float32 block [9, H, W]. `scale` is the exposure.
    async readPacked(scale) {
        const device = this.device;
        const u = new ArrayBuffer(16);
        new Uint32Array(u, 0, 2).set([this.width, this.height]);
        new Float32Array(u, 8, 2).set([Math.max(1, this.count), scale]);
        device.queue.writeBuffer(this.packUniform, 0, u);
        const buf = this.packReadBuffers.pop() || device.createBuffer({
            size: this.packBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(this.packPipeline);
        pass.setBindGroup(0, this.packGroups[this.read]);
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        pass.end();
        enc.copyBufferToBuffer(this.packBuffer, 0, buf, 0, this.packBytes);
        device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const view = new Float32Array(buf.getMappedRange());
        return { view, release: () => { buf.unmap(); this.packReadBuffers.push(buf); } };
    }

    // Mean radiance so far, HDR linear, interleaved RGB.
    readColor() {
        return this.readTexture(this.accum[this.read], 1 / Math.max(1, this.count));
    }
    readAlbedo() { return this.readTexture(this.albedoTex, 1); }
    readNormal() { return this.readTexture(this.normalTex, 1); }
}

// Lighting vectors. Sky cell (t, p): t is the band from straight down (0) to
// straight up (7), p the step around the vertical axis.
export function cellDirection(k) {
    const t = Math.floor(k / 8), p = k % 8;
    const y = (t + 0.5) / 8 * 2 - 1, phi = ((p + 0.5) / 8 - 0.5) * 2 * Math.PI, r = Math.sqrt(1 - y * y);
    return [Math.cos(phi) * r, y, Math.sin(phi) * r];
}

// What the stock tracer uses: a uniform light grey sky and the lights as authored.
export function stockLighting(K) {
    const l = new Float32Array(K * 3).fill(1);
    l.fill(200 / 255, 0, NUM_ENV * 3);
    return l;
}

// A low warm sun at `azimuth` (radians) in a dim blue sky; area lights dimmed and warm.
export function sunLighting(K, azimuth, elevation = 0.35) {
    const l = new Float32Array(K * 3);
    const sun = [Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.sin(azimuth) * Math.cos(elevation)];
    for (let k = 0; k < NUM_ENV; k++) {
        const d = cellDirection(k);
        const cos = d[0] * sun[0] + d[1] * sun[1] + d[2] * sun[2];
        const glow = Math.exp((cos - 1) * 6) * 4.5;
        const up = Math.max(0, d[1]);
        l[k * 3] = 0.10 + 0.10 * up + glow * 1.0;
        l[k * 3 + 1] = 0.13 + 0.16 * up + glow * 0.62;
        l[k * 3 + 2] = 0.20 + 0.30 * up + glow * 0.32;
    }
    for (let k = NUM_ENV; k < K; k++) l.set([0.5, 0.36, 0.22], k * 3);
    return l;
}

// Unrelated colours in every cell: the hardest case for a blurry approximation.
export function randomLighting(K, seed = 7) {
    const l = new Float32Array(K * 3);
    let s = seed >>> 0;
    const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    for (let i = 0; i < l.length; i++) l[i] = rnd() * rnd() * 2.4;
    return l;
}

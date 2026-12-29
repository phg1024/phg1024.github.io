// Relighting as one matrix product: image = T x lighting. T is the light
// transport matrix the path tracer precomputed for a fixed scene and camera
// ([3K, H, W]: for each pixel and colour, how much of each lighting entry
// arrives). The product is built as a WebNN graph so Core ML can run it on the
// Neural Engine or the GPU: multiply T by the lighting, then sum per colour.
export class Relighter {
    static async create(opts) {
        const r = new Relighter();
        await r.init(opts);
        return r;
    }

    async init({ matrix, K, width, height, deviceType = 'npu' }) {
        if (!navigator.ml) throw new Error('WebNN is not available in this browser.');
        Object.assign(this, { K, width, height, deviceType });
        const C = 3 * K;
        const ctx = this.ctx = await navigator.ml.createContext({ deviceType });
        const b = new MLGraphBuilder(ctx);
        const T = b.constant({ dataType: 'float16', shape: [1, C, height, width] }, Float16Array.from(matrix));
        const lighting = b.cast(b.input('l', { dataType: 'float32', shape: [1, C, 1, 1] }), 'float16');
        const sum = new Float16Array(3 * C);
        for (let c = 0; c < 3; c++) sum.fill(1, c * C + c * K, c * C + (c + 1) * K);
        const y = b.conv2d(b.mul(T, lighting), b.constant({ dataType: 'float16', shape: [3, C, 1, 1] }, sum));
        const t0 = performance.now();
        this.graph = await b.build({ y });
        this.buildMs = performance.now() - t0;
        this.lTensor = await ctx.createTensor({ dataType: 'float32', shape: [1, C, 1, 1], writable: true });
        this.yTensor = await ctx.createTensor({ dataType: 'float16', shape: [1, 3, height, width], readable: true });
        this.lData = new Float32Array(C);
    }

    // lighting: K RGB triples. Returns the image as planar float16 [3, H, W].
    async apply(lighting) {
        const { K, lData } = this;
        for (let k = 0; k < K; k++) for (let c = 0; c < 3; c++) lData[c * K + k] = lighting[k * 3 + c];
        this.ctx.writeTensor(this.lTensor, lData);
        this.ctx.dispatch(this.graph, { l: this.lTensor }, { y: this.yTensor });
        return new Float16Array(await this.ctx.readTensor(this.yTensor));
    }

    toImage(y) {
        const n = this.width * this.height;
        const out = new Float32Array(n * 3);
        for (let i = 0, k = 0; i < n; i++, k += 3) { out[k] = y[i]; out[k + 1] = y[n + i]; out[k + 2] = y[2 * n + i]; }
        return out;
    }
}

// --- Smaller forms of the matrix ---------------------------------------------
// Two reductions of T ([3K, n], channel c * K + k), both done once after the precompute:
//   - drop the lighting entries no pixel ever receives (empty columns);
//   - rotate the rest onto their principal components, strongest first, so the
//     first r of them are the best rank-r form of T: T_c ~ W_c[:, :r] * V[:, :r]^T.
// Returns { keep, V, W, values }: keep lists the kept lighting entries, V is
// [Kp, Kp] (row k, column j), W is [3 * Kp, n] laid out like T, and values are
// the squared singular values.
export function reduceTransport(matrix, K, n) {
    const energy = new Float64Array(K);
    for (let c = 0; c < 3; c++) for (let k = 0; k < K; k++) {
        const col = matrix.subarray((c * K + k) * n, (c * K + k + 1) * n);
        let s = 0;
        for (let i = 0; i < n; i++) s += col[i] * col[i];
        energy[k] += s;
    }
    const top = Math.max(...energy);
    const keep = [];
    for (let k = 0; k < K; k++) if (energy[k] > top * 1e-9) keep.push(k);
    const Kp = keep.length;
    const G = new Float64Array(Kp * Kp), row = new Float64Array(Kp);
    for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) {
        for (let a = 0; a < Kp; a++) row[a] = matrix[(c * K + keep[a]) * n + i];
        for (let a = 0; a < Kp; a++) { const v = row[a]; if (v !== 0) for (let b = a; b < Kp; b++) G[a * Kp + b] += v * row[b]; }
    }
    for (let a = 0; a < Kp; a++) for (let b = 0; b < a; b++) G[a * Kp + b] = G[b * Kp + a];
    const { values, vectors } = symmetricEigen(G, Kp);
    const W = new Float32Array(3 * Kp * n), out = new Float64Array(Kp);
    for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) {
        for (let a = 0; a < Kp; a++) row[a] = matrix[(c * K + keep[a]) * n + i];
        out.fill(0);
        for (let a = 0; a < Kp; a++) { const v = row[a]; if (v !== 0) for (let j = 0; j < Kp; j++) out[j] += v * vectors[a * Kp + j]; }
        for (let j = 0; j < Kp; j++) W[(c * Kp + j) * n + i] = out[j];
    }
    return { keep, Kp, V: vectors, W, values };
}

// Only drop the lighting entries no pixel receives: the same picture from a smaller matrix.
export function prunedForm(matrix, K, n) {
    const energy = new Float64Array(K);
    for (let c = 0; c < 3; c++) for (let k = 0; k < K; k++) {
        const col = matrix.subarray((c * K + k) * n, (c * K + k + 1) * n);
        let s = 0;
        for (let i = 0; i < n; i++) s += col[i] * col[i];
        energy[k] += s;
    }
    const top = Math.max(...energy), keep = [];
    for (let k = 0; k < K; k++) if (energy[k] > top * 1e-9) keep.push(k);
    return reducedForm({ keep, Kp: keep.length }, matrix, K, n, 0);
}

// The matrix and the lighting for a given form. `rank` 0 keeps the lighting
// entries as they are and only drops the empty ones.
export function reducedForm(red, matrix, K, n, rank) {
    const { keep, Kp, V, W } = red;
    if (!rank) {
        const m = new Float32Array(3 * Kp * n);
        for (let c = 0; c < 3; c++) for (let a = 0; a < Kp; a++) m.set(matrix.subarray((c * K + keep[a]) * n, (c * K + keep[a] + 1) * n), (c * Kp + a) * n);
        return { K: Kp, matrix: m, lighting: (l) => { const o = new Float32Array(Kp * 3); for (let a = 0; a < Kp; a++) o.set(l.subarray(keep[a] * 3, keep[a] * 3 + 3), a * 3); return o; } };
    }
    const m = new Float32Array(3 * rank * n);
    for (let c = 0; c < 3; c++) m.set(W.subarray(c * Kp * n, (c * Kp + rank) * n), c * rank * n);
    return { K: rank, matrix: m, lighting: (l) => {
        const o = new Float32Array(rank * 3);
        for (let j = 0; j < rank; j++) for (let a = 0; a < Kp; a++) { const v = V[a * Kp + j], k = keep[a] * 3; o[j * 3] += v * l[k]; o[j * 3 + 1] += v * l[k + 1]; o[j * 3 + 2] += v * l[k + 2]; }
        return o;
    } };
}

// Image = matrix x lighting on the CPU, in float32 ([H*W] RGB triples).
export function relightCPU(form, lighting, n) {
    const l = form.lighting(lighting), K = form.K, out = new Float32Array(n * 3);
    for (let c = 0; c < 3; c++) for (let k = 0; k < K; k++) {
        const w = l[k * 3 + c];
        if (w === 0) continue;
        const col = form.matrix.subarray((c * K + k) * n, (c * K + k + 1) * n);
        for (let i = 0; i < n; i++) out[i * 3 + c] += col[i] * w;
    }
    return out;
}

// Eigenvalues (largest first) and eigenvectors (columns) of a symmetric matrix, by Jacobi rotations.
function symmetricEigen(A, n) {
    const a = Float64Array.from(A), v = new Float64Array(n * n);
    for (let i = 0; i < n; i++) v[i * n + i] = 1;
    for (let sweep = 0; sweep < 60; sweep++) {
        let off = 0;
        for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p * n + q] * a[p * n + q];
        let diag = 0;
        for (let p = 0; p < n; p++) diag += a[p * n + p] * a[p * n + p];
        if (off <= diag * 1e-30) break;
        for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
            const apq = a[p * n + q];
            if (apq === 0) continue;
            const theta = (a[q * n + q] - a[p * n + p]) / (2 * apq);
            const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
            const cs = 1 / Math.sqrt(t * t + 1), sn = t * cs;
            for (let k = 0; k < n; k++) { const x = a[k * n + p], y = a[k * n + q]; a[k * n + p] = cs * x - sn * y; a[k * n + q] = sn * x + cs * y; }
            for (let k = 0; k < n; k++) { const x = a[p * n + k], y = a[q * n + k]; a[p * n + k] = cs * x - sn * y; a[q * n + k] = sn * x + cs * y; }
            for (let k = 0; k < n; k++) { const x = v[k * n + p], y = v[k * n + q]; v[k * n + p] = cs * x - sn * y; v[k * n + q] = sn * x + cs * y; }
        }
    }
    const order = [...Array(n).keys()].sort((i, j) => a[j * n + j] - a[i * n + i]);
    const values = order.map((i) => a[i * n + i]), vectors = new Float64Array(n * n);
    order.forEach((src, dst) => { for (let k = 0; k < n; k++) vectors[k * n + dst] = v[k * n + src]; });
    return { values, vectors };
}

// The same product as Relighter, as a WebGPU compute shader, for any number of
// lighting entries. `pixelMajor` stores each pixel's entries side by side.
export class ShaderRelighter {
    constructor(device, { matrix, K, width, height, pixelMajor = false }) {
        const n = width * height, C = 3 * K;
        Object.assign(this, { device, K, width, height });
        let data = matrix;
        if (pixelMajor) { data = new Float32Array(C * n); for (let ch = 0; ch < C; ch++) for (let i = 0; i < n; i++) data[i * C + ch] = matrix[ch * n + i]; }
        this.m = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(this.m, 0, data);
        this.l = device.createBuffer({ size: C * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.out = device.createTexture({ size: [width, height], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
        const at = pixelMajor ? (ch) => `pix * ${C}u + ${ch}` : (ch) => `(${ch}) * ${n}u + pix`;
        const module = device.createShaderModule({ code: `
@group(0) @binding(0) var<storage, read> m: array<f32>;
@group(0) @binding(1) var<storage, read> l: array<f32>;
@group(0) @binding(2) var img: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= ${width}u || gid.y >= ${height}u) { return; }
    let pix = gid.y * ${width}u + gid.x;
    var c = vec3<f32>(0.0);
    for (var k = 0u; k < ${K}u; k++) {
        c += vec3<f32>(m[${at('k')}] * l[k], m[${at(`${K}u + k`)}] * l[${K}u + k], m[${at(`${2 * K}u + k`)}] * l[${2 * K}u + k]);
    }
    textureStore(img, vec2<i32>(gid.xy), vec4<f32>(c, 1.0));
}` });
        this.pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
        this.group = device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: this.m } }, { binding: 1, resource: { buffer: this.l } }, { binding: 2, resource: this.out.createView() }] });
        this.lData = new Float32Array(C);
    }

    // Queue one relit frame; lighting is K RGB triples.
    submit(lighting) {
        const { K, lData, device } = this;
        for (let k = 0; k < K; k++) for (let c = 0; c < 3; c++) lData[c * K + k] = lighting[k * 3 + c];
        device.queue.writeBuffer(this.l, 0, lData);
        const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, this.group);
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        pass.end();
        device.queue.submit([enc.finish()]);
    }

    async read() {
        const { device, width, height } = this, n = width * height;
        const buf = device.createBuffer({ size: n * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture: this.out }, { buffer: buf, bytesPerRow: width * 8 }, [width, height]);
        device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const h = new Float16Array(buf.getMappedRange()), out = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) { out[i * 3] = h[i * 4]; out[i * 3 + 1] = h[i * 4 + 1]; out[i * 3 + 2] = h[i * 4 + 2]; }
        buf.unmap(); buf.destroy();
        return out;
    }

    destroy() { this.m.destroy(); this.l.destroy(); this.out.destroy(); }
}

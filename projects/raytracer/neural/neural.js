// The "Fewer rays, more matrix math" section of the ray tracer page: a few
// samples plus a neural denoiser, and relighting with a light transport matrix.
import { Lab, loadWeights, equalQuality, toImageData, sunLighting } from './lab.js';
import { psnr } from './metrics.js';

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 1) => Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const SIZE = 512;
const DEVICE_NAME = { npu: 'Neural Engine', gpu: 'GPU', cpu: 'CPU' };
const RELIGHT_NAME = { npu: 'Neural Engine', gpu: 'GPU (WebNN)', wgsl: 'GPU (shader)' };
const weightsUrl = new URL('./weights/rt_hdr_alb_nrm.tza', import.meta.url);
const hasWebNN = !!navigator.ml;
let lab = null, weights = null, plainCurve = null, busy = false, stale = null;
let matrixReady = false, relighting = false, relightAgain = false, spinning = false, lastRelit = null, warmDevice = null;
const RELIGHT_IDS = ['npAz', 'npEl', 'npSpin', 'npCompare', 'npRBench', 'npPrune'];

function status(text) { $('npStatus').textContent = text; }
function rstatus(text) { $('npRStatus').textContent = text; }
function show(canvasId, image) { $(canvasId).getContext('2d').putImageData(toImageData(image, SIZE, SIZE), 0, 0); }
function blank(canvasId) { const c = $(canvasId); c.getContext('2d').clearRect(0, 0, c.width, c.height); }
function table(id, head, rows) {
    const cell = (c, tag) => {
        const isObj = c !== null && typeof c === 'object';
        return `<${tag}${isObj && c.win ? ' class="neural__win"' : ''}>${isObj ? c.text : c}</${tag}>`;
    };
    $(id).innerHTML = '<thead><tr>' + head.map((h) => cell(h, 'th')).join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => cell(c, 'td')).join('') + '</tr>').join('') + '</tbody>';
}

function setBusy(b) {
    busy = b;
    $('npStart').disabled = b;
    $('npRefSpp').disabled = b;
    $('npFrame').disabled = b || !lab;
    for (const id of ['npEqual', 'npThrough']) $(id).disabled = b || !lab || !weights;
    $('npPrecompute').disabled = b || !lab;
    for (const id of ['npCompare', 'npRBench', 'npPrune']) $(id).disabled = b || !matrixReady;
}
async function guarded(fn, report = status) {
    if (busy) return;
    setBusy(true);
    try {
        if (window.pauseRender) await window.pauseRender('Paused while the tests below run. Press Render to start it again.');
        await fn();
    } catch (e) { console.error(e); report('Failed: ' + e.message); }
    setBusy(false);
    if (stale) { const message = stale; stale = null; reset(message); }
}

// Forget everything measured for the previous scene.
function reset(message) {
    if (lab) { try { lab.dropRelighters(); lab.pt.device.destroy(); } catch (e) { console.warn(e); } }
    lab = null; plainCurve = null; matrixReady = false; spinning = false; lastRelit = null; warmDevice = null;
    for (const id of RELIGHT_IDS) $(id).disabled = true;
    for (const id of ['npFrameOut', 'npEqualOut', 'npThroughOut']) $(id).hidden = true;
    for (const id of ['npNoisy', 'npDenoised', 'npRef', 'npRelit', 'npTraced']) blank(id);
    $('npCapNoisy').textContent = 'Path traced';
    $('npCapDenoised').textContent = 'Path traced, then denoised';
    $('npCapRef').textContent = 'Reference';
    $('npCapRelit').textContent = 'Matrix × lighting';
    $('npCapTraced').textContent = 'Path traced with the same lighting';
    $('npSpin').textContent = 'Spin the sun';
    rstatus('');
    status(message);
    setBusy(false);
}

async function prepare() {
    const sceneId = $('scene').value, refSpp = Number($('npRefSpp').value);
    reset('Building the scene…');
    setBusy(true);
    lab = await Lab.create({ sceneId, width: SIZE, height: SIZE, weights });
    const t0 = performance.now();
    await lab.reference(refSpp, undefined, (got, image) => {
        show('npRef', image);
        $('npCapRef').textContent = `Reference: ${fmt(got, 0)} of ${fmt(refSpp, 0)} spp`;
    });
    show('npRef', lab.ref);
    $('npCapRef').textContent = `Reference: ${fmt(refSpp, 0)} spp, ${fmt((performance.now() - t0) / 1000)} s`;
    status('Ready.');
}

async function renderFrame() {
    const spp = Number($('npSpp').value), device = $('npDevice').value;
    const seed = (Math.random() * 0xffffffff) >>> 0;
    if (!weights) {
        const p = await lab.plain(spp, seed);
        const s = lab.score(p.image, lab.ref);
        show('npNoisy', p.image);
        $('npCapNoisy').textContent = `${spp} spp: ${fmt(s.psnr)} dB, SSIM ${fmt(s.ssim, 3)}, ${fmt(p.totalMs)} ms`;
        status('Ready.');
        return;
    }
    status(`Building the denoiser for the ${DEVICE_NAME[device]} (first use only)…`);
    await lab.neural(spp, seed ^ 1, device);
    const n = await lab.neural(spp, seed, device);
    const noisy = lab.score(n.noisy, lab.ref), clean = lab.score(n.image, lab.ref);
    show('npNoisy', n.noisy);
    show('npDenoised', n.image);
    $('npCapNoisy').textContent = `${spp} spp: ${fmt(noisy.psnr)} dB, SSIM ${fmt(noisy.ssim, 3)}`;
    $('npCapDenoised').textContent = `${spp} spp + denoiser on ${DEVICE_NAME[device]}: ${fmt(clean.psnr)} dB, SSIM ${fmt(clean.ssim, 3)}`;
    const f = await lab.neuralFast(spp, seed, device);
    table('npFrameTable', ['Step', 'Time'], [
        ['Trace, albedo and normal, encode, read back (GPU)', fmt(f.gpuMs) + ' ms'],
        [`Denoise on ${DEVICE_NAME[device]}, read back`, fmt(f.inferMs) + ' ms'],
        ['Total', fmt(f.totalMs) + ' ms']
    ]);
    $('npFrameOut').hidden = false;
    status('Ready.');
}

async function measurePlainCurve(maxSpp) {
    const list = [];
    for (let n = 1; n <= maxSpp; n *= 2) list.push(n);
    status(`Measuring plain path tracing from 1 to ${fmt(maxSpp, 0)} spp…`);
    plainCurve = await lab.plainCurve(list, 3);
}

async function equalTest() {
    const device = $('npDevice').value;
    await measurePlainCurve(Math.max(64, Math.min(4096, lab.refSpp / 4)));
    status(`Measuring the denoised frames on the ${DEVICE_NAME[device]}…`);
    const rows = await lab.neuralCurve([1, 2, 4, 8, 16], device, 5, true);
    table('npEqualTable', ['Denoised: spp', 'PSNR', 'Time', 'Plain needs', 'Plain time', 'Speedup'], rows.map((r) => {
        const e = equalQuality(plainCurve, r.psnr, 'psnr');
        const more = e.clipped === 'high' ? '> ' : '';
        return [r.spp, fmt(r.psnr) + ' dB', fmt(r.totalMs) + ' ms', more + fmt(e.spp, 0) + ' spp', more + fmt(e.ms) + ' ms',
            { text: more + fmt(e.ms / r.totalMs) + '×', win: e.ms > r.totalMs }];
    }));
    table('npCurveTable', ['Plain: spp', 'PSNR', 'SSIM', 'Trace time'], plainCurve.map((r) =>
        [fmt(r.spp, 0), fmt(r.psnr) + ' dB', fmt(r.ssim, 3), fmt(r.traceMs) + ' ms']));
    $('npEqualOut').hidden = false;
    status('Ready.');
}

async function throughputTest() {
    const spp = Number($('npSpp').value), device = $('npDevice').value;
    if (!plainCurve) await measurePlainCurve(Math.max(64, Math.min(1024, lab.refSpp / 4)));
    status('Measuring the quality of the denoised frame…');
    const quality = (await lab.neuralCurve([spp], device, 5, true))[0];
    const eq = equalQuality(plainCurve, quality.psnr, 'psnr');
    const eqSpp = Math.max(4, Math.round(eq.spp / 4) * 4);
    const name = (d) => d.map((x) => DEVICE_NAME[x]).join(' + ');
    const configs = [
        { label: `Plain, ${spp} spp (noisy)`, spp, devices: [] },
        { label: `Plain, ${eq.clipped === 'high' ? 'more than ' : ''}${eqSpp} spp (same PSNR as the denoised frame)`, spp: eqSpp, devices: [], base: true },
        ...[['npu'], ['gpu'], ['npu', 'gpu']].map((d) => ({ label: `${spp} spp + denoiser on ${name(d)}`, spp, devices: d }))
    ];
    const results = [];
    for (const c of configs) {
        status(`Measuring: ${c.label}…`);
        try {
            await lab.stream({ spp: c.spp, devices: c.devices, seconds: 0.5 });
            results.push({ ...c, fps: (await lab.stream({ spp: c.spp, devices: c.devices, seconds: 3 })).fps });
        } catch (e) { results.push({ ...c, error: e.message }); }
    }
    const base = results.find((r) => r.base);
    table('npThroughTable', ['Pipeline', 'Frames per second', 'Against plain at the same quality'], results.map((r) => {
        if (r.error) return [r.label, 'failed: ' + r.error, ''];
        const ratio = r.devices.length && base && base.fps ? { text: fmt(r.fps / base.fps) + '×', win: r.fps > base.fps } : '';
        return [r.label, fmt(r.fps), ratio];
    }));
    $('npThroughNote').textContent = `The denoised ${spp} spp frame scores ${fmt(quality.psnr)} dB against the reference.`;
    $('npThroughOut').hidden = false;
    status('Ready.');
}

// --- Relighting -----------------------------------------------------------------
const currentLighting = () => sunLighting(lab.pt.K, Number($('npAz').value), Number($('npEl').value));
const matrixSize = () => lab.form.K === lab.pt.K ? `all ${lab.pt.K} lighting entries` : `${lab.form.K} of ${lab.pt.K} lighting entries in use`;

async function relightNow() {
    if (!matrixReady) return;
    if (relighting) { relightAgain = true; return; }
    relighting = true;
    try {
        do {
            relightAgain = false;
            const device = $('npRDevice').value;
            if (device !== warmDevice) { await lab.relit(currentLighting(), device); await lab.relit(currentLighting(), device); warmDevice = device; }
            const r = await lab.relit(currentLighting(), device);
            lastRelit = r.image;
            show('npRelit', r.image);
            $('npCapRelit').textContent = `Matrix × lighting on ${RELIGHT_NAME[device]}: ${fmt(r.ms)} ms`;
        } while (relightAgain && matrixReady);
    } catch (e) { console.error(e); rstatus('Failed: ' + e.message); }
    relighting = false;
}

// Switch between the full matrix and the one without the unused entries.
async function togglePrune() {
    spinning = false;
    lab.setPrune($('npPrune').checked);
    warmDevice = null;
    rstatus('Rebuilding the product…');
    await relightNow();
    rstatus(`Now multiplying by ${matrixSize()}.`);
}

async function precompute() {
    const spp = Number($('npTSpp').value);
    matrixReady = false; warmDevice = null; spinning = false;
    lab.setPrune($('npPrune').checked);
    const t0 = performance.now();
    rstatus('Precomputing the matrix…');
    await lab.precomputeTransport(spp, (got) => rstatus(`Precomputing the matrix: ${fmt(got, 0)} of ${fmt(spp, 0)} spp…`));
    rstatus('Reading the matrix back and building the product (the first use of each device takes a few seconds)…');
    matrixReady = true;
    await relightNow();
    rstatus(`Matrix ready: ${matrixSize()}, ${fmt(spp, 0)} spp, ${fmt((performance.now() - t0) / 1000)} s. Drag the sliders.`);
    for (const id of RELIGHT_IDS) $(id).disabled = false;
}

async function comparePathTraced() {
    spinning = false;
    const spp = 1024;
    rstatus(`Path tracing this lighting at ${fmt(spp, 0)} spp…`);
    lab.pt.lit = true;
    lab.pt.setLighting(currentLighting());
    let p;
    try { p = await lab.plain(spp, (Math.random() * 0xffffffff) >>> 0, 8); } finally { lab.pt.lit = false; }
    show('npTraced', p.image);
    $('npCapTraced').textContent = `Path traced, ${fmt(spp, 0)} spp: ${fmt(p.traceMs)} ms. PSNR between the two images: ${fmt(psnr(p.image, lastRelit))} dB`;
    rstatus('Ready.');
}

// Relit frames per second in a tight loop, a new sun direction every frame.
async function relightBench() {
    spinning = false;
    const sweep = (i) => sunLighting(lab.pt.K, i * 0.05, Number($('npEl').value));
    const configs = hasWebNN ? [['npu'], ['gpu'], ['wgsl'], ['npu', 'wgsl']] : [['wgsl']];
    const parts = [];
    for (const devices of configs) {
        const label = devices.map((d) => RELIGHT_NAME[d]).join(' + ');
        rstatus(`Measuring ${label}…`);
        try {
            await lab.relightStream(devices, sweep, 0.5);
            parts.push(`${label}: ${fmt((await lab.relightStream(devices, sweep, 2)).fps, 0)} fps`);
        } catch (e) { console.error(e); parts.push(`${label}: failed`); }
    }
    rstatus(`Relit frames per second with ${matrixSize()}. ` + parts.join(' · '));
}

function spin() {
    spinning = !spinning;
    $('npSpin').textContent = spinning ? 'Stop' : 'Spin the sun';
    const step = async () => {
        if (!spinning || busy || !matrixReady) { spinning = false; $('npSpin').textContent = 'Spin the sun'; return; }
        $('npAz').value = (Number($('npAz').value) + 0.02) % 6.283;
        await relightNow();
        requestAnimationFrame(step);
    };
    if (spinning) step();
}

async function start() {
    if (!navigator.gpu) {
        $('npCaps').innerHTML = '<span class="neural__warn">This needs WebGPU, which this browser does not offer here (WebGPU also needs an https or localhost page).</span>';
        return;
    }
    const caps = [];
    if (hasWebNN) {
        try { weights = await loadWeights(weightsUrl); caps.push('<b>WebNN</b>: available.'); }
        catch (e) { caps.push('<span class="neural__warn"><b>WebNN</b>: available, but the denoiser weights did not load, so only plain path tracing and relighting run.</span>'); }
        caps.push('The "Neural Engine" choices reach Apple\'s Neural Engine only when Chrome was started with <code>--disable-gpu-sandbox</code>; otherwise they quietly run on the CPU.');
    } else {
        caps.push('<span class="neural__warn"><b>WebNN</b>: not available in this browser, so the denoiser cannot run here; plain path tracing and relighting on the GPU still do. In Chrome, WebNN is behind the "Enables WebNN API" flag.</span>');
    }
    if (!weights) {
        $('npDenoised').parentElement.hidden = true;
        $('npDevice').disabled = true;
        $('npDenoise').querySelector('.neural__views').classList.replace('neural__views--three', 'neural__views--two');
    }
    if (!hasWebNN) for (const o of [...$('npRDevice').options]) if (o.value !== 'wgsl') o.remove();
    $('npCaps').innerHTML = caps.join(' ');
    reset('Press "Set up" to trace the reference image for this scene.');
}

$('npStart').onclick = () => guarded(prepare);
$('npFrame').onclick = () => guarded(renderFrame);
$('npEqual').onclick = () => guarded(equalTest);
$('npThrough').onclick = () => guarded(throughputTest);
$('npPrecompute').onclick = () => guarded(precompute, rstatus);
$('npCompare').onclick = () => guarded(comparePathTraced, rstatus);
$('npRBench').onclick = () => guarded(relightBench, rstatus);
$('npPrune').onchange = () => guarded(togglePrune, rstatus);
$('npSpin').onclick = spin;
for (const id of ['npAz', 'npEl']) $(id).oninput = relightNow;
$('npRDevice').onchange = relightNow;
// A new scene or reference makes everything measured so far out of date.
function outdated(message) { if (busy) stale = message; else if (lab) reset(message); }
$('scene').addEventListener('change', () => outdated('The scene changed. Press "Set up" again.'));
$('npRefSpp').onchange = () => outdated('Press "Set up" to trace the new reference.');
start();

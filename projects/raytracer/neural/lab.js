// Experiment harness shared by the page and by headless runs.
import { PathTracer } from './pt.js';
import { Denoiser, parseTZA, autoexposure } from './oidn.js';
import { psnr, relMSE, ssim, toImageData } from './metrics.js';
import { Relighter, ShaderRelighter, prunedForm } from './transport.js';
export { orbitCamera, STOCK_CAMERA } from './pt.js';
export { stockLighting, sunLighting, randomLighting } from './pt.js';

export { toImageData };
const median = (v) => { const s = [...v].sort((a, b) => a - b); return s[s.length >> 1]; };

export async function loadWeights(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('weights not found at ' + url);
    return parseTZA(await res.arrayBuffer());
}

export class Lab {
    static async create(opts) {
        const lab = new Lab();
        lab.opts = opts;
        lab.pt = await PathTracer.create(opts);
        lab.denoisers = {};
        return lab;
    }

    async denoiser(deviceType) {
        if (!this.denoisers[deviceType]) {
            const { width, height } = this.pt;
            this.denoisers[deviceType] = await Denoiser.create({ weights: this.opts.weights, width, height, deviceType });
        }
        return this.denoisers[deviceType];
    }

    score(image, ref) {
        const { width, height } = this.pt;
        return { psnr: psnr(image, ref), relMSE: relMSE(image, ref), ssim: ssim(image, ref, width, height) };
    }

    // Plain path tracing: `spp` samples, timed until the pixels are back on the CPU.
    async plain(spp, seed, sppPerPass = 4) {
        const pt = this.pt;
        pt.reset(seed);
        await pt.done();
        const t0 = performance.now();
        pt.render(spp, Math.min(spp, sppPerPass));
        await pt.done();
        const t1 = performance.now();
        const image = await pt.readColor();
        const t2 = performance.now();
        return { image, traceMs: t1 - t0, readMs: t2 - t1, totalMs: t2 - t0 };
    }

    // Neural path: `spp` samples plus albedo/normal, then the denoiser on `deviceType`.
    async neural(spp, seed, deviceType, aovSpp = 4) {
        const pt = this.pt;
        const dn = await this.denoiser(deviceType);
        pt.reset(seed);
        await pt.done();
        const t0 = performance.now();
        pt.render(spp, Math.min(spp, 4));
        pt.renderAov(aovSpp);
        await pt.done();
        const t1 = performance.now();
        const [color, albedo, normal] = await Promise.all([pt.readColor(), pt.readAlbedo(), pt.readNormal()]);
        const t2 = performance.now();
        const r = await dn.denoise(color, albedo, normal);
        const t3 = performance.now();
        return { image: r.image, noisy: color, albedo, normal, traceMs: t1 - t0, readMs: t2 - t1,
            packMs: r.packMs, inferMs: r.inferMs, unpackMs: r.unpackMs, totalMs: t3 - t0 };
    }

    // Same as neural(), with the input encoded on the GPU and the exposure
    // fixed per scene (taken from the reference), so no per-pixel JS runs
    // between the path tracer and the network.
    async neuralFast(spp, seed, deviceType, aovSpp = 4) {
        const pt = this.pt;
        const dn = await this.denoiser(deviceType);
        pt.reset(seed);
        await pt.done();
        const t0 = performance.now();
        pt.render(spp, Math.min(spp, 4));
        pt.renderAov(aovSpp);
        const packed = await pt.readPacked(this.exposure);
        const t1 = performance.now();
        const y = await dn.inferPacked(packed.view, this.exposure);
        packed.release();
        const t2 = performance.now();
        return { y, image: dn.unpack(y), gpuMs: t1 - t0, inferMs: t2 - t1, totalMs: t2 - t0 };
    }

    // Precompute the light transport matrix with `spp` samples per pixel.
    async precomputeTransport(spp, onProgress) {
        const pt = this.pt;
        await pt.enableTransport();
        for (let got = 0; got < spp; got += 64) {
            pt.renderTransport(Math.min(64, spp - got), 4);
            await pt.done();
            if (onProgress && got % 1024 === 0) onProgress(got);
        }
        this.matrix = null;
        this.dropRelighters();
    }

    dropRelighters() {
        if (this.shaderRelighter) this.shaderRelighter.destroy();
        this.shaderRelighter = null;
        this.form = null;
        this.relighters = {};
    }

    // `prune` (the default) leaves out the lighting entries no pixel receives,
    // such as the sky under the floor: the same picture from a smaller matrix.
    setPrune(prune) {
        if (prune === this.prune) return;
        this.prune = prune;
        this.dropRelighters();
    }

    // The matrix every relighter multiplies, and how to map a lighting vector onto it.
    async transportForm() {
        if (!this.matrix) this.matrix = await this.pt.readTransport();
        if (!this.form) {
            const { width, height, K } = this.pt;
            this.form = this.prune === false ? { K, matrix: this.matrix, lighting: (l) => l } : prunedForm(this.matrix, K, width * height);
        }
        return this.form;
    }

    // `deviceType` is a WebNN device ('npu', 'gpu', 'cpu') or 'wgsl' for the
    // plain compute-shader version on the GPU.
    async relighter(deviceType) {
        const form = await this.transportForm(), { width, height } = this.pt;
        if (deviceType === 'wgsl') {
            if (!this.shaderRelighter) this.shaderRelighter = new ShaderRelighter(this.pt.device, { matrix: form.matrix, K: form.K, width, height });
            return this.shaderRelighter;
        }
        if (!this.relighters[deviceType]) {
            this.relighters[deviceType] = await Relighter.create({ matrix: form.matrix, K: form.K, width, height, deviceType });
        }
        return this.relighters[deviceType];
    }

    // One relit frame, timed until the pixels are back on the CPU.
    async relit(lighting, device) {
        const r = await this.relighter(device), l = this.form.lighting(lighting);
        if (device === 'wgsl') {
            await this.pt.done();
            const t0 = performance.now();
            r.submit(l);
            const image = await r.read();
            return { image, ms: performance.now() - t0 };
        }
        const t0 = performance.now();
        const y = await r.apply(l);
        const ms = performance.now() - t0;
        return { image: r.toImage(y), ms };
    }

    // Relit frames per second with a new lighting vector every frame. Several
    // devices run side by side, each on its own frames.
    async relightStream(devices, makeLighting, seconds = 3) {
        const workers = [];
        for (const d of devices) workers.push([d, await this.relighter(d)]);
        const form = this.form;
        let done = 0, frame = 0;
        const t0 = performance.now(), until = t0 + seconds * 1000;
        await Promise.all(workers.map(async ([d, r]) => {
            while (performance.now() < until) {
                const l = form.lighting(makeLighting(frame++));
                if (d === 'wgsl') { r.submit(l); await this.pt.done(); }
                else await r.apply(l);
                done++;
            }
        }));
        return { devices: devices.join('+'), fps: done / ((performance.now() - t0) / 1000) };
    }

    // Throughput: independent frames of `spp` samples each, as many per second
    // as the machine manages. The GPU traces and encodes frames ahead while
    // each denoiser in `devices` works on one frame at a time, so with 'npu'
    // the Neural Engine and the GPU run at the same moment. `devices: []`
    // measures plain path tracing with the same frame loop.
    async stream({ spp, devices = ['npu'], seconds = 3, ahead = 2 }) {
        const pt = this.pt;
        const dns = [];
        for (const d of devices) dns.push(await this.denoiser(d));
        let frame = 0;
        const produce = () => {
            pt.reset(90000 + (frame++));
            pt.render(spp, Math.min(spp, 4));
            if (!dns.length) return pt.done();
            pt.renderAov(4);
            return pt.readPacked(this.exposure);
        };
        const queue = [];
        const next = () => {
            while (queue.length < ahead + 1) queue.push(produce());
            return queue.shift();
        };
        let done = 0;
        const t0 = performance.now();
        const until = t0 + seconds * 1000;
        const worker = async (dn) => {
            while (performance.now() < until) {
                const packed = await next();
                if (dn) { await dn.inferPacked(packed.view, this.exposure); packed.release(); }
                done++;
            }
        };
        await Promise.all(dns.length ? dns.map(worker) : [worker(null)]);
        const elapsed = performance.now() - t0;
        for (const f of queue) { const p = await f; if (p && p.release) p.release(); }
        return { spp, devices: devices.join('+') || 'none', frames: done, fps: done / (elapsed / 1000) };
    }

    async reference(spp, seed = 0x51ed27, onProgress) {
        const pt = this.pt;
        pt.reset(seed);
        let lastShown = 0;
        for (let got = 0; got < spp; got += 64) {
            pt.render(Math.min(64, spp - got), 8);
            await pt.done();
            if (onProgress && got - lastShown >= 1024) { lastShown = got; onProgress(got, await pt.readColor()); }
        }
        this.ref = await pt.readColor();
        this.refSpp = spp;
        this.exposure = autoexposure(this.ref, pt.width, pt.height);
        return this.ref;
    }

    // Error and time of plain path tracing at each sample count.
    async plainCurve(sppList, repeats = 3) {
        const rows = [];
        for (const spp of sppList) {
            const runs = [];
            for (let r = 0; r < repeats; r++) {
                const out = await this.plain(spp, 1000 + r * 7919 + spp);
                runs.push({ ...this.score(out.image, this.ref), totalMs: out.totalMs, traceMs: out.traceMs });
            }
            rows.push({ spp, psnr: median(runs.map((x) => x.psnr)), ssim: median(runs.map((x) => x.ssim)),
                relMSE: median(runs.map((x) => x.relMSE)), totalMs: median(runs.map((x) => x.totalMs)),
                traceMs: median(runs.map((x) => x.traceMs)) });
        }
        return rows;
    }

    async neuralCurve(sppList, deviceType, repeats = 5, fast = false) {
        const rows = [];
        const run = (spp, seed) => fast ? this.neuralFast(spp, seed, deviceType) : this.neural(spp, seed, deviceType);
        await run(1, 1); // warm up the graph
        for (const spp of sppList) {
            const runs = [];
            for (let r = 0; r < repeats; r++) {
                const out = await run(spp, 2000 + r * 7919 + spp);
                const { image, noisy, albedo, normal, y, ...times } = out;
                runs.push({ ...this.score(image, this.ref), ...times });
            }
            const row = { spp, deviceType };
            for (const k of Object.keys(runs[0])) row[k] = median(runs.map((x) => x[k]));
            rows.push(row);
        }
        return rows;
    }
}

// Sample count at which plain path tracing reaches `target` on `metric`
// (log-linear interpolation along the measured curve), and its time.
export function equalQuality(curve, target, metric = 'psnr') {
    const better = (v) => metric === 'relMSE' ? v <= target : v >= target;
    for (let i = 0; i < curve.length; i++) {
        if (!better(curve[i][metric])) continue;
        if (i === 0) return { spp: curve[0].spp, ms: curve[0].totalMs, clipped: 'low' };
        const a = curve[i - 1], b = curve[i];
        const f = (target - a[metric]) / (b[metric] - a[metric]);
        const lerp = (x, y) => Math.exp(Math.log(x) + f * (Math.log(y) - Math.log(x)));
        return { spp: lerp(a.spp, b.spp), ms: lerp(a.totalMs, b.totalMs) };
    }
    const last = curve[curve.length - 1];
    return { spp: last.spp, ms: last.totalMs, clipped: 'high' };
}

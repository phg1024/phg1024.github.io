// Intel Open Image Denoise's U-Net (rt_hdr_alb_nrm), rebuilt as a WebNN graph
// so the browser can hand it to Core ML: on the GPU, or on the Neural Engine.
const PU = { A: 1.41283765e+03, B: 1.64593172e+00, C: 4.31384981e-01, D: -2.94139609e-03, E: 1.92653254e-01,
    F: 6.26026094e-03, G: 9.98620152e-01, Y0: 1.57945760e-06, Y1: 3.22087631e-02, X0: 2.23151711e-03, X1: 3.70974749e-01 };
const puForward = (y) => y <= PU.Y0 ? PU.A * y : (y <= PU.Y1 ? PU.B * Math.pow(y, PU.C) + PU.D : PU.E * Math.log(y + PU.F) + PU.G);
const puInverse = (x) => x <= PU.X0 ? x / PU.A : (x <= PU.X1 ? Math.pow((x - PU.D) / PU.B, 1 / PU.C) : Math.exp((x - PU.G) / PU.E) - PU.F);
const PU_NORM = 1 / puForward(65504);

export function parseTZA(buffer) {
    const dv = new DataView(buffer);
    if (dv.getUint16(0, true) !== 0x41d7) throw new Error('not a TZA file');
    let p = Number(dv.getBigUint64(4, true));
    const n = dv.getUint32(p, true); p += 4;
    const tensors = {};
    const td = new TextDecoder();
    for (let i = 0; i < n; i++) {
        const nameLen = dv.getUint16(p, true); p += 2;
        const name = td.decode(new Uint8Array(buffer, p, nameLen)); p += nameLen;
        const nd = dv.getUint8(p); p += 1;
        const dims = [];
        for (let d = 0; d < nd; d++) { dims.push(dv.getUint32(p, true)); p += 4; }
        p += nd; // layout string
        const type = String.fromCharCode(dv.getUint8(p)); p += 1;
        const offset = Number(dv.getBigUint64(p, true)); p += 8;
        const count = dims.reduce((a, b) => a * b, 1);
        if (type !== 'h') throw new Error('expected half-float weights');
        tensors[name] = { dims, data: new Float16Array(buffer.slice(offset, offset + count * 2)) };
    }
    return tensors;
}

export function autoexposure(color, width, height) {
    const bin = 16;
    const bh = Math.ceil(height / bin), bw = Math.ceil(width / bin);
    let sum = 0, n = 0;
    for (let i = 0; i < bh; i++) {
        const y0 = Math.floor(i * height / bh), y1 = Math.floor((i + 1) * height / bh);
        for (let j = 0; j < bw; j++) {
            const x0 = Math.floor(j * width / bw), x1 = Math.floor((j + 1) * width / bw);
            let l = 0;
            for (let y = y0; y < y1; y++) {
                for (let x = x0, k = (y * width + x0) * 3; x < x1; x++, k += 3) {
                    l += 0.212671 * color[k] + 0.715160 * color[k + 1] + 0.072169 * color[k + 2];
                }
            }
            l /= (y1 - y0) * (x1 - x0);
            if (l > 1e-8) { sum += Math.log2(l); n++; }
        }
    }
    return n ? 0.18 / Math.pow(2, sum / n) : 1;
}

// The U-Net itself, on an existing builder: `input` is [1, 9, H, W] float16
// (encoded colour, albedo, normal), the result is the encoded clean colour.
export function buildUNet(b, input, T) {
    const f16 = (t) => b.constant({ dataType: 'float16', shape: t.dims }, t.data);
    const conv = (x, name, relu = true) => {
        const y = b.conv2d(x, f16(T[name + '.weight']), { padding: [1, 1, 1, 1], bias: f16(T[name + '.bias']) });
        return relu ? b.relu(y) : y;
    };
    const pool = (x) => b.maxPool2d(x, { windowDimensions: [2, 2], strides: [2, 2] });
    const up = (x) => b.resample2d(x, { mode: 'nearest-neighbor', scales: [2, 2] });
    const cat = (a, c) => b.concat([a, c], 1);
    const p1 = pool(conv(conv(input, 'enc_conv0'), 'enc_conv1'));
    const p2 = pool(conv(p1, 'enc_conv2'));
    const p3 = pool(conv(p2, 'enc_conv3'));
    const p4 = pool(conv(p3, 'enc_conv4'));
    let y = conv(conv(p4, 'enc_conv5a'), 'enc_conv5b');
    y = conv(conv(cat(up(y), p3), 'dec_conv4a'), 'dec_conv4b');
    y = conv(conv(cat(up(y), p2), 'dec_conv3a'), 'dec_conv3b');
    y = conv(conv(cat(up(y), p1), 'dec_conv2a'), 'dec_conv2b');
    y = conv(conv(cat(up(y), input), 'dec_conv1a'), 'dec_conv1b');
    return conv(y, 'dec_conv0', false);
}

// The colour encoding, as graph operations: x is linear colour times exposure.
// (The two curved pieces of the transfer function cross where they meet, so
// the smaller of the two is the function; the tiny linear piece near zero is
// below half-float resolution and left out.)
export function buildPU(b, x) {
    const k = (v) => b.constant({ dataType: 'float16', shape: [1, 1, 1, 1] }, new Float16Array([v]));
    const xs = b.clamp(x, { minValue: 1e-4, maxValue: 60000 });
    const power = b.add(b.mul(b.pow(xs, k(PU.C)), k(PU.B)), k(PU.D));
    const log = b.add(b.mul(b.log(b.add(xs, k(PU.F))), k(PU.E)), k(PU.G));
    return b.mul(b.relu(b.min(power, log)), k(PU_NORM));
}

// Planar encoded [3, n] -> interleaved linear RGB.
export function decodePU(y, n, scale) {
    const out = new Float32Array(n * 3);
    const inv = 1 / scale;
    for (let i = 0, k = 0; i < n; i++, k += 3) {
        for (let c = 0; c < 3; c++) out[k + c] = puInverse(Math.max(0, y[c * n + i]) / PU_NORM) * inv;
    }
    return out;
}

export class Denoiser {
    static async create(opts) {
        const d = new Denoiser();
        await d.init(opts);
        return d;
    }

    async init({ weights, width, height, deviceType = 'npu' }) {
        if (!navigator.ml) throw new Error('WebNN is not available in this browser.');
        if (width % 16 || height % 16) throw new Error('size must be a multiple of 16');
        const T = weights;
        Object.assign(this, { width, height, deviceType });
        const ctx = this.ctx = await navigator.ml.createContext({ deviceType });
        const b = new MLGraphBuilder(ctx);
        // float32 in (what the GPU pass writes); the graph itself runs in float16.
        const input32 = b.input('x', { dataType: 'float32', shape: [1, 9, height, width] });
        const y = buildUNet(b, b.cast(input32, 'float16'), T);
        const t0 = performance.now();
        this.graph = await b.build({ y });
        this.buildMs = performance.now() - t0;
        this.xTensor = await ctx.createTensor({ dataType: 'float32', shape: [1, 9, height, width], writable: true });
        this.yTensor = await ctx.createTensor({ dataType: 'float16', shape: [1, 3, height, width], readable: true });
        this.xData = new Float32Array(9 * width * height);
    }

    // color: HDR linear RGB; albedo in [0,1]; normal in [-1,1]. All interleaved RGB Float32Array.
    pack(color, albedo, normal) {
        const { width, height, xData } = this;
        const n = width * height;
        const scale = this.scale = autoexposure(color, width, height);
        for (let i = 0, k = 0; i < n; i++, k += 3) {
            for (let c = 0; c < 3; c++) {
                xData[c * n + i] = puForward(Math.max(0, color[k + c]) * scale) * PU_NORM;
                xData[(3 + c) * n + i] = Math.min(1, Math.max(0, albedo[k + c]));
                xData[(6 + c) * n + i] = normal[k + c] * 0.5 + 0.5;
            }
        }
    }

    async infer(data = this.xData) {
        this.ctx.writeTensor(this.xTensor, data);
        this.ctx.dispatch(this.graph, { x: this.xTensor }, { y: this.yTensor });
        return new Float16Array(await this.ctx.readTensor(this.yTensor));
    }

    // Fast path: `packed` is the GPU-encoded input, `scale` the exposure it used.
    async inferPacked(packed, scale) {
        this.scale = scale;
        return this.infer(packed);
    }

    unpack(y) {
        const n = this.width * this.height;
        const out = new Float32Array(n * 3);
        const inv = 1 / this.scale;
        for (let i = 0, k = 0; i < n; i++, k += 3) {
            for (let c = 0; c < 3; c++) out[k + c] = puInverse(Math.max(0, y[c * n + i]) / PU_NORM) * inv;
        }
        return out;
    }

    // Returns the denoised image and where the time went, in ms.
    async denoise(color, albedo, normal) {
        const t0 = performance.now();
        this.pack(color, albedo, normal);
        const t1 = performance.now();
        const y = await this.infer();
        const t2 = performance.now();
        const image = this.unpack(y);
        const t3 = performance.now();
        return { image, packMs: t1 - t0, inferMs: t2 - t1, unpackMs: t3 - t2 };
    }
}

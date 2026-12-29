// Image error against a converged reference. Images are HDR linear RGB.
// "Display" values are what the path tracer page shows: clamp to [0,1].
const clamp01 = (v) => v < 0 ? 0 : (v > 1 ? 1 : v);

export function psnr(a, ref) {
    let se = 0;
    for (let i = 0; i < ref.length; i++) { const d = clamp01(a[i]) - clamp01(ref[i]); se += d * d; }
    const mse = se / ref.length;
    return mse > 0 ? 10 * Math.log10(1 / mse) : Infinity;
}

export function relMSE(a, ref) {
    let s = 0;
    for (let i = 0; i < ref.length; i++) { const d = a[i] - ref[i]; s += d * d / (ref[i] * ref[i] + 0.01); }
    return s / ref.length;
}

// Mean SSIM over 8x8 windows (stride 4) of display luminance.
export function ssim(a, ref, width, height) {
    const lum = (img) => {
        const l = new Float32Array(width * height);
        for (let i = 0, k = 0; i < l.length; i++, k += 3) {
            l[i] = 0.2126 * clamp01(img[k]) + 0.7152 * clamp01(img[k + 1]) + 0.0722 * clamp01(img[k + 2]);
        }
        return l;
    };
    const x = lum(a), y = lum(ref);
    const C1 = 0.01 * 0.01, C2 = 0.03 * 0.03;
    let total = 0, count = 0;
    for (let wy = 0; wy + 8 <= height; wy += 4) {
        for (let wx = 0; wx + 8 <= width; wx += 4) {
            let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
            for (let j = 0; j < 8; j++) {
                let i = (wy + j) * width + wx;
                for (let k = 0; k < 8; k++, i++) {
                    const u = x[i], v = y[i];
                    sx += u; sy += v; sxx += u * u; syy += v * v; sxy += u * v;
                }
            }
            const mx = sx / 64, my = sy / 64;
            const vx = sxx / 64 - mx * mx, vy = syy / 64 - my * my, cov = sxy / 64 - mx * my;
            total += ((2 * mx * my + C1) * (2 * cov + C2)) / ((mx * mx + my * my + C1) * (vx + vy + C2));
            count++;
        }
    }
    return total / count;
}

export function toImageData(img, width, height) {
    const out = new ImageData(width, height);
    for (let i = 0, k = 0, o = 0; i < width * height; i++, k += 3, o += 4) {
        out.data[o] = clamp01(img[k]) * 255 + 0.5;
        out.data[o + 1] = clamp01(img[k + 1]) * 255 + 0.5;
        out.data[o + 2] = clamp01(img[k + 2]) * 255 + 0.5;
        out.data[o + 3] = 255;
    }
    return out;
}

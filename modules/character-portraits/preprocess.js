/**
 * Client-side Canvas portrait preprocessor:
 * 1. Tight-crops transparent borders (keeps opaque images untouched)
 * 2. Fills a flat neutral light-gray background (#D8DCE3 by default) so transparent areas never turn black
 * 3. Optionally composes a 2-in-1 full-body + zoomed face/eye inset reference sheet
 * 4. Encodes as high-quality WebP (falls back to JPEG if WebP encoder is unavailable)
 */

import { computeBoardLayout, computeTightCropBox } from './core.js';

export function loadImageElement(src, label = '') {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(
            label
                ? `无法解码「${label}」，当前浏览器可能不支持该图片格式（如 HEIC/PSD）或文件已损坏，建议先转存为 PNG/JPG/WebP。`
                : '无法解码所选图片，请确认文件未损坏且为浏览器支持的格式（PNG/JPG/WebP/AVIF/GIF/BMP）。',
        ));
        img.src = src;
    });
}

export async function readFileAsDataUrl(file) {
    return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取图片文件失败。'));
        reader.readAsDataURL(file);
    });
}

/**
 * Decode ANY browser-supported image Blob/File via object URL (lower memory than Data URI for huge PNGs)
 * with `createImageBitmap` fallback, returning `{ source, width, height, dispose }`.
 */
export async function decodeImageBlob(blob, label = '') {
    if (!blob) throw new Error('图片对象为空。');
    const info = label ? `${label}（${blob.type || '未知格式'}，${(blob.size / 1024).toFixed(1)} KB）` : (blob.type || '未知格式');
    if (typeof URL?.createObjectURL === 'function') {
        const objUrl = URL.createObjectURL(blob);
        try {
            const img = await loadImageElement(objUrl, info);
            return {
                source: img,
                width: img.naturalWidth || img.width,
                height: img.naturalHeight || img.height,
                dispose: () => URL.revokeObjectURL(objUrl),
            };
        } catch (err) {
            URL.revokeObjectURL(objUrl);
            if (typeof createImageBitmap !== 'function') throw err;
        }
    }
    if (typeof createImageBitmap === 'function') {
        try {
            const bmp = await createImageBitmap(blob);
            return {
                source: bmp,
                width: bmp.width,
                height: bmp.height,
                dispose: () => bmp.close?.(),
            };
        } catch {
            throw new Error(`无法解码「${info}」，当前浏览器不支持直接解码该格式或文件已损坏，请转存为 PNG/JPG/WebP。`);
        }
    }
    const url = await readFileAsDataUrl(blob);
    const img = await loadImageElement(url, info);
    return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        dispose: () => {},
    };
}

export async function preprocessPortraitBlob(blob, { fileName = '', ...opts } = {}) {
    const decoded = await decodeImageBlob(blob, fileName || blob?.name || '');
    try {
        return await preprocessPortraitImage(decoded.source, opts);
    } finally {
        decoded.dispose();
    }
}

export async function preprocessPortraitImage(img, {
    bgColor = '#D8DCE3',
    maxLongSide = 1200,
    quality = 0.9,
    trimAlpha = true,
    insetNormRect = null, // { x, y, w, h } normalized 0..1 relative to original image
} = {}) {
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;
    if (!origW || !origH) throw new Error('图片尺寸无效。');

    // Measure tight crop on full original pixels (downscaled only if huge > 2400px to keep mobile RAM safe)
    const sampleScale = Math.min(1, 2048 / Math.max(origW, origH));
    const sw0 = Math.max(1, Math.round(origW * sampleScale));
    const sh0 = Math.max(1, Math.round(origH * sampleScale));

    let crop = { sx: 0, sy: 0, sw: origW, sh: origH, trimmed: false };
    if (trimAlpha) {
        const probe = document.createElement('canvas');
        probe.width = sw0;
        probe.height = sh0;
        const pctx = probe.getContext('2d', { willReadFrequently: true });
        if (pctx) {
            pctx.drawImage(img, 0, 0, sw0, sh0);
            const pixels = pctx.getImageData(0, 0, sw0, sh0).data;
            const c = computeTightCropBox(pixels, sw0, sh0);
            crop = {
                sx: Math.round(c.sx / sampleScale),
                sy: Math.round(c.sy / sampleScale),
                sw: Math.min(origW, Math.round(c.sw / sampleScale)),
                sh: Math.min(origH, Math.round(c.sh / sampleScale)),
                trimmed: c.trimmed,
            };
        }
    }

    let insetBox = null;
    if (insetNormRect && insetNormRect.w > 0.02 && insetNormRect.h > 0.02) {
        const ix = Math.max(0, Math.min(origW - 1, Math.round(insetNormRect.x * origW)));
        const iy = Math.max(0, Math.min(origH - 1, Math.round(insetNormRect.y * origH)));
        const iw = Math.max(1, Math.min(origW - ix, Math.round(insetNormRect.w * origW)));
        const ih = Math.max(1, Math.min(origH - iy, Math.round(insetNormRect.h * origH)));
        insetBox = { sx: ix, sy: iy, sw: iw, sh: ih };
    }

    const layout = computeBoardLayout(crop.sw, crop.sh, insetBox, { maxLongSide });
    const canvas = document.createElement('canvas');
    canvas.width = layout.canvasW;
    canvas.height = layout.canvasH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建浏览器画布（Canvas）上下文。');

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = bgColor || '#D8DCE3';
    ctx.fillRect(0, 0, layout.canvasW, layout.canvasH);

    // Draw tight-cropped full body on the left (or full canvas)
    ctx.drawImage(
        img,
        crop.sx, crop.sy, crop.sw, crop.sh,
        layout.bodyRect.dx, layout.bodyRect.dy, layout.bodyRect.dw, layout.bodyRect.dh,
    );

    // Draw crisp zoomed face/eye inset on the right when selected
    if (layout.insetRect && insetBox) {
        ctx.save();
        ctx.strokeStyle = 'rgba(40, 48, 60, 0.28)';
        ctx.lineWidth = 2;
        ctx.strokeRect(
            layout.insetRect.dx - 1,
            layout.insetRect.dy - 1,
            layout.insetRect.dw + 2,
            layout.insetRect.dh + 2,
        );
        ctx.drawImage(
            img,
            insetBox.sx, insetBox.sy, insetBox.sw, insetBox.sh,
            layout.insetRect.dx, layout.insetRect.dy, layout.insetRect.dw, layout.insetRect.dh,
        );
        ctx.restore();
    }

    let mimeType = 'image/webp';
    let dataUrl = canvas.toDataURL(mimeType, quality);
    if (!dataUrl || !dataUrl.startsWith('data:image/webp;base64,')) {
        mimeType = 'image/jpeg';
        dataUrl = canvas.toDataURL(mimeType, quality);
    }
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        throw new Error('图片画布编码失败（可能原图分辨率过大），请尝试缩小后重试。');
    }
    const base64 = dataUrl.split(',')[1] || '';
    const bytes = Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : (base64.endsWith('=') ? 1 : 0));

    return {
        mimeType,
        base64,
        dataUrl,
        width: layout.canvasW,
        height: layout.canvasH,
        bytes: Math.max(0, bytes),
        originalW: origW,
        originalH: origH,
        trimmed: crop.trimmed,
        hasFaceInset: layout.hasFaceInset,
    };
}

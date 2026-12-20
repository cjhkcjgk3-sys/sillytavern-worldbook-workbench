/**
 * Minimal pure-JS ZIP archive reader with zero external dependencies.
 * Reads Central Directory entries (handles data descriptors, UTF-8 & GB18030 Chinese names),
 * supports STORE (0) and DEFLATE (8) via built-in `DecompressionStream('deflate-raw')`.
 * Works identically in modern Chromium / Android WebView and Node 18+.
 */

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LH_SIG = 0x04034b50;
const MAX_SINGLE_ENTRY_BYTES = 32 * 1024 * 1024; // 32 MiB anti-zip-bomb limit
const MAX_ENTRIES = 500;

export const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|jpe|jfif|webp|avif|gif|bmp|svg|ico)$/i;

const EXT_MIME_MAP = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    jpe: 'image/jpeg',
    jfif: 'image/jpeg',
    webp: 'image/webp',
    avif: 'image/avif',
    gif: 'image/gif',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    ico: 'image/x-icon',
});

export function isSupportedImageFilename(name) {
    return SUPPORTED_IMAGE_EXT_RE.test(String(name ?? '').trim());
}

export function inferImageMimeFromFilename(name) {
    const m = String(name ?? '').trim().match(/\.([^.]+)$/);
    const ext = m ? m[1].toLowerCase() : '';
    return EXT_MIME_MAP[ext] || 'application/octet-stream';
}

export function isIgnoredArchivePath(rawPath) {
    const p = String(rawPath ?? '').replace(/\\/g, '/');
    if (!p || p.endsWith('/')) return true;
    const parts = p.split('/').filter(Boolean);
    if (!parts.length) return true;
    if (parts.some(seg => seg === '__MACOSX' || seg.startsWith('._'))) return true;
    const base = parts[parts.length - 1].toLowerCase();
    return base === 'desktop.ini' || base === 'thumbs.db' || base === '.ds_store';
}

function decodeZipFilename(bytes, isUtf8Flag) {
    if (isUtf8Flag) {
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    // Check if strict UTF-8 works cleanly; Windows Explorer ZIPs often use GBK/GB18030 without bit 11.
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        for (const enc of ['gb18030', 'gbk', 'shift-jis']) {
            try {
                return new TextDecoder(enc, { fatal: false }).decode(bytes);
            } catch {
                // try next encoding
            }
        }
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
}

async function inflateRaw(compressedBytes, maxBytes = MAX_SINGLE_ENTRY_BYTES) {
    if (typeof DecompressionStream !== 'function') {
        throw new Error('当前运行环境不支持 DecompressionStream，无法解压 DEFLATE 条目。');
    }
    // Always pipe through a Blob readable stream BEFORE reading so large entries (>64 KB)
    // never deadlock on writable backpressure (calling writer.write before reading stalls forever!).
    const stream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`解压后体积超过单张上限（${Math.round(maxBytes / 1048576)} MB）`);
        }
        chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

/**
 * Parse a ZIP archive buffer and return image entries with lazy `readBlob()` readers
 * plus a list of skipped entries and reasons.
 */
export function parseZipEntries(arrayBuffer, {
    maxEntries = MAX_ENTRIES,
    maxSingleEntryBytes = MAX_SINGLE_ENTRY_BYTES,
} = {}) {
    const bytes = arrayBuffer instanceof Uint8Array
        ? arrayBuffer
        : new Uint8Array(arrayBuffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (bytes.byteLength < 22) {
        throw new Error('文件过小，不是有效的 ZIP 压缩包。');
    }

    // Locate End of Central Directory (search backwards up to 65557 bytes)
    const minPos = Math.max(0, bytes.byteLength - 65557);
    let eocdOffset = -1;
    for (let i = bytes.byteLength - 22; i >= minPos; i--) {
        if (view.getUint32(i, true) === EOCD_SIG) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) {
        throw new Error('未找到 ZIP 目录尾标识（可能是 RAR/7Z 改名或压缩包已损坏，请使用标准 ZIP 格式）。');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
        throw new Error('暂不支持 ZIP64 超大压缩包，请分批打包（每包 < 4GB）。');
    }
    if (cdOffset + cdSize > bytes.byteLength) {
        throw new Error('ZIP 目录索引越界，压缩包可能未下载完整或已损坏。');
    }

    const entries = [];
    const skipped = [];
    let pos = cdOffset;
    for (let i = 0; i < totalEntries && pos < cdOffset + cdSize; i++) {
        if (pos + 46 > bytes.byteLength || view.getUint32(pos, true) !== CD_SIG) {
            throw new Error('ZIP 中央目录记录损坏。');
        }
        const flags = view.getUint16(pos + 8, true);
        const method = view.getUint16(pos + 10, true);
        const compSize = view.getUint32(pos + 20, true);
        const uncompSize = view.getUint32(pos + 24, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const localHeaderOffset = view.getUint32(pos + 42, true);

        const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
        const rawPath = decodeZipFilename(nameBytes, Boolean(flags & 0x0800)).replace(/\\/g, '/');
        pos += 46 + nameLen + extraLen + commentLen;

        if (isIgnoredArchivePath(rawPath)) continue;
        if (!isSupportedImageFilename(rawPath)) {
            skipped.push({ path: rawPath, reason: '非支持图片格式' });
            continue;
        }
        if (flags & 0x01) {
            skipped.push({ path: rawPath, reason: '已加密条目不支持' });
            continue;
        }
        if (method !== 0 && method !== 8) {
            skipped.push({ path: rawPath, reason: `不支持的压缩算法 (${method})` });
            continue;
        }
        if (uncompSize > maxSingleEntryBytes) {
            skipped.push({ path: rawPath, reason: `单张体积超过 ${Math.round(maxSingleEntryBytes / 1048576)} MB` });
            continue;
        }
        if (entries.length >= maxEntries) {
            skipped.push({ path: rawPath, reason: `超过单批上限（${maxEntries} 张）` });
            continue;
        }

        entries.push({
            path: rawPath,
            mimeType: inferImageMimeFromFilename(rawPath),
            method,
            compSize,
            uncompSize,
            localHeaderOffset,
            async readBytes() {
                const lh = localHeaderOffset;
                if (lh + 30 > bytes.byteLength || view.getUint32(lh, true) !== LH_SIG) {
                    throw new Error(`局部文件头损坏：${rawPath}`);
                }
                const lhNameLen = view.getUint16(lh + 26, true);
                const lhExtraLen = view.getUint16(lh + 28, true);
                const dataStart = lh + 30 + lhNameLen + lhExtraLen;
                const dataEnd = dataStart + compSize;
                if (dataEnd > bytes.byteLength) {
                    throw new Error(`压缩数据截断：${rawPath}`);
                }
                const slice = bytes.subarray(dataStart, dataEnd);
                if (method === 0) return slice;
                return await inflateRaw(slice, maxSingleEntryBytes);
            },
            async readBlob() {
                const raw = await this.readBytes();
                return new Blob([raw], { type: this.mimeType });
            },
        });
    }

    return { entries, skipped, totalScanned: totalEntries };
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const info = {
    id: 'wbw-shard-store',
    name: 'Workbench Shard Store',
    description: 'Per-entry worldbook shard storage, rolling timestamped snapshots, rollback, and server-side body search',
};

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_SNAPSHOTS_PER_ENTRY = 20;
export const DEFAULT_MAX_SNAPSHOTS_PER_BOOK = 600;
export const DEFAULT_MAX_SNAPSHOT_AGE_DAYS = 30;
export const DEFAULT_MAX_BATCH_GET = 64;
export const DEFAULT_MAX_BATCH_PUT = 100;
export const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024; // 1 MiB per single entry
export const DEFAULT_MAX_SEARCH_LIMIT = 500;

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;
const SAFE_SNAP_RE = /^\d{10,16}_\d{1,6}$/;
const bootId = crypto.randomUUID();

function sanitizeSegment(raw) {
    const str = String(raw ?? '').trim();
    if (!SAFE_ID_RE.test(str) || str === '.' || str === '..' || str.includes('..')) {
        throw Object.assign(new Error(`非法标识：${str.slice(0, 40)}`), { status: 400 });
    }
    return str;
}

function sanitizeSnapshotId(raw) {
    const str = String(raw ?? '').trim();
    if (!SAFE_SNAP_RE.test(str)) {
        throw Object.assign(new Error('非法快照编号'), { status: 400 });
    }
    return str;
}

function ensureInside(baseDir, targetPath) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
        throw Object.assign(new Error('路径越界已拦截'), { status: 403 });
    }
    return resolvedTarget;
}

function sha256(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeFileAtomic(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
        fs.writeFileSync(tmp, content, 'utf8');
        fs.renameSync(tmp, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
            // ignore cleanup failure
        }
        throw err;
    }
}

function makePreview(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 90);
}

function formatIsoLocal(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function createShardStoreController({
    resolveUserRoot,
    maxSnapshotsPerEntry = DEFAULT_MAX_SNAPSHOTS_PER_ENTRY,
    maxSnapshotsPerBook = DEFAULT_MAX_SNAPSHOTS_PER_BOOK,
    maxSnapshotAgeDays = DEFAULT_MAX_SNAPSHOT_AGE_DAYS,
    maxBatchGet = DEFAULT_MAX_BATCH_GET,
    maxBatchPut = DEFAULT_MAX_BATCH_PUT,
    maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES,
    now = () => Date.now(),
} = {}) {
    if (typeof resolveUserRoot !== 'function') {
        throw new Error('resolveUserRoot is required');
    }

    /** @type {Map<string, { loadedAt: number, texts: Map<string, string> }>} */
    const bodyCache = new Map();
    let seqCounter = 0;

    function ownerKeyOf(req) {
        return req?.user?.profile?.handle || 'single-user';
    }

    function storeRootFor(req) {
        const userRoot = resolveUserRoot(req);
        if (!userRoot || typeof userRoot !== 'string') {
            throw Object.assign(new Error('无法解析用户数据目录'), { status: 500 });
        }
        return path.join(path.resolve(userRoot), 'wbw-shards');
    }

    function bookPaths(req, rawBookId) {
        const bookId = sanitizeSegment(rawBookId);
        const storeRoot = storeRootFor(req);
        const bookDir = ensureInside(storeRoot, path.join(storeRoot, bookId));
        return {
            bookId,
            storeRoot,
            bookDir,
            metaPath: ensureInside(bookDir, path.join(bookDir, 'meta.json')),
            entriesDir: ensureInside(bookDir, path.join(bookDir, 'entries')),
            snapshotsDir: ensureInside(bookDir, path.join(bookDir, '_snapshots')),
        };
    }

    function entryFilePath(bp, rawUid) {
        const uid = sanitizeSegment(rawUid);
        return { uid, filePath: ensureInside(bp.entriesDir, path.join(bp.entriesDir, `${uid}.txt`)) };
    }

    function cacheKeyOf(req, bookId) {
        return `${ownerKeyOf(req)}::${bookId}`;
    }

    function readMeta(bp) {
        if (!fs.existsSync(bp.metaPath)) {
            return {
                bookId: bp.bookId,
                worldName: bp.bookId,
                updatedAt: 0,
                entryCount: 0,
                entryComments: {},
            };
        }
        try {
            const parsed = JSON.parse(fs.readFileSync(bp.metaPath, 'utf8'));
            return {
                bookId: bp.bookId,
                worldName: typeof parsed.worldName === 'string' && parsed.worldName ? parsed.worldName : bp.bookId,
                updatedAt: Number(parsed.updatedAt) || 0,
                entryCount: Number(parsed.entryCount) || 0,
                entryComments: parsed.entryComments && typeof parsed.entryComments === 'object' ? parsed.entryComments : {},
            };
        } catch {
            return {
                bookId: bp.bookId,
                worldName: bp.bookId,
                updatedAt: 0,
                entryCount: 0,
                entryComments: {},
            };
        }
    }

    function writeMeta(bp, meta) {
        writeFileAtomic(bp.metaPath, JSON.stringify(meta, null, 2));
    }

    function countEntriesOnDisk(bp) {
        if (!fs.existsSync(bp.entriesDir)) return 0;
        return fs.readdirSync(bp.entriesDir).filter((name) => name.endsWith('.txt')).length;
    }

    function listAllSnapshotFiles(bp) {
        if (!fs.existsSync(bp.snapshotsDir)) return [];
        const items = [];
        for (const uidDirEntry of fs.readdirSync(bp.snapshotsDir, { withFileTypes: true })) {
            if (!uidDirEntry.isDirectory()) continue;
            const uid = uidDirEntry.name;
            if (!SAFE_ID_RE.test(uid)) continue;
            const uidDir = ensureInside(bp.snapshotsDir, path.join(bp.snapshotsDir, uid));
            for (const f of fs.readdirSync(uidDir, { withFileTypes: true })) {
                if (!f.isFile() || !f.name.endsWith('.json')) continue;
                const snapId = f.name.slice(0, -5);
                if (!SAFE_SNAP_RE.test(snapId)) continue;
                const tsPart = Number(snapId.split('_')[0]) || 0;
                items.push({
                    uid,
                    id: snapId,
                    ts: tsPart,
                    filePath: ensureInside(uidDir, path.join(uidDir, f.name)),
                    uidDir,
                });
            }
        }
        items.sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id));
        return items;
    }

    function readSnapshotHeader(filePath, uid, fallbackId, fallbackTs, comments) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            return {
                id: parsed.id || fallbackId,
                uid: parsed.uid || uid,
                comment: comments?.[parsed.uid || uid] || '',
                ts: Number(parsed.ts) || fallbackTs,
                iso: parsed.iso || formatIsoLocal(Number(parsed.ts) || fallbackTs),
                reason: parsed.reason || 'before_edit',
                chars: Number(parsed.chars) || String(parsed.content ?? '').length,
                bytes: Number(parsed.bytes) || Buffer.byteLength(String(parsed.content ?? ''), 'utf8'),
                hash: parsed.hash || '',
                preview: parsed.preview || makePreview(parsed.content ?? ''),
            };
        } catch {
            return null;
        }
    }

    function writeSnapshot(bp, uid, content, reason) {
        const ts = now();
        seqCounter = (seqCounter + 1) % 100000;
        const id = `${ts}_${String(seqCounter).padStart(5, '0')}`;
        const uidDir = ensureInside(bp.snapshotsDir, path.join(bp.snapshotsDir, uid));
        const filePath = ensureInside(uidDir, path.join(uidDir, `${id}.json`));
        const bytes = Buffer.byteLength(content, 'utf8');
        const snap = {
            id,
            uid,
            ts,
            iso: formatIsoLocal(ts),
            reason,
            chars: content.length,
            bytes,
            hash: sha256(content),
            preview: makePreview(content),
            content,
        };
        writeFileAtomic(filePath, JSON.stringify(snap));
        return {
            id: snap.id,
            uid: snap.uid,
            ts: snap.ts,
            iso: snap.iso,
            reason: snap.reason,
            chars: snap.chars,
            bytes: snap.bytes,
            hash: snap.hash,
            preview: snap.preview,
        };
    }

    function pruneSnapshots(bp, targetUid = null) {
        const all = listAllSnapshotFiles(bp);
        if (!all.length) return 0;
        const cutoff = maxSnapshotAgeDays > 0 ? now() - maxSnapshotAgeDays * 86400 * 1000 : 0;
        const toDelete = new Set();

        // 1) Age TTL prune
        if (cutoff > 0) {
            for (const item of all) {
                if (item.ts < cutoff) toDelete.add(item.filePath);
            }
        }

        // 2) Per-entry rolling cap
        const perEntryCount = new Map();
        for (const item of all) {
            if (toDelete.has(item.filePath)) continue;
            if (targetUid && item.uid !== targetUid) continue;
            const c = (perEntryCount.get(item.uid) || 0) + 1;
            perEntryCount.set(item.uid, c);
            if (c > maxSnapshotsPerEntry) {
                toDelete.add(item.filePath);
            }
        }

        // 3) Book-wide rolling cap
        let kept = 0;
        for (const item of all) {
            if (toDelete.has(item.filePath)) continue;
            kept += 1;
            if (kept > maxSnapshotsPerBook) {
                toDelete.add(item.filePath);
            }
        }

        let pruned = 0;
        const touchedDirs = new Set();
        for (const filePath of toDelete) {
            try {
                if (fs.existsSync(filePath)) {
                    fs.unlinkSync(filePath);
                    pruned += 1;
                    touchedDirs.add(path.dirname(filePath));
                }
            } catch {
                // ignore individual deletion errors
            }
        }
        for (const dir of touchedDirs) {
            try {
                if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
                    fs.rmdirSync(dir);
                }
            } catch {
                // ignore
            }
        }
        return pruned;
    }

    function ensureBodyCache(req, bp) {
        const key = cacheKeyOf(req, bp.bookId);
        let cached = bodyCache.get(key);
        if (cached) return cached;
        const texts = new Map();
        if (fs.existsSync(bp.entriesDir)) {
            for (const name of fs.readdirSync(bp.entriesDir)) {
                if (!name.endsWith('.txt')) continue;
                const uid = name.slice(0, -4);
                if (!SAFE_ID_RE.test(uid)) continue;
                const full = ensureInside(bp.entriesDir, path.join(bp.entriesDir, name));
                texts.set(uid, fs.readFileSync(full, 'utf8').toLowerCase());
            }
        }
        cached = { loadedAt: now(), texts };
        bodyCache.set(key, cached);
        return cached;
    }

    function updateBodyCacheEntry(req, bookId, uid, content) {
        const cached = bodyCache.get(cacheKeyOf(req, bookId));
        if (cached) cached.texts.set(uid, String(content ?? '').toLowerCase());
    }

    function validateContent(content) {
        if (typeof content !== 'string') {
            throw Object.assign(new Error('正文必须是字符串'), { status: 400 });
        }
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > maxEntryBytes) {
            throw Object.assign(new Error(`单条正文超出大小上限（${bytes} > ${maxEntryBytes} 字节）`), { status: 413 });
        }
        return bytes;
    }

    function handle(fn) {
        return (req, res) => {
            try {
                const payload = fn(req, res);
                if (payload !== undefined && !res.headersSent) {
                    res.json(payload);
                }
            } catch (err) {
                if (!res.headersSent) {
                    const status = Number(err?.status) || 500;
                    res.status(status).json({ ok: false, error: err?.message || '服务端分片库内部错误' });
                }
            }
        };
    }

    return {
        limits: {
            perEntry: maxSnapshotsPerEntry,
            perBook: maxSnapshotsPerBook,
            maxAgeDays: maxSnapshotAgeDays,
            maxBatchGet,
            maxBatchPut,
            maxEntryBytes,
        },
        clearCache() {
            bodyCache.clear();
        },
        health() {
            return {
                ok: true,
                protocol: PROTOCOL_VERSION,
                bootId,
                limits: {
                    perEntry: maxSnapshotsPerEntry,
                    perBook: maxSnapshotsPerBook,
                    maxAgeDays: maxSnapshotAgeDays,
                },
            };
        },
        listBooks(req) {
            const root = storeRootFor(req);
            if (!fs.existsSync(root)) return { ok: true, books: [] };
            const books = [];
            for (const d of fs.readdirSync(root, { withFileTypes: true })) {
                if (!d.isDirectory() || !SAFE_ID_RE.test(d.name)) continue;
                const bp = bookPaths(req, d.name);
                const meta = readMeta(bp);
                const entryCount = countEntriesOnDisk(bp);
                const snapshotCount = listAllSnapshotFiles(bp).length;
                books.push({
                    bookId: bp.bookId,
                    worldName: meta.worldName,
                    entryCount,
                    snapshotCount,
                    updatedAt: meta.updatedAt,
                });
            }
            books.sort((a, b) => b.updatedAt - a.updatedAt || a.bookId.localeCompare(b.bookId));
            return { ok: true, books };
        },
        batchPut(req, rawBookId, body) {
            const bp = bookPaths(req, rawBookId);
            const rawEntries = body?.entries;
            if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
                throw Object.assign(new Error('entries 必须是对象映射'), { status: 400 });
            }
            const pairs = Object.entries(rawEntries);
            if (pairs.length > maxBatchPut) {
                throw Object.assign(new Error(`单批导入条数超过上限（${pairs.length} > ${maxBatchPut}）`), { status: 400 });
            }
            const meta = readMeta(bp);
            if (typeof body?.worldName === 'string' && body.worldName.trim()) {
                meta.worldName = body.worldName.trim();
            }
            const comments = body?.comments && typeof body.comments === 'object' ? body.comments : {};
            const writeSnapshots = Boolean(body?.snapshotExisting);
            let written = 0;
            let unchanged = 0;
            let snapshotsCreated = 0;
            for (const [rawUid, rawContent] of pairs) {
                const { uid, filePath } = entryFilePath(bp, rawUid);
                const content = typeof rawContent === 'string' ? rawContent : String(rawContent ?? '');
                validateContent(content);
                if (typeof comments[uid] === 'string') meta.entryComments[uid] = comments[uid].slice(0, 120);
                const exists = fs.existsSync(filePath);
                const oldContent = exists ? fs.readFileSync(filePath, 'utf8') : null;
                if (oldContent === content) {
                    unchanged += 1;
                    continue;
                }
                if (writeSnapshots && oldContent !== null) {
                    writeSnapshot(bp, uid, oldContent, 'before_import');
                    snapshotsCreated += 1;
                }
                writeFileAtomic(filePath, content);
                const verify = fs.readFileSync(filePath, 'utf8');
                if (sha256(verify) !== sha256(content)) {
                    throw Object.assign(new Error(`条目 ${uid} 写入回读校验失败`), { status: 500 });
                }
                updateBodyCacheEntry(req, bp.bookId, uid, content);
                written += 1;
            }
            meta.entryCount = countEntriesOnDisk(bp);
            meta.updatedAt = now();
            writeMeta(bp, meta);
            const pruned = snapshotsCreated > 0 ? pruneSnapshots(bp) : 0;
            return {
                ok: true,
                bookId: bp.bookId,
                worldName: meta.worldName,
                written,
                unchanged,
                entryCount: meta.entryCount,
                snapshotsCreated,
                pruned,
            };
        },
        batchGet(req, rawBookId, body) {
            const bp = bookPaths(req, rawBookId);
            const rawUids = Array.isArray(body?.uids) ? body.uids : [];
            if (rawUids.length > maxBatchGet) {
                throw Object.assign(new Error(`单次批量读取条数超过上限（${rawUids.length} > ${maxBatchGet}）`), { status: 400 });
            }
            const entries = {};
            const missing = [];
            for (const rawUid of rawUids) {
                const { uid, filePath } = entryFilePath(bp, rawUid);
                if (fs.existsSync(filePath)) {
                    entries[uid] = fs.readFileSync(filePath, 'utf8');
                } else {
                    missing.push(uid);
                }
            }
            return { ok: true, bookId: bp.bookId, entries, missing };
        },
        getEntry(req, rawBookId, rawUid) {
            const bp = bookPaths(req, rawBookId);
            const { uid, filePath } = entryFilePath(bp, rawUid);
            if (!fs.existsSync(filePath)) {
                throw Object.assign(new Error(`未找到分片条目：${uid}`), { status: 404 });
            }
            const content = fs.readFileSync(filePath, 'utf8');
            const stat = fs.statSync(filePath);
            const meta = readMeta(bp);
            const uidSnapDir = path.join(bp.snapshotsDir, uid);
            const snapshotCount = fs.existsSync(uidSnapDir)
                ? fs.readdirSync(uidSnapDir).filter((n) => n.endsWith('.json')).length
                : 0;
            return {
                ok: true,
                bookId: bp.bookId,
                uid,
                comment: meta.entryComments?.[uid] || '',
                content,
                chars: content.length,
                bytes: Buffer.byteLength(content, 'utf8'),
                hash: sha256(content),
                updatedAt: stat.mtimeMs,
                snapshotCount,
            };
        },
        putEntry(req, rawBookId, rawUid, body) {
            const bp = bookPaths(req, rawBookId);
            const { uid, filePath } = entryFilePath(bp, rawUid);
            const content = body?.content;
            const bytes = validateContent(content);
            const expectedHash = typeof body?.expectedHash === 'string' && body.expectedHash ? body.expectedHash : null;

            const exists = fs.existsSync(filePath);
            const oldContent = exists ? fs.readFileSync(filePath, 'utf8') : null;
            const oldHash = oldContent !== null ? sha256(oldContent) : null;

            if (expectedHash && oldHash !== null && expectedHash !== oldHash) {
                throw Object.assign(
                    new Error('该条目已在其他标签页或设备修改过，请刷新后再保存以免覆盖。'),
                    { status: 409 },
                );
            }

            const newHash = sha256(content);
            if (oldContent !== null && oldHash === newHash) {
                return {
                    ok: true,
                    unchanged: true,
                    bookId: bp.bookId,
                    uid,
                    chars: content.length,
                    bytes,
                    hash: newHash,
                    snapshotCreated: null,
                    pruned: 0,
                };
            }

            let snapshotCreated = null;
            if (oldContent !== null) {
                snapshotCreated = writeSnapshot(bp, uid, oldContent, 'before_edit');
            }

            writeFileAtomic(filePath, content);
            const verify = fs.readFileSync(filePath, 'utf8');
            const verifyHash = sha256(verify);
            if (verifyHash !== newHash) {
                throw Object.assign(new Error('写入后回读校验不一致'), { status: 500 });
            }

            const meta = readMeta(bp);
            if (typeof body?.comment === 'string') {
                meta.entryComments[uid] = body.comment.slice(0, 120);
            }
            meta.entryCount = countEntriesOnDisk(bp);
            meta.updatedAt = now();
            writeMeta(bp, meta);

            updateBodyCacheEntry(req, bp.bookId, uid, content);
            const pruned = pruneSnapshots(bp, uid);

            return {
                ok: true,
                unchanged: false,
                bookId: bp.bookId,
                uid,
                chars: content.length,
                bytes,
                hash: verifyHash,
                snapshotCreated,
                pruned,
            };
        },
        listEntrySnapshots(req, rawBookId, rawUid) {
            const bp = bookPaths(req, rawBookId);
            const { uid } = entryFilePath(bp, rawUid);
            const meta = readMeta(bp);
            const uidDir = ensureInside(bp.snapshotsDir, path.join(bp.snapshotsDir, uid));
            if (!fs.existsSync(uidDir)) return { ok: true, bookId: bp.bookId, uid, snapshots: [] };
            const snapshots = [];
            for (const f of fs.readdirSync(uidDir, { withFileTypes: true })) {
                if (!f.isFile() || !f.name.endsWith('.json')) continue;
                const snapId = f.name.slice(0, -5);
                if (!SAFE_SNAP_RE.test(snapId)) continue;
                const ts = Number(snapId.split('_')[0]) || 0;
                const header = readSnapshotHeader(ensureInside(uidDir, path.join(uidDir, f.name)), uid, snapId, ts, meta.entryComments);
                if (header) snapshots.push(header);
            }
            snapshots.sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id));
            return { ok: true, bookId: bp.bookId, uid, snapshots };
        },
        listBookSnapshots(req, rawBookId, rawLimit) {
            const bp = bookPaths(req, rawBookId);
            const meta = readMeta(bp);
            const limit = Math.max(1, Math.min(200, Number(rawLimit) || 50));
            const all = listAllSnapshotFiles(bp);
            const snapshots = [];
            for (const item of all.slice(0, limit)) {
                const header = readSnapshotHeader(item.filePath, item.uid, item.id, item.ts, meta.entryComments);
                if (header) snapshots.push(header);
            }
            return { ok: true, bookId: bp.bookId, total: all.length, snapshots };
        },
        rollback(req, rawBookId, rawUid, body) {
            const bp = bookPaths(req, rawBookId);
            const { uid, filePath } = entryFilePath(bp, rawUid);
            const snapshotId = sanitizeSnapshotId(body?.snapshotId);
            const uidDir = ensureInside(bp.snapshotsDir, path.join(bp.snapshotsDir, uid));
            const snapPath = ensureInside(uidDir, path.join(uidDir, `${snapshotId}.json`));
            if (!fs.existsSync(snapPath)) {
                throw Object.assign(new Error(`未找到指定快照：${snapshotId}`), { status: 404 });
            }
            const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
            const targetContent = typeof snap.content === 'string' ? snap.content : '';
            validateContent(targetContent);

            let safetySnapshot = null;
            if (fs.existsSync(filePath)) {
                const currentContent = fs.readFileSync(filePath, 'utf8');
                if (currentContent !== targetContent) {
                    safetySnapshot = writeSnapshot(bp, uid, currentContent, 'before_rollback');
                }
            }

            writeFileAtomic(filePath, targetContent);
            const verify = fs.readFileSync(filePath, 'utf8');
            const verifyHash = sha256(verify);
            if (verifyHash !== sha256(targetContent)) {
                throw Object.assign(new Error('回滚写入回读校验失败'), { status: 500 });
            }

            const meta = readMeta(bp);
            meta.entryCount = countEntriesOnDisk(bp);
            meta.updatedAt = now();
            writeMeta(bp, meta);

            updateBodyCacheEntry(req, bp.bookId, uid, targetContent);
            const pruned = pruneSnapshots(bp, uid);

            return {
                ok: true,
                bookId: bp.bookId,
                uid,
                content: targetContent,
                restoredFromId: snapshotId,
                restoredFromIso: snap.iso || formatIsoLocal(snap.ts || 0),
                chars: targetContent.length,
                bytes: Buffer.byteLength(targetContent, 'utf8'),
                hash: verifyHash,
                safetySnapshot,
                pruned,
            };
        },
        searchBody(req, rawBookId, body) {
            const bp = bookPaths(req, rawBookId);
            const rawQuery = String(body?.query ?? '').trim();
            const limit = Math.max(1, Math.min(DEFAULT_MAX_SEARCH_LIMIT, Number(body?.limit) || DEFAULT_MAX_SEARCH_LIMIT));
            if (!rawQuery) {
                return { ok: true, bookId: bp.bookId, uids: [], total: 0, elapsedMs: 0 };
            }
            const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
            const t0 = performance.now();
            const cache = ensureBodyCache(req, bp);
            const hits = [];
            for (const [uid, lowerText] of cache.texts) {
                if (tokens.every((tok) => lowerText.includes(tok))) {
                    hits.push(uid);
                }
            }
            const elapsedMs = Number((performance.now() - t0).toFixed(2));
            return {
                ok: true,
                bookId: bp.bookId,
                uids: hits.slice(0, limit),
                total: hits.length,
                elapsedMs,
            };
        },
        exportBook(req, rawBookId) {
            const bp = bookPaths(req, rawBookId);
            const meta = readMeta(bp);
            const entries = {};
            if (fs.existsSync(bp.entriesDir)) {
                for (const name of fs.readdirSync(bp.entriesDir)) {
                    if (!name.endsWith('.txt')) continue;
                    const uid = name.slice(0, -4);
                    if (!SAFE_ID_RE.test(uid)) continue;
                    const full = ensureInside(bp.entriesDir, path.join(bp.entriesDir, name));
                    entries[uid] = fs.readFileSync(full, 'utf8');
                }
            }
            return {
                ok: true,
                bookId: bp.bookId,
                worldName: meta.worldName,
                entryCount: Object.keys(entries).length,
                entries,
            };
        },
        mount(router) {
            router.get('/health', handle(() => this.health()));
            router.get('/books', handle((req) => this.listBooks(req)));
            router.post('/books/:bookId/batch-put', handle((req) => this.batchPut(req, req.params.bookId, req.body)));
            router.post('/books/:bookId/batch-get', handle((req) => this.batchGet(req, req.params.bookId, req.body)));
            router.get('/books/:bookId/entries/:uid', handle((req) => this.getEntry(req, req.params.bookId, req.params.uid)));
            router.put('/books/:bookId/entries/:uid', handle((req) => this.putEntry(req, req.params.bookId, req.params.uid, req.body)));
            router.get('/books/:bookId/entries/:uid/snapshots', handle((req) => this.listEntrySnapshots(req, req.params.bookId, req.params.uid)));
            router.get('/books/:bookId/snapshots', handle((req) => this.listBookSnapshots(req, req.params.bookId, req.query?.limit)));
            router.post('/books/:bookId/entries/:uid/rollback', handle((req) => this.rollback(req, req.params.bookId, req.params.uid, req.body)));
            router.post('/books/:bookId/search', handle((req) => this.searchBody(req, req.params.bookId, req.body)));
            router.get('/books/:bookId/export', handle((req) => this.exportBook(req, req.params.bookId)));
        },
    };
}

let activeController = null;

function defaultResolveUserRoot(req) {
    if (req?.user?.directories?.root) {
        return req.user.directories.root;
    }
    const handle = String(req?.user?.profile?.handle || 'default-user').replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.resolve(process.cwd(), 'data', handle);
}

export function init(router) {
    activeController = createShardStoreController({
        resolveUserRoot: defaultResolveUserRoot,
    });
    activeController.mount(router);
}

export function exit() {
    activeController?.clearCache();
    activeController = null;
}

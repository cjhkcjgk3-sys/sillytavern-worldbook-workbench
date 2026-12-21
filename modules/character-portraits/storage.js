/**
 * Dual-backend portrait storage:
 * - Preferred when installed: local disk server plugin `wbw-portraits-store`
 * - Automatic fallback: browser `IndexedDB` (zero settings.json bloat, zero server requirement)
 */

import { emptyManifest, normalizeManifest } from './core.js';

const SERVER_BASE = '/api/plugins/wbw-portraits-store';
const IDB_NAME = 'wbw_character_portraits_v1';
const IDB_VERSION = 1;
const STORE_META = 'meta';
const STORE_IMAGES = 'images';
const META_MANIFEST_KEY = 'manifest';
const MAX_CACHE_ENTRIES = 16;

function createLruDataUrlCache(limit = MAX_CACHE_ENTRIES) {
    const map = new Map();
    return {
        get(key) {
            if (!map.has(key)) return null;
            const val = map.get(key);
            map.delete(key);
            map.set(key, val);
            return val;
        },
        set(key, val) {
            if (map.has(key)) map.delete(key);
            map.set(key, val);
            while (map.size > limit) {
                const oldest = map.keys().next().value;
                map.delete(oldest);
            }
        },
        delete(key) {
            map.delete(key);
        },
        deleteByPrefix(prefix) {
            for (const k of [...map.keys()]) {
                if (k.startsWith(prefix)) map.delete(k);
            }
        },
        clear() {
            map.clear();
        },
    };
}

function openPortraitsDb() {
    if (typeof indexedDB === 'undefined') {
        return Promise.reject(new Error('当前环境不支持 IndexedDB。'));
    }
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
            if (!db.objectStoreNames.contains(STORE_IMAGES)) db.createObjectStore(STORE_IMAGES);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('打开立绘 IndexedDB 失败。'));
    });
}

function idbReq(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('IndexedDB 操作失败。'));
    });
}

function createIndexedDbAdapter() {
    let dbPromise = null;
    const ensureDb = () => (dbPromise ??= openPortraitsDb());
    const cache = createLruDataUrlCache();

    async function readManifest() {
        const db = await ensureDb();
        const tx = db.transaction(STORE_META, 'readonly');
        const val = await idbReq(tx.objectStore(STORE_META).get(META_MANIFEST_KEY));
        return normalizeManifest(val || emptyManifest());
    }

    async function writeManifest(manifest) {
        const clean = normalizeManifest(manifest);
        clean.updatedAt = Date.now();
        const db = await ensureDb();
        const tx = db.transaction(STORE_META, 'readwrite');
        await idbReq(tx.objectStore(STORE_META).put(clean, META_MANIFEST_KEY));
        return clean;
    }

    return {
        name: 'indexeddb',
        label: '浏览器 IndexedDB（本地离线）',
        getManifest: readManifest,
        async upsertCharacter(body) {
            const manifest = await readManifest();
            const existing = manifest.characters[body.id];
            const skins = existing?.skins || {};
            const defaultSkinId = (body.defaultSkinId && skins[body.defaultSkinId])
                ? body.defaultSkinId
                : (existing?.defaultSkinId && skins[existing.defaultSkinId]
                    ? existing.defaultSkinId
                    : Object.keys(skins)[0] || '');
            manifest.characters[body.id] = {
                id: body.id,
                name: String(body.name ?? '').trim(),
                aliases: Array.isArray(body.aliases) ? [...new Set(body.aliases.filter(a => a && a !== body.name))] : [],
                work: String(body.work ?? '').trim(),
                defaultSkinId,
                skins,
                updatedAt: Date.now(),
            };
            const saved = await writeManifest(manifest);
            return { ok: true, character: saved.characters[body.id], manifest: saved };
        },
        async deleteCharacter(charId) {
            const manifest = await readManifest();
            const ch = manifest.characters[charId];
            if (!ch) return { ok: true, manifest };
            const db = await ensureDb();
            const tx = db.transaction([STORE_META, STORE_IMAGES], 'readwrite');
            const imgStore = tx.objectStore(STORE_IMAGES);
            for (const sid of Object.keys(ch.skins || {})) {
                imgStore.delete(`${charId}/${sid}`);
            }
            delete manifest.characters[charId];
            manifest.updatedAt = Date.now();
            tx.objectStore(STORE_META).put(normalizeManifest(manifest), META_MANIFEST_KEY);
            await new Promise((resolve, reject) => {
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            cache.deleteByPrefix(`${charId}/`);
            return { ok: true, manifest: await readManifest() };
        },
        async putSkin(charId, skinId, payload) {
            const manifest = await readManifest();
            const ch = manifest.characters[charId];
            if (!ch) throw new Error('角色尚未登记。');
            const rawB64 = String(payload.base64 ?? '').replace(/^data:[^;]+;base64,/i, '').trim();
            const mimeType = String(payload.mimeType || 'image/webp');
            const dataUrl = `data:${mimeType};base64,${rawB64}`;
            const skinMeta = {
                id: skinId,
                label: String(payload.label ?? skinId).trim() || skinId,
                mimeType,
                file: `${charId}/${skinId}`,
                bytes: Math.max(0, Math.trunc(Number(payload.bytes) || Math.round(rawB64.length * 0.75))),
                width: Math.max(0, Math.trunc(Number(payload.width) || 0)),
                height: Math.max(0, Math.trunc(Number(payload.height) || 0)),
                hasFaceInset: Boolean(payload.hasFaceInset),
                sha256: '',
                updatedAt: Date.now(),
            };
            const db = await ensureDb();
            const tx = db.transaction([STORE_META, STORE_IMAGES], 'readwrite');
            tx.objectStore(STORE_IMAGES).put({ mimeType, base64: rawB64, dataUrl }, `${charId}/${skinId}`);
            ch.skins[skinId] = skinMeta;
            if (payload.setDefault || !ch.defaultSkinId || !ch.skins[ch.defaultSkinId]) {
                ch.defaultSkinId = skinId;
            }
            ch.updatedAt = Date.now();
            manifest.updatedAt = Date.now();
            tx.objectStore(STORE_META).put(normalizeManifest(manifest), META_MANIFEST_KEY);
            await new Promise((resolve, reject) => {
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            cache.set(`${charId}/${skinId}`, dataUrl);
            return { ok: true, skin: skinMeta, manifest: await readManifest() };
        },
        async getSkinDataUrl(charId, skinId) {
            const key = `${charId}/${skinId}`;
            const cached = cache.get(key);
            if (cached) return cached;
            const db = await ensureDb();
            const tx = db.transaction(STORE_IMAGES, 'readonly');
            const record = await idbReq(tx.objectStore(STORE_IMAGES).get(key));
            if (!record) return null;
            const url = record.dataUrl || `data:${record.mimeType};base64,${record.base64}`;
            cache.set(key, url);
            return url;
        },
        async getSkinPreviewUrl(charId, skinId) {
            return await this.getSkinDataUrl(charId, skinId);
        },
        async deleteSkin(charId, skinId) {
            const manifest = await readManifest();
            const ch = manifest.characters[charId];
            if (!ch?.skins?.[skinId]) return { ok: true, manifest };
            const db = await ensureDb();
            const tx = db.transaction([STORE_META, STORE_IMAGES], 'readwrite');
            tx.objectStore(STORE_IMAGES).delete(`${charId}/${skinId}`);
            delete ch.skins[skinId];
            if (ch.defaultSkinId === skinId) ch.defaultSkinId = Object.keys(ch.skins)[0] || '';
            ch.updatedAt = Date.now();
            manifest.updatedAt = Date.now();
            tx.objectStore(STORE_META).put(normalizeManifest(manifest), META_MANIFEST_KEY);
            await new Promise((resolve, reject) => {
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            cache.delete(`${charId}/${skinId}`);
            return { ok: true, manifest: await readManifest() };
        },
        clearCache: () => cache.clear(),
    };
}

function createServerAdapter({ getHeaders }) {
    const cache = createLruDataUrlCache();

    async function jsonReq(url, options = {}) {
        const res = await fetch(url, {
            ...options,
            headers: {
                ...(getHeaders?.() || {}),
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...(options.headers || {}),
            },
            cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
            throw new Error(data.error || `立绘服务请求失败（HTTP ${res.status}）`);
        }
        return data;
    }

    return {
        name: 'server',
        label: '服务端硬盘目录（wbw-portraits）',
        async getManifest() {
            const data = await jsonReq(`${SERVER_BASE}/manifest`);
            return normalizeManifest(data.manifest);
        },
        async upsertCharacter(body) {
            const data = await jsonReq(`${SERVER_BASE}/characters`, {
                method: 'POST',
                body: JSON.stringify(body),
            });
            return { ...data, manifest: normalizeManifest(data.manifest) };
        },
        async deleteCharacter(charId) {
            const data = await jsonReq(`${SERVER_BASE}/characters/${encodeURIComponent(charId)}`, {
                method: 'DELETE',
            });
            cache.deleteByPrefix(`${charId}/`);
            return { ...data, manifest: normalizeManifest(data.manifest) };
        },
        async putSkin(charId, skinId, payload) {
            const data = await jsonReq(
                `${SERVER_BASE}/characters/${encodeURIComponent(charId)}/skins/${encodeURIComponent(skinId)}`,
                {
                    method: 'PUT',
                    body: JSON.stringify(payload),
                },
            );
            cache.delete(`${charId}/${skinId}`);
            return { ...data, manifest: normalizeManifest(data.manifest) };
        },
        async getSkinDataUrl(charId, skinId) {
            const key = `${charId}/${skinId}`;
            const cached = cache.get(key);
            if (cached) return cached;
            const data = await jsonReq(
                `${SERVER_BASE}/characters/${encodeURIComponent(charId)}/skins/${encodeURIComponent(skinId)}`,
            );
            if (data.dataUrl) cache.set(key, data.dataUrl);
            return data.dataUrl || null;
        },
        async getSkinPreviewUrl(charId, skinId, version = '') {
            const q = version ? `?v=${encodeURIComponent(String(version))}` : '';
            return `${SERVER_BASE}/characters/${encodeURIComponent(charId)}/skins/${encodeURIComponent(skinId)}/raw${q}`;
        },
        async deleteSkin(charId, skinId) {
            const data = await jsonReq(
                `${SERVER_BASE}/characters/${encodeURIComponent(charId)}/skins/${encodeURIComponent(skinId)}`,
                { method: 'DELETE' },
            );
            cache.delete(`${charId}/${skinId}`);
            return { ...data, manifest: normalizeManifest(data.manifest) };
        },
        clearCache: () => cache.clear(),
    };
}

export async function probeServerPortraitsStore(timeoutMs = 2500) {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? globalThis.setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
        const res = await fetch(`${SERVER_BASE}/health`, {
            signal: ac?.signal,
            cache: 'no-store',
        });
        if (!res.ok) return { available: false };
        const data = await res.json().catch(() => null);
        return data?.ok && data?.id === 'wbw-portraits-store'
            ? { available: true, info: data }
            : { available: false };
    } catch {
        return { available: false };
    } finally {
        if (timer !== null) globalThis.clearTimeout(timer);
    }
}

export async function createPortraitStorage({ preferredMode = 'auto', getHeaders = null } = {}) {
    let serverInfo = null;
    if (preferredMode !== 'indexeddb') {
        const probe = await probeServerPortraitsStore();
        if (probe.available) serverInfo = probe.info;
    }

    let adapter;
    if (preferredMode === 'server') {
        if (!serverInfo) {
            throw new Error('已强制指定「服务端硬盘目录」，但未检测到 wbw-portraits-store 插件。');
        }
        adapter = createServerAdapter({ getHeaders });
    } else if (preferredMode === 'indexeddb') {
        adapter = createIndexedDbAdapter();
    } else {
        adapter = serverInfo ? createServerAdapter({ getHeaders }) : createIndexedDbAdapter();
    }

    async function exportPack() {
        const manifest = await adapter.getManifest();
        const images = {};
        for (const [charId, ch] of Object.entries(manifest.characters)) {
            for (const skinId of Object.keys(ch.skins || {})) {
                const dataUrl = await adapter.getSkinDataUrl(charId, skinId);
                if (dataUrl) images[`${charId}/${skinId}`] = dataUrl;
            }
        }
        return {
            format: 'wbw-portraits-pack-v1',
            exportedAt: Date.now(),
            manifest,
            images,
        };
    }

    async function importPack(pack) {
        if (!pack || pack.format !== 'wbw-portraits-pack-v1' || !pack.manifest) {
            throw new Error('图库包格式无效（需要 wbw-portraits-pack-v1）。');
        }
        const manifest = normalizeManifest(pack.manifest);
        const images = pack.images && typeof pack.images === 'object' ? pack.images : {};
        let charCount = 0;
        let skinCount = 0;
        for (const [charId, ch] of Object.entries(manifest.characters)) {
            await adapter.upsertCharacter({
                id: charId,
                name: ch.name,
                aliases: ch.aliases,
                work: ch.work,
                defaultSkinId: ch.defaultSkinId,
            });
            charCount += 1;
            for (const [skinId, s] of Object.entries(ch.skins || {})) {
                const dataUrl = images[`${charId}/${skinId}`];
                if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;
                const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
                if (!match) continue;
                await adapter.putSkin(charId, skinId, {
                    label: s.label,
                    mimeType: match[1],
                    base64: match[2],
                    width: s.width,
                    height: s.height,
                    hasFaceInset: s.hasFaceInset,
                    setDefault: ch.defaultSkinId === skinId,
                });
                skinCount += 1;
            }
        }
        return { ok: true, charCount, skinCount, manifest: await adapter.getManifest() };
    }

    return {
        ...adapter,
        serverDetected: Boolean(serverInfo),
        serverInfo,
        exportPack,
        importPack,
    };
}

import { parseShardPointer, SHARD_PLUGIN_BASE, sha256Hex } from './core.js';

export function createShardHttpClient({
    fetchImpl = null,
    getHeaders = () => ({ 'Content-Type': 'application/json' }),
    baseUrl = SHARD_PLUGIN_BASE,
} = {}) {
    const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);

    async function requestJson(subPath, { method = 'GET', body = undefined } = {}) {
        const headers = { ...getHeaders() };
        if (body !== undefined && !headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = 'application/json';
        }
        const res = await doFetch(`${baseUrl}${subPath}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            cache: 'no-store',
        });
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        if (!res.ok) {
            const err = new Error(data?.error || `分片服务请求失败（HTTP ${res.status}）`);
            err.status = res.status;
            throw err;
        }
        return data;
    }

    return {
        async checkHealth() {
            try {
                const data = await requestJson('/health');
                return { ready: Boolean(data?.ok), error: data?.ok ? '' : '分片服务响应异常' };
            } catch (err) {
                return {
                    ready: false,
                    error: err?.status === 404
                        ? '分片服务端插件未安装或未开启'
                        : (err?.message || '无法连接分片服务端'),
                };
            }
        },
        getEntry(bookId, uid) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/entries/${encodeURIComponent(uid)}`);
        },
        putEntry(bookId, uid, payload) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/entries/${encodeURIComponent(uid)}`, {
                method: 'PUT',
                body: payload,
            });
        },
    };
}

export function collectPresetCandidates(presetManager) {
    if (!presetManager?.getPresetList) return { presetName: '', candidates: [], supported: false };
    let selectedName = '';
    try { selectedName = String(presetManager.getSelectedPresetName?.() ?? '').trim(); } catch {}
    const list = presetManager.getPresetList('openai');
    const presets = list?.presets;
    const names = list?.preset_names;
    if (!presets || !names || typeof names !== 'object') {
        return { presetName: selectedName, candidates: [], supported: false };
    }
    const candidates = [];
    const targetName = selectedName || Object.keys(names)[0] || '';
    if (!targetName || !Object.hasOwn(names, targetName)) {
        return { presetName: targetName, candidates: [], supported: true };
    }
    const preset = presets[names[targetName]];
    const prompts = Array.isArray(preset?.prompts) ? preset.prompts : [];
    for (const p of prompts) {
        if (!p || typeof p !== 'object' || p.marker) continue;
        const identifier = String(p.identifier ?? '').trim();
        if (!identifier || typeof p.content !== 'string') continue;
        candidates.push({
            kind: 'preset',
            targetName,
            entryKey: identifier,
            title: String(p.name || identifier),
            keys: [],
            content: p.content,
            isShard: false,
            shardPointer: null,
        });
    }
    return { presetName: targetName, candidates, supported: true };
}

export function collectWorldbookCandidates(bookName, bookData) {
    const entries = bookData?.entries;
    if (!entries || typeof entries !== 'object') return [];
    const out = [];
    for (const [k, entry] of Object.entries(entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const uid = String(entry.uid ?? k);
        const ptr = parseShardPointer(entry);
        out.push({
            kind: 'worldbook',
            targetName: String(bookName),
            entryKey: uid,
            title: String(entry.comment || `条目 #${uid}`),
            keys: Array.isArray(entry.key) ? entry.key.map(String) : [],
            content: ptr ? '' : String(entry.content ?? ''),
            isShard: Boolean(ptr),
            shardPointer: ptr,
        });
    }
    return out;
}

export async function readEntryContent({ worldbook, shardClient, presetManager, ref }) {
    if (!ref) return { ok: false, error: '未指定目标条目。' };
    if (ref.kind === 'preset') {
        const list = presetManager?.getPresetList?.('openai');
        const idx = list?.preset_names?.[ref.targetName];
        const preset = idx !== undefined ? list?.presets?.[idx] : null;
        const prompt = Array.isArray(preset?.prompts)
            ? preset.prompts.find(p => p && String(p.identifier) === String(ref.entryKey))
            : null;
        if (!prompt || typeof prompt.content !== 'string') {
            return { ok: false, error: `预设「${ref.targetName}」中未找到条目「${ref.title || ref.entryKey}」。` };
        }
        return {
            ok: true,
            content: prompt.content,
            hash: await sha256Hex(prompt.content),
            isShard: false,
            title: String(prompt.name || ref.entryKey),
        };
    }

    const book = await worldbook.read(ref.targetName);
    const entry = findWorldbookEntry(book, ref.entryKey);
    if (!entry) {
        return { ok: false, error: `世界书「${ref.targetName}」中未找到条目 #${ref.entryKey}。` };
    }
    const ptr = parseShardPointer(entry);
    if (ptr) {
        if (!shardClient) return { ok: false, error: '该世界书为分片索引壳，但分片客户端不可用，已阻止写入。' };
        const health = await shardClient.checkHealth();
        if (!health.ready) {
            return { ok: false, error: `分片书保护：${health.error}，已阻止写入索引壳。` };
        }
        const remote = await shardClient.getEntry(ptr.bookId, ptr.uid);
        if (!remote?.ok || typeof remote.content !== 'string') {
            return { ok: false, error: '读取分片正文失败。' };
        }
        return {
            ok: true,
            content: remote.content,
            hash: remote.hash || await sha256Hex(remote.content),
            isShard: true,
            shardBookId: ptr.bookId,
            shardUid: ptr.uid,
            title: String(entry.comment || `条目 #${ref.entryKey}`),
        };
    }
    const content = String(entry.content ?? '');
    return {
        ok: true,
        content,
        hash: await sha256Hex(content),
        isShard: false,
        title: String(entry.comment || `条目 #${ref.entryKey}`),
    };
}

function findWorldbookEntry(book, entryKey) {
    const entries = book?.entries;
    if (!entries || typeof entries !== 'object') return null;
    if (Object.hasOwn(entries, entryKey)) return entries[entryKey];
    const target = String(entryKey);
    for (const entry of Object.values(entries)) {
        if (entry && String(entry.uid) === target) return entry;
    }
    return null;
}

export function countWorldbookReferences(bookData, entryKey, title, keys = []) {
    const entries = bookData?.entries;
    if (!entries || typeof entries !== 'object') return 0;
    const needles = [...new Set([title, ...keys]
        .map(v => String(v ?? '').trim())
        .filter(v => v.length >= 2 && !/^条目 #\d+$/.test(v)))];
    if (!needles.length) return 0;
    let count = 0;
    for (const [k, entry] of Object.entries(entries)) {
        if (!entry || String(entry.uid ?? k) === String(entryKey)) continue;
        if (parseShardPointer(entry)) continue;
        const body = String(entry.content ?? '');
        if (!body) continue;
        if (needles.some(n => body.includes(n))) count += 1;
    }
    return count;
}

export async function replaceWorldbookEntry({
    worldbook,
    shardClient,
    bookName,
    uid,
    expectedHash,
    newContent,
    undoStore = null,
    batchId = null,
    skipUndo = false,
}) {
    if (typeof newContent !== 'string' || !newContent.trim()) {
        return { ok: false, error: '替换内容为空，已拒绝写入。' };
    }
    const targetBook = String(bookName ?? '').trim();
    const targetUid = String(uid ?? '').trim();
    if (!targetBook || !targetUid) return { ok: false, error: '缺少世界书名或条目编号。' };

    return worldbook.withBookLock(targetBook, async () => {
        const book = await worldbook.read(targetBook);
        const entry = findWorldbookEntry(book, targetUid);
        if (!entry) return { ok: false, error: `世界书「${targetBook}」中未找到条目 #${targetUid}。` };

        const ptr = parseShardPointer(entry);
        const newHash = await sha256Hex(newContent);
        const title = String(entry.comment || `条目 #${targetUid}`);

        if (ptr) {
            if (!shardClient) return { ok: false, error: '分片书保护：分片客户端未就绪，已拒绝写入索引壳。' };
            const health = await shardClient.checkHealth();
            if (!health.ready) return { ok: false, error: `分片书保护：${health.error}，已拒绝写入索引壳。` };
            const current = await shardClient.getEntry(ptr.bookId, ptr.uid);
            const curHash = current?.hash || await sha256Hex(current?.content ?? '');
            if (expectedHash && curHash !== expectedHash) {
                return { ok: false, conflict: true, error: '目标分片条目刚被其他地方修改过，请刷新预览后再确认。' };
            }
            if (current.content === newContent) {
                return { ok: true, unchanged: true, title, isShard: true, relatedRefs: 0 };
            }
            let undoMeta = null;
            if (undoStore && !skipUndo) {
                undoMeta = undoStore.push({
                    batchId,
                    kind: 'worldbook',
                    targetName: targetBook,
                    entryKey: targetUid,
                    title,
                    isShard: true,
                    shardBookId: ptr.bookId,
                    oldContent: current.content,
                    oldHash: curHash,
                    newHash,
                });
            }
            let putRes;
            try {
                putRes = await shardClient.putEntry(ptr.bookId, ptr.uid, {
                    content: newContent,
                    expectedHash: curHash,
                    comment: entry.comment || '',
                });
            } catch (err) {
                if (undoMeta?.saved && undoMeta.item?.id) undoStore.popById(undoMeta.item.id);
                throw err;
            }
            if (!putRes?.ok || (putRes.hash && putRes.hash !== newHash)) {
                if (undoMeta?.saved && undoMeta.item?.id) undoStore.popById(undoMeta.item.id);
                return { ok: false, error: '分片写入回读校验失败，请检查分片服务状态。' };
            }
            return { ok: true, unchanged: false, title, isShard: true, undoMeta, relatedRefs: 0 };
        }

        const oldContent = String(entry.content ?? '');
        const oldHash = await sha256Hex(oldContent);
        if (expectedHash && oldHash !== expectedHash) {
            return { ok: false, conflict: true, error: '目标世界书条目刚被其他地方修改过，请刷新预览后再确认。' };
        }
        if (oldContent === newContent) {
            return { ok: true, unchanged: true, title, isShard: false, relatedRefs: 0 };
        }

        let undoMeta = null;
        if (undoStore && !skipUndo) {
            undoMeta = undoStore.push({
                batchId,
                kind: 'worldbook',
                targetName: targetBook,
                entryKey: targetUid,
                title,
                isShard: false,
                oldContent,
                oldHash,
                newHash,
            });
        }

        // Preserve every other field (characterFilter, extensions, order, uid, etc.).
        const nextBook = structuredClone(book);
        const nextEntry = findWorldbookEntry(nextBook, targetUid);
        nextEntry.content = newContent;
        try {
            await worldbook.save(targetBook, nextBook);
        } catch (err) {
            if (undoMeta?.saved && undoMeta.item?.id) undoStore.popById(undoMeta.item.id);
            throw err;
        }

        // Read back to guard against fake-success HTTP 500 or partial writes.
        const verifyBook = await worldbook.read(targetBook);
        const verifyEntry = findWorldbookEntry(verifyBook, targetUid);
        if (!verifyEntry || String(verifyEntry.content ?? '') !== newContent) {
            if (undoMeta?.saved && undoMeta.item?.id) undoStore.popById(undoMeta.item.id);
            return { ok: false, error: '保存后回读内容不一致，未确认替换成功。' };
        }

        const relatedRefs = countWorldbookReferences(
            verifyBook,
            targetUid,
            entry.comment,
            Array.isArray(entry.key) ? entry.key : [],
        );
        return { ok: true, unchanged: false, title, isShard: false, undoMeta, relatedRefs };
    });
}

export async function replacePresetPrompt({
    presetManager,
    fetchImpl = null,
    getHeaders = () => ({ 'Content-Type': 'application/json' }),
    presetName,
    identifier,
    expectedHash,
    newContent,
    undoStore = null,
    batchId = null,
    skipUndo = false,
}) {
    if (typeof newContent !== 'string' || !newContent.trim()) {
        return { ok: false, error: '替换内容为空，已拒绝写入。' };
    }
    if (!presetManager?.getPresetList) {
        return { ok: false, error: '当前环境缺少预设管理器，暂不支持预设替换。' };
    }
    const list = presetManager.getPresetList('openai');
    const presets = list?.presets;
    const names = list?.preset_names;
    if (!presets || !names || !Object.hasOwn(names, presetName)) {
        return { ok: false, error: `未找到 Chat Completion（openai）预设「${presetName}」。` };
    }
    const idx = names[presetName];
    const currentPreset = presets[idx];
    if (!currentPreset || !Array.isArray(currentPreset.prompts)) {
        return { ok: false, error: '该预设结构不是 Chat Completion 提示词列表，第一期暂不写入。' };
    }

    const curIdx = currentPreset.prompts.findIndex(p => p && String(p.identifier) === String(identifier));
    if (curIdx < 0 || typeof currentPreset.prompts[curIdx].content !== 'string') {
        return { ok: false, error: `预设「${presetName}」中未找到提示词「${identifier}」。` };
    }
    const curPrompt = currentPreset.prompts[curIdx];
    const oldContent = curPrompt.content;
    const oldHash = await sha256Hex(oldContent);
    if (expectedHash && oldHash !== expectedHash) {
        return { ok: false, conflict: true, error: '目标预设条目刚被其他地方修改过，请刷新预览后再确认。' };
    }
    const title = String(curPrompt.name || identifier);
    if (oldContent === newContent) {
        return { ok: true, unchanged: true, title };
    }

    const newHash = await sha256Hex(newContent);
    const clone = structuredClone(currentPreset);
    // Mutate only content so role, system_prompt, injection_position, injection_depth, fields stay intact.
    clone.prompts[curIdx].content = newContent;

    let undoMeta = null;
    if (undoStore && !skipUndo) {
        undoMeta = undoStore.push({
            batchId,
            kind: 'preset',
            targetName: presetName,
            entryKey: String(identifier),
            title,
            isShard: false,
            oldContent,
            oldHash,
            newHash,
        });
    }

    const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);
    const headers = { ...getHeaders() };
    if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
    }
    const res = await doFetch('/api/presets/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ preset: clone, name: presetName, apiId: 'openai' }),
    });
    if (!res.ok) {
        // Roll back undo entry if the save never succeeded.
        if (undoMeta?.saved && undoMeta.item?.id) undoStore.popById(undoMeta.item.id);
        return { ok: false, error: `预设保存失败（HTTP ${res.status}），已保留原内容。` };
    }
    const data = await res.json().catch(() => null);
    if (!data?.name) {
        if (undoMeta?.saved && undoMeta.item?.id) undoStore.popById(undoMeta.item.id);
        return { ok: false, error: '预设保存未返回确认结果，未确认替换成功。' };
    }

    presets[idx] = clone;
    let selectedName = '';
    try { selectedName = String(presetManager.getSelectedPresetName?.() ?? ''); } catch {}
    if (selectedName === presetName && typeof presetManager.updateList === 'function') {
        presetManager.updateList(data.name, clone);
    }

    return { ok: true, unchanged: false, title, undoMeta };
}

export async function undoReplaceRecord({
    record,
    worldbook,
    shardClient,
    presetManager,
    fetchImpl = null,
    getHeaders = () => ({ 'Content-Type': 'application/json' }),
}) {
    if (!record) return { ok: false, error: '没有可撤销的记录。' };
    if (record.kind === 'preset') {
        return replacePresetPrompt({
            presetManager,
            fetchImpl,
            getHeaders,
            presetName: record.targetName,
            identifier: record.entryKey,
            expectedHash: null,
            newContent: record.oldContent,
            skipUndo: true,
        });
    }
    return replaceWorldbookEntry({
        worldbook,
        shardClient,
        bookName: record.targetName,
        uid: record.entryKey,
        expectedHash: null,
        newContent: record.oldContent,
        skipUndo: true,
    });
}

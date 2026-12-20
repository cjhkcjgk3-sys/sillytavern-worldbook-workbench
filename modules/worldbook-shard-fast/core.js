export const SHARD_EXT_KEY = 'wbwShard';
export const DEFAULT_MAX_HYDRATE_ENTRIES = 16;
export const DEFAULT_MAX_HYDRATE_CHARS = 160000;
export const DEFAULT_HYDRATE_CACHE_SIZE = 64;

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

export function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: src.enabled !== false,
        accelerateSearch: src.accelerateSearch !== false,
        includeBodySearch: Boolean(src.includeBodySearch),
        hydrateEnabled: src.hydrateEnabled !== false,
        maxHydrateEntries: Math.max(1, Math.min(64, Number(src.maxHydrateEntries) || DEFAULT_MAX_HYDRATE_ENTRIES)),
        maxHydrateChars: Math.max(2000, Math.min(500000, Number(src.maxHydrateChars) || DEFAULT_MAX_HYDRATE_CHARS)),
    };
}

export function parseShardPointer(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const raw = entry.extensions?.[SHARD_EXT_KEY];
    if (!raw || typeof raw !== 'object') return null;
    const bookId = String(raw.bookId ?? '').trim();
    const uid = String(raw.uid ?? entry.uid ?? '').trim();
    if (!SAFE_ID_RE.test(bookId) || !SAFE_ID_RE.test(uid)) return null;
    if (bookId === '.' || bookId === '..' || bookId.includes('..')) return null;
    if (uid === '.' || uid === '..' || uid.includes('..')) return null;
    return { bookId, uid };
}

export function detectBookShardId(entries) {
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
        const ptr = parseShardPointer(entry);
        if (ptr) return ptr.bookId;
    }
    return null;
}

export function tokenizeQuery(rawQuery) {
    return String(rawQuery ?? '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}

function entryMatchesMetaTokens(entry, tokens) {
    const comment = String(entry.comment ?? '').toLowerCase();
    const group = String(entry.group ?? '').toLowerCase();
    const automationId = String(entry.automationId ?? '').toLowerCase();
    const uidStr = String(entry.uid ?? '').toLowerCase();
    const keys = Array.isArray(entry.key) ? entry.key.map((k) => String(k ?? '').toLowerCase()) : [];
    const skeys = Array.isArray(entry.keysecondary) ? entry.keysecondary.map((k) => String(k ?? '').toLowerCase()) : [];

    let score = 1;
    for (const tok of tokens) {
        if (comment === tok) {
            score = Math.min(score, 0.01);
        } else if (keys.some((k) => k === tok)) {
            score = Math.min(score, 0.02);
        } else if (comment.includes(tok)) {
            score = Math.min(score, 0.05);
        } else if (keys.some((k) => k.includes(tok))) {
            score = Math.min(score, 0.08);
        } else if (skeys.some((k) => k.includes(tok))) {
            score = Math.min(score, 0.14);
        } else if (group.includes(tok)) {
            score = Math.min(score, 0.18);
        } else if (uidStr === tok || automationId.includes(tok)) {
            score = Math.min(score, 0.22);
        } else {
            return null;
        }
    }
    return score;
}

export function fastFilterEntries(entries, rawQuery, {
    includeBody = false,
    bodyHitUids = null,
} = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const tokens = tokenizeQuery(rawQuery);
    if (!tokens.length) {
        return { filtered: list, scores: new Map(), mode: 'empty' };
    }

    const bodySet = bodyHitUids instanceof Set ? bodyHitUids : null;
    const filtered = [];
    const scores = new Map();

    for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const metaScore = entryMatchesMetaTokens(entry, tokens);
        if (metaScore !== null) {
            filtered.push(entry);
            scores.set(entry.uid, metaScore);
            continue;
        }

        if (includeBody) {
            const uidStr = String(entry.uid ?? '');
            if (bodySet) {
                if (bodySet.has(uidStr)) {
                    filtered.push(entry);
                    scores.set(entry.uid, 0.45);
                }
            } else {
                const contentLower = String(entry.content ?? '').toLowerCase();
                if (contentLower && tokens.every((tok) => contentLower.includes(tok))) {
                    filtered.push(entry);
                    scores.set(entry.uid, 0.45);
                }
            }
        }
    }

    return {
        filtered,
        scores,
        mode: includeBody ? (bodySet ? 'meta+server_body' : 'meta+local_body') : 'meta',
    };
}

export function computeShardFillPlan(activatedEntriesMap, {
    maxEntries = DEFAULT_MAX_HYDRATE_ENTRIES,
} = {}) {
    const plan = [];
    const byBook = new Map();
    if (!activatedEntriesMap) return { plan, byBook };

    const entries = typeof activatedEntriesMap.values === 'function'
        ? [...activatedEntriesMap.values()]
        : (Array.isArray(activatedEntriesMap) ? activatedEntriesMap : []);

    for (const entry of entries) {
        if (!entry || entry.disable === true) continue;
        const ptr = parseShardPointer(entry);
        if (!ptr) continue;
        if (typeof entry.content === 'string' && entry.content.length > 0) continue;
        if (plan.length >= maxEntries) break;
        plan.push({ entry, bookId: ptr.bookId, uid: ptr.uid });
        if (!byBook.has(ptr.bookId)) byBook.set(ptr.bookId, []);
        byBook.get(ptr.bookId).push(ptr.uid);
    }

    return { plan, byBook };
}

export function applyHydratedContent(plan, contentByBook, {
    maxChars = DEFAULT_MAX_HYDRATE_CHARS,
} = {}) {
    let filled = 0;
    let totalChars = 0;
    const missing = [];
    const budgetSkipped = [];

    for (const item of plan) {
        const bookMap = contentByBook.get(item.bookId);
        const text = bookMap?.get(item.uid);
        if (typeof text !== 'string') {
            missing.push({ bookId: item.bookId, uid: item.uid, comment: item.entry.comment || '' });
            continue;
        }
        if (totalChars > 0 && totalChars + text.length > maxChars) {
            budgetSkipped.push({ bookId: item.bookId, uid: item.uid, comment: item.entry.comment || '' });
            continue;
        }
        item.entry.content = text;
        totalChars += text.length;
        filled += 1;
    }

    return { filled, totalChars, missing, budgetSkipped };
}

export function buildMergedWorldbookJson(shellBookData, bookId, contentEntries) {
    const srcEntries = shellBookData?.entries && typeof shellBookData.entries === 'object'
        ? shellBookData.entries
        : {};
    const contentMap = contentEntries && typeof contentEntries === 'object' ? contentEntries : {};
    const mergedEntries = {};
    let restoredCount = 0;
    let missingCount = 0;

    for (const [key, rawEntry] of Object.entries(srcEntries)) {
        if (!rawEntry || typeof rawEntry !== 'object') {
            mergedEntries[key] = rawEntry;
            continue;
        }
        const clone = structuredClone(rawEntry);
        const ptr = parseShardPointer(clone);
        if (ptr && (!bookId || ptr.bookId === bookId)) {
            if (Object.hasOwn(contentMap, ptr.uid)) {
                clone.content = String(contentMap[ptr.uid] ?? '');
                restoredCount += 1;
            } else {
                missingCount += 1;
            }
            if (clone.extensions && typeof clone.extensions === 'object') {
                delete clone.extensions[SHARD_EXT_KEY];
                if (Object.keys(clone.extensions).length === 0) {
                    delete clone.extensions;
                }
            }
        }
        mergedEntries[key] = clone;
    }

    return {
        data: { ...shellBookData, entries: mergedEntries },
        restoredCount,
        missingCount,
    };
}

export function formatSnapshotReason(reason) {
    if (reason === 'before_rollback') return '回滚前自动备份';
    if (reason === 'before_import') return '覆盖导入前备份';
    return '修改前自动备份';
}

export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function createLruMap(maxSize = DEFAULT_HYDRATE_CACHE_SIZE) {
    const map = new Map();
    return {
        get(key) {
            if (!map.has(key)) return undefined;
            const val = map.get(key);
            map.delete(key);
            map.set(key, val);
            return val;
        },
        set(key, val) {
            if (map.has(key)) map.delete(key);
            map.set(key, val);
            while (map.size > maxSize) {
                const oldestKey = map.keys().next().value;
                map.delete(oldestKey);
            }
        },
        delete(key) {
            map.delete(key);
        },
        clear() {
            map.clear();
        },
        get size() {
            return map.size;
        },
    };
}

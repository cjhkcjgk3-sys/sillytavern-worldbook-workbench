/** Pure Chinese whole-word boundary & cross-work main-name disambiguation logic.
 * Zero DOM or SillyTavern module imports — safe to unit-test directly in Node.
 */

export const ID = 'worldbook_match_guard';
export const CHAT_META_KEY = 'wbw_match_guard';

export const DEFAULT_COLLAB_WHITELIST = Object.freeze([
    '2B',
    'A2',
    '时崎狂三',
    'BLACK★ROCK SHOOTER',
    '黑岩射手',
    '阿尔托莉雅',
    '阿尔托莉雅·潘德拉贡',
    'Saber',
    '亚瑟王',
    '骑士王',
]);

// Compact supplement for common RP titles/compounds that V8's Intl.Segmenter splits into single chars.
export const BUILTIN_COMPOUNDS = Object.freeze([
    '女仆长', '侍女长', '骑士长', '副团长', '团长', '队长', '舰队长',
    '执行官', '司令官', '副司令', '总指挥', '副会长', '学生会长',
    '热可可', '冰可可', '白百合', '黑百合', '主人公', '女主角', '男主角',
    '大小姐', '大姐头', '小公主', '二小姐', '三小姐',
]);

const WORK_SHORT_ALIASES = Object.freeze({
    '碧蓝航线': '碧蓝',
    '星穹铁道': '星铁',
    '崩坏3': '崩3',
    '少女前线2追放': '少前2',
    '战双帕弥什': '战双',
    '尘白禁区': '尘白',
    '明日方舟': '方舟',
    '蔚蓝档案': '蔚蓝',
});

export const DEFAULTS = Object.freeze({
    enabled: true,
    cjkWholeWord: true,
    disambiguate: true,
    contextWindow: 8,
    collabWhitelist: DEFAULT_COLLAB_WHITELIST,
    extraCompounds: Object.freeze([]),
});

const CJK_RE = /[\u4e00-\u9fff]/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;
const RX_LITERAL_RE = /^\/(.+)\/([gimsuy]*)$/;
const WORK_TAG_RE = /^\[([^\]]+)\]\s*(.+)$/;

let _segmenter = null;
function getSegmenter() {
    if (_segmenter !== null) return _segmenter || null;
    try {
        _segmenter = typeof Intl?.Segmenter === 'function'
            ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
            : false;
    } catch {
        _segmenter = false;
    }
    return _segmenter || null;
}

export function entryKey(world, uid) {
    return JSON.stringify([String(world ?? ''), String(uid ?? '')]);
}

export function parseWorkTag(comment) {
    const raw = String(comment ?? '').trim();
    const m = raw.match(WORK_TAG_RE);
    if (m) return { work: m[1].trim(), roleName: m[2].trim() };
    return { work: '', roleName: raw };
}

export function normalizeRoleName(name) {
    return String(name ?? '')
        .normalize('NFKC')
        .replace(/[\s·・•\-—_/:：、，,。.（）()[\]【】<>《》"'“”‘’「」『』]+/g, '')
        .toLowerCase();
}

function normalizeWordList(val, fallback = []) {
    if (!Array.isArray(val)) return [...fallback];
    const out = [];
    for (const item of val) {
        const s = String(item ?? '').trim();
        if (s && !out.includes(s)) out.push(s);
    }
    return out;
}

export function normalizeSettings(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const cw = Math.max(1, Math.min(50, Math.trunc(Number(src.contextWindow ?? DEFAULTS.contextWindow) || DEFAULTS.contextWindow)));
    return {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULTS.enabled,
        cjkWholeWord: typeof src.cjkWholeWord === 'boolean' ? src.cjkWholeWord : DEFAULTS.cjkWholeWord,
        disambiguate: typeof src.disambiguate === 'boolean' ? src.disambiguate : DEFAULTS.disambiguate,
        contextWindow: cw,
        collabWhitelist: Array.isArray(src.collabWhitelist)
            ? normalizeWordList(src.collabWhitelist, [])
            : [...DEFAULT_COLLAB_WHITELIST],
        extraCompounds: normalizeWordList(src.extraCompounds, []),
    };
}

export function normalizeChatMeta(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const workScope = normalizeWordList(src.workScope, []);
    const namePins = Object.create(null);
    if (src.namePins && typeof src.namePins === 'object') {
        for (const [k, v] of Object.entries(src.namePins)) {
            const nk = normalizeRoleName(k);
            const work = String(v ?? '').trim();
            if (nk && work) namePins[nk] = work;
        }
    }
    return { workScope, namePins };
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addDictTerm(termMap, term, ownerKey) {
    const t = String(term ?? '').trim();
    if (t.length < 2 || !CJK_RE.test(t) || RX_LITERAL_RE.test(t)) return;
    const prev = termMap.get(t);
    if (ownerKey === null) {
        // Built-in or user compound: global, never owned exclusively by one entry.
        termMap.set(t, null);
        return;
    }
    if (prev === null) return;
    if (!prev) {
        termMap.set(t, new Set([ownerKey]));
    } else {
        prev.add(ownerKey);
    }
}

/** Build a first-char indexed longest-first dictionary from enabled Worldbook entries + compounds. */
export function buildCustomDictionary(entries = [], extraCompounds = []) {
    const termMap = new Map();
    for (const word of BUILTIN_COMPOUNDS) addDictTerm(termMap, word, null);
    for (const word of extraCompounds) addDictTerm(termMap, word, null);

    for (const e of entries) {
        if (!e || e.disable) continue;
        const ok = entryKey(e.world, e.uid);
        const { roleName } = parseWorkTag(e.comment);
        addDictTerm(termMap, roleName, ok);
        if (Array.isArray(e.key)) {
            for (const k of e.key) addDictTerm(termMap, k, ok);
        }
    }

    const index = new Map();
    for (const [term, owners] of termMap.entries()) {
        const ch = term[0];
        let bucket = index.get(ch);
        if (!bucket) {
            bucket = [];
            index.set(ch, bucket);
        }
        bucket.push({ term, len: term.length, owners });
    }
    for (const bucket of index.values()) {
        bucket.sort((a, b) => b.len - a.len);
    }
    return index;
}

/** Collect word spans from Intl.Segmenter('zh-CN') + custom dictionary (excluding self-only terms). */
export function findCoveringSpans(text, dictIndex, selfEntryKey = null) {
    const spans = [];
    if (!text) return spans;

    const seg = getSegmenter();
    if (seg) {
        for (const part of seg.segment(text)) {
            if (part.isWordLike && part.segment.length >= 2) {
                spans.push([part.index, part.index + part.segment.length, part.segment]);
            }
        }
    }

    if (dictIndex && dictIndex.size > 0) {
        for (let i = 0; i < text.length; i++) {
            const bucket = dictIndex.get(text[i]);
            if (!bucket) continue;
            for (const item of bucket) {
                if (i + item.len > text.length) continue;
                if (text.startsWith(item.term, i)) {
                    // An entry's own longer alias (e.g. 约克城II) must never block itself.
                    if (selfEntryKey && item.owners !== null && item.owners.size === 1 && item.owners.has(selfEntryKey)) {
                        continue;
                    }
                    spans.push([i, i + item.len, item.term]);
                }
            }
        }
    }
    return spans;
}

/** Check whether a single Worldbook key hits `text` on a valid word boundary. */
export function checkKeyWholeWord(text, rawKey, spans = [], { caseSensitive = false } = {}) {
    const key = String(rawKey ?? '');
    if (!text || !key.trim()) return { rawHit: false, wholeHit: false, isRegex: false, blockedBy: '' };

    const rxMatch = key.match(RX_LITERAL_RE);
    if (rxMatch) {
        try {
            const rx = new RegExp(rxMatch[1], rxMatch[2]);
            const hit = rx.test(text);
            return { rawHit: hit, wholeHit: hit, isRegex: true, blockedBy: '' };
        } catch {
            return { rawHit: false, wholeHit: false, isRegex: true, blockedBy: '' };
        }
    }

    if (!CJK_RE.test(key)) {
        const hay = caseSensitive ? text : text.toLowerCase();
        const needle = caseSensitive ? key : key.toLowerCase();
        const rawHit = hay.includes(needle);
        if (!rawHit) return { rawHit: false, wholeHit: false, isRegex: false, blockedBy: '' };
        const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(key)}(?![A-Za-z0-9_])`, caseSensitive ? '' : 'i');
        const wholeHit = rx.test(text);
        return { rawHit: true, wholeHit, isRegex: false, blockedBy: wholeHit ? '' : key };
    }

    const hay = caseSensitive ? text : text.toLocaleLowerCase();
    const needle = caseSensitive ? key : key.toLocaleLowerCase();
    let from = 0;
    let rawHit = false;
    let firstBlockedBy = '';

    while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from);
        if (idx < 0) break;
        rawHit = true;
        const end = idx + needle.length;
        let covering = '';
        for (const [cs, ce, word] of spans) {
            if (cs <= idx && ce >= end && (ce - cs) > (end - idx)) {
                covering = word;
                break;
            }
        }
        if (!covering) {
            return { rawHit: true, wholeHit: true, isRegex: false, blockedBy: '' };
        }
        if (!firstBlockedBy) firstBlockedBy = covering;
        from = idx + 1;
    }

    return { rawHit, wholeHit: false, isRegex: false, blockedBy: firstBlockedBy };
}

/** In-memory per-chat work scope filter called on WORLDINFO_ENTRIES_LOADED.
 * Never disables entries that do not carry a `[作品名]` prefix.
 */
export function filterLoadedEntriesByScope(payload, chatMeta) {
    const scope = Array.isArray(chatMeta?.workScope) ? chatMeta.workScope : [];
    const scopeSet = scope.length ? new Set(scope) : null;
    const allEntries = [];
    const worksSet = new Set();
    let scopeBlockedCount = 0;

    if (payload && typeof payload === 'object') {
        for (const list of Object.values(payload)) {
            if (!Array.isArray(list)) continue;
            for (const e of list) {
                if (!e || typeof e !== 'object') continue;
                allEntries.push(e);
                const { work } = parseWorkTag(e.comment);
                if (!work) continue;
                worksSet.add(work);
                if (scopeSet && !e.disable && !scopeSet.has(work)) {
                    e.disable = true;
                    scopeBlockedCount += 1;
                }
            }
        }
    }

    return {
        allEntries,
        discoveredWorks: [...worksSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
        scopeBlockedCount,
    };
}

function collectRecentMessages(chat, limit) {
    const out = [];
    if (!Array.isArray(chat) || limit <= 0) return out;
    for (let i = chat.length - 1; i >= 0 && out.length < limit; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        out.push(String(m.mes ?? ''));
    }
    return out;
}

/** Check whether a plain text snippet contains a key (for unique-key disambiguation). */
function textHasRawKey(text, rawKey, caseSensitive = false) {
    const k = String(rawKey ?? '');
    if (!text || !k.trim()) return false;
    const rxMatch = k.match(RX_LITERAL_RE);
    if (rxMatch) {
        try { return new RegExp(rxMatch[1], rxMatch[2]).test(text); } catch { return false; }
    }
    if (!CJK_RE.test(k)) {
        const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(k)}(?![A-Za-z0-9_])`, caseSensitive ? '' : 'i');
        return rx.test(text);
    }
    const hay = caseSensitive ? text : text.toLocaleLowerCase();
    const needle = caseSensitive ? k : k.toLocaleLowerCase();
    return hay.includes(needle);
}

/** Pure combined guard run on WORLDINFO_SCAN_DONE.
 * Returns { dropKeys: Set<string>, cjkBlocked: Array, disambiguated: Array }.
 */
export function evaluateScanDone({
    acceptedEntries = [],
    allLoadedEntries = [],
    chat = [],
    settings = DEFAULTS,
    chatMeta = { workScope: [], namePins: {} },
    scanOptions = {},
    hostHints = [],
} = {}) {
    const dropKeys = new Set();
    const cjkBlocked = [];
    const disambiguated = [];

    if (!settings?.enabled) return { dropKeys, cjkBlocked, disambiguated };

    const uniqueAccepted = [];
    const seenKeys = new Set();
    for (const e of acceptedEntries) {
        if (!e || e.disable) continue;
        const ek = entryKey(e.world, e.uid);
        if (seenKeys.has(ek)) continue;
        seenKeys.add(ek);
        uniqueAccepted.push({ e, ek, ...parseWorkTag(e.comment) });
    }

    const defaultDepth = Math.max(1, Math.min(1000, Math.trunc(Number(scanOptions.scanDepth) || 2)));
    const defaultCS = Boolean(scanOptions.caseSensitive);

    let maxEntryDepth = defaultDepth;
    for (const item of uniqueAccepted) {
        const d = Math.max(1, Math.min(1000, Math.trunc(Number(item.e.scanDepth ?? defaultDepth) || defaultDepth)));
        if (d > maxEntryDepth) maxEntryDepth = d;
    }
    const msgLimit = Math.max(maxEntryDepth, Math.trunc(Number(settings.contextWindow) || 8));
    const recentMsgs = collectRecentMessages(chat, msgLimit);

    // Precompute dictionary & matched keys for green-light entries
    const dictSource = allLoadedEntries.length ? allLoadedEntries : acceptedEntries;
    const dictIndex = settings.cjkWholeWord ? buildCustomDictionary(dictSource, settings.extraCompounds) : null;
    const matchedKeysByEntry = new Map();

    // ---- Step A: Chinese Whole-Word Boundary Guard ----
    if (settings.cjkWholeWord && recentMsgs.length > 0) {
        for (const item of uniqueAccepted) {
            const { e, ek } = item;
            if (e.constant || e.vectorized) continue;
            const keys = Array.isArray(e.key) ? e.key : [];
            if (!keys.length) continue;

            const depth = Math.max(1, Math.min(recentMsgs.length, Math.trunc(Number(e.scanDepth ?? defaultDepth) || defaultDepth)));
            const cs = e.caseSensitive ?? defaultCS;
            let anyRegexHit = false;
            let anyRawHit = false;
            let anyWholeHit = false;
            let blockedKey = '';
            let blockedBy = '';
            const hitKeys = new Set();

            for (let j = 0; j < depth; j++) {
                const text = recentMsgs[j];
                if (!text) continue;
                const spans = findCoveringSpans(text, dictIndex, ek);
                for (const rawKey of keys) {
                    const res = checkKeyWholeWord(text, rawKey, spans, { caseSensitive: cs });
                    if (res.isRegex && res.rawHit) {
                        anyRegexHit = true;
                        hitKeys.add(String(rawKey));
                    } else if (res.rawHit) {
                        anyRawHit = true;
                        if (res.wholeHit) {
                            anyWholeHit = true;
                            hitKeys.add(String(rawKey));
                        } else if (!blockedKey) {
                            blockedKey = String(rawKey);
                            blockedBy = res.blockedBy;
                        }
                    }
                }
            }

            matchedKeysByEntry.set(ek, hitKeys);

            // Drop ONLY when chat clearly matched a non-boundary CJK substring and nothing else matched cleanly.
            // If anyRawHit === false, the entry was triggered externally (card desc / persona / recursion) -> KEEP.
            if (!anyRegexHit && anyRawHit && !anyWholeHit) {
                dropKeys.add(ek);
                cjkBlocked.push({
                    entryKey: ek,
                    comment: String(e.comment ?? ''),
                    key: blockedKey,
                    blockedBy,
                });
            }
        }
    } else {
        for (const item of uniqueAccepted) {
            const { e, ek } = item;
            if (e.constant || e.vectorized) continue;
            const keys = Array.isArray(e.key) ? e.key : [];
            const depth = Math.max(1, Math.min(recentMsgs.length, Math.trunc(Number(e.scanDepth ?? defaultDepth) || defaultDepth)));
            const cs = e.caseSensitive ?? defaultCS;
            const hitKeys = new Set();
            for (let j = 0; j < depth; j++) {
                const text = recentMsgs[j];
                for (const rawKey of keys) {
                    if (textHasRawKey(text, rawKey, cs)) hitKeys.add(String(rawKey));
                }
            }
            matchedKeysByEntry.set(ek, hitKeys);
        }
    }

    // ---- Step B: Cross-Work Main-Name Disambiguation ----
    if (settings.disambiguate) {
        const surviving = uniqueAccepted.filter(item => !dropKeys.has(item.ek) && !item.e.constant && !item.e.vectorized);
        const groups = new Map();
        for (const item of surviving) {
            if (!item.work || item.roleName.length < 2) continue;
            const norm = normalizeRoleName(item.roleName);
            if (!norm) continue;
            let list = groups.get(norm);
            if (!list) { list = []; groups.set(norm, list); }
            list.push(item);
        }

        const collabSet = new Set((settings.collabWhitelist ?? DEFAULT_COLLAB_WHITELIST).map(normalizeRoleName).filter(Boolean));
        const collidingGroups = [];
        const collidingKeys = new Set();
        for (const [norm, items] of groups.entries()) {
            const distinctWorks = new Set(items.map(x => x.work));
            if (distinctWorks.size < 2) continue;
            if (collabSet.has(norm)) continue;
            collidingGroups.push([norm, items]);
            for (const x of items) collidingKeys.add(x.ek);
        }

        if (collidingGroups.length > 0) {
            // Compute active work context scores
            const workScore = new Map();
            const addWorkScore = (w, pts) => {
                if (!w) return;
                workScore.set(w, (workScore.get(w) || 0) + pts);
            };
            for (const item of surviving) {
                if (item.work && !collidingKeys.has(item.ek)) addWorkScore(item.work, 30);
            }
            const ctxMsgs = recentMsgs.slice(0, Math.max(1, Math.trunc(Number(settings.contextWindow) || 8)));
            const allWorks = new Set(uniqueAccepted.map(x => x.work).filter(Boolean));
            const hintsJoined = Array.isArray(hostHints) ? hostHints.filter(Boolean).join('\n') : '';
            for (const w of allWorks) {
                const alias = WORK_SHORT_ALIASES[w];
                if (hintsJoined && (hintsJoined.includes(w) || (alias && hintsJoined.includes(alias)))) {
                    addWorkScore(w, 25);
                }
                for (const m of ctxMsgs) {
                    if (m.includes(w) || (alias && m.includes(alias))) addWorkScore(w, 20);
                }
            }

            const pins = chatMeta?.namePins || {};

            for (const [norm, items] of collidingGroups) {
                // Skip if every candidate's hit key is in collab whitelist
                const groupKeyOwners = new Map();
                for (const it of items) {
                    const rawKeys = Array.isArray(it.e.key) ? it.e.key : [];
                    for (const rk of rawKeys) {
                        const s = String(rk).trim();
                        if (!s) continue;
                        let os = groupKeyOwners.get(s);
                        if (!os) { os = new Set(); groupKeyOwners.set(s, os); }
                        os.add(it.ek);
                    }
                }

                const scored = items.map((it, order) => {
                    const isPinned = pins[norm] === it.work;
                    const hitKeys = matchedKeysByEntry.get(it.ek) || new Set();
                    let uniqueHit = false;
                    let sharedCollabHit = false;
                    for (const hk of hitKeys) {
                        const owners = groupKeyOwners.get(hk);
                        if (owners && owners.size === 1 && owners.has(it.ek)) {
                            uniqueHit = true;
                        }
                        if (collabSet.has(normalizeRoleName(hk))) {
                            sharedCollabHit = true;
                        }
                    }
                    const ctxPts = workScore.get(it.work) || 0;
                    const total = (isPinned ? 1000 : 0) + (uniqueHit ? 500 : 0) + ctxPts;
                    return { it, order, isPinned, uniqueHit, sharedCollabHit, ctxPts, total };
                });

                if (scored.every(s => s.sharedCollabHit)) continue;

                scored.sort((a, b) =>
                    b.total - a.total
                    || (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0)
                    || (b.uniqueHit ? 1 : 0) - (a.uniqueHit ? 1 : 0)
                    || b.ctxPts - a.ctxPts
                    || a.order - b.order
                );

                const winner = scored[0];
                const losers = scored.slice(1);
                for (const l of losers) dropKeys.add(l.it.ek);

                const reason = winner.isPinned
                    ? '本聊天固定偏好'
                    : winner.uniqueHit
                        ? '命中专属触发词'
                        : winner.ctxPts > 0
                            ? '当前作品上下文'
                            : '默认顺序';

                disambiguated.push({
                    normName: norm,
                    roleName: winner.it.roleName,
                    winner: { work: winner.it.work, comment: String(winner.it.e.comment ?? '') },
                    dropped: losers.map(l => ({ work: l.it.work, comment: String(l.it.e.comment ?? '') })),
                    reason,
                });
            }
        }
    }

    return { dropKeys, cjkBlocked, disambiguated };
}

/** Check whether a raw key contains any ASCII word char (used by unit tests/diagnostics). */
export function hasAsciiWordBoundary(text, word) {
    if (!text || !word) return false;
    const idx = text.indexOf(word);
    if (idx < 0) return false;
    const before = idx > 0 ? text[idx - 1] : '';
    const after = idx + word.length < text.length ? text[idx + word.length] : '';
    return !ASCII_WORD_CHAR_RE.test(before) && !ASCII_WORD_CHAR_RE.test(after);
}

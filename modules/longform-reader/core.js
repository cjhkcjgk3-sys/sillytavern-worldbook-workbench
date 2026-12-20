/**
 * C: Longform reading, bookmarks, intra-floor TOC, per-swipe reading progress,
 * preset-independent rule-versioned display filter, and cancellable cross-floor analytics.
 *
 * Strictly display-only for filtering: NEVER modifies `chat[i].mes`, `swipes`, or model prompt context.
 */

import { extractBodyScope, normalizeBodyRules } from '../../core/body-scope.js';
import { createAnchor, hashText, relocateAnchor } from '../../core/text-anchor.js';

export const READER_STORAGE_KEY = 'wbw_longform_reader_v1';

export const DEFAULT_ACTION_PATTERNS = Object.freeze([
    '叹了口气',
    '挑了挑眉',
    '垂下眼帘',
    '攥紧了拳',
    '微微点头',
    '摇了摇头',
    '嘴角勾起',
    '深吸一口气',
    '移开视线',
    '转身离开',
]);

export const DEFAULT_SENTENCE_PATTERNS = Object.freeze([
    { label: '仿佛…一般/一样', regex: /仿佛[^。！？!?\r\n]{1,24}(?:一般|一样)/g },
    { label: '像…一样/似的', regex: /像[^。！？!?\r\n]{1,24}(?:一样|似的)/g },
    { label: '不由得/下意识…', regex: /(?:不由得|下意识地?)[^，,。！？!?\r\n]{1,14}/g },
    { label: '空气中弥漫/充满…', regex: /空气(?:中|里)(?:弥漫|充满|浮动)着[^，,。！？!?\r\n]{1,16}/g },
]);

export const DEFAULT_MODIFIER_WORDS = Object.freeze([
    '微微', '轻轻', '缓缓', '淡淡', '静静', '忽然', '似乎', '仿佛', '几乎', '依然',
]);

function makeId(prefix = 'rd') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Generate intra-floor Table of Contents from Markdown headings, Chinese chapter/section titles,
 * scene dividers (`***`, `---`), or long-prose reading milestones (~1800 chars) for 10k-20k token floors.
 */
export function buildFloorToc(rawText, bodyRules = {}) {
    const text = typeof rawText === 'string' ? rawText : '';
    const scope = extractBodyScope(text, bodyRules);
    const items = [];
    const headingRe = /^(?:\s*)(#{1,4}\s+[^\r\n]+|第[零一二三四五六七八九十百千0-9]+[章节幕回卷篇][^\r\n]{0,32}|[一二三四五六七八九十]+、[^\r\n]{1,28}|【[^】\r\n]{1,24}】|(?:---|\*\*\*|===|＊＊＊)\s*)$/gm;

    let sceneIndex = 0;
    for (const seg of scope.bodyRanges) {
        const chunk = text.slice(seg.start, seg.end);
        headingRe.lastIndex = 0;
        let m;
        while ((m = headingRe.exec(chunk)) !== null) {
            const rawLine = m[1].trim();
            const rawStart = seg.start + m.index + (m[0].length - m[1].length);
            const rawEnd = rawStart + rawLine.length;
            const isDivider = /^(?:---|\*\*\*|===|＊＊＊)$/.test(rawLine);
            sceneIndex += 1;
            let previewAfter = '';
            if (isDivider) {
                const rest = text.slice(rawEnd, Math.min(text.length, rawEnd + 40)).trim().replace(/\s+/g, ' ');
                previewAfter = rest ? `：${rest.slice(0, 16)}…` : '';
            }
            items.push({
                id: `toc_${items.length + 1}`,
                kind: isDivider ? 'divider' : 'heading',
                title: isDivider ? `场景分隔 ${sceneIndex}${previewAfter}` : rawLine.replace(/^#{1,4}\s+/, '').trim(),
                quote: isDivider ? text.slice(rawEnd, Math.min(text.length, rawEnd + 18)).trim() || rawLine : rawLine.replace(/^#{1,4}\s+/, '').trim(),
                rawStart,
                rawEnd,
                ratio: text.length > 0 ? Number((rawStart / text.length).toFixed(3)) : 0,
            });
        }
    }

    // For long undivided prose (e.g. 7,000-15,000 CJK chars with no headings), add paragraph milestones every ~1800 chars.
    if (items.length === 0 && scope.bodyCharCount >= 1600) {
        let accum = 0;
        let nextMilestone = 0;
        let milestoneSeq = 0;
        for (const seg of scope.bodyRanges) {
            const chunk = text.slice(seg.start, seg.end);
            const paraRe = /^[^\r\n]+/gm;
            let pm;
            while ((pm = paraRe.exec(chunk)) !== null) {
                const line = pm[0].trim();
                if (!line) continue;
                if (accum >= nextMilestone) {
                    milestoneSeq += 1;
                    const rawStart = seg.start + pm.index;
                    const snippet = line.slice(0, 18);
                    items.push({
                        id: `toc_ms_${milestoneSeq}`,
                        kind: 'milestone',
                        title: `段落节点 ${milestoneSeq}：${snippet}${line.length > 18 ? '…' : ''}`,
                        quote: snippet,
                        rawStart,
                        rawEnd: rawStart + snippet.length,
                        ratio: text.length > 0 ? Number((rawStart / text.length).toFixed(3)) : 0,
                    });
                    nextMilestone = accum + 1800;
                }
                accum += line.length;
            }
        }
    }

    return items;
}

/**
 * Render a pure display-layer representation of `rawText` under `pinnedRules`:
 * non-body blocks are separated into `{ kind: 'body' | 'folded', text, label, rawStart, rawEnd }`
 * WITHOUT touching `message.mes`!
 */
export function buildFilteredDisplaySegments(rawText, pinnedRules = {}) {
    const text = typeof rawText === 'string' ? rawText : '';
    const scope = extractBodyScope(text, pinnedRules);
    if (!scope.excludedRanges.length) {
        return {
            rules: scope.rules,
            bodyCharCount: scope.bodyCharCount,
            foldedCount: 0,
            segments: [{ kind: 'body', text, rawStart: 0, rawEnd: text.length }],
        };
    }

    const segments = [];
    let cursor = 0;
    for (const ex of scope.excludedRanges) {
        if (ex.start > cursor) {
            segments.push({
                kind: 'body',
                text: text.slice(cursor, ex.start),
                rawStart: cursor,
                rawEnd: ex.start,
            });
        }
        const foldedSlice = text.slice(ex.start, ex.end);
        segments.push({
            kind: 'folded',
            label: ex.labels?.join(' / ') || ex.kind || '非正文',
            charCount: foldedSlice.length,
            text: foldedSlice,
            rawStart: ex.start,
            rawEnd: ex.end,
        });
        cursor = ex.end;
    }
    if (cursor < text.length) {
        segments.push({
            kind: 'body',
            text: text.slice(cursor),
            rawStart: cursor,
            rawEnd: text.length,
        });
    }

    return {
        rules: scope.rules,
        bodyCharCount: scope.bodyCharCount,
        foldedCount: scope.excludedRanges.length,
        segments,
    };
}

function normalizePeriod(sendDate) {
    if (!sendDate) return '未知';
    if (typeof sendDate === 'number' && Number.isFinite(sendDate)) {
        const d = new Date(sendDate);
        return Number.isNaN(d.getTime()) ? '未知' : d.toISOString().slice(0, 10);
    }
    const str = String(sendDate).trim();
    const isoMatch = str.match(/(\d{4})[-/年](\d{1,2})(?:[-/月](\d{1,2}))?/);
    if (isoMatch) {
        const y = isoMatch[1];
        const m = isoMatch[2].padStart(2, '0');
        const day = isoMatch[3] ? `-${isoMatch[3].padStart(2, '0')}` : '';
        return `${y}-${m}${day}`;
    }
    const parsed = Date.parse(str);
    if (!Number.isNaN(parsed)) {
        return new Date(parsed).toISOString().slice(0, 10);
    }
    return '未知';
}

export function extractMessageDimensionValue(dimension, { message, chatLabel = '', workName = '', presetFallback = '' }) {
    if (!message || typeof message !== 'object') return '未知';
    const swipeInfo = Array.isArray(message.swipe_info) && Number.isInteger(message.swipe_id)
        ? message.swipe_info[message.swipe_id]
        : null;
    switch (dimension) {
        case 'chat':
            return String(chatLabel || message.extra?.wbw_meta?.chatId || '').trim() || '未知';
        case 'work':
            return String(workName || message.extra?.wbw_meta?.work || '').trim() || '未知';
        case 'character':
            return String(message.name || message.ch_name || '').trim() || '未知';
        case 'preset':
            return String(
                swipeInfo?.extra?.wbw_preset
                || message.extra?.wbw_preset
                || message.extra?.preset
                || presetFallback
                || '',
            ).trim() || '未知';
        case 'model':
            return String(
                swipeInfo?.extra?.model
                || swipeInfo?.api
                || message.extra?.model
                || message.extra?.api
                || '',
            ).trim() || '未知';
        case 'period':
            return normalizePeriod(swipeInfo?.send_date ?? message.send_date);
        default:
            return '全部样本';
    }
}

function per10k(count, totalBodyChars) {
    if (!totalBodyChars || totalBodyChars <= 0) return 0;
    return Number(((count / totalBodyChars) * 10000).toFixed(2));
}

function countOccurrencesSimple(haystack, needle) {
    if (!haystack || !needle) return 0;
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, pos);
        if (idx < 0) break;
        count += 1;
        pos = idx + needle.length;
    }
    return count;
}

/**
 * Cancellable, time-sliced cross-floor prose analyzer (C3 & C02).
 * Compares word frequency, fixed phrases, paragraph openings, sentence patterns,
 * and character action repetition across `chat | work | character | preset | model | period`.
 */
export async function runCrossFloorBatchScan({
    records, // [{ scope, chatLabel, workName, mesId, message, bodyRules }]
    groupBy = 'preset', // 'chat' | 'work' | 'character' | 'preset' | 'model' | 'period'
    trackedWords = DEFAULT_MODIFIER_WORDS,
    actionPatterns = DEFAULT_ACTION_PATTERNS,
    includeUserMessages = false,
    countTokensAsync = null,
    tokenizerName = '未调用分词器（纯字符统计）',
    chunkBudgetMs = 14,
    yieldFn = () => new Promise(resolve => globalThis.setTimeout(resolve, 0)),
    onProgress = null,
    signal = null,
}) {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const buckets = new Map();
    const list = Array.isArray(records) ? records : [];
    const words = [...new Set([...trackedWords].map(w => String(w ?? '').trim()).filter(Boolean))];
    const actions = [...new Set([...actionPatterns].map(w => String(w ?? '').trim()).filter(Boolean))];

    function ensureBucket(key) {
        if (!buckets.has(key)) {
            buckets.set(key, {
                groupKey: key,
                sampleFloors: 0,
                totalRawChars: 0,
                totalBodyChars: 0,
                totalTokens: countTokensAsync ? 0 : null,
                wordCounts: new Map(),
                openingCounts: new Map(),
                patternCounts: new Map(),
                actionCounts: new Map(),
                phrase4Counts: new Map(),
            });
        }
        return buckets.get(key);
    }

    let sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let scannedFloors = 0;

    for (let idx = 0; idx < list.length; idx++) {
        if (signal?.aborted) {
            return {
                cancelled: true,
                scannedFloors,
                totalRecords: list.length,
                elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt),
                tokenizerName,
                groups: [],
            };
        }

        const item = list[idx];
        const msg = item?.message;
        if (!msg || typeof msg.mes !== 'string' || msg.is_system) continue;
        if (!includeUserMessages && msg.is_user) continue;

        const dimKey = extractMessageDimensionValue(groupBy, {
            message: msg,
            chatLabel: item.chatLabel,
            workName: item.workName,
            presetFallback: item.presetFallback,
        });
        const bucket = ensureBucket(dimKey);
        const bodyScope = extractBodyScope(msg.mes, item.bodyRules || {});
        const body = bodyScope.plainBody;

        bucket.sampleFloors += 1;
        bucket.totalRawChars += msg.mes.length;
        bucket.totalBodyChars += bodyScope.bodyCharCount;
        scannedFloors += 1;

        if (typeof countTokensAsync === 'function' && body.length > 0) {
            const tok = await countTokensAsync(body);
            if (Number.isFinite(tok)) bucket.totalTokens += tok;
        }

        // 1. Tracked words
        for (const w of words) {
            const c = countOccurrencesSimple(body, w);
            if (c > 0) bucket.wordCounts.set(w, (bucket.wordCounts.get(w) ?? 0) + c);
        }

        // 2. Character action repetition
        for (const act of actions) {
            const c = countOccurrencesSimple(body, act);
            if (c > 0) bucket.actionCounts.set(act, (bucket.actionCounts.get(act) ?? 0) + c);
        }

        // 3. Sentence patterns
        for (const pat of DEFAULT_SENTENCE_PATTERNS) {
            const rx = new RegExp(pat.regex.source, pat.regex.flags);
            let count = 0;
            while (rx.exec(body) !== null) count += 1;
            if (count > 0) bucket.patternCounts.set(pat.label, (bucket.patternCounts.get(pat.label) ?? 0) + count);
        }

        // 4. Paragraph openings (2-3 CJK chars at line start)
        const lines = body.split(/\r?\n/);
        for (const line of lines) {
            const clean = line.replace(/^[\s\u3000"“「『]+/, '');
            const m = clean.match(/^[\u4e00-\u9fa5]{2,3}/);
            if (m) {
                const p = m[0];
                bucket.openingCounts.set(p, (bucket.openingCounts.get(p) ?? 0) + 1);
            }
        }

        // 5. Fixed 4-char CJK phrases (bounded per message to stay O(N) fast even on 20k token floors)
        const cjkRuns = body.match(/[\u4e00-\u9fa5]{4,16}/g) || [];
        for (const run of cjkRuns) {
            const limit = Math.min(run.length - 4, 12);
            for (let k = 0; k <= limit; k += 2) {
                const g = run.slice(k, k + 4);
                bucket.phrase4Counts.set(g, (bucket.phrase4Counts.get(g) ?? 0) + 1);
            }
        }

        onProgress?.({ scannedFloors, currentIndex: idx + 1, totalRecords: list.length });

        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - sliceStart >= chunkBudgetMs) {
            await yieldFn();
            sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        }
    }

    const formatTopMap = (map, totalChars, minCount = 1, topN = 8) =>
        [...map.entries()]
            .filter(([, count]) => count >= minCount)
            .sort((a, b) => b[1] - a[1])
            .slice(0, topN)
            .map(([term, rawCount]) => ({
                term,
                rawCount,
                per10k: per10k(rawCount, totalChars),
            }));

    const groups = [...buckets.values()].map(b => ({
        groupKey: b.groupKey,
        sampleFloors: b.sampleFloors,
        totalRawChars: b.totalRawChars,
        totalBodyChars: b.totalBodyChars,
        totalTokens: b.totalTokens,
        words: formatTopMap(b.wordCounts, b.totalBodyChars, 1, 10),
        fixedPhrases: formatTopMap(b.phrase4Counts, b.totalBodyChars, 3, 8),
        openings: formatTopMap(b.openingCounts, b.totalBodyChars, 2, 8),
        sentencePatterns: formatTopMap(b.patternCounts, b.totalBodyChars, 1, 8),
        characterActions: formatTopMap(b.actionCounts, b.totalBodyChars, 1, 8),
    })).sort((a, b) => b.totalBodyChars - a.totalBodyChars);

    const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt);
    return {
        cancelled: false,
        groupBy,
        scannedFloors,
        totalRecords: list.length,
        elapsedMs,
        tokenizerName,
        groups,
    };
}

function defaultReaderState() {
    return {
        version: 1,
        preferences: {
            readingMode: false,
            displayScope: 'full_message', // 'full_message' | 'body_only'
            fontFamily: 'default', // 'default' | 'serif' | 'sans'
            fontScale: 1,
            lineHeight: 1.8,
            activeProfileId: 'default',
            showFloorEntry: true,
        },
        filterProfiles: [
            {
                id: 'default',
                name: '通用小说过滤（备注/表格/摘要/思维标签）',
                rules: normalizeBodyRules(),
            },
        ],
        // Keyed by `${scope}::${mesId}::${swipeId}` -> { profileId, profileName, presetName, rules, pinnedAt, source: 'generated'|'manual' }
        floorRuleBindings: {},
        // Keyed by `${scope}::${mesId}::${swipeId}` -> { ratio, rawStart, quote, updatedAt }
        readingProgress: {},
        bookmarks: [],
    };
}

/**
 * Persistent store for preset-independent filter profiles, per-(floor, swipe) rule bindings,
 * bookmarks, and per-(floor, swipe) reading progress.
 */
export function createLongformReaderStore({ storage = null, onChange = null } = {}) {
    let state = loadState();

    function loadState() {
        try {
            const raw = storage?.getItem?.(READER_STORAGE_KEY);
            if (!raw) return defaultReaderState();
            const parsed = JSON.parse(raw);
            const base = defaultReaderState();
            const profiles = Array.isArray(parsed.filterProfiles) && parsed.filterProfiles.length
                ? parsed.filterProfiles.map(p => ({
                    id: String(p.id || makeId('prof')),
                    name: String(p.name || '自定义过滤规则'),
                    rules: normalizeBodyRules(p.rules || {}),
                }))
                : base.filterProfiles;
            return {
                version: 1,
                preferences: { ...base.preferences, ...(parsed.preferences || {}) },
                filterProfiles: profiles,
                floorRuleBindings: parsed.floorRuleBindings && typeof parsed.floorRuleBindings === 'object'
                    ? parsed.floorRuleBindings
                    : {},
                readingProgress: parsed.readingProgress && typeof parsed.readingProgress === 'object'
                    ? parsed.readingProgress
                    : {},
                bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
            };
        } catch {
            return defaultReaderState();
        }
    }

    function persist() {
        try {
            storage?.setItem?.(READER_STORAGE_KEY, JSON.stringify(state));
        } catch {}
        onChange?.(state);
    }

    const slotKey = (scope, mesId, swipeId = 0) => `${String(scope ?? '')}::${Number(mesId)}::${Number(swipeId ?? 0)}`;

    function updatePreferences(patch = {}) {
        state.preferences = { ...state.preferences, ...patch };
        persist();
        return state.preferences;
    }

    function upsertFilterProfile({ id, name, excludeTags, excludeMarkdownTables = true, customPatterns = [] }) {
        const cleanName = String(name ?? '').trim() || '自定义过滤规则';
        const rules = normalizeBodyRules({ excludeTags, excludeMarkdownTables, customPatterns });
        const profileId = id ? String(id) : makeId('prof');
        const idx = state.filterProfiles.findIndex(p => p.id === profileId);
        const record = { id: profileId, name: cleanName, rules };
        if (idx >= 0) state.filterProfiles[idx] = record;
        else state.filterProfiles.push(record);
        persist();
        return record;
    }

    function getActiveProfile() {
        return state.filterProfiles.find(p => p.id === state.preferences.activeProfileId) ?? state.filterProfiles[0];
    }

    /**
     * Pin immutable generation-time filter rules onto `(scope, mesId, swipeId)` so later preset/profile switches
     * NEVER alter how earlier floors fold their non-body content!
     */
    function bindFloorRuleSnapshot({ scope, mesId, swipeId = 0, profileId = null, presetName = '', source = 'generated' }) {
        const prof = (profileId ? state.filterProfiles.find(p => p.id === profileId) : null) ?? getActiveProfile();
        const key = slotKey(scope, mesId, swipeId);
        const snapshot = {
            profileId: prof.id,
            profileName: prof.name,
            presetName: String(presetName ?? ''),
            rules: structuredClone(prof.rules),
            source,
            pinnedAt: Date.now(),
        };
        state.floorRuleBindings[key] = snapshot;
        persist();
        return snapshot;
    }

    function resolveFloorRule({ scope, mesId, swipeId = 0 }) {
        const key = slotKey(scope, mesId, swipeId);
        const pinned = state.floorRuleBindings[key];
        if (pinned && pinned.rules) {
            return {
                hasPinnedRecord: true,
                source: pinned.source || 'generated',
                profileId: pinned.profileId,
                profileName: pinned.profileName,
                presetName: pinned.presetName || '',
                rules: normalizeBodyRules(pinned.rules),
            };
        }
        const fallback = getActiveProfile();
        return {
            hasPinnedRecord: false,
            source: 'unrecorded_fallback',
            profileId: fallback.id,
            profileName: fallback.name,
            presetName: '',
            rules: normalizeBodyRules(fallback.rules),
        };
    }

    function clearFloorRuleBinding({ scope, mesId, swipeId = 0 }) {
        const key = slotKey(scope, mesId, swipeId);
        delete state.floorRuleBindings[key];
        persist();
    }

    // --- Bookmarks ---
    function addBookmark({ anchor, note = '', label = '', characterName = '' }) {
        if (!anchor || !anchor.quote) throw new Error('书签缺少有效的正文锚点。');
        const item = {
            id: makeId('bm'),
            label: String(label || anchor.quote.slice(0, 24)).trim(),
            note: String(note ?? '').trim(),
            characterName: String(characterName ?? ''),
            anchor: structuredClone(anchor),
            createdAt: Date.now(),
        };
        state.bookmarks.unshift(item);
        persist();
        return item;
    }

    function updateBookmark(id, patch = {}) {
        const bm = state.bookmarks.find(b => b.id === id);
        if (!bm) return null;
        if (patch.note !== undefined) bm.note = String(patch.note).trim();
        if (patch.label !== undefined) bm.label = String(patch.label).trim() || bm.label;
        persist();
        return bm;
    }

    function deleteBookmark(id) {
        const before = state.bookmarks.length;
        state.bookmarks = state.bookmarks.filter(b => b.id !== id);
        if (state.bookmarks.length !== before) {
            persist();
            return true;
        }
        return false;
    }

    function searchBookmarks(query = '', scopeFilter = '') {
        const q = String(query ?? '').trim().toLowerCase();
        return state.bookmarks.filter(bm => {
            if (scopeFilter && bm.anchor?.scope && bm.anchor.scope !== scopeFilter) return false;
            if (!q) return true;
            return [bm.label, bm.note, bm.anchor?.quote, bm.characterName, `#${bm.anchor?.mesId}`]
                .filter(Boolean)
                .join(' ')
                .toLowerCase()
                .includes(q);
        });
    }

    function locateBookmark(id, { chat = [], scope = '' } = {}) {
        const bm = state.bookmarks.find(b => b.id === id);
        if (!bm) return { ok: false, reason: '未找到该书签。' };
        return {
            bookmark: bm,
            relocation: relocateAnchor(bm.anchor, { chat, scope }),
        };
    }

    function exportSelectedBookmarks(selectedIds = null) {
        const list = state.bookmarks.filter(b => !selectedIds || selectedIds.has(b.id));
        const lines = [
            '# 酒馆工作台 · 阅读书签导出',
            `共 ${list.length} 条书签`,
            '',
            ...list.map((b, i) => [
                `## ${i + 1}. ${b.label}（#${b.anchor?.mesId} 楼 · 备选 ${(b.anchor?.swipeId ?? 0) + 1}）`,
                b.note ? `备注：${b.note}` : '',
                `> ${b.anchor?.quote ?? ''}`,
                '',
            ].filter(Boolean).join('\n')),
        ];
        return {
            count: list.length,
            markdown: lines.join('\n'),
            json: JSON.stringify({ schema: 'wbw-bookmarks-v1', bookmarks: list }, null, 2),
        };
    }

    // --- Reading Progress per `(scope, mesId, swipeId)` ---
    function saveReadingProgress({ scope, mesId, swipeId = 0, rawText = '', rawStart = 0, ratio = 0 }) {
        const key = slotKey(scope, mesId, swipeId);
        const text = typeof rawText === 'string' ? rawText : '';
        const clampedStart = Math.max(0, Math.min(Math.max(0, text.length - 1), Math.trunc(rawStart)));
        const quote = text ? text.slice(clampedStart, Math.min(text.length, clampedStart + 24)).trim() : '';
        let anchor = null;
        if (quote && text.length > clampedStart) {
            const qStart = text.indexOf(quote, clampedStart);
            if (qStart >= 0) {
                anchor = createAnchor({
                    scope,
                    mesId,
                    swipeId,
                    rawText: text,
                    rawStart: qStart,
                    rawEnd: qStart + quote.length,
                });
            }
        }
        const entry = {
            scope: String(scope ?? ''),
            mesId: Number(mesId),
            swipeId: Number(swipeId ?? 0),
            rawHash: hashText(text),
            rawStart: clampedStart,
            ratio: Math.max(0, Math.min(1, Number(ratio) || 0)),
            quote,
            anchor,
            updatedAt: Date.now(),
        };
        state.readingProgress[key] = entry;
        persist();
        return entry;
    }

    function getReadingProgress({ scope, mesId, swipeId = 0 }) {
        return state.readingProgress[slotKey(scope, mesId, swipeId)] ?? null;
    }

    return {
        get state() { return state; },
        updatePreferences,
        upsertFilterProfile,
        getActiveProfile,
        bindFloorRuleSnapshot,
        resolveFloorRule,
        clearFloorRuleBinding,
        addBookmark,
        updateBookmark,
        deleteBookmark,
        searchBookmarks,
        locateBookmark,
        exportSelectedBookmarks,
        saveReadingProgress,
        getReadingProgress,
    };
}

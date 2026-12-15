/**
 * A1: Pure prose-review, personal lexicon, positive/negative sample store,
 * local heuristic discovery, and previewable export engine.
 *
 * Strictly zero model requests during routine scanning; never mutates `message.mes`.
 */

import { extractBodyScope, normalizeBodyRules, SEGMENT_SEPARATOR } from '../../core/body-scope.js';
import { createAnchor, relocateAnchor } from '../../core/text-anchor.js';

export const STORAGE_KEY = 'wbw_prose_review_v1';

export const MARK_CATEGORIES = Object.freeze({
    dislike: { id: 'dislike', label: '不喜欢', side: 'negative', lane: 'aesthetic', tone: 'warn' },
    overused: { id: 'overused', label: '使用太频繁', side: 'negative', lane: 'aesthetic', tone: 'warn' },
    typo_grammar: { id: 'typo_grammar', label: '疑似错字或病句', side: 'negative', lane: 'objective', tone: 'danger' },
    ooc: { id: 'ooc', label: '人物表现不对', side: 'negative', lane: 'character', tone: 'danger' },
    contradiction: { id: 'contradiction', label: '前后矛盾', side: 'negative', lane: 'character', tone: 'danger' },
    favorite: { id: 'favorite', label: '佳句', side: 'positive', lane: 'positive', tone: 'ok' },
});

export const POSITIVE_DIMENSIONS = Object.freeze([
    '对白',
    '动作',
    '心理',
    '人物性格',
    '节奏',
    '氛围描写',
]);

export const REMINDER_MODES = Object.freeze({
    strong: { id: 'strong', label: '强提醒' },
    light: { id: 'light', label: '轻提醒' },
    frequency: { id: 'frequency', label: '按频率提醒' },
    context: { id: 'context', label: '结合场景复核' },
});

export const EXAMPLE_LEXICON_PACK = Object.freeze([
    {
        id: 'ex_kuagu',
        word: '胯骨',
        kind: 'word',
        category: '个人审美·部位',
        lane: 'aesthetic',
        mode: 'light',
        minHits: 1,
        exceptions: [],
        sceneKeywords: ['骨折', '解剖', '医护', '伤情'],
        note: '示例：高频身体部位描写提醒（个人审美，非禁词）',
        isExample: true,
        enabled: true,
    },
    {
        id: 'ex_jigu',
        word: '脊骨',
        kind: 'word',
        category: '个人审美·部位',
        lane: 'aesthetic',
        mode: 'light',
        minHits: 1,
        exceptions: [],
        sceneKeywords: ['骨折', '医疗', '解剖'],
        note: '示例：背部或发凉套话提醒（个人审美，非禁词）',
        isExample: true,
        enabled: true,
    },
    {
        id: 'ex_gaoyadianliu',
        word: '高压电流',
        kind: 'phrase',
        category: '修辞与场景复核',
        lane: 'aesthetic',
        mode: 'context',
        minHits: 1,
        exceptions: [],
        sceneKeywords: ['电工', '电压', '配电', '触电', '变电', '电路', '绝缘', '电缆', '千伏', '检修'],
        note: '示例：请结合上下文判断是真实电气场景还是情绪触电比喻',
        isExample: true,
        enabled: true,
    },
    {
        id: 'ex_yanhuoqi',
        word: '烟火气',
        kind: 'word',
        category: '高频氛围词',
        lane: 'aesthetic',
        mode: 'light',
        minHits: 1,
        exceptions: [],
        sceneKeywords: [],
        note: '示例：氛围套话轻提醒',
        isExample: true,
        enabled: true,
    },
    {
        id: 'ex_weiwei',
        word: '微微',
        kind: 'word',
        category: '高频修饰语',
        lane: 'aesthetic',
        mode: 'frequency',
        minHits: 3,
        exceptions: [],
        sceneKeywords: [],
        note: '示例：单楼正文达到 3 次再提醒，少量正常使用不打扰',
        isExample: true,
        enabled: true,
    },
    {
        id: 'ex_zuijiao',
        word: '嘴角勾起一抹',
        kind: 'phrase',
        category: '神态动作套话',
        lane: 'aesthetic',
        mode: 'strong',
        minHits: 1,
        exceptions: [],
        sceneKeywords: [],
        note: '示例：常见神态模板强提醒',
        isExample: true,
        enabled: true,
    },
]);

const BUILTIN_MODIFIERS = ['轻轻', '缓缓', '淡淡', '静静', '忽然', '仿佛', '似乎', '不由得', '下意识'];

function makeId(prefix = 'pr') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseList(val) {
    if (Array.isArray(val)) return [...new Set(val.map(x => String(x ?? '').trim()).filter(Boolean))];
    if (typeof val === 'string') {
        return [...new Set(val.split(/[,，、;；\n]+/).map(x => x.trim()).filter(Boolean))];
    }
    return [];
}

export function normalizeLexiconRule(input = {}) {
    const word = String(input.word ?? input.pattern ?? '').trim();
    if (!word) throw new Error('词库词条不能为空。');
    const rawMode = String(input.mode ?? (Number(input.minHits) > 1 ? 'frequency' : 'light'));
    const mode = REMINDER_MODES[rawMode] ? rawMode : 'light';
    const minHits = Math.max(1, Math.min(999, Math.trunc(Number(input.minHits) || (mode === 'frequency' ? 3 : 1))));
    const kind = ['word', 'phrase', 'pattern'].includes(input.kind)
        ? input.kind
        : (word.includes('*') || /^\/.+\/[gimsu]*$/.test(word) ? 'pattern' : (word.length >= 4 ? 'phrase' : 'word'));
    const lane = input.lane === 'objective' ? 'objective' : 'aesthetic';
    return {
        id: String(input.id || makeId('rule')),
        word,
        kind,
        category: String(input.category || (lane === 'objective' ? '错字与语病' : '个人审美')).trim(),
        lane,
        mode,
        minHits,
        exceptions: parseList(input.exceptions),
        sceneKeywords: parseList(input.sceneKeywords),
        note: String(input.note ?? '').trim(),
        enabled: input.enabled !== false,
        isExample: Boolean(input.isExample),
    };
}

function sliceContextAround(rawText, rawStart, rawEnd, radius = 24) {
    const leftStart = Math.max(0, rawStart - radius);
    const rightEnd = Math.min(rawText.length, rawEnd + radius);
    const before = rawText.slice(leftStart, rawStart).replace(/\r?\n/g, '↵');
    const quote = rawText.slice(rawStart, rawEnd);
    const after = rawText.slice(rawEnd, rightEnd).replace(/\r?\n/g, '↵');

    // Extract enclosing sentence/line for scene/exception verification
    let lineStart = rawStart;
    while (lineStart > 0 && !/[\r\n。！？!?]/.test(rawText[lineStart - 1])) lineStart--;
    let lineEnd = rawEnd;
    while (lineEnd < rawText.length && !/[\r\n。！？!?]/.test(rawText[lineEnd])) lineEnd++;
    if (lineEnd < rawText.length && /[。！？!?]/.test(rawText[lineEnd])) lineEnd++;
    const sentence = rawText.slice(lineStart, lineEnd).trim();

    return { before, quote, after, sentence };
}

function compileRuleMatcher(rule) {
    const w = rule.word;
    const rxLiteral = w.match(/^\/(.+)\/([gimsu]*)$/);
    if (rxLiteral) {
        const flags = rxLiteral[2].includes('g') ? rxLiteral[2] : `${rxLiteral[2]}g`;
        return new RegExp(rxLiteral[1], flags);
    }
    if (rule.kind === 'pattern' && w.includes('*')) {
        const parts = w.split('*').map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        return new RegExp(parts.join('[^\\r\\n。！？!?，,；;\\u0000]{0,12}?'), 'gi');
    }
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'gi');
}

function isOccurrenceIgnored(ignoredList, { scope, mesId, swipeId, rawStart, rawEnd, quote, sentence, ruleKey }) {
    if (!Array.isArray(ignoredList) || !ignoredList.length) return false;
    for (const ig of ignoredList) {
        if (ig.ruleKey && ruleKey && ig.ruleKey !== ruleKey) continue;
        if (ig.scope && scope && ig.scope !== scope) continue;
        if (Number.isInteger(ig.mesId) && Number.isInteger(mesId) && ig.mesId !== mesId) continue;
        if (Number.isInteger(ig.swipeId) && Number.isInteger(swipeId) && ig.swipeId !== swipeId) continue;
        if (ig.quote !== quote) continue;
        if (Number.isInteger(ig.rawStart) && ig.rawStart === rawStart && ig.rawEnd === rawEnd) return true;
        if (ig.sentence && sentence && ig.sentence === sentence) return true;
    }
    return false;
}

/**
 * Scan message body (excluding non-body tags/tables) against active lexicon rules and optional local heuristics.
 * Strictly zero network/model requests.
 */
export function analyzeMessageBody(rawText, {
    bodyRules = {},
    rules = [],
    useExampleLexicon = false,
    enableHeuristics = true,
    ignoredOccurrences = [],
    scope = '',
    mesId = 0,
    swipeId = 0,
} = {}) {
    const text = typeof rawText === 'string' ? rawText : '';
    const bodyScope = extractBodyScope(text, bodyRules);
    const activeRules = [
        ...(useExampleLexicon ? EXAMPLE_LEXICON_PACK.map(normalizeLexiconRule) : []),
        ...rules.map(normalizeLexiconRule),
    ].filter(r => r.enabled);

    // Deduplicate rules by word+mode if user promoted an example into personal rules
    const dedupedRules = [];
    const seenRuleSig = new Set();
    for (const r of activeRules) {
        const sig = `${r.word.toLowerCase()}::${r.kind}`;
        if (seenRuleSig.has(sig) && r.isExample) continue;
        seenRuleSig.add(sig);
        dedupedRules.push(r);
    }

    const groups = [];
    const coveredWords = new Set();

    for (const rule of dedupedRules) {
        let rx;
        try {
            rx = compileRuleMatcher(rule);
        } catch {
            continue;
        }
        const occurrences = [];
        let exemptedCount = 0;
        let ignoredCount = 0;
        let match;
        let rawSeq = 0;

        while ((match = rx.exec(bodyScope.searchableBody)) !== null) {
            const matchedStr = match[0];
            if (!matchedStr.length) {
                if (rx.lastIndex === match.index) rx.lastIndex++;
                continue;
            }
            if (matchedStr.includes(SEGMENT_SEPARATOR)) continue;
            const mapped = bodyScope.mapProjectedRangeToRaw(match.index, match.index + matchedStr.length);
            if (!mapped) continue;

            rawSeq += 1;
            const ctxSlice = sliceContextAround(text, mapped.rawStart, mapped.rawEnd);
            const ruleKey = `lex:${rule.word}`;

            // Explicit exception skip (when user configured hard exceptions on a non-context rule)
            const matchedException = rule.exceptions.find(ex => ex && ctxSlice.sentence.includes(ex));
            if (matchedException && rule.mode !== 'context') {
                exemptedCount += 1;
                continue;
            }

            if (isOccurrenceIgnored(ignoredOccurrences, {
                scope,
                mesId,
                swipeId,
                rawStart: mapped.rawStart,
                rawEnd: mapped.rawEnd,
                quote: ctxSlice.quote,
                sentence: ctxSlice.sentence,
                ruleKey,
            })) {
                ignoredCount += 1;
                continue;
            }

            const matchedSceneCue = [...rule.sceneKeywords, ...rule.exceptions].find(kw => kw && ctxSlice.sentence.includes(kw));
            let reason = '';
            let contextCue = null;
            if (rule.mode === 'context') {
                contextCue = matchedSceneCue || null;
                reason = matchedSceneCue
                    ? `结合场景复核：同句出现「${matchedSceneCue}」，可能是真实场景用语，请结合上下文确认（可仅忽略本处）`
                    : '结合场景复核：未见现实专业场景词，请结合上下文判断是否为套话比喻';
            } else if (rule.mode === 'frequency' || rule.minHits > 1) {
                reason = `按频率提醒：正文达到阈值（≥${rule.minHits} 次）`;
            } else if (rule.mode === 'strong') {
                reason = `强提醒（${rule.category}）`;
            } else {
                reason = `轻提醒（${rule.category}）`;
            }
            if (rule.note) reason += ` · ${rule.note}`;

            occurrences.push({
                rawStart: mapped.rawStart,
                rawEnd: mapped.rawEnd,
                quote: ctxSlice.quote,
                before: ctxSlice.before,
                after: ctxSlice.after,
                sentence: ctxSlice.sentence,
                occurrenceOneBased: rawSeq,
                contextCue,
                reason,
                ruleKey,
            });
        }

        const effectiveMin = Math.max(1, rule.minHits);
        if (occurrences.length >= effectiveMin) {
            coveredWords.add(rule.word);
            groups.push({
                groupId: `rule:${rule.id}`,
                source: 'lexicon',
                ruleId: rule.id,
                ruleKey: `lex:${rule.word}`,
                word: rule.word,
                category: rule.category,
                lane: rule.lane,
                mode: rule.mode,
                modeLabel: REMINDER_MODES[rule.mode]?.label ?? '提醒',
                minHits: effectiveMin,
                count: occurrences.length,
                ignoredCount,
                exemptedCount,
                note: rule.note,
                disclaimer: '词形命中仅供个人审校参考，不等于错别字或文风不合格。',
                occurrences,
            });
        }
    }

    const heuristicGroups = enableHeuristics
        ? discoverLocalHeuristics(text, bodyScope, { coveredWords, ignoredOccurrences, scope, mesId, swipeId })
        : [];

    return {
        bodyScope: {
            rawLength: bodyScope.rawLength,
            bodyCharCount: bodyScope.bodyCharCount,
            bodyRanges: bodyScope.bodyRanges,
            excludedRanges: bodyScope.excludedRanges,
            ruleId: bodyScope.rules.ruleId,
        },
        groups: [...groups, ...heuristicGroups],
        lexiconGroups: groups,
        heuristicGroups,
        totalHitGroups: groups.length + heuristicGroups.length,
        totalOccurrences: [...groups, ...heuristicGroups].reduce((acc, g) => acc + g.count, 0),
    };
}

export function discoverLocalHeuristics(rawText, bodyScope, {
    coveredWords = new Set(),
    ignoredOccurrences = [],
    scope = '',
    mesId = 0,
    swipeId = 0,
    minOpeningRepeats = 3,
    minPhraseRepeats = 3,
    minModifierRepeats = 4,
} = {}) {
    const out = [];

    // 1. Paragraph-opening template discovery (段首模板)
    const paraOpenings = new Map();
    for (const seg of bodyScope.bodyRanges) {
        const chunk = rawText.slice(seg.start, seg.end);
        const lineRe = /^[^\r\n]+/gm;
        let m;
        while ((m = lineRe.exec(chunk)) !== null) {
            const line = m[0];
            const leadingSpaces = line.match(/^[\s\u3000"“「『]+/)?.[0]?.length ?? 0;
            const clean = line.slice(leadingSpaces);
            const prefixMatch = clean.match(/^[\u4e00-\u9fa5]{2,4}/);
            if (!prefixMatch) continue;
            const prefix = prefixMatch[0];
            if (coveredWords.has(prefix)) continue;
            const rawStart = seg.start + m.index + leadingSpaces;
            const rawEnd = rawStart + prefix.length;
            if (!paraOpenings.has(prefix)) paraOpenings.set(prefix, []);
            paraOpenings.get(prefix).push({ rawStart, rawEnd });
        }
    }
    for (const [prefix, locs] of paraOpenings.entries()) {
        if (locs.length < minOpeningRepeats) continue;
        const ruleKey = `heur:opening:${prefix}`;
        const occurrences = locs
            .map((loc, i) => {
                const ctxSlice = sliceContextAround(rawText, loc.rawStart, loc.rawEnd);
                return {
                    ...loc,
                    ...ctxSlice,
                    occurrenceOneBased: i + 1,
                    ruleKey,
                    reason: `本地发现段首重复模板：${locs.length} 个段落以「${prefix}…」开头`,
                };
            })
            .filter(occ => !isOccurrenceIgnored(ignoredOccurrences, { scope, mesId, swipeId, ...occ }));
        if (occurrences.length >= minOpeningRepeats) {
            coveredWords.add(prefix);
            out.push({
                groupId: ruleKey,
                source: 'heuristic',
                heuristicKind: 'opening_template',
                ruleKey,
                word: `${prefix}…（段首）`,
                rawWord: prefix,
                category: '本地发现·段首模板',
                lane: 'aesthetic',
                mode: 'frequency',
                modeLabel: '本地发现',
                minHits: minOpeningRepeats,
                count: occurrences.length,
                occurrences,
            });
        }
    }

    // 2. High-frequency modifier discovery (高频修饰语)
    for (const mod of BUILTIN_MODIFIERS) {
        if (coveredWords.has(mod)) continue;
        const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rx = new RegExp(escaped, 'g');
        const locs = [];
        let m;
        while ((m = rx.exec(bodyScope.searchableBody)) !== null) {
            const mapped = bodyScope.mapProjectedRangeToRaw(m.index, m.index + mod.length);
            if (mapped) locs.push(mapped);
        }
        if (locs.length < minModifierRepeats) continue;
        const ruleKey = `heur:mod:${mod}`;
        const occurrences = locs
            .map((loc, i) => {
                const ctxSlice = sliceContextAround(rawText, loc.rawStart, loc.rawEnd);
                return {
                    ...loc,
                    ...ctxSlice,
                    occurrenceOneBased: i + 1,
                    ruleKey,
                    reason: `本地发现高频修饰语：「${mod}」在本楼正文出现 ${locs.length} 次`,
                };
            })
            .filter(occ => !isOccurrenceIgnored(ignoredOccurrences, { scope, mesId, swipeId, ...occ }));
        if (occurrences.length >= minModifierRepeats) {
            coveredWords.add(mod);
            out.push({
                groupId: ruleKey,
                source: 'heuristic',
                heuristicKind: 'frequent_modifier',
                ruleKey,
                word: mod,
                rawWord: mod,
                category: '本地发现·高频修饰语',
                lane: 'aesthetic',
                mode: 'frequency',
                modeLabel: '本地发现',
                minHits: minModifierRepeats,
                count: occurrences.length,
                occurrences,
            });
        }
    }

    // 3. Repeated 4-char CJK phrase discovery (重复短语)
    const phraseMap = new Map();
    const cjkChunkRe = /[\u4e00-\u9fa5]{4,24}/g;
    for (const seg of bodyScope.bodyRanges) {
        const slice = rawText.slice(seg.start, seg.end);
        let cm;
        while ((cm = cjkChunkRe.exec(slice)) !== null) {
            const run = cm[0];
            const baseOffset = seg.start + cm.index;
            for (let i = 0; i <= run.length - 4; i++) {
                const gram = run.slice(i, i + 4);
                if (coveredWords.has(gram)) continue;
                const rawStart = baseOffset + i;
                const rawEnd = rawStart + 4;
                let list = phraseMap.get(gram);
                if (!list) {
                    list = [];
                    phraseMap.set(gram, list);
                }
                // Non-overlapping occurrences of the same 4-gram
                if (!list.length || rawStart >= list[list.length - 1].rawEnd) {
                    list.push({ rawStart, rawEnd });
                }
            }
        }
    }
    const repeatedCandidates = [...phraseMap.entries()]
        .filter(([, locs]) => locs.length >= minPhraseRepeats)
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 6);

    for (const [gram, locs] of repeatedCandidates) {
        const ruleKey = `heur:phrase:${gram}`;
        const occurrences = locs
            .map((loc, i) => {
                const ctxSlice = sliceContextAround(rawText, loc.rawStart, loc.rawEnd);
                return {
                    ...loc,
                    ...ctxSlice,
                    occurrenceOneBased: i + 1,
                    ruleKey,
                    reason: `本地发现重复四字短语：「${gram}」在本楼正文重复 ${locs.length} 次`,
                };
            })
            .filter(occ => !isOccurrenceIgnored(ignoredOccurrences, { scope, mesId, swipeId, ...occ }));
        if (occurrences.length >= minPhraseRepeats) {
            out.push({
                groupId: ruleKey,
                source: 'heuristic',
                heuristicKind: 'repeated_phrase',
                ruleKey,
                word: gram,
                rawWord: gram,
                category: '本地发现·重复短语',
                lane: 'aesthetic',
                mode: 'frequency',
                modeLabel: '本地发现',
                minHits: minPhraseRepeats,
                count: occurrences.length,
                occurrences,
            });
        }
    }

    return out;
}

function emptyState() {
    return {
        version: 1,
        settings: {
            useExampleLexicon: false,
            enableHeuristics: true,
            showFloorEntry: true,
            bodyRules: normalizeBodyRules(),
        },
        rules: [],
        negativeMarks: [],
        favorites: [],
        ignored: [],
    };
}

/**
 * Stateful store for personal lexicon, negative review marks, positive favorite quotes,
 * per-occurrence ignores, undo history, and previewable export.
 */
export function createProseReviewStore({ storage = null, onChange = null } = {}) {
    let state = loadFromStorage();
    const undoStack = [];

    function loadFromStorage() {
        try {
            const raw = storage?.getItem?.(STORAGE_KEY);
            if (!raw) return emptyState();
            const parsed = JSON.parse(raw);
            const base = emptyState();
            return {
                version: 1,
                settings: {
                    ...base.settings,
                    ...(parsed.settings || {}),
                    bodyRules: normalizeBodyRules(parsed.settings?.bodyRules || {}),
                },
                rules: Array.isArray(parsed.rules) ? parsed.rules.map(normalizeLexiconRule) : [],
                negativeMarks: Array.isArray(parsed.negativeMarks) ? parsed.negativeMarks : [],
                favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
                ignored: Array.isArray(parsed.ignored) ? parsed.ignored : [],
            };
        } catch {
            return emptyState();
        }
    }

    function persist() {
        try {
            storage?.setItem?.(STORAGE_KEY, JSON.stringify(state));
        } catch {
            // Keep in-memory state working even if storage quota is full.
        }
        onChange?.(state);
    }

    function pushUndo(label) {
        undoStack.push({ label, snapshot: structuredClone(state) });
        if (undoStack.length > 40) undoStack.shift();
    }

    function undo() {
        const last = undoStack.pop();
        if (!last) return null;
        state = last.snapshot;
        persist();
        return last.label;
    }

    function updateSettings(patch = {}) {
        const nextBodyRules = patch.bodyRules ? normalizeBodyRules(patch.bodyRules) : state.settings.bodyRules;
        state.settings = {
            ...state.settings,
            ...patch,
            bodyRules: nextBodyRules,
        };
        persist();
        return state.settings;
    }

    function addMark({
        category,
        anchor,
        reason = '',
        dimensions = [],
        addToLexicon = false,
        lexiconOptions = {},
        characterName = '',
    }) {
        const meta = MARK_CATEGORIES[category];
        if (!meta) throw new Error(`未知的标记类别：${category}`);
        if (!anchor || !anchor.quote) throw new Error('缺少有效的正文选区锚点。');

        pushUndo(`标记「${meta.label}」`);
        const now = Date.now();
        const record = {
            id: makeId(meta.side === 'positive' ? 'fav' : 'mark'),
            category,
            categoryLabel: meta.label,
            lane: meta.lane,
            side: meta.side,
            reason: String(reason ?? '').trim(),
            dimensions: meta.side === 'positive' ? parseList(dimensions) : [],
            onlyHere: !addToLexicon,
            paused: false,
            characterName: String(characterName ?? ''),
            anchor: structuredClone(anchor),
            createdAt: now,
            updatedAt: now,
        };

        let createdRule = null;
        if (meta.side === 'positive') {
            state.favorites.unshift(record);
        } else {
            state.negativeMarks.unshift(record);
            if (addToLexicon) {
                const candidateWord = String(lexiconOptions.word || anchor.quote).trim();
                const existing = state.rules.find(r => r.word === candidateWord);
                if (existing) {
                    existing.enabled = true;
                    if (reason && !existing.note) existing.note = reason;
                    createdRule = existing;
                } else {
                    createdRule = normalizeLexiconRule({
                        word: candidateWord,
                        category: lexiconOptions.category || meta.label,
                        lane: meta.lane === 'objective' ? 'objective' : 'aesthetic',
                        mode: lexiconOptions.mode || (category === 'overused' ? 'frequency' : 'light'),
                        minHits: lexiconOptions.minHits || (category === 'overused' ? 3 : 1),
                        exceptions: lexiconOptions.exceptions || [],
                        sceneKeywords: lexiconOptions.sceneKeywords || [],
                        note: lexiconOptions.note ?? reason,
                    });
                    state.rules.unshift(createdRule);
                }
                record.linkedRuleId = createdRule.id;
            }
        }
        persist();
        return { record, createdRule };
    }

    function updateMark(id, patch = {}) {
        const list = [...state.negativeMarks, ...state.favorites];
        const target = list.find(item => item.id === id);
        if (!target) return null;
        pushUndo('编辑标记');

        const nextCategory = patch.category && MARK_CATEGORIES[patch.category] ? patch.category : target.category;
        const meta = MARK_CATEGORIES[nextCategory];

        if (meta.side !== target.side) {
            state.negativeMarks = state.negativeMarks.filter(x => x.id !== id);
            state.favorites = state.favorites.filter(x => x.id !== id);
            if (meta.side === 'positive') state.favorites.unshift(target);
            else state.negativeMarks.unshift(target);
        }

        target.category = nextCategory;
        target.categoryLabel = meta.label;
        target.lane = meta.lane;
        target.side = meta.side;
        if (patch.reason !== undefined) target.reason = String(patch.reason).trim();
        if (patch.dimensions !== undefined) target.dimensions = parseList(patch.dimensions);
        if (patch.paused !== undefined) target.paused = Boolean(patch.paused);
        target.updatedAt = Date.now();
        persist();
        return target;
    }

    function deleteMark(id) {
        const inNeg = state.negativeMarks.some(x => x.id === id);
        const inFav = state.favorites.some(x => x.id === id);
        if (!inNeg && !inFav) return false;
        pushUndo('删除标记');
        state.negativeMarks = state.negativeMarks.filter(x => x.id !== id);
        state.favorites = state.favorites.filter(x => x.id !== id);
        persist();
        return true;
    }

    function upsertRule(ruleInput) {
        const normalized = normalizeLexiconRule(ruleInput);
        pushUndo(`保存词条「${normalized.word}」`);
        const idx = state.rules.findIndex(r => r.id === normalized.id || r.word === normalized.word);
        if (idx >= 0) {
            state.rules[idx] = { ...normalized, id: state.rules[idx].id };
        } else {
            state.rules.unshift(normalized);
        }
        persist();
        return normalized;
    }

    function toggleRule(ruleId, enabled) {
        const target = state.rules.find(r => r.id === ruleId);
        if (!target) return null;
        pushUndo(enabled ? `启用词条「${target.word}」` : `暂停词条「${target.word}」`);
        target.enabled = Boolean(enabled);
        persist();
        return target;
    }

    function deleteRule(ruleId) {
        const target = state.rules.find(r => r.id === ruleId);
        if (!target) return false;
        pushUndo(`删除词条「${target.word}」`);
        state.rules = state.rules.filter(r => r.id !== ruleId);
        persist();
        return true;
    }

    function ignoreOccurrence({ scope = '', mesId = 0, swipeId = 0, rawStart, rawEnd, quote, sentence = '', ruleKey = '' }) {
        pushUndo(`忽略本处「${quote}」`);
        const entry = {
            id: makeId('ig'),
            scope: String(scope ?? ''),
            mesId: Number(mesId),
            swipeId: Number(swipeId ?? 0),
            rawStart: Number(rawStart),
            rawEnd: Number(rawEnd),
            quote: String(quote ?? ''),
            sentence: String(sentence ?? ''),
            ruleKey: String(ruleKey ?? ''),
            createdAt: Date.now(),
        };
        state.ignored.push(entry);
        persist();
        return entry;
    }

    function exportLexiconJson() {
        return JSON.stringify({
            schema: 'wbw-personal-lexicon-v1',
            exportedAt: new Date().toISOString(),
            note: '仅包含个人审校词库规则与说明，不包含聊天原文。个人审美词条不代表通用禁词。',
            rules: state.rules,
        }, null, 2);
    }

    function importLexiconJson(rawJson, { merge = true } = {}) {
        const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
        const incoming = Array.isArray(parsed) ? parsed : parsed?.rules;
        if (!Array.isArray(incoming)) throw new Error('导入格式无效：未找到 rules 数组。');
        const normalized = incoming.map(normalizeLexiconRule);
        pushUndo('导入个人词库');
        if (!merge) {
            state.rules = normalized;
        } else {
            for (const item of normalized) {
                const idx = state.rules.findIndex(r => r.word === item.word);
                if (idx >= 0) state.rules[idx] = { ...item, id: state.rules[idx].id };
                else state.rules.push(item);
            }
        }
        persist();
        return normalized.length;
    }

    function locateStoredMark(id, { chat = [], scope = '' } = {}) {
        const target = [...state.favorites, ...state.negativeMarks].find(x => x.id === id);
        if (!target) return { ok: false, status: 'not_found', reason: '未找到该条记录。' };
        return {
            mark: target,
            relocation: relocateAnchor(target.anchor, { chat, scope }),
        };
    }

    /**
     * Build previewable export & actionable writing advice.
     * By default (`includeQuotes = false`), zero raw story quotes are included!
     * Strictly separates objective typos/grammar from personal aesthetic preferences and positive favorites.
     */
    function buildExportReport({ includeQuotes = false, selectedMarkIds = null } = {}) {
        const filterSel = item => !selectedMarkIds || selectedMarkIds.has(item.id);
        const activeNeg = state.negativeMarks.filter(m => !m.paused && filterSel(m));
        const activeFav = state.favorites.filter(m => !m.paused && filterSel(m));

        const objectiveMarks = activeNeg.filter(m => m.lane === 'objective');
        const aestheticMarks = activeNeg.filter(m => m.lane === 'aesthetic');
        const characterMarks = activeNeg.filter(m => m.lane === 'character');

        const objectiveRules = state.rules.filter(r => r.enabled && r.lane === 'objective');
        const aestheticRules = state.rules.filter(r => r.enabled && r.lane !== 'objective');

        const dimCounts = new Map();
        for (const fav of activeFav) {
            for (const d of fav.dimensions || []) {
                dimCounts.set(d, (dimCounts.get(d) ?? 0) + 1);
            }
        }

        const advice = [];
        if (aestheticRules.length || aestheticMarks.length) {
            const freqWords = aestheticRules.filter(r => r.mode === 'frequency' || r.minHits > 1).map(r => `${r.word}(≥${r.minHits}次)`);
            const contextWords = aestheticRules.filter(r => r.mode === 'context').map(r => r.word);
            const clicheWords = aestheticRules.filter(r => r.mode === 'strong' || r.mode === 'light').map(r => r.word);
            if (clicheWords.length) {
                advice.push(`减少依赖惯用感官或神态套话（如：${clicheWords.slice(0, 6).join('、')}），改用角色当下具体的动作反应、视线落点或环境细节传达情绪，不要只做机械同义词替换。`);
            }
            if (freqWords.length) {
                advice.push(`控制高频程度修饰语密度（如：${freqWords.slice(0, 6).join('、')}），单段连续描写时优先通过动词本身强弱体现分寸。`);
            }
            if (contextWords.length) {
                advice.push(`区分现实专业场景与夸张比喻（如：${contextWords.slice(0, 4).join('、')}）：真实物理/行业场景正常保留，人物心理震动改用贴合世界观的具象体验。`);
            }
        }
        if (characterMarks.length) {
            advice.push(`注意人物行为与既有上下文一致性（已记录人物表现/前后矛盾提醒 ${characterMarks.length} 处），转折前补足动机铺垫。`);
        }
        if (activeFav.length) {
            const topDims = [...dimCounts.entries()].sort((a, b) => b[1] - a[1]).map(([d, n]) => `${d}(${n})`);
            advice.push(`延续读者偏好的正向表达特质${topDims.length ? `（突出维度：${topDims.join('、')}）` : ''}，保持自然节奏与人物辨识度。`);
        }
        if (!advice.length) {
            advice.push('当前样本较少：建议在阅读时随手收藏佳句并标记高频违和表达，积累后再导出针对性写作建议。');
        }

        const formatMarkEntry = m => {
            const base = {
                id: m.id,
                category: m.categoryLabel,
                dimensions: m.dimensions?.length ? m.dimensions : undefined,
                reason: m.reason || undefined,
                floor: m.anchor?.mesId,
                swipe: m.anchor?.swipeId,
            };
            if (includeQuotes) base.quote = m.anchor?.quote;
            return base;
        };

        const payload = {
            schema: 'wbw-prose-review-report-v1',
            exportedAt: new Date().toISOString(),
            includesRawQuotes: Boolean(includeQuotes),
            summary: {
                objectiveTypoCount: objectiveMarks.length,
                personalAestheticCount: aestheticMarks.length,
                characterLogicCount: characterMarks.length,
                favoriteCount: activeFav.length,
                personalRuleCount: state.rules.filter(r => r.enabled).length,
            },
            actionableWritingAdvice: advice,
            objectiveTyposAndGrammar: {
                note: '客观错字与疑似病句记录（与个人审美分开统计）',
                rules: objectiveRules.map(r => ({ word: r.word, mode: r.mode, minHits: r.minHits, note: r.note })),
                marks: objectiveMarks.map(formatMarkEntry),
            },
            personalAestheticPreferences: {
                note: '仅代表当前读者的个人审美与频次偏好，不应视为所有人的通用禁词',
                rules: aestheticRules.map(r => ({
                    word: r.word,
                    category: r.category,
                    mode: r.mode,
                    minHits: r.minHits,
                    exceptions: r.exceptions,
                    note: r.note,
                })),
                marks: [...aestheticMarks, ...characterMarks].map(formatMarkEntry),
            },
            positiveFavorites: {
                dimensionStats: Object.fromEntries(dimCounts),
                samples: activeFav.map(formatMarkEntry),
            },
        };

        const lines = [
            '# 酒馆工作台 · 个人审校与写作偏好摘要',
            `导出范围：${includeQuotes ? '统计、规则与已勾选原文片段' : '仅统计、规则与写作建议（不含聊天原文片段）'}`,
            '',
            '## 一、可执行写作建议',
            ...advice.map((line, idx) => `${idx + 1}. ${line}`),
            '',
            `## 二、客观错字与病句（${objectiveMarks.length} 处标记 / ${objectiveRules.length} 条规则）`,
            ...(objectiveRules.length ? objectiveRules.map(r => `- 规则：${r.word}（${REMINDER_MODES[r.mode]?.label ?? r.mode}${r.note ? ` · ${r.note}` : ''}）`) : ['- 暂无客观错字规则']),
            ...(includeQuotes ? objectiveMarks.map(m => `- [#${m.anchor?.mesId} 备选${(m.anchor?.swipeId ?? 0) + 1}] 「${m.anchor?.quote}」${m.reason ? `：${m.reason}` : ''}`) : []),
            '',
            `## 三、个人审美与频次偏好（${aestheticMarks.length + characterMarks.length} 处标记 / ${aestheticRules.length} 条规则，非通用禁词）`,
            ...(aestheticRules.length ? aestheticRules.map(r => `- 偏好词条：${r.word}（${REMINDER_MODES[r.mode]?.label ?? r.mode}，阈值≥${r.minHits}${r.note ? ` · ${r.note}` : ''}）`) : ['- 暂无个人偏好词条']),
            ...(includeQuotes ? [...aestheticMarks, ...characterMarks].map(m => `- [${m.categoryLabel} · #${m.anchor?.mesId}] 「${m.anchor?.quote}」${m.reason ? `：${m.reason}` : ''}`) : []),
            '',
            `## 四、佳句收藏与正向偏好（${activeFav.length} 处收藏）`,
            ...(dimCounts.size ? [`- 偏好维度统计：${[...dimCounts.entries()].map(([k, v]) => `${k}×${v}`).join('、')}`] : ['- 暂无维度统计']),
            ...(includeQuotes ? activeFav.map(m => `- [佳句${m.dimensions?.length ? ` · ${m.dimensions.join('/')}` : ''} · #${m.anchor?.mesId}] 「${m.anchor?.quote}」${m.reason ? ` — ${m.reason}` : ''}`) : []),
        ];

        return {
            payload,
            markdown: lines.join('\n'),
            json: JSON.stringify(payload, null, 2),
        };
    }

    return {
        get state() { return state; },
        get canUndo() { return undoStack.length > 0; },
        undo,
        updateSettings,
        addMark,
        updateMark,
        deleteMark,
        upsertRule,
        toggleRule,
        deleteRule,
        ignoreOccurrence,
        exportLexiconJson,
        importLexiconJson,
        locateStoredMark,
        buildExportReport,
    };
}

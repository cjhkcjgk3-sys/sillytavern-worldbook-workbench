import { DEFAULT_EXCLUDE_TAGS, extractBodyScope } from '../../core/body-scope.js';

export const UNDO_STORAGE_KEY = 'wbw_content_replace_undo_v1';
export const DEFAULT_MAX_UNDO_ENTRIES = 5;
export const DEFAULT_MAX_UNDO_BYTES = 512 * 1024;
export const PINNED_META_KEY = 'wbw_replace_source';
export const SHARD_PLUGIN_BASE = '/api/plugins/wbw-shard-store';
const SAFE_SHARD_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

const GENERIC_XML_TAGS = new Set([
    ...DEFAULT_EXCLUDE_TAGS,
    'rule',
    'rules',
    'example',
    'examples',
    'content',
    'prompt',
    'system',
    'text',
    'body',
    'data',
    'info',
    'item',
    'list',
    'section',
    'output',
    'response',
    'reply',
    'p',
    'div',
    'span',
    'br',
    'hr',
    'b',
    'i',
    'em',
    'strong',
    'code',
    'pre',
]);

export function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        singleEnabled: src.singleEnabled !== false,
        batchEnabled: src.batchEnabled !== false,
        preferCodeBlock: src.preferCodeBlock !== false,
        preserveOuterXml: src.preserveOuterXml !== false,
        maxUndoEntries: Math.max(1, Math.min(20, Number(src.maxUndoEntries) || DEFAULT_MAX_UNDO_ENTRIES)),
        maxUndoBytes: Math.max(16 * 1024, Math.min(2 * 1024 * 1024, Number(src.maxUndoBytes) || DEFAULT_MAX_UNDO_BYTES)),
    };
}

export function utf8Bytes(text) {
    const s = String(text ?? '');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).byteLength;
    return Buffer.byteLength(s, 'utf8');
}

export async function sha256Hex(text) {
    const value = String(text ?? '');
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof TextEncoder !== 'undefined') {
        const bytes = new TextEncoder().encode(value);
        const digest = await subtle.digest('SHA-256', bytes);
        return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    throw new Error('当前环境缺少 SHA-256 校验能力（crypto.subtle）。');
}

export function parseShardPointer(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const raw = entry.extensions?.wbwShard;
    if (!raw || typeof raw !== 'object') return null;
    const bookId = String(raw.bookId ?? '').trim();
    const uid = String(raw.uid ?? entry.uid ?? '').trim();
    if (!SAFE_SHARD_ID_RE.test(bookId) || !SAFE_SHARD_ID_RE.test(uid)) return null;
    if (bookId === '.' || bookId === '..' || bookId.includes('..')) return null;
    if (uid === '.' || uid === '..' || uid.includes('..')) return null;
    return { bookId, uid };
}

export function isGenericXmlTag(tagName) {
    return GENERIC_XML_TAGS.has(String(tagName ?? '').trim().toLowerCase());
}

/**
 * Strip thinking/thought/analysis XML regions using shared body-scope rules,
 * preserving Markdown tables and fenced code blocks verbatim.
 */
export function extractVisibleBody(rawText) {
    const text = typeof rawText === 'string' ? rawText : '';
    const scope = extractBodyScope(text, {
        excludeTags: [...DEFAULT_EXCLUDE_TAGS],
        excludeMarkdownTables: false,
        excludeFencedMeta: false,
    });
    return scope.plainBody.trim();
}

/**
 * Detect outermost balanced XML wrapper `<tag ...>...</tag>` when it wraps the entire trimmed text.
 */
export function extractOuterXmlWrapper(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text.startsWith('<') || !text.endsWith('>')) return null;
    const openMatch = text.match(/^<([a-zA-Z][a-zA-Z0-9_:-]{0,63})(?=[\s>])([^>]*?)(\/?)>/);
    if (!openMatch || openMatch[3] === '/') return null;
    const tag = openMatch[1].toLowerCase();
    const openToken = openMatch[0];
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRe = new RegExp(`<(\\/)?${escaped}(?=[\\s/>])[^>]*>`, 'gi');
    let depth = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
        const full = match[0];
        const isClosing = Boolean(match[1]);
        const isSelfClosing = !isClosing && /\/\s*>$/.test(full);
        if (isSelfClosing) continue;
        if (!isClosing) {
            depth += 1;
        } else {
            depth -= 1;
            if (depth === 0) {
                if (match.index + full.length === text.length) {
                    const inner = text.slice(openToken.length, match.index);
                    return {
                        tag,
                        openToken,
                        closeToken: full,
                        inner,
                        generic: isGenericXmlTag(tag),
                    };
                }
                return null;
            }
        }
    }
    return null;
}

export function inspectXmlWrapper(oldText, newText) {
    const oldWrap = extractOuterXmlWrapper(oldText);
    const newWrap = extractOuterXmlWrapper(newText);
    const newTrimmed = String(newText ?? '').trim();

    if (!oldWrap && !newWrap) {
        return { status: 'none', oldTag: null, newTag: null, canRestoreShell: false, restoredText: newText };
    }
    if (oldWrap && !newWrap) {
        return {
            status: 'missing_in_new',
            oldTag: oldWrap.tag,
            newTag: null,
            canRestoreShell: Boolean(newTrimmed),
            restoredText: `${oldWrap.openToken}\n${newTrimmed}\n${oldWrap.closeToken}`,
        };
    }
    if (!oldWrap && newWrap) {
        return {
            status: 'added_in_new',
            oldTag: null,
            newTag: newWrap.tag,
            canRestoreShell: false,
            restoredText: newText,
        };
    }
    if (oldWrap.tag === newWrap.tag) {
        return {
            status: 'match',
            oldTag: oldWrap.tag,
            newTag: newWrap.tag,
            canRestoreShell: false,
            restoredText: newText,
        };
    }
    return {
        status: 'tag_mismatch',
        oldTag: oldWrap.tag,
        newTag: newWrap.tag,
        canRestoreShell: false,
        restoredText: newText,
    };
}

/**
 * Extract fenced code blocks (` ``` ` / `~~~`, 3+ fence chars, supports nested fences inside longer fences).
 * Skips blocks nested inside top-level <thinking>/<thought>/<analysis> reasoning blocks,
 * while preserving tags such as <thinking>, <status>, <summary>, or <note> INSIDE a real code block verbatim.
 */
export function extractFencedBlocks(rawText) {
    const text = String(rawText ?? '');
    if (!text.trim()) return [];
    const lines = text.split(/\r?\n/);
    const blocks = [];
    const thoughtTags = new Set(['thinking', 'thought', 'thoughts', 'analysis']);
    const thoughtTokenRe = /<(\/?)(thinking|thought|thoughts|analysis)(?=[\s/>])[^>]*>/gi;
    let thoughtDepth = 0;
    let openFence = null; // { char, len, lang, contentLines, startLine }

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (openFence) {
            const closeRe = new RegExp(`^[ \\t]{0,3}${openFence.char}{${openFence.len},}[ \\t]*$`);
            if (closeRe.test(line)) {
                const content = openFence.contentLines.join('\n').trim();
                if (content) {
                    const wrap = extractOuterXmlWrapper(content);
                    blocks.push({
                        index: blocks.length,
                        kind: 'code_block',
                        lang: openFence.lang,
                        content,
                        outerXmlTag: wrap && !wrap.generic ? wrap.tag : null,
                        anyXmlTag: wrap?.tag ?? null,
                        preview: makeShortPreview(content),
                    });
                }
                openFence = null;
            } else {
                openFence.contentLines.push(line);
            }
            continue;
        }

        // Only detect fenced openings when outside top-level reasoning blocks.
        if (thoughtDepth === 0) {
            const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/);
            if (m) {
                const fence = m[1];
                const info = m[2].trim();
                if (!(fence[0] === '`' && info.includes('`'))) {
                    openFence = {
                        char: fence[0],
                        len: fence.length,
                        lang: info.split(/\s+/)[0]?.toLowerCase() || '',
                        contentLines: [],
                        startLine: i,
                    };
                    continue;
                }
            }
        }

        thoughtTokenRe.lastIndex = 0;
        let tm;
        while ((tm = thoughtTokenRe.exec(line)) !== null) {
            const full = tm[0];
            const isClosing = Boolean(tm[1]);
            const tagName = tm[2].toLowerCase();
            if (!thoughtTags.has(tagName) || (!isClosing && /\/\s*>$/.test(full))) continue;
            if (!isClosing) thoughtDepth += 1;
            else if (thoughtDepth > 0) thoughtDepth -= 1;
        }
    }
    return blocks;
}

/**
 * Extract top-level balanced non-generic XML blocks from visible body (fallback multi-block splitter).
 */
export function extractTopLevelXmlBlocks(rawText) {
    const visible = extractVisibleBody(rawText);
    if (!visible) return [];
    const blocks = [];
    const openRe = /<([a-zA-Z][a-zA-Z0-9_:-]{0,63})(?=[\s>])[^>]*?>/g;
    let cursor = 0;

    while (cursor < visible.length) {
        openRe.lastIndex = cursor;
        const m = openRe.exec(visible);
        if (!m) break;
        const fullOpen = m[0];
        if (/\/\s*>$/.test(fullOpen)) {
            cursor = m.index + fullOpen.length;
            continue;
        }
        const tag = m[1].toLowerCase();
        if (isGenericXmlTag(tag)) {
            cursor = m.index + fullOpen.length;
            continue;
        }
        const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tokenRe = new RegExp(`<(\\/)?${escaped}(?=[\\s/>])[^>]*>`, 'gi');
        tokenRe.lastIndex = m.index;
        let depth = 0;
        let match;
        let foundEnd = -1;
        while ((match = tokenRe.exec(visible)) !== null) {
            const tok = match[0];
            const isClosing = Boolean(match[1]);
            const isSelfClosing = !isClosing && /\/\s*>$/.test(tok);
            if (isSelfClosing) continue;
            if (!isClosing) depth += 1;
            else {
                depth -= 1;
                if (depth === 0) {
                    foundEnd = match.index + tok.length;
                    break;
                }
            }
        }
        if (foundEnd > m.index) {
            const content = visible.slice(m.index, foundEnd).trim();
            if (content.length >= 10) {
                blocks.push({
                    index: blocks.length,
                    kind: 'xml_block',
                    lang: 'xml',
                    content,
                    outerXmlTag: tag,
                    anyXmlTag: tag,
                    preview: makeShortPreview(content),
                });
            }
            cursor = foundEnd;
        } else {
            cursor = m.index + fullOpen.length;
        }
    }
    return blocks;
}

export function extractSourcePlan(rawText, { preferCodeBlock = true } = {}) {
    const fullRaw = String(rawText ?? '');
    const visibleBody = extractVisibleBody(fullRaw);
    const codeBlocks = extractFencedBlocks(fullRaw);
    const xmlBlocks = codeBlocks.length ? [] : extractTopLevelXmlBlocks(fullRaw);
    const multiBlocks = codeBlocks.length >= 2 ? codeBlocks : (xmlBlocks.length >= 2 ? xmlBlocks : []);

    let defaultMode = 'visible';
    if (preferCodeBlock && codeBlocks.length > 0) defaultMode = 'code';

    return {
        defaultMode,
        codeBlocks,
        xmlBlocks,
        multiBlocks,
        visibleBody,
        fullRaw,
        hasMultiple: multiBlocks.length >= 2,
    };
}

export function resolveSingleText(plan, mode) {
    if (!plan) return '';
    if (mode === 'code') {
        if (plan.codeBlocks.length === 1) return plan.codeBlocks[0].content;
        if (plan.codeBlocks.length > 1) return plan.codeBlocks.map(b => b.content).join('\n\n');
        return plan.visibleBody;
    }
    if (mode === 'raw') return plan.fullRaw.trim();
    return plan.visibleBody;
}

export function makeShortPreview(text, maxLen = 72) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function normalizeLine(line) {
    return String(line ?? '')
        .replace(/<\/?[a-zA-Z][a-zA-Z0-9_:-]*[^>]*>/g, ' ')
        .replace(/[\s\p{P}\p{S}]+/gu, '')
        .toLowerCase();
}

function extractParagraphUnits(text) {
    const set = new Set();
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const norm = normalizeLine(line);
        if (norm.length >= 6) set.add(norm);
    }
    return set;
}

function extractTrigrams(text) {
    const norm = normalizeLine(text);
    const set = new Set();
    if (!norm) return set;
    // Cap length so huge entries stay fast on mobile.
    const sample = norm.length > 6000 ? norm.slice(0, 6000) : norm;
    if (sample.length <= 3) {
        if (sample.length >= 2) set.add(sample);
        return set;
    }
    for (let i = 0; i <= sample.length - 3; i += 1) {
        set.add(sample.slice(i, i + 3));
    }
    return set;
}

export function isSameRef(a, b) {
    if (!a || !b) return false;
    return a.kind === b.kind && String(a.targetName) === String(b.targetName) && String(a.entryKey) === String(b.entryKey);
}

/**
 * Rank candidate worldbook entries and OpenAI preset prompts against a snippet.
 * Uses:
 *  1) Pinned source exact lock (`kind` + `targetName` + `entryKey`)
 *  2) Non-generic outer XML tag match (high bonus)
 *  3) Title/keyword hits
 *  4) IDF-weighted paragraph & trigram overlap (downweights boilerplate like "你好啊")
 */
export function rankCandidates(snippetText, candidates, { pinnedRef = null, limit = 5 } = {}) {
    const snippet = String(snippetText ?? '').trim();
    const list = Array.isArray(candidates) ? candidates : [];
    if (!list.length) return [];

    const snippetWrap = extractOuterXmlWrapper(snippet);
    const snippetTag = snippetWrap && !snippetWrap.generic ? snippetWrap.tag : null;
    const snippetLower = snippet.toLowerCase();
    const qParas = extractParagraphUnits(snippet);
    const qGrams = extractTrigrams(snippet);

    // Build document frequencies across candidates that actually have local content (skip shard shells).
    const loadedStats = [];
    const gramDf = new Map();
    const paraDf = new Map();
    let loadedCount = 0;

    for (let i = 0; i < list.length; i += 1) {
        const c = list[i];
        const hasBody = !c.isShard && typeof c.content === 'string' && c.content.trim().length > 0;
        if (!hasBody) {
            loadedStats.push(null);
            continue;
        }
        loadedCount += 1;
        const cParas = extractParagraphUnits(c.content);
        const cGrams = extractTrigrams(c.content);
        loadedStats.push({ cParas, cGrams });
        for (const p of cParas) paraDf.set(p, (paraDf.get(p) || 0) + 1);
        for (const g of cGrams) {
            if (qGrams.has(g)) gramDf.set(g, (gramDf.get(g) || 0) + 1);
        }
    }

    const qGramWeightTotal = (() => {
        let sum = 0;
        for (const g of qGrams) {
            const df = gramDf.get(g) || 0;
            // Phrases shared by >40% of entries contribute near-zero weight.
            const idf = loadedCount > 2 && df > loadedCount * 0.4 ? 0.05 : 1 / (1 + Math.log(1 + df));
            sum += idf;
        }
        return sum || 1;
    })();

    const scored = [];
    for (let i = 0; i < list.length; i += 1) {
        const c = list[i];
        const reasons = [];
        let score = 0;
        const locked = isSameRef(c, pinnedRef);
        if (locked) {
            score += 1000;
            reasons.push('引用来源锁定');
        }

        const cWrap = !c.isShard && typeof c.content === 'string' ? extractOuterXmlWrapper(c.content) : null;
        const cTag = cWrap && !cWrap.generic ? cWrap.tag : null;
        const titleLower = String(c.title ?? '').trim().toLowerCase();
        const keysLower = Array.isArray(c.keys)
            ? c.keys.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean)
            : [];

        if (snippetTag && cTag && snippetTag === cTag) {
            score += 60;
            reasons.push(`标签 <${snippetTag}> 一致`);
        } else if (snippetTag && (titleLower.includes(snippetTag) || keysLower.some(k => k.includes(snippetTag)))) {
            score += 24;
            reasons.push(`标题/关键词含 ${snippetTag}`);
        }

        let metaHits = 0;
        if (titleLower && titleLower.length >= 2 && snippetLower.includes(titleLower)) {
            score += 16;
            metaHits += 1;
        }
        for (const k of keysLower) {
            if (k.length >= 2 && snippetLower.includes(k)) {
                score += 8;
                metaHits += 1;
                if (metaHits >= 3) break;
            }
        }
        if (metaHits > 0 && !reasons.some(r => r.startsWith('标题/关键词'))) {
            reasons.push('标题/关键词命中');
        }

        const stats = loadedStats[i];
        let matchedParas = 0;
        let gramRatio = 0;
        if (stats && (qParas.size > 0 || qGrams.size > 0)) {
            let paraWeighted = 0;
            for (const p of qParas) {
                if (!stats.cParas.has(p)) continue;
                matchedParas += 1;
                const df = paraDf.get(p) || 1;
                // Downweight exact boilerplate lines present in many entries (e.g. repeated rules).
                paraWeighted += loadedCount > 2 && df > loadedCount * 0.4 ? 0.1 : 1 / (1 + Math.log(df));
            }
            if (matchedParas > 0) {
                score += Math.min(36, paraWeighted * 14);
                reasons.push(`重合 ${matchedParas} 段`);
            }

            let gramHitWeight = 0;
            for (const g of qGrams) {
                if (!stats.cGrams.has(g)) continue;
                const df = gramDf.get(g) || 1;
                const idf = loadedCount > 2 && df > loadedCount * 0.4 ? 0.05 : 1 / (1 + Math.log(1 + df));
                gramHitWeight += idf;
            }
            gramRatio = Math.min(1, gramHitWeight / qGramWeightTotal);
            if (gramRatio >= 0.08) {
                score += gramRatio * 42;
                reasons.push(`正文相似约 ${Math.round(gramRatio * 100)}%`);
            }
        } else if (c.isShard && snippetTag) {
            // Shard shell has no local content, keep searchable metadata intact.
            if (c.shardTag && c.shardTag === snippetTag) {
                score += 60;
                reasons.push(`分片标签 <${snippetTag}> 一致`);
            }
        }

        if (score > 0 || locked) {
            let confidence = 'low';
            if (locked) confidence = 'locked';
            else if (score >= 55 || (snippetTag && cTag === snippetTag) || (matchedParas >= 2 && gramRatio >= 0.35)) confidence = 'high';
            else if (score >= 22 || gramRatio >= 0.2) confidence = 'medium';
            scored.push({
                candidate: c,
                score: Math.round(score * 100) / 100,
                confidence,
                reasons: reasons.length ? reasons : ['弱相关'],
            });
        }
    }

    scored.sort((a, b) => b.score - a.score || String(a.candidate.title).localeCompare(String(b.candidate.title), 'zh-CN'));
    return scored.slice(0, Math.max(1, limit));
}

export function buildDiffSummary(oldText, newText) {
    const oldStr = String(oldText ?? '');
    const newStr = String(newText ?? '');
    const oldLines = oldStr.split(/\r?\n/);
    const newLines = newStr.split(/\r?\n/);
    const oldSet = new Set(oldLines.map(l => l.trim()).filter(Boolean));
    const newSet = new Set(newLines.map(l => l.trim()).filter(Boolean));
    let removed = 0;
    let added = 0;
    for (const l of oldSet) if (!newSet.has(l)) removed += 1;
    for (const l of newSet) if (!oldSet.has(l)) added += 1;
    return {
        oldChars: oldStr.length,
        newChars: newStr.length,
        deltaChars: newStr.length - oldStr.length,
        addedLines: added,
        removedLines: removed,
        identical: oldStr === newStr,
        previewOld: makeShortPreview(oldStr, 120),
        previewNew: makeShortPreview(newStr, 120),
    };
}

export function readPinnedSource(chatMetadata) {
    const raw = chatMetadata?.[PINNED_META_KEY];
    if (!raw || typeof raw !== 'object') return null;
    if (!['worldbook', 'preset'].includes(raw.kind)) return null;
    const targetName = String(raw.targetName ?? '').trim();
    const entryKey = String(raw.entryKey ?? '').trim();
    if (!targetName || !entryKey) return null;
    return {
        kind: raw.kind,
        targetName,
        entryKey,
        title: String(raw.title ?? ''),
        pinnedAt: Number(raw.pinnedAt) || 0,
    };
}

export function writePinnedSource(chatMetadata, ref) {
    if (!chatMetadata || typeof chatMetadata !== 'object') return null;
    if (!ref) {
        delete chatMetadata[PINNED_META_KEY];
        return null;
    }
    const clean = {
        kind: ref.kind === 'preset' ? 'preset' : 'worldbook',
        targetName: String(ref.targetName ?? '').trim(),
        entryKey: String(ref.entryKey ?? '').trim(),
        title: String(ref.title ?? '').slice(0, 120),
        pinnedAt: Date.now(),
    };
    if (!clean.targetName || !clean.entryKey) return null;
    chatMetadata[PINNED_META_KEY] = clean;
    return clean;
}

export function createUndoStore({
    storage = null,
    key = UNDO_STORAGE_KEY,
    maxEntries = DEFAULT_MAX_UNDO_ENTRIES,
    maxBytes = DEFAULT_MAX_UNDO_BYTES,
} = {}) {
    let mem = [];

    function load() {
        if (!storage?.getItem) return mem;
        try {
            const raw = storage.getItem(key);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    function persist(items) {
        mem = items;
        if (!storage?.setItem) return true;
        try {
            storage.setItem(key, JSON.stringify(items));
            return true;
        } catch {
            return false;
        }
    }

    return {
        list() {
            return load();
        },
        latest() {
            const items = load();
            return items.length ? items[items.length - 1] : null;
        },
        push(record) {
            const oldContent = String(record?.oldContent ?? '');
            const bytes = utf8Bytes(oldContent);
            if (bytes > maxBytes) {
                return { saved: false, reason: 'too_large', bytes };
            }
            const item = {
                id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                batchId: record.batchId || null,
                kind: record.kind,
                targetName: String(record.targetName),
                entryKey: String(record.entryKey),
                title: String(record.title || ''),
                isShard: Boolean(record.isShard),
                shardBookId: record.shardBookId || null,
                oldContent,
                newHash: record.newHash || '',
                oldHash: record.oldHash || '',
                savedAt: Date.now(),
            };
            const items = [...load(), item];
            while (items.length > maxEntries) items.shift();
            const ok = persist(items);
            return ok ? { saved: true, item } : { saved: false, reason: 'storage_error' };
        },
        popById(id) {
            const items = load();
            const idx = items.findIndex(item => item.id === id);
            if (idx < 0) return null;
            const [removed] = items.splice(idx, 1);
            persist(items);
            return removed;
        },
        popLatest() {
            const items = load();
            if (!items.length) return null;
            const removed = items.pop();
            persist(items);
            return removed;
        },
        popBatch(batchId) {
            if (!batchId) return [];
            const items = load();
            const removed = [];
            const keep = [];
            for (const item of items) {
                if (item.batchId === batchId) removed.push(item);
                else keep.push(item);
            }
            persist(keep);
            return removed;
        },
        clear() {
            persist([]);
        },
    };
}

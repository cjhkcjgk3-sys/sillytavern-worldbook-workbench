/**
 * Pure leading-XML chain-of-thought (CoT) scanner, safety guard, batch applier, and undo engine.
 * Strictly scans ONLY leading paired XML tags at the start of AI messages — never touches body prose.
 * Zero DOM or SillyTavern imports — safe to unit-test directly in Node.
 */

export const ID = 'cot_cleaner';
export const SETTINGS_STORAGE_KEY = 'wbw_cot_cleaner_settings_v1';

export const DEFAULT_COT_TAGS = Object.freeze([
    'think',
    'thinking',
    'thought',
    'thoughts',
    'reasoning',
    'cot',
    'analysis',
]);

export const DEFAULT_SETTINGS = Object.freeze({
    tags: DEFAULT_COT_TAGS,
    minRemainingChars: 5,
    clearNativeReasoning: false,
});

const VALID_TAG_RE = /^[\p{L}][\p{L}\p{N}_:.-]{0,47}$/u;
const TAG_OPEN_START_RE = /^<([\p{L}][\p{L}\p{N}_:.-]{0,47})(?=[\s/>])/u;

export function hashText(value) {
    const str = typeof value === 'string' ? value : '';
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(16).padStart(8, '0')}:${str.length}`;
}

export function normalizeTagList(input) {
    const raw = Array.isArray(input)
        ? input
        : typeof input === 'string'
            ? input.split(/[\s,，、;；]+/)
            : [...DEFAULT_COT_TAGS];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        const cleaned = String(item ?? '').trim().replace(/^<\/?|\/?>$/g, '');
        if (!VALID_TAG_RE.test(cleaned)) continue;
        const lower = cleaned.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(lower);
    }
    return out;
}

export function normalizeSettings(raw = {}) {
    const hasCustomTags = Array.isArray(raw?.tags) || typeof raw?.tags === 'string';
    const tags = hasCustomTags ? normalizeTagList(raw.tags) : [...DEFAULT_COT_TAGS];
    const minNum = Math.trunc(Number(raw?.minRemainingChars));
    const minRemainingChars = Number.isFinite(minNum) && minNum >= 1 ? Math.min(50, minNum) : DEFAULT_SETTINGS.minRemainingChars;
    return {
        tags,
        minRemainingChars,
        clearNativeReasoning: Boolean(raw?.clearNativeReasoning),
    };
}

export function estimateTokens(text) {
    const s = String(text ?? '');
    if (!s) return 0;
    const cjk = (s.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
    const rest = s.length - cjk;
    return Math.max(1, Math.round(cjk * 1.15 + rest * 0.28));
}

/**
 * Scan the end offset of a single XML tag starting at `startIdx`, respecting quoted attributes.
 * Returns `-1` if no closing `>` is found.
 */
function findTagEnd(text, startIdx) {
    let quote = '';
    for (let i = startIdx + 1; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '>') return i;
    }
    return -1;
}

/**
 * Match a balanced opening+closing XML tag pair starting exactly at `startIdx`.
 * Handles same-name nesting (`<think>...<think>...</think>...</think>`) and self-closing tags.
 */
function matchBalancedTagAt(text, startIdx, targetTagLower) {
    const esc = targetTagLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRe = new RegExp(`<(\\/)?(${esc})(?=[\\s/>])`, 'giu');
    tokenRe.lastIndex = startIdx;

    let depth = 0;
    let firstStart = -1;
    while (true) {
        const m = tokenRe.exec(text);
        if (!m) return { ok: false, reason: 'unclosed_tag' };
        if (depth === 0 && m.index !== startIdx) {
            return { ok: false, reason: 'not_at_start' };
        }
        const tagEnd = findTagEnd(text, m.index);
        if (tagEnd < 0) return { ok: false, reason: 'unclosed_tag' };
        const fullTag = text.slice(m.index, tagEnd + 1);
        const isClosing = Boolean(m[1]);
        const isSelfClosing = !isClosing && /\/\s*>$/.test(fullTag);

        if (depth === 0) {
            if (isClosing) return { ok: false, reason: 'unexpected_closing' };
            if (isSelfClosing) {
                return { ok: true, start: m.index, end: tagEnd + 1, selfClosing: true };
            }
            firstStart = m.index;
            depth = 1;
        } else if (isSelfClosing) {
            // self-closing inside same-name block does not change depth
        } else if (!isClosing) {
            depth += 1;
        } else {
            depth -= 1;
            if (depth === 0) {
                return { ok: true, start: firstStart, end: tagEnd + 1, selfClosing: false };
            }
        }
        tokenRe.lastIndex = tagEnd + 1;
    }
}

/**
 * Scan ONLY leading XML blocks at the very start of `rawText` (after optional BOM/whitespace).
 * Never scans the middle or end of the message!
 */
export function scanLeadingXmlBlocks(rawText, whitelistTags = DEFAULT_COT_TAGS) {
    const text = typeof rawText === 'string' ? rawText : '';
    const allowed = new Set(normalizeTagList(whitelistTags));
    const blocks = [];
    let cursor = 0;

    // Skip leading BOM & whitespace
    while (cursor < text.length && (text[cursor] === '\uFEFF' || /\s/.test(text[cursor]))) {
        cursor += 1;
    }

    let unclosedTag = null;
    let unknownLeadingTag = null;

    while (cursor < text.length) {
        const rest = text.slice(cursor);
        const openMatch = rest.match(TAG_OPEN_START_RE);
        if (!openMatch) break;

        const tagLower = openMatch[1].toLowerCase();
        if (!allowed.has(tagLower)) {
            if (blocks.length === 0) {
                // Record paired unknown leading tag solely as a read-only discovery hint (never auto-selected!)
                const probe = matchBalancedTagAt(text, cursor, tagLower);
                if (probe.ok) {
                    unknownLeadingTag = tagLower;
                }
            }
            break;
        }

        const matched = matchBalancedTagAt(text, cursor, tagLower);
        if (!matched.ok) {
            unclosedTag = tagLower;
            break;
        }

        blocks.push({
            tag: tagLower,
            start: matched.start,
            end: matched.end,
            content: text.slice(matched.start, matched.end),
            selfClosing: Boolean(matched.selfClosing),
        });

        cursor = matched.end;
        // Skip whitespace/newlines between consecutive leading blocks or before body prose
        while (cursor < text.length && /\s/.test(text[cursor])) {
            cursor += 1;
        }
    }

    const afterRaw = blocks.length > 0 && !unclosedTag ? text.slice(cursor) : text;
    return {
        blocks,
        removeEnd: blocks.length > 0 && !unclosedTag ? cursor : 0,
        afterRaw,
        unclosedTag,
        unknownLeadingTag,
    };
}

/**
 * Pure read-only scan of the current chat.
 * Returns summary stats, per-floor preview entries, and unknown leading tags discovered.
 */
export function scanChatLeadingCot({
    scope = '',
    chat = [],
    settings = {},
} = {}) {
    const cfg = normalizeSettings(settings);
    const items = [];
    const unknownCounts = new Map();
    let userOrSystemSkipped = 0;
    let nativeReasoningCount = 0;
    let safeCount = 0;
    let blockedCount = 0;
    let totalRemovedChars = 0;
    let totalEstimatedTokens = 0;

    for (let mesId = 0; mesId < (Array.isArray(chat) ? chat.length : 0); mesId++) {
        const msg = chat[mesId];
        if (!msg || typeof msg.mes !== 'string') continue;
        if (msg.is_user || msg.is_system) {
            userOrSystemSkipped += 1;
            continue;
        }

        const hasNativeReasoning = typeof msg?.extra?.reasoning === 'string' && msg.extra.reasoning.trim().length > 0;
        if (hasNativeReasoning) nativeReasoningCount += 1;

        const scanned = scanLeadingXmlBlocks(msg.mes, cfg.tags);
        if (scanned.unknownLeadingTag) {
            unknownCounts.set(scanned.unknownLeadingTag, (unknownCounts.get(scanned.unknownLeadingTag) || 0) + 1);
        }

        if (!scanned.blocks.length && !scanned.unclosedTag) continue;

        const hasDisplayText = typeof msg?.extra?.display_text === 'string' && msg.extra.display_text.length > 0;
        const remainingNonWs = scanned.afterRaw.replace(/\s+/g, '').length;
        const removedText = scanned.unclosedTag ? '' : msg.mes.slice(0, scanned.removeEnd);
        const removedChars = scanned.blocks.reduce((sum, b) => sum + b.content.length, 0);
        const estTok = estimateTokens(removedText);
        const tags = [...new Set(scanned.blocks.map(b => b.tag))];

        const reasons = [];
        if (scanned.unclosedTag) {
            reasons.push(`开头 <${scanned.unclosedTag}> 标签未闭合或嵌套不匹配`);
        }
        if (hasDisplayText) {
            reasons.push('该楼层存在 display_text 显示副本');
        }
        if (!scanned.unclosedTag && remainingNonWs < cfg.minRemainingChars) {
            reasons.push(`删后剩余正文仅 ${remainingNonWs} 字（低于安全下限 ${cfg.minRemainingChars} 字）`);
        }

        const safe = reasons.length === 0;
        if (safe) {
            safeCount += 1;
            totalRemovedChars += removedChars;
            totalEstimatedTokens += estTok;
        } else {
            blockedCount += 1;
        }

        items.push({
            mesId,
            swipeId: Number(msg.swipe_id ?? 0),
            characterName: msg.name || '',
            tags,
            blockCount: scanned.blocks.length,
            removedChars,
            estimatedTokens: estTok,
            removedPreview: scanned.blocks.map(b => b.content).join('\n'),
            remainingPreview: scanned.afterRaw.replace(/\s+/g, ' ').trim().slice(0, 72),
            beforeRaw: msg.mes,
            beforeHash: hashText(msg.mes),
            afterRaw: scanned.afterRaw,
            afterHash: hashText(scanned.afterRaw),
            hasNativeReasoning,
            safe,
            selected: safe,
            skipReason: reasons.join('；'),
        });
    }

    const unknownTags = [...unknownCounts.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

    return {
        scope: String(scope ?? ''),
        scannedAt: Date.now(),
        totalMessages: Array.isArray(chat) ? chat.length : 0,
        userOrSystemSkipped,
        nativeReasoningCount,
        hitCount: items.length,
        safeCount,
        blockedCount,
        totalRemovedChars,
        totalEstimatedTokens,
        unknownTags,
        items,
    };
}

/**
 * Apply selected items from a scan result safely with hash validation,
 * swipe isolation, optional native reasoning clearing, and full rollback if `saveChat()` fails.
 */
export async function applyCotCleanupBatch({
    scanResult,
    selectedMesIds,
    currentScope,
    chat,
    clearNativeReasoning = false,
    saveChat = null,
    updateMessageBlock = null,
}) {
    if (!scanResult || scanResult.scope !== String(currentScope ?? '')) {
        return { ok: false, code: 'CHAT_SWITCHED', error: '当前聊天已切换，请重新扫描后再清理。' };
    }
    const idSet = new Set((selectedMesIds || []).map(Number));
    const todo = scanResult.items.filter(it => it.safe && idSet.has(it.mesId));
    if (!todo.length) {
        return { ok: false, code: 'NONE_SELECTED', error: '没有选中的可安全清理楼层。' };
    }

    const snapshots = [];
    const skippedStale = [];

    for (const it of todo) {
        const msg = chat?.[it.mesId];
        if (!msg || typeof msg.mes !== 'string') {
            skippedStale.push(`#${it.mesId}（楼层已变动）`);
            continue;
        }
        if (Number(msg.swipe_id ?? 0) !== it.swipeId) {
            skippedStale.push(`#${it.mesId}（已切换备选）`);
            continue;
        }
        if (hashText(msg.mes) !== it.beforeHash) {
            skippedStale.push(`#${it.mesId}（原文已被修改）`);
            continue;
        }
        if (typeof msg?.extra?.display_text === 'string' && msg.extra.display_text.length > 0) {
            skippedStale.push(`#${it.mesId}（存在 display_text）`);
            continue;
        }

        const hadReasoning = Boolean(clearNativeReasoning && typeof msg?.extra?.reasoning === 'string' && msg.extra.reasoning.length > 0);
        snapshots.push({
            mesId: it.mesId,
            swipeId: it.swipeId,
            beforeRaw: msg.mes,
            beforeHash: it.beforeHash,
            afterRaw: it.afterRaw,
            afterHash: it.afterHash,
            clearedReasoning: hadReasoning,
            beforeReasoning: hadReasoning ? msg.extra.reasoning : undefined,
        });
    }

    if (!snapshots.length) {
        return {
            ok: false,
            code: 'ALL_STALE',
            error: `所选楼层已全部发生变化，未修改任何内容（${skippedStale.join('、')}）。`,
        };
    }

    const mutateTo = (snap, direction) => {
        const msg = chat[snap.mesId];
        const nextText = direction === 'after' ? snap.afterRaw : snap.beforeRaw;
        msg.mes = nextText;
        if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipe_id === snap.swipeId) {
            msg.swipes[msg.swipe_id] = nextText;
        }
        if (snap.clearedReasoning && msg.extra && typeof msg.extra === 'object') {
            msg.extra.reasoning = direction === 'after' ? '' : snap.beforeReasoning;
        }
        updateMessageBlock?.(snap.mesId, msg, { rerenderMessage: true });
    };

    for (const snap of snapshots) mutateTo(snap, 'after');

    try {
        if (typeof saveChat === 'function') await saveChat();
    } catch (err) {
        for (const snap of snapshots) mutateTo(snap, 'before');
        return {
            ok: false,
            code: 'SAVE_FAILED',
            error: `保存聊天失败（${err?.message || '未知错误'}），已自动将全部 ${snapshots.length} 楼回滚至清理前。`,
        };
    }

    return {
        ok: true,
        appliedCount: snapshots.length,
        skippedStale,
        undoRecord: {
            id: `cot_${Date.now().toString(36)}`,
            scope: scanResult.scope,
            createdAt: Date.now(),
            snapshots,
        },
    };
}

/**
 * Undo a previous batch cleanup, restoring every floor whose current hash still matches `afterHash`.
 */
export async function undoCotCleanupBatch({
    undoRecord,
    currentScope,
    chat,
    saveChat = null,
    updateMessageBlock = null,
}) {
    if (!undoRecord || !Array.isArray(undoRecord.snapshots) || !undoRecord.snapshots.length) {
        return { ok: false, error: '当前没有可撤销的清理记录。' };
    }
    if (undoRecord.scope !== String(currentScope ?? '')) {
        return { ok: false, error: '该撤销记录属于其他聊天，请切回原聊天后再撤销。' };
    }

    const toRestore = [];
    const conflicts = [];
    for (const snap of undoRecord.snapshots) {
        const msg = chat?.[snap.mesId];
        if (!msg || typeof msg.mes !== 'string') {
            conflicts.push(`#${snap.mesId}（楼层缺失）`);
            continue;
        }
        if (Number(msg.swipe_id ?? 0) !== snap.swipeId || hashText(msg.mes) !== snap.afterHash) {
            conflicts.push(`#${snap.mesId}（清理后又被编辑或换备选）`);
            continue;
        }
        toRestore.push(snap);
    }

    if (!toRestore.length) {
        return { ok: false, error: `无可安全还原的楼层（${conflicts.join('、')}）。` };
    }

    const apply = (snap, text, reasoningVal) => {
        const msg = chat[snap.mesId];
        msg.mes = text;
        if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipe_id === snap.swipeId) {
            msg.swipes[msg.swipe_id] = text;
        }
        if (snap.clearedReasoning && msg.extra && typeof msg.extra === 'object') {
            msg.extra.reasoning = reasoningVal;
        }
        updateMessageBlock?.(snap.mesId, msg, { rerenderMessage: true });
    };

    for (const snap of toRestore) apply(snap, snap.beforeRaw, snap.beforeReasoning);

    try {
        if (typeof saveChat === 'function') await saveChat();
    } catch (err) {
        for (const snap of toRestore) apply(snap, snap.afterRaw, '');
        return { ok: false, error: `撤销后保存失败（${err?.message || '未知错误'}），已保持清理后状态。` };
    }

    return {
        ok: true,
        restoredCount: toRestore.length,
        conflicts,
    };
}

export function buildBackupJsonPayload(scanResult, selectedMesIds) {
    const idSet = new Set((selectedMesIds || []).map(Number));
    const entries = (scanResult?.items || [])
        .filter(it => it.safe && idSet.has(it.mesId))
        .map(it => ({
            mesId: it.mesId,
            swipeId: it.swipeId,
            characterName: it.characterName,
            tags: it.tags,
            beforeRaw: it.beforeRaw,
        }));
    return {
        format: 'wbw-cot-backup-v1',
        exportedAt: new Date().toISOString(),
        scope: scanResult?.scope || '',
        entryCount: entries.length,
        entries,
    };
}

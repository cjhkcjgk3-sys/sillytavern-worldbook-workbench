/**
 * B: Pure local-rewrite, batch numbered protocol validator, diff builder,
 * persistent backup/undo store, and temporary regeneration requirement state machine.
 */

import { extractBodyScope, normalizeBodyRules } from '../../core/body-scope.js';
import { applyAnchoredReplacements, createAnchor, hashText } from '../../core/text-anchor.js';

export const REWRITE_STORAGE_KEY = 'wbw_local_rewrite_v1';
export const REQ_PROMPT_KEY = 'wbw_temp_writing_requirement';

export const REWRITE_MODES = Object.freeze({
    rewrite: { id: 'rewrite', label: '局部重写', instruction: '在保持上下文衔接与人物设定的前提下重写所选片段，使其更自然流畅。' },
    polish: { id: 'polish', label: '润色', instruction: '润色所选片段的措辞与节奏，去除生硬套话，保留原有情节与信息。' },
    expand: { id: 'expand', label: '扩写', instruction: '适度扩充所选片段的具体动作、环境或互动细节，避免空洞堆砌形容词。' },
    condense: { id: 'condense', label: '精简', instruction: '精简所选片段，删去重复赘述与多余修饰语，保留核心推进。' },
    tone: { id: 'tone', label: '修正语气', instruction: '修正所选片段的人物说话语气与神态分寸，使其符合角色性格与当前情境。' },
    to_body_end: { id: 'to_body_end', label: '从此处重写到正文末尾', instruction: '从所选起始位置重新续写至本楼正文结尾，保持与前半段自然衔接；不要输出表格、备注或总结标签。' },
    custom: { id: 'custom', label: '自由要求', instruction: '严格按附加具体要求改写所选片段。' },
});

export const CONTEXT_SCOPES = Object.freeze({
    neighbor: { id: 'neighbor', label: '轻量邻段（前后约 400 字）' },
    floor_body: { id: 'floor_body', label: '整楼纯正文（排除标签与表格）' },
    related_context: { id: 'related_context', label: '相关完整上下文（前两楼正文 + 本楼正文）' },
});

export const QUICK_EDIT_LABELS = Object.freeze({
    quick_delete: '选区快删',
    quick_replace: '选区快改',
    quick_insert_before: '选区前插',
    quick_insert_after: '选区后插',
});

export const DEFAULT_QUICK_EDIT_SETTINGS = Object.freeze({
    enabled: false,
    confirmDeleteMode: 'always', // 'always' | 'threshold'
    confirmDeleteThreshold: 200,
});

export function normalizeQuickEditSettings(raw = {}) {
    const num = Math.trunc(Number(raw?.confirmDeleteThreshold));
    const threshold = Number.isFinite(num) && num >= 1 ? Math.min(5000, num) : DEFAULT_QUICK_EDIT_SETTINGS.confirmDeleteThreshold;
    return {
        enabled: Boolean(raw?.enabled),
        confirmDeleteMode: raw?.confirmDeleteMode === 'threshold' ? 'threshold' : 'always',
        confirmDeleteThreshold: threshold,
    };
}

export function detectMarkupBoundaryRisk(rawText, rawStart, rawEnd) {
    const text = typeof rawText === 'string' ? rawText : '';
    const quote = text.slice(rawStart, rawEnd);
    if (/<\/?[a-zA-Z][^>]*>?|```/.test(quote) || quote.includes('<') || quote.includes('>')) {
        return true;
    }
    const before = text.slice(Math.max(0, rawStart - 80), rawStart);
    const after = text.slice(rawEnd, Math.min(text.length, rawEnd + 80));
    const unclosedTagBefore = before.lastIndexOf('<') > before.lastIndexOf('>');
    const unclosedTagAfter = after.indexOf('>') >= 0 && (after.indexOf('<') === -1 || after.indexOf('>') < after.indexOf('<'));
    return unclosedTagBefore && unclosedTagAfter;
}

export function shouldConfirmQuickDelete({ quote = '', rawText = '', rawStart = 0, rawEnd = 0, settings = {} }) {
    const normalized = normalizeQuickEditSettings(settings);
    const charCount = String(quote).length;
    const tagRisk = detectMarkupBoundaryRisk(rawText, rawStart, rawEnd);
    const longRisk = charCount >= 1200;
    const reasons = [];
    let confirm = false;

    if (normalized.confirmDeleteMode === 'always') {
        confirm = true;
        reasons.push('已开启「每次删除都弹确认」');
    } else {
        if (charCount > normalized.confirmDeleteThreshold) {
            confirm = true;
            reasons.push(`所选内容共 ${charCount} 字，超过自定义确认阈值（${normalized.confirmDeleteThreshold} 字）`);
        }
        if (tagRisk) {
            confirm = true;
            reasons.push('选区包含或紧邻 HTML/代码块标签，请核对后再删');
        }
    }
    if (longRisk) {
        reasons.push(`本次选区较长（${charCount} 字，约一屏以上），请仔细核对`);
    }
    return { confirm, reasons, charCount, tagRisk, longRisk };
}

export function computeQuickEditReplacement(quote, action, inputText = '') {
    const src = String(quote ?? '');
    const inp = String(inputText ?? '');
    if (action === 'delete') return { ok: true, mode: 'quick_delete', replacement: '' };
    if (action === 'replace') {
        if (!inp.length) {
            return { ok: false, error: '替换内容为空；如需删掉选中内容，请使用「删除」功能。' };
        }
        return { ok: true, mode: 'quick_replace', replacement: inp };
    }
    if (action === 'insert_before') {
        if (!inp.length) return { ok: false, error: '请输入要插入的内容。' };
        return { ok: true, mode: 'quick_insert_before', replacement: `${inp}${src}` };
    }
    if (action === 'insert_after') {
        if (!inp.length) return { ok: false, error: '请输入要插入的内容。' };
        return { ok: true, mode: 'quick_insert_after', replacement: `${src}${inp}` };
    }
    return { ok: false, error: '不支持的选区操作类型。' };
}

function makeId(prefix = 'rw') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Expand an anchor to `[anchor.rawStart, trailingBodyEnd)` when mode === 'to_body_end',
 * keeping all trailing non-body attachments (`<note>`, `<table>`, Markdown tables, summaries) untouched.
 */
export function resolveTargetAnchorForMode(rawText, anchor, mode, bodyRules = {}) {
    if (!anchor || typeof rawText !== 'string') throw new Error('缺少原文或选区锚点。');
    if (mode !== 'to_body_end') {
        return createAnchor({
            scope: anchor.scope,
            mesId: anchor.mesId,
            swipeId: anchor.swipeId,
            rawText,
            rawStart: anchor.rawStart,
            rawEnd: anchor.rawEnd,
        });
    }
    const bodyScope = extractBodyScope(rawText, bodyRules);
    const bodyEnd = bodyScope.trailingBodyEnd();
    const end = Math.max(anchor.rawEnd, bodyEnd);
    return createAnchor({
        scope: anchor.scope,
        mesId: anchor.mesId,
        swipeId: anchor.swipeId,
        rawText,
        rawStart: anchor.rawStart,
        rawEnd: end,
    });
}

/**
 * Validate batch rewrite targets against `rawText` before requesting or applying:
 * rejects empty targets, out-of-range offsets, stale quotes, and overlapping ranges.
 */
export function validateRewriteTargets(rawText, items) {
    if (typeof rawText !== 'string') return { ok: false, error: '目标消息正文无效。' };
    if (!Array.isArray(items) || !items.length) return { ok: false, error: '请至少选择一处需要改写的片段。' };

    const checked = [];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const anchor = it?.anchor;
        const num = i + 1;
        if (!anchor || !Number.isInteger(anchor.rawStart) || !Number.isInteger(anchor.rawEnd)) {
            return { ok: false, error: `第 #${num} 项缺少有效的原文锚点。` };
        }
        if (anchor.rawStart < 0 || anchor.rawEnd <= anchor.rawStart || anchor.rawEnd > rawText.length) {
            return { ok: false, error: `第 #${num} 项区间越界，原文可能已变更。` };
        }
        const actual = rawText.slice(anchor.rawStart, anchor.rawEnd);
        if (actual !== anchor.quote) {
            return { ok: false, error: `第 #${num} 项原文已发生变化，拒绝基于旧选区改写。` };
        }
        checked.push({ index: i, id: num, rawStart: anchor.rawStart, rawEnd: anchor.rawEnd, quote: actual });
    }

    const sorted = [...checked].sort((a, b) => a.rawStart - b.rawStart || a.rawEnd - b.rawEnd);
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].rawStart < sorted[i - 1].rawEnd) {
            return {
                ok: false,
                error: `改写选区 #${sorted[i - 1].id} 与 #${sorted[i].id} 存在重叠区间，已拒绝执行以避免错写。`,
            };
        }
    }
    return { ok: true, items: checked };
}

/**
 * Build transparent previewable prompt payload for user-initiated local rewrite.
 */
export function buildRewritePromptPayload({
    rawText,
    items,
    mode = 'rewrite',
    customInstruction = '',
    contextScope = 'neighbor',
    chat = [],
    mesId = 0,
    bodyRules = {},
}) {
    const valid = validateRewriteTargets(rawText, items);
    if (!valid.ok) throw new Error(valid.error);

    const scopeObj = extractBodyScope(rawText, bodyRules);
    const modeMeta = REWRITE_MODES[mode] ?? REWRITE_MODES.rewrite;

    let contextBlock = '';
    if (contextScope === 'neighbor') {
        const snippets = items.map((it, idx) => {
            const a = it.anchor;
            const left = rawText.slice(Math.max(0, a.rawStart - 380), a.rawStart);
            const right = rawText.slice(a.rawEnd, Math.min(rawText.length, a.rawEnd + 380));
            return `[片段 #${idx + 1} 邻近上下文]\n前文：${left}\n【待改写原文 #${idx + 1}】：${a.quote}\n后文：${right}`;
        });
        contextBlock = snippets.join('\n\n');
    } else if (contextScope === 'floor_body') {
        contextBlock = `[本楼纯正文（已排除标签与表格）]\n${scopeObj.plainBody}`;
    } else {
        const prevTurns = [];
        for (let i = Math.max(0, mesId - 2); i < mesId; i++) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            const pScope = extractBodyScope(m.mes || '', bodyRules);
            const roleLabel = m.is_user ? '用户' : (m.name || '角色');
            prevTurns.push(`[#${i} ${roleLabel}]\n${pScope.plainBody.slice(-2500)}`);
        }
        contextBlock = [
            ...(prevTurns.length ? ['[前序关联上下文]', ...prevTurns] : []),
            '[本楼纯正文（已排除标签与表格）]',
            scopeObj.plainBody,
        ].join('\n\n');
    }

    const numberedTargets = items.map((it, idx) => {
        const itemNote = it.reason || customInstruction || '';
        return `<<<TARGET ${idx + 1}>>>\n原文：\n${it.anchor.quote}\n要求：${modeMeta.instruction}${itemNote ? `（补充：${itemNote}）` : ''}\n<<<END_TARGET ${idx + 1}>>>`;
    }).join('\n\n');

    const systemPrompt = [
        '你是精准的中文小说局部改写助手。只能输出请求的编号改写结果，严禁改写未选中的段落，严禁增删编号，严禁附带寒暄或解释。',
        '输出格式必须严格使用成对编号块（每个编号恰好出现一次）：',
        '<<<ITEM 1>>>',
        '替换后的新文本',
        '<<<END 1>>>',
    ].join('\n');

    const userPrompt = [
        `改写模式：${modeMeta.label}`,
        customInstruction ? `总体要求：${customInstruction}` : '',
        '',
        contextBlock,
        '',
        '请按原编号逐一返回以下目标的替换文本：',
        numberedTargets,
    ].filter(Boolean).join('\n');

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    return {
        messages,
        summary: {
            modeLabel: modeMeta.label,
            contextLabel: CONTEXT_SCOPES[contextScope]?.label ?? contextScope,
            targetCount: items.length,
            sentCharCount: systemPrompt.length + userPrompt.length,
            excludedNonBodyCount: scopeObj.excludedRanges.length,
        },
    };
}

/**
 * Parse and strictly validate numbered batch rewrite results (`1..expectedCount`).
 * Supports `<<<ITEM k>>>...<<<END k>>>` blocks OR JSON `[{"id": k, "replacement": "..."}]`.
 * Rejects missing IDs (缺号), duplicate IDs (重号), out-of-range IDs (越界), and empty replacements (空结果).
 * Matches strictly by explicit ID `k` so out-of-order blocks (e.g. `#2` before `#1`) never cross-write,
 * or rejects if `rejectOutOfOrder` is true.
 */
export function parseNumberedRewriteResponse(rawResponse, expectedCount, { rejectOutOfOrder = false } = {}) {
    if (!Number.isInteger(expectedCount) || expectedCount < 1) {
        return { ok: false, error: '期望的改写项数量无效。' };
    }
    const text = typeof rawResponse === 'string' ? rawResponse.trim() : '';
    if (!text) {
        return { ok: false, error: '模型返回为空结果，未应用任何改动。' };
    }

    const rawEntries = []; // { id, replacement }

    // 1. Check `<<<ITEM k>>>...<<<END k>>>` protocol
    const blockRe = /<<<ITEM\s+(\d+)>>>\r?\n?([\s\S]*?)\r?\n?<<<END(?:_ITEM)?\s+\1>>>/g;
    let m;
    while ((m = blockRe.exec(text)) !== null) {
        rawEntries.push({ id: Number(m[1]), replacement: m[2] });
    }

    // 2. Fallback: JSON array `[{"id": 1, "replacement": "..."}]` (strip optional ```json fence)
    if (rawEntries.length === 0) {
        const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        if (unfenced.startsWith('[')) {
            try {
                const arr = JSON.parse(unfenced);
                if (Array.isArray(arr)) {
                    for (const row of arr) {
                        rawEntries.push({
                            id: Number(row?.id),
                            replacement: typeof row?.replacement === 'string' ? row.replacement : '',
                        });
                    }
                }
            } catch {
                return { ok: false, error: '模型返回的 JSON 编号结果格式损坏，无法安全解析。' };
            }
        }
    }

    // 3. Single-item plain fallback ONLY when expectedCount === 1 and no stray ITEM markers exist
    if (rawEntries.length === 0) {
        if (expectedCount === 1 && !/<<<ITEM\b/i.test(text)) {
            rawEntries.push({ id: 1, replacement: text });
        } else {
            return { ok: false, error: '模型未按编号对照格式返回结果，为防止错写已拒绝解析。' };
        }
    }

    const seen = new Map();
    let prevId = 0;
    for (const entry of rawEntries) {
        if (!Number.isInteger(entry.id) || entry.id < 1 || entry.id > expectedCount) {
            return { ok: false, error: `返回存在越界编号 #${entry.id}（有效范围 1..${expectedCount}），已拒绝套用。` };
        }
        if (seen.has(entry.id)) {
            return { ok: false, error: `返回存在重复编号 #${entry.id}，已拒绝套用。` };
        }
        if (rejectOutOfOrder && entry.id < prevId) {
            return { ok: false, error: `返回编号顺序异常（#${entry.id} 出现在 #${prevId} 之后），已拒绝自动套用。` };
        }
        if (!entry.replacement || !entry.replacement.trim()) {
            return { ok: false, error: `编号 #${entry.id} 返回空结果，已拒绝套用。` };
        }
        prevId = entry.id;
        seen.set(entry.id, entry.replacement);
    }

    const missing = [];
    for (let id = 1; id <= expectedCount; id++) {
        if (!seen.has(id)) missing.push(`#${id}`);
    }
    if (missing.length > 0) {
        return { ok: false, error: `返回结果缺号（缺少 ${missing.join('、')}），已拒绝套用。` };
    }

    const results = [];
    for (let id = 1; id <= expectedCount; id++) {
        results.push({ id, replacement: seen.get(id) });
    }
    return { ok: true, results };
}

/**
 * Simple character/line diff summary for before/after visual inspection.
 */
export function computeDiffPreview(beforeText, afterText) {
    const a = typeof beforeText === 'string' ? beforeText : '';
    const b = typeof afterText === 'string' ? afterText : '';
    let prefixLen = 0;
    const minLen = Math.min(a.length, b.length);
    while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) prefixLen++;

    let suffixLen = 0;
    while (
        suffixLen < minLen - prefixLen
        && a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
    ) {
        suffixLen++;
    }

    return {
        unchangedPrefix: a.slice(0, prefixLen),
        removed: a.slice(prefixLen, a.length - suffixLen),
        added: b.slice(prefixLen, b.length - suffixLen),
        unchangedSuffix: suffixLen > 0 ? a.slice(a.length - suffixLen) : '',
        charDelta: b.length - a.length,
    };
}

/**
 * Detect whether the target message contains non-body summary/table blocks that might fall out of sync
 * after rewriting the story prose.
 */
export function detectAttachmentMismatchRisk(rawText, bodyRules = {}) {
    const scope = extractBodyScope(rawText, bodyRules);
    const risky = scope.excludedRanges.filter(r =>
        r.kind === 'markdown_table'
        || r.labels?.some(l => ['table', 'summary', 'status', 'stat', 'stats'].includes(l)),
    );
    return {
        hasRisk: risky.length > 0,
        count: risky.length,
        labels: [...new Set(risky.flatMap(r => r.labels?.length ? r.labels : [r.kind]))],
    };
}

function emptyStoreState() {
    return {
        version: 1,
        history: [], // persisted across reload for undo & failed-save recovery
        savedRequirements: [], // favorite prompt snippets for Regenerate-with-Requirements
        bodyRules: normalizeBodyRules(),
        quickEdit: normalizeQuickEditSettings(),
    };
}

/**
 * Persistent local-rewrite & regenerate-with-requirements coordinator.
 */
export function createLocalRewriteController({ storage = null, onChange = null } = {}) {
    let state = loadState();
    let activeProposal = null;
    // Ephemeral per-chat armed requirement state (`{ scope, text, remainingRounds }`)
    let armedRequirement = null;
    let inFlightGeneration = null;

    function loadState() {
        try {
            const raw = storage?.getItem?.(REWRITE_STORAGE_KEY);
            if (!raw) return emptyStoreState();
            const parsed = JSON.parse(raw);
            return {
                version: 1,
                history: Array.isArray(parsed.history) ? parsed.history : [],
                savedRequirements: Array.isArray(parsed.savedRequirements) ? parsed.savedRequirements : [],
                bodyRules: normalizeBodyRules(parsed.bodyRules || {}),
                quickEdit: normalizeQuickEditSettings(parsed.quickEdit || {}),
            };
        } catch {
            return emptyStoreState();
        }
    }

    function updateQuickEditSettings(patch = {}) {
        state.quickEdit = normalizeQuickEditSettings({ ...state.quickEdit, ...patch });
        persist();
        return state.quickEdit;
    }

    function persist() {
        try {
            storage?.setItem?.(REWRITE_STORAGE_KEY, JSON.stringify(state));
        } catch {
            // Keep working in memory if quota exceeded.
        }
        onChange?.();
    }

    function createProposal({
        scope,
        mesId,
        swipeId,
        rawText,
        items,
        mode = 'rewrite',
        customInstruction = '',
        contextScope = 'neighbor',
    }) {
        const resolvedItems = items.map((it, idx) => {
            const resolvedAnchor = resolveTargetAnchorForMode(rawText, it.anchor, mode, state.bodyRules);
            return {
                id: idx + 1,
                anchor: resolvedAnchor,
                reason: String(it.reason ?? ''),
                replacement: typeof it.replacement === 'string' ? it.replacement : '',
                decision: typeof it.replacement === 'string' && it.replacement ? 'accepted' : 'pending',
                error: '',
            };
        });
        const check = validateRewriteTargets(rawText, resolvedItems);
        if (!check.ok) throw new Error(check.error);

        activeProposal = {
            proposalId: makeId('prop'),
            scope: String(scope ?? ''),
            mesId: Number(mesId),
            swipeId: Number(swipeId ?? 0),
            baseRawHash: hashText(rawText),
            originalSnapshot: rawText,
            mode,
            customInstruction: String(customInstruction ?? ''),
            contextScope,
            status: resolvedItems.every(x => x.replacement) ? 'ready' : 'draft',
            error: '',
            items: resolvedItems,
            createdAt: Date.now(),
        };
        onChange?.();
        return activeProposal;
    }

    function applyModelResponseToProposal(proposalId, rawResponse, options = {}) {
        if (!activeProposal || activeProposal.proposalId !== proposalId) {
            return { ok: false, error: '当前改写提案已关闭或已更新。' };
        }
        const parsed = parseNumberedRewriteResponse(rawResponse, activeProposal.items.length, options);
        if (!parsed.ok) {
            activeProposal.status = 'error';
            activeProposal.error = parsed.error;
            onChange?.();
            return parsed;
        }
        for (const res of parsed.results) {
            const target = activeProposal.items.find(x => x.id === res.id);
            if (target && target.decision !== 'rejected') {
                target.replacement = res.replacement;
                target.decision = 'accepted';
                target.error = '';
            }
        }
        activeProposal.status = 'ready';
        activeProposal.error = '';
        onChange?.();
        return { ok: true, proposal: activeProposal };
    }

    function setItemDecision(itemId, decision, manualReplacement = undefined) {
        if (!activeProposal) return null;
        const item = activeProposal.items.find(x => x.id === itemId);
        if (!item) return null;
        if (manualReplacement !== undefined) {
            item.replacement = String(manualReplacement);
        }
        if (['accepted', 'rejected', 'pending'].includes(decision)) {
            item.decision = decision;
        }
        onChange?.();
        return item;
    }

    /**
     * Safely apply accepted items in `activeProposal` to the live host context,
     * verifying chat scope, message index, swipe index, and exact raw hash,
     * with attachment-mismatch confirmation and save-failure rollback/recovery.
     */
    async function commitProposal({
        currentScope,
        chat,
        saveChat,
        updateMessageBlock,
        confirmAttachmentMismatch = false,
        onAfterSuccess = null,
    }) {
        const prop = activeProposal;
        if (!prop) return { ok: false, error: '当前没有待应用的改写提案。' };

        if (prop.scope !== String(currentScope ?? '')) {
            return {
                ok: false,
                code: 'CHAT_SWITCHED',
                error: '模型返回或预览期间已切换聊天，已阻止跨聊天写入；提案草稿已保留，切回原聊天后可继续应用。',
            };
        }
        const message = chat?.[prop.mesId];
        if (!message || typeof message.mes !== 'string') {
            return { ok: false, code: 'FLOOR_MISSING', error: '目标楼层不存在或已被删除，已阻止写入。' };
        }
        const liveSwipe = Number(message.swipe_id ?? 0);
        if (liveSwipe !== prop.swipeId) {
            return {
                ok: false,
                code: 'SWIPE_CHANGED',
                error: `目标楼层已从备选 ${prop.swipeId + 1} 切换到备选 ${liveSwipe + 1}，已阻止错写；请切回备选 ${prop.swipeId + 1} 后应用。`,
            };
        }
        if (hashText(message.mes) !== prop.baseRawHash) {
            return {
                ok: false,
                code: 'RAW_MODIFIED',
                error: '目标楼层原文已被修改，拒绝静默覆盖；提案结果已保留供手动核对或重试。',
            };
        }

        const acceptedItems = prop.items.filter(x => x.decision === 'accepted');
        if (!acceptedItems.length) {
            return { ok: false, code: 'NONE_ACCEPTED', error: '没有处于「接受」状态的改写项（已拒绝的项保持原文不变）。' };
        }
        for (const it of acceptedItems) {
            if (!it.replacement || !it.replacement.trim()) {
                return { ok: false, code: 'EMPTY_REPLACEMENT', error: `第 #${it.id} 项替换内容为空，请编辑或拒绝该项后再应用。` };
            }
        }

        const risk = detectAttachmentMismatchRisk(message.mes, state.bodyRules);
        if (risk.hasRisk && !confirmAttachmentMismatch) {
            return {
                ok: false,
                code: 'ATTACHMENT_MISMATCH_CONFIRM',
                needsConfirmation: true,
                risk,
                error: `本楼包含附加非正文块（${risk.labels.join('、')}），局部改写正文后原表格或摘要可能与新剧情不一致。请确认「仅更新正文并保留原附加块」后继续。`,
            };
        }

        const beforeRaw = message.mes;
        const afterRaw = applyAnchoredReplacements(
            beforeRaw,
            acceptedItems.map(it => ({
                rawStart: it.anchor.rawStart,
                rawEnd: it.anchor.rawEnd,
                expectedQuote: it.anchor.quote,
                replacement: it.replacement,
            })),
        );

        const historyRecord = {
            id: makeId('hist'),
            scope: prop.scope,
            mesId: prop.mesId,
            swipeId: prop.swipeId,
            mode: prop.mode,
            beforeRaw,
            beforeHash: hashText(beforeRaw),
            afterRaw,
            afterHash: hashText(afterRaw),
            acceptedCount: acceptedItems.length,
            rejectedCount: prop.items.filter(x => x.decision === 'rejected').length,
            status: 'pending_save',
            createdAt: Date.now(),
        };
        state.history.unshift(historyRecord);
        if (state.history.length > 35) state.history.length = 35;
        persist();

        // Apply to active swipe only; untouched swipes remain untouched.
        message.mes = afterRaw;
        if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
            message.swipes[message.swipe_id] = afterRaw;
        }
        updateMessageBlock?.(prop.mesId, message, { rerenderMessage: true });

        try {
            if (typeof saveChat === 'function') {
                await saveChat();
            }
        } catch (err) {
            // Rollback live message on save failure while keeping recovery draft in history & activeProposal!
            message.mes = beforeRaw;
            if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
                message.swipes[message.swipe_id] = beforeRaw;
            }
            updateMessageBlock?.(prop.mesId, message, { rerenderMessage: true });
            historyRecord.status = 'save_failed';
            historyRecord.lastError = err?.message || '保存失败';
            persist();
            return {
                ok: false,
                code: 'SAVE_FAILED',
                historyId: historyRecord.id,
                error: `酒馆保存聊天失败（${historyRecord.lastError}），已自动恢复内存原文并保留改写提案与备份，可稍后直接点击重试应用。`,
            };
        }

        historyRecord.status = 'applied';
        activeProposal = null;
        persist();
        onAfterSuccess?.({ mesId: historyRecord.mesId, swipeId: historyRecord.swipeId, historyRecord });
        return { ok: true, historyRecord, afterRaw };
    }

    /**
     * Undo a previously applied rewrite (works even after a full browser reload!).
     */
    async function undoHistory(historyId, { currentScope, chat, saveChat, updateMessageBlock, onAfterSuccess = null }) {
        const rec = state.history.find(h => h.id === historyId);
        if (!rec) return { ok: false, error: '未找到该条改写历史记录。' };
        if (rec.status === 'undone') return { ok: false, error: '该条改写已经撤销过了。' };
        if (rec.scope !== String(currentScope ?? '')) {
            return { ok: false, error: '该条记录属于其他聊天，请切回对应聊天后再撤销。' };
        }
        const message = chat?.[rec.mesId];
        if (!message) return { ok: false, error: '目标楼层不存在，无法撤销。' };

        const targetSwipe = rec.swipeId;
        const activeSwipe = Number(message.swipe_id ?? 0);
        const currentSwipeText = activeSwipe === targetSwipe
            ? message.mes
            : (Array.isArray(message.swipes) ? message.swipes[targetSwipe] : null);

        if (typeof currentSwipeText !== 'string' || hashText(currentSwipeText) !== rec.afterHash) {
            return {
                ok: false,
                error: '该备选在改写后又被进一步编辑过，为避免覆盖新内容已拒绝自动回滚（可在历史记录中复制原文备份）。',
            };
        }

        if (activeSwipe === targetSwipe) {
            message.mes = rec.beforeRaw;
        }
        if (Array.isArray(message.swipes) && typeof message.swipes[targetSwipe] === 'string') {
            message.swipes[targetSwipe] = rec.beforeRaw;
        }
        if (activeSwipe === targetSwipe) {
            updateMessageBlock?.(rec.mesId, message, { rerenderMessage: true });
        }

        try {
            if (typeof saveChat === 'function') await saveChat();
        } catch (err) {
            // Revert rollback if save failed
            if (activeSwipe === targetSwipe) message.mes = rec.afterRaw;
            if (Array.isArray(message.swipes) && typeof message.swipes[targetSwipe] === 'string') {
                message.swipes[targetSwipe] = rec.afterRaw;
            }
            if (activeSwipe === targetSwipe) {
                updateMessageBlock?.(rec.mesId, message, { rerenderMessage: true });
            }
            return { ok: false, error: `撤销后保存聊天失败：${err?.message || '未知错误'}` };
        }

        rec.status = 'undone';
        persist();
        onAfterSuccess?.({ mesId: rec.mesId, swipeId: rec.swipeId, historyRecord: rec });
        return { ok: true, restoredRaw: rec.beforeRaw, historyRecord: rec };
    }

    /**
     * Apply a direct inline quick-edit/delete/insert on a single anchored selection
     * while preserving swipe isolation, history backup, undoability, and save-failure rollback.
     */
    async function commitQuickEdit({
        currentScope,
        chat,
        mesId,
        swipeId,
        anchor,
        action,
        inputText = '',
        saveChat,
        updateMessageBlock,
        onAfterSuccess = null,
    }) {
        if (!anchor || anchor.scope !== String(currentScope ?? '')) {
            return { ok: false, code: 'CHAT_SWITCHED', error: '当前已切换聊天，已阻止跨聊天修改。' };
        }
        const message = chat?.[mesId];
        if (!message || typeof message.mes !== 'string') {
            return { ok: false, code: 'FLOOR_MISSING', error: '目标楼层不存在或已被删除，已阻止修改。' };
        }
        if (typeof message?.extra?.display_text === 'string' && message.extra.display_text.length > 0) {
            return {
                ok: false,
                code: 'DISPLAY_TEXT_PRESENT',
                error: '该楼层存在插件缓存的 display_text 显示副本，原地修改原文可能不会同步显示或引发冲突，请使用原生编辑检查。',
            };
        }
        const liveSwipe = Number(message.swipe_id ?? 0);
        if (liveSwipe !== Number(swipeId ?? 0)) {
            return {
                ok: false,
                code: 'SWIPE_CHANGED',
                error: `目标楼层已从备选 ${Number(swipeId ?? 0) + 1} 切换到备选 ${liveSwipe + 1}，已阻止错写。`,
            };
        }
        if (hashText(message.mes) !== anchor.rawHash || message.mes.slice(anchor.rawStart, anchor.rawEnd) !== anchor.quote) {
            return {
                ok: false,
                code: 'RAW_MODIFIED',
                error: '目标楼层原文已发生变化，请重新选中后再操作。',
            };
        }

        const built = computeQuickEditReplacement(anchor.quote, action, inputText);
        if (!built.ok) {
            return { ok: false, code: 'INVALID_EDIT', error: built.error };
        }

        const beforeRaw = message.mes;
        const afterRaw = applyAnchoredReplacements(beforeRaw, [{
            rawStart: anchor.rawStart,
            rawEnd: anchor.rawEnd,
            expectedQuote: anchor.quote,
            replacement: built.replacement,
        }]);

        const historyRecord = {
            id: makeId('hist'),
            scope: anchor.scope,
            mesId: Number(mesId),
            swipeId: Number(swipeId ?? 0),
            mode: built.mode,
            beforeRaw,
            beforeHash: hashText(beforeRaw),
            afterRaw,
            afterHash: hashText(afterRaw),
            acceptedCount: 1,
            rejectedCount: 0,
            status: 'pending_save',
            createdAt: Date.now(),
        };
        state.history.unshift(historyRecord);
        if (state.history.length > 35) state.history.length = 35;
        persist();

        message.mes = afterRaw;
        if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
            message.swipes[message.swipe_id] = afterRaw;
        }
        updateMessageBlock?.(Number(mesId), message, { rerenderMessage: true });

        try {
            if (typeof saveChat === 'function') {
                await saveChat();
            }
        } catch (err) {
            message.mes = beforeRaw;
            if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
                message.swipes[message.swipe_id] = beforeRaw;
            }
            updateMessageBlock?.(Number(mesId), message, { rerenderMessage: true });
            historyRecord.status = 'save_failed';
            historyRecord.lastError = err?.message || '保存失败';
            persist();
            return {
                ok: false,
                code: 'SAVE_FAILED',
                historyId: historyRecord.id,
                error: `酒馆保存聊天失败（${historyRecord.lastError}），已自动恢复原文。`,
            };
        }

        historyRecord.status = 'applied';
        persist();
        onAfterSuccess?.({ mesId: historyRecord.mesId, swipeId: historyRecord.swipeId, historyRecord });
        return { ok: true, historyRecord, afterRaw };
    }

    // --- Regenerate With Requirements (B3) state machine ---
    function saveFavoriteRequirement(text, label = '') {
        const clean = String(text ?? '').trim();
        if (!clean) throw new Error('写作要求内容不能为空。');
        const item = {
            id: makeId('req'),
            label: String(label || clean.slice(0, 20)).trim(),
            text: clean,
            createdAt: Date.now(),
        };
        state.savedRequirements.unshift(item);
        persist();
        return item;
    }

    function deleteFavoriteRequirement(id) {
        state.savedRequirements = state.savedRequirements.filter(r => r.id !== id);
        persist();
    }

    function armWritingRequirement({ scope, text, rounds = 1 }) {
        const clean = String(text ?? '').trim();
        if (!clean) {
            armedRequirement = null;
            inFlightGeneration = null;
            onChange?.();
            return null;
        }
        const r = Math.max(1, Math.min(50, Math.trunc(Number(rounds) || 1)));
        armedRequirement = {
            scope: String(scope ?? ''),
            text: clean,
            remainingRounds: r,
            totalRounds: r,
        };
        onChange?.();
        return armedRequirement;
    }

    function clearArmedRequirement() {
        armedRequirement = null;
        inFlightGeneration = null;
        onChange?.();
    }

    function formatInjectedRequirement(text) {
        return `[本次附加写作要求（用户临时补充，仅在合理且不违背角色核心设定时优先参考）]\n${text}`;
    }

    /**
     * Hook called on `GENERATION_STARTED(type, options, dryRun)`.
     * Never injects or consumes rounds on `dryRun`, `quiet`, `impersonate`, or different chats!
     */
    function onGenerationStarted({ currentScope, type = 'normal', dryRun = false, setExtensionPrompt }) {
        const clearHostPrompt = () => setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
        if (!armedRequirement || armedRequirement.remainingRounds <= 0) {
            inFlightGeneration = null;
            clearHostPrompt();
            return { injected: false };
        }
        if (dryRun || type === 'quiet' || type === 'impersonate' || String(currentScope ?? '') !== armedRequirement.scope) {
            // Do not clear an existing real inFlightGeneration if a background/dryRun overlaps,
            // just withhold extension prompt for this side/dryRun request.
            clearHostPrompt();
            return { injected: false, reason: dryRun ? 'dry_run' : (armedRequirement.scope !== currentScope ? 'other_chat' : 'side_request') };
        }
        const formatted = formatInjectedRequirement(armedRequirement.text);
        setExtensionPrompt?.(REQ_PROMPT_KEY, formatted, 1, 0, false, 0);
        inFlightGeneration = {
            scope: armedRequirement.scope,
            type,
            stopped: false,
            formatted,
        };
        return { injected: true, formatted };
    }

    function onGenerationStopped({ setExtensionPrompt }) {
        if (inFlightGeneration) inFlightGeneration.stopped = true;
        setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
    }

    function onMessageReceived({ currentScope, message, type = 'normal', isStopped = false, setExtensionPrompt }) {
        setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
        if (!inFlightGeneration || !armedRequirement) return { consumed: false };
        if (['quiet', 'impersonate', 'first_message', 'command', 'extension'].includes(type)) {
            return { consumed: false };
        }
        if (inFlightGeneration.stopped || isStopped || String(currentScope ?? '') !== inFlightGeneration.scope) {
            inFlightGeneration = null;
            return { consumed: false };
        }
        if (!message || message.is_user || message.is_system || !String(message.mes ?? '').trim() || message.mes === '...') {
            return { consumed: false };
        }
        inFlightGeneration = null;
        armedRequirement.remainingRounds -= 1;
        const left = armedRequirement.remainingRounds;
        if (left <= 0) {
            armedRequirement = null;
        }
        onChange?.();
        return { consumed: true, remainingRounds: Math.max(0, left) };
    }

    function onChatChanged({ setExtensionPrompt }) {
        inFlightGeneration = null;
        setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
        onChange?.();
    }

    return {
        get state() { return state; },
        get activeProposal() { return activeProposal; },
        get armedRequirement() { return armedRequirement; },
        discardProposal: () => { activeProposal = null; onChange?.(); },
        updateQuickEditSettings,
        createProposal,
        applyModelResponseToProposal,
        setItemDecision,
        commitProposal,
        commitQuickEdit,
        undoHistory,
        saveFavoriteRequirement,
        deleteFavoriteRequirement,
        armWritingRequirement,
        clearArmedRequirement,
        onGenerationStarted,
        onGenerationStopped,
        onMessageReceived,
        onChatChanged,
    };
}

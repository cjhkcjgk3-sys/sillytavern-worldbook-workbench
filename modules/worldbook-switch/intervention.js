/**
 * D: Pre-send preview, temporary per-round intervention, false-trigger evidence & export,
 * and watched-character absence tracker for `worldbook-switch`.
 *
 * Strictly zero automatic model requests, zero mutations to worldbooks on disk,
 * and zero cross-chat leakage.
 */

import { extractBodyScope } from '../../core/body-scope.js';
import { entryDisplayTitle, entryKey, evaluateGreenCap, integer, managed, parseKey, status, userCooldownMatch } from './core.js';
import { isAnchorAt, isReply, readDelta } from './timeline.js';

export const WSM_EXTRA_STORAGE_KEY = 'wbw_wsm_insights_v1';
export const WSM_GUIDE_PROMPT_KEY = 'wbw_wsm_guide_appear';

function makeId(prefix = 'wsm') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function scanEntryKeywordMatchesInText(text, keys = [], { caseSensitive = false, matchWholeWords = false } = {}) {
    if (typeof text !== 'string' || !text || !Array.isArray(keys)) return [];
    const hits = [];
    for (const rawKey of keys) {
        if (typeof rawKey !== 'string' || !rawKey.trim()) continue;
        const k = rawKey.trim();
        const rxMatch = k.match(/^\/(.+)\/([gimsuy]*)$/);
        if (rxMatch) {
            try {
                const flags = rxMatch[2].includes('g') ? rxMatch[2] : `${rxMatch[2]}g`;
                const rx = new RegExp(rxMatch[1], flags);
                const m = rx.exec(text);
                if (m && m[0].length > 0) {
                    hits.push({ key: k, index: m.index, matchText: m[0] });
                }
            } catch {}
            continue;
        }
        if (matchWholeWords && k.split(/\s+/).length === 1) {
            const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, caseSensitive ? '' : 'i');
            const m = rx.exec(text);
            if (m && m[0].length > 0) {
                hits.push({ key: k, index: m.index, matchText: m[0] });
            }
            continue;
        }
        const hay = caseSensitive ? text : text.toLocaleLowerCase();
        const needle = caseSensitive ? k : k.toLocaleLowerCase();
        const idx = hay.indexOf(needle);
        if (idx >= 0) {
            hits.push({ key: k, index: idx, matchText: text.slice(idx, idx + k.length) });
        }
    }
    return hits;
}

/**
 * Evaluate green-cap with temporary per-round intervention overrides (`priorityKeys`, `overrideCapLimit`).
 * Preserves exact `evaluateGreenCap` ranking for all non-overridden candidates.
 */
export function evaluateGreenCapWithIntervention(entries, chat, settings, defaults = {}, used = new Set(), intervention = null) {
    const effectiveLimit = Number.isInteger(intervention?.overrideCapLimit) && intervention.overrideCapLimit >= 1
        ? intervention.overrideCapLimit
        : integer(settings?.capLimit ?? 5, 1);
    const prioritySet = new Set(intervention?.priorityKeys ?? []);
    const patchedSettings = { ...settings, capLimit: effectiveLimit };

    if (!prioritySet.size) {
        return evaluateGreenCap(entries, chat, patchedSettings, defaults, used);
    }

    // Reserve priority keys via `used` union so `evaluateGreenCap` keeps them first and deducts them from `effectiveLimit`,
    // while keeping non-priority candidates ranked by exact native user/AI mention rules!
    const augmentedUsed = new Set(used);
    const presentKeys = new Set(
        (entries || [])
            .filter(e => e && !e.disable && !e.constant && !e.vectorized && managed(patchedSettings, e.world, e.uid, false))
            .map(e => entryKey(e.world, e.uid)),
    );
    for (const pk of prioritySet) {
        if (presentKeys.has(pk) && augmentedUsed.size < effectiveLimit) {
            augmentedUsed.add(pk);
        }
    }
    const res = evaluateGreenCap(entries, chat, patchedSettings, defaults, augmentedUsed);
    for (const item of res.kept) {
        if (prioritySet.has(item.key)) item.prioritizedByIntervention = true;
    }
    return res;
}

/**
 * Pure side-effect-free pre-send round preview (D1 & D01).
 * Never triggers generation, never mutates state/cooldown/chat/books.
 */
export async function buildPreSendPreview({
    entries = [],
    chat = [],
    draftUserText = '',
    view,
    settings,
    scanOptions = {},
    intervention = null,
    countTokensAsync = null,
}) {
    if (!settings.enabled) intervention = null;
    const simulatedChat = draftUserText && String(draftUserText).trim()
        ? [...chat, { is_user: true, mes: String(draftUserText) }]
        : [...chat];
    const round = view?.round ?? 1;
    const state = view?.state ?? { clock: 0, auto: {}, manual: {} };

    const excludeSet = new Set(intervention?.excludeKeys ?? []);
    const bypassCooldownSet = new Set(intervention?.bypassCooldownKeys ?? []);
    const prioritySet = new Set(intervention?.priorityKeys ?? []);
    const forceAddMap = new Map(Object.entries(intervention?.forceAdd ?? {})); // key -> { mode: 'lore_only'|'guide_appear' }

    const effectiveCapLimit = Number.isInteger(intervention?.overrideCapLimit) && intervention.overrideCapLimit >= 1
        ? intervention.overrideCapLimit
        : integer(settings?.capLimit ?? 5, 1);

    const conflicts = [];
    for (const k of excludeSet) {
        if (forceAddMap.has(k)) conflicts.push(`条目 ${k} 同时被设为「临时排除」与「临时加入」，临时排除将优先生效。`);
        if (prioritySet.has(k)) conflicts.push(`条目 ${k} 同时被设为「临时排除」与「优先保留」，临时排除将优先生效。`);
    }
    if (settings?.capEnabled && prioritySet.size > effectiveCapLimit) {
        conflicts.push(`「优先保留」共勾选 ${prioritySet.size} 条，超过本轮绿灯名额上限（${effectiveCapLimit} 条），超出部分仍会受名额限制。`);
    }

    const constantPredicted = [];
    const forceAddedPredicted = [];
    const preFiltered = [];
    const excludedByIntervention = [];
    const matchedGreenCandidates = [];
    const userBypassed = new Set();
    const contentByKey = new Map();
    const caveats = [
        '本预演为本地无副作用推算，不发送真实请求、不消耗冷却或写作要求轮数。',
        '若世界书含随机概率触发、包含组权重、递归链路或其他扩展动态改写，实际请求可能与预演存在差异；正式生成后可在楼层明细中对照。',
    ];

    let hasProbabilityEntries = false;
    let hasSecondaryEntries = false;

    const defaultDepth = integer(scanOptions.scanDepth ?? 2, 1);
    const nonSystemMsgs = [];
    for (let i = simulatedChat.length - 1; i >= 0; i--) {
        if (simulatedChat[i] && !simulatedChat[i].is_system) {
            nonSystemMsgs.push({ mes: simulatedChat[i].mes ?? '', is_user: Boolean(simulatedChat[i].is_user), index: i });
        }
    }

    for (const rawEntry of entries) {
        if (!rawEntry) continue;
        const key = entryKey(rawEntry.world, rawEntry.uid);
        if (rawEntry.disable && !forceAddMap.has(key)) continue;
        contentByKey.set(key, String(rawEntry.content ?? ''));
        const title = entryDisplayTitle(rawEntry);
        const charLen = String(rawEntry.content ?? '').length;

        if (rawEntry.useProbability && Number(rawEntry.probability ?? 100) < 100) {
            hasProbabilityEntries = true;
        }
        if (rawEntry.selective && Array.isArray(rawEntry.keysecondary) && rawEntry.keysecondary.length) {
            hasSecondaryEntries = true;
        }

        // 1. Temporary exclusion wins first
        if (excludeSet.has(key)) {
            excludedByIntervention.push({ key, world: rawEntry.world, uid: String(rawEntry.uid), title, charLen, reason: '发送前干预：本轮临时排除' });
            continue;
        }

        // 2. Cooldown / Manual Freeze pre-filter (unless bypassed for this round!)
        const st = status(state, settings, rawEntry.world, rawEntry.uid, round, Boolean(rawEntry.constant));
        const checkBlock = st.blocked && !bypassCooldownSet.has(key) && !forceAddMap.has(key);
        if (checkBlock && userCooldownMatch(rawEntry, st, draftUserText, settings, scanOptions)) userBypassed.add(key);
        if (checkBlock && !userBypassed.has(key)) {
            const reasons = [];
            if (st.cooldown > 0) reasons.push(`自动冷却余 ${st.cooldown} 回合`);
            if (st.manual > 0) reasons.push(`手动冻结余 ${st.manual} 回合`);
            preFiltered.push({
                key,
                world: String(rawEntry.world),
                uid: String(rawEntry.uid),
                title,
                charLen,
                cooldownRemaining: st.cooldown,
                manualRemaining: st.manual,
                reason: `预过滤：${reasons.join('、')}`,
            });
            continue;
        }

        // 3. Force-added un-triggered entry
        if (forceAddMap.has(key)) {
            const cfg = forceAddMap.get(key);
            const mode = cfg?.mode === 'guide_appear' ? 'guide_appear' : 'lore_only';
            forceAddedPredicted.push({
                key,
                world: String(rawEntry.world),
                uid: String(rawEntry.uid),
                title,
                charLen,
                mode,
                reason: mode === 'guide_appear'
                    ? '临时加入：本轮补充角色资料 + 附带一次自然登场写作引导'
                    : '临时加入：仅本轮补充角色资料（不附带登场要求）',
            });
            continue;
        }

        // 4. Constant (blue) entry
        if (rawEntry.constant) {
            constantPredicted.push({
                key,
                world: String(rawEntry.world),
                uid: String(rawEntry.uid),
                title,
                charLen,
                reason: bypassCooldownSet.has(key) ? '常驻（蓝灯 · 已临时解除本次冷却）' : '常驻（蓝灯）',
            });
            continue;
        }

        // 5. Primary keyword scan check within entry's scanDepth
        const depth = Math.min(1000, integer(rawEntry.scanDepth ?? defaultDepth, 1));
        const windowMsgs = nonSystemMsgs.slice(0, depth);
        const opts = {
            caseSensitive: rawEntry.caseSensitive ?? scanOptions.caseSensitive ?? false,
            matchWholeWords: rawEntry.matchWholeWords ?? scanOptions.matchWholeWords ?? false,
        };
        let matched = false;
        for (const m of windowMsgs) {
            if (scanEntryKeywordMatchesInText(m.mes, rawEntry.key, opts).length > 0) {
                matched = true;
                break;
            }
        }
        if (matched) {
            matchedGreenCandidates.push({ ...rawEntry, disable: false });
        }
    }

    if (hasProbabilityEntries) caveats.push('检测到部分条目启用了触发概率 (<100%)，正式生成时可能随机跳过。');
    if (hasSecondaryEntries) caveats.push('检测到部分条目含次级过滤词 (Selective)，预演按主关键词估算上限候选。');

    let greenKept = [];
    let capSkipped = [];
    let aiBelowMin = [];

    if (settings?.enabled && settings?.capEnabled) {
        const evalRes = evaluateGreenCapWithIntervention(
            matchedGreenCandidates,
            simulatedChat,
            settings,
            scanOptions,
            new Set(),
            intervention,
        );
        const lookupLen = (w, u) => contentByKey.get(entryKey(w, u))?.length ?? 0;
        greenKept = evalRes.kept.map(item => ({
            ...item,
            charLen: lookupLen(item.world, item.uid),
            reason: item.prioritizedByIntervention
                ? `发送前干预：优先保留（排序 #${item.rank}）`
                : (bypassCooldownSet.has(item.key) ? `已解除本次冷却 · 绿灯排序 #${item.rank}` : `绿灯触发保留 · 排序 #${item.rank}`),
        }));
        capSkipped = evalRes.capSkipped.map(item => ({
            ...item,
            charLen: lookupLen(item.world, item.uid),
            reason: `预计因绿灯名额不足跳过（排序 #${item.rank} > 上限 ${effectiveCapLimit}）`,
        }));
        aiBelowMin = evalRes.aiBelowMin.map(item => ({
            ...item,
            charLen: lookupLen(item.world, item.uid),
            reason: `预计因仅 AI 提及未达门槛跳过（AI ${item.aiHits} / 需 ≥${item.minRequired}）`,
        }));
    }
    // The host keeps triggered entries outside the cap's scope. They cost no managed slots.
    const capped = settings.enabled && settings.capEnabled;
    for (const e of matchedGreenCandidates) {
        if (capped && !e.vectorized && managed(settings, e.world, e.uid, false)) continue;
        greenKept.push({
            key: entryKey(e.world, e.uid),
            world: String(e.world),
            uid: String(e.uid),
            title: entryDisplayTitle(e),
            charLen: String(e.content ?? '').length,
            reason: capped ? '关键词命中（不参与绿灯名额竞争）' : '关键词命中（当前未开启绿灯上限）',
        });
    }

    for (const item of [...constantPredicted, ...greenKept, ...capSkipped, ...aiBelowMin]) {
        if (userBypassed.has(item.key)) item.reason = '草稿点名穿透自动冷却 · ' + item.reason;
    }
    const allPredictedInject = [...constantPredicted, ...forceAddedPredicted, ...greenKept];
    const totalPredictedChars = allPredictedInject.reduce((acc, x) => acc + (x.charLen || 0), 0);
    const addedInterventionChars = forceAddedPredicted.reduce((acc, x) => acc + (x.charLen || 0), 0);

    let verifiedTokens = null;
    if (typeof countTokensAsync === 'function' && allPredictedInject.length) {
        const combined = allPredictedInject
            .map(item => contentByKey.get(item.key) || '')
            .join('\n');
        if (combined) {
            try {
                verifiedTokens = await countTokensAsync(combined);
            } catch {
                verifiedTokens = null;
            }
        }
    }

    return {
        round,
        effectiveCapLimit,
        totalPredictedCount: allPredictedInject.length,
        totalPredictedChars,
        addedInterventionChars,
        verifiedTokens,
        conflicts,
        caveats,
        constantPredicted,
        forceAddedPredicted,
        greenKept,
        capSkipped,
        aiBelowMin,
        preFiltered,
        excludedByIntervention,
    };
}

/**
 * Inspect trigger evidence for a specific `(world, uid)` on reply floor `mesId` (D3 & D02).
 * Clearly distinguishes `'direct'` (直接证据), `'inferred'` (推测), and `'unknown'` (未知).
 */
export function inspectTriggerEvidence({ entry, floorInfo, chat = [], mesId, scanOptions = {} }) {
    const world = String(entry?.world ?? '');
    const uid = String(entry?.uid ?? '');
    const title = entry ? entryDisplayTitle(entry) : `条目 #${uid}`;

    if (!entry) {
        return {
            world,
            uid,
            title,
            evidenceLevel: 'unknown',
            evidenceLabel: '未知（当前已加载世界书中未找到该条目定义）',
            matchedKeys: [],
            matches: [],
        };
    }

    if (entry.constant) {
        return {
            world,
            uid,
            title,
            evidenceLevel: 'direct',
            evidenceLabel: '直接证据：该条目为常驻（蓝灯）条目，无需关键词命中即可激活',
            matchedKeys: [],
            matches: [],
        };
    }

    const depth = Math.min(1000, integer(entry.scanDepth ?? scanOptions.scanDepth ?? 2, 1));
    const opts = {
        caseSensitive: entry.caseSensitive ?? scanOptions.caseSensitive ?? false,
        matchWholeWords: entry.matchWholeWords ?? scanOptions.matchWholeWords ?? false,
    };

    const matches = [];
    let scannedNonSystem = 0;
    for (let i = mesId - 1; i >= 0 && scannedNonSystem < depth; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        scannedNonSystem += 1;
        const text = typeof m.mes === 'string' ? m.mes : '';
        const found = scanEntryKeywordMatchesInText(text, entry.key ?? [], opts);
        for (const hit of found) {
            const left = text.slice(Math.max(0, hit.index - 20), hit.index).replace(/\r?\n/g, '↵');
            const right = text.slice(hit.index + hit.matchText.length, Math.min(text.length, hit.index + hit.matchText.length + 20)).replace(/\r?\n/g, '↵');
            matches.push({
                sourceFloor: i,
                isUser: Boolean(m.is_user),
                speaker: m.is_user ? '用户' : (m.name || 'AI'),
                matchedKey: hit.key,
                matchText: hit.matchText,
                contextSnippet: `…${left}【${hit.matchText}】${right}…`,
            });
        }
    }

    if (matches.length > 0) {
        return {
            world,
            uid,
            title,
            evidenceLevel: 'direct',
            evidenceLabel: `直接证据：在扫描窗口（最近 ${depth} 条消息）中直接命中主关键词`,
            matchedKeys: [...new Set(matches.map(m => m.matchedKey))],
            matches,
        };
    }

    // Check recorded floorInfo matchedKeys if message was later edited
    const recordedItem = [
        ...(floorInfo?.confirmed ?? []),
        ...(floorInfo?.unconfirmed ?? []),
        ...(floorInfo?.capSkipped ?? []),
        ...(floorInfo?.aiBelowMin ?? []),
    ].find(x => String(x.world) === world && String(x.uid) === uid);

    if (recordedItem?.matchedKeys?.length) {
        return {
            world,
            uid,
            title,
            evidenceLevel: 'direct',
            evidenceLabel: '直接证据：生成时已记录命中关键词（原楼层文本后续可能被编辑）',
            matchedKeys: recordedItem.matchedKeys,
            matches: [],
        };
    }

    if (floorInfo?.legacy || !floorInfo?.hasRecord) {
        return {
            world,
            uid,
            title,
            evidenceLevel: 'unknown',
            evidenceLabel: '未知：旧楼层缺少当时的触发快照，且当前可见扫描窗口未找到主关键词命中',
            matchedKeys: [],
            matches: [],
        };
    }

    return {
        world,
        uid,
        title,
        evidenceLevel: 'inferred',
        evidenceLabel: '推测：最近聊天楼层未直接出现主关键词，推测由其他世界书条目递归触发、角色卡描述、作者注释或发送前临时加入触发',
        matchedKeys: [],
        matches: [],
    };
}

/**
 * Compute watched-character presence, body mention distance, confirmed vs unknown injections,
 * and gentle non-coercive absence reminders (D4 & D02).
 */
export async function analyzeWatchedCharacters({
    watchedCharacters = [], // [{ id, name, aliases, linkedEntries: [[w,u]], remindAfterRounds, remindAfterBodyChars, mutedAtFloor }]
    chat = [],
    aiTurns = false,
    bodyRules = {},
    countTokensAsync = null,
}) {
    const results = [];
    const end = chat.length;

    // Pre-extract body text & round anchor flags per floor once
    const floors = chat.map((m, i) => {
        if (!m || m.is_system) {
            return { index: i, isSystem: true, isUser: false, isReply: false, isAnchor: false, body: '', bodyChars: 0, delta: null };
        }
        const scope = extractBodyScope(m.mes || '', bodyRules);
        return {
            index: i,
            isSystem: false,
            isUser: Boolean(m.is_user),
            isReply: isReply(m),
            isAnchor: isAnchorAt(chat, i, end, aiTurns),
            body: scope.plainBody,
            bodyChars: scope.bodyCharCount,
            delta: isReply(m) ? readDelta(m) : null,
        };
    });

    for (const wc of watchedCharacters) {
        const name = String(wc?.name ?? '').trim();
        if (!name) continue;
        const terms = [...new Set([name, ...(Array.isArray(wc.aliases) ? wc.aliases : [])].map(s => String(s ?? '').trim()).filter(Boolean))];
        const linkedSet = new Set((wc.linkedEntries ?? []).map(([w, u]) => entryKey(w, u)));

        let mentionOccurrences = 0;
        let mentionedFloors = 0;
        let lastMentionFloor = -1;
        let confirmedInjectCount = 0;
        let unknownInjectFloorCount = 0;

        for (const f of floors) {
            if (f.isSystem) continue;

            // Body mentions
            let floorHits = 0;
            for (const term of terms) {
                let pos = 0;
                while (pos <= f.body.length - term.length) {
                    const idx = f.body.indexOf(term, pos);
                    if (idx < 0) break;
                    floorHits += 1;
                    pos = idx + term.length;
                }
            }
            if (floorHits > 0) {
                mentionOccurrences += floorHits;
                mentionedFloors += 1;
                lastMentionFloor = f.index;
            }

            // Confirmed vs Unknown Worldbook Injections
            if (f.isReply) {
                if (!f.delta) {
                    unknownInjectFloorCount += 1;
                } else if (f.delta.r?.st === 'tainted') {
                    unknownInjectFloorCount += 1;
                } else if (linkedSet.size > 0) {
                    const hitInj = f.delta.inj.some(([w, u]) => linkedSet.has(entryKey(w, u)));
                    if (hitInj) confirmedInjectCount += 1;
                }
            }
        }

        let roundsSinceLastMention = 0;
        let bodyCharsSinceLastMention = 0;
        const tailSlices = [];
        for (let i = lastMentionFloor + 1; i < floors.length; i++) {
            const f = floors[i];
            if (f.isSystem) continue;
            if (f.isAnchor) roundsSinceLastMention += 1;
            bodyCharsSinceLastMention += f.bodyChars;
            if (f.body) tailSlices.push(f.body);
        }

        let verifiedTokensSinceLastMention = null;
        if (typeof countTokensAsync === 'function' && tailSlices.length) {
            try {
                verifiedTokensSinceLastMention = await countTokensAsync(tailSlices.join('\n'));
            } catch {
                verifiedTokensSinceLastMention = null;
            }
        }

        const roundThreshold = integer(wc.remindAfterRounds ?? 5, 1);
        const charThreshold = integer(wc.remindAfterBodyChars ?? 12000, 500);
        const isMuted = Number.isInteger(wc.mutedAtFloor) && wc.mutedAtFloor >= floors.length - 1;
        const shouldRemind = !isMuted && (
            roundsSinceLastMention >= roundThreshold || bodyCharsSinceLastMention >= charThreshold
        );

        results.push({
            id: wc.id,
            name,
            aliases: terms.filter(t => t !== name),
            linkedEntries: wc.linkedEntries ?? [],
            mentionOccurrences,
            mentionedFloors,
            lastMentionFloor: lastMentionFloor >= 0 ? lastMentionFloor : null,
            confirmedInjectCount: linkedSet.size > 0 ? confirmedInjectCount : null,
            unknownInjectFloorCount,
            roundsSinceLastMention,
            bodyCharsSinceLastMention,
            verifiedTokensSinceLastMention,
            remindAfterRounds: roundThreshold,
            remindAfterBodyChars: charThreshold,
            shouldRemind,
            reminderNote: shouldRemind
                ? `轻提醒：「${name}」已连续 ${roundsSinceLastMention} 回合 / ${bodyCharsSinceLastMention} 正文字未被提及（注：提及≠在场发言，未提及≠离场，仅作长篇线索备忘，避免强制人人轮流发言）。`
                : '',
        });
    }

    return results;
}

function defaultInsightsState() {
    return {
        version: 1,
        falseTriggers: [], // [{ id, scope, mesId, swipeId, world, uid, title, matchedKeys, evidenceLevel, contextSnippet, note, active: true, createdAt }]
        watchedCharacters: [], // [{ id, name, aliases: [], linkedEntries: [[w,u]], remindAfterRounds: 5, remindAfterBodyChars: 12000, mutedAtFloor: -1 }]
    };
}

/**
 * Persistent store + runtime pre-send intervention coordinator for Batch D.
 */
export function createSwitchInterventionService({ storage = null, onChange = null } = {}) {
    let state = loadState();
    const undoStack = [];
    // Scoped per-chat active pre-send plan: Map<scope, plan>
    const plansByScope = new Map();
    let lastPreviewByScope = new Map();

    function loadState() {
        try {
            const raw = storage?.getItem?.(WSM_EXTRA_STORAGE_KEY);
            if (!raw) return defaultInsightsState();
            const parsed = JSON.parse(raw);
            return {
                version: 1,
                falseTriggers: Array.isArray(parsed.falseTriggers) ? parsed.falseTriggers : [],
                watchedCharacters: Array.isArray(parsed.watchedCharacters) ? parsed.watchedCharacters : [],
            };
        } catch {
            return defaultInsightsState();
        }
    }

    function persist() {
        try {
            storage?.setItem?.(WSM_EXTRA_STORAGE_KEY, JSON.stringify(state));
        } catch {}
        onChange?.();
    }

    function emptyPlan(scope) {
        return {
            scope,
            excludeKeys: [],
            priorityKeys: [],
            bypassCooldownKeys: [],
            forceAdd: {}, // entryKey -> { mode: 'lore_only' | 'guide_appear', title: string }
            overrideCapLimit: null,
            remainingRounds: 1,
            totalRounds: 1,
        };
    }

    function getPlan(scope) {
        return plansByScope.get(String(scope ?? '')) ?? null;
    }

    function hasActivePlan(scope) {
        const p = getPlan(scope);
        if (!p || p.remainingRounds <= 0) return false;
        return Boolean(
            p.excludeKeys.length
            || p.priorityKeys.length
            || p.bypassCooldownKeys.length
            || Object.keys(p.forceAdd).length
            || (Number.isInteger(p.overrideCapLimit) && p.overrideCapLimit >= 1),
        );
    }

    function setPlan(scope, updater) {
        const sc = String(scope ?? '');
        const base = structuredClone(plansByScope.get(sc) ?? emptyPlan(sc));
        const next = typeof updater === 'function' ? (updater(base) || base) : { ...base, ...updater };
        next.remainingRounds = Math.max(1, Math.min(20, integer(next.remainingRounds ?? 1, 1)));
        next.totalRounds = Math.max(next.remainingRounds, integer(next.totalRounds ?? next.remainingRounds, 1));
        plansByScope.set(sc, next);
        onChange?.();
        return next;
    }

    function cancelPlan(scope, { setExtensionPrompt } = {}) {
        plansByScope.delete(String(scope ?? ''));
        setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0);
        onChange?.();
    }

    function consumePlanRoundOnCommit(scope, { setExtensionPrompt } = {}) {
        const sc = String(scope ?? '');
        setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0);
        const p = plansByScope.get(sc);
        if (!p) return null;
        p.remainingRounds -= 1;
        if (p.remainingRounds <= 0) {
            plansByScope.delete(sc);
        }
        onChange?.();
        return p.remainingRounds;
    }

    function buildGuideAppearPrompt(scope, allowed = () => true) {
        const p = getPlan(scope);
        if (!p || p.remainingRounds <= 0) return '';
        const guided = Object.entries(p.forceAdd)
            .filter(([k, cfg]) => cfg?.mode === 'guide_appear' && !p.excludeKeys.includes(k) && allowed(k))
            .map(([k, cfg]) => cfg.title || parseKey(k)?.uid || '指定角色');
        if (!guided.length) return '';
        return `[本轮角色登场参考（仅本次有效，不强制覆盖剧情逻辑）：若当前情境合适，可寻找自然契机让「${guided.join('、')}」登场或产生关联互动；若不合时宜请优先保证叙事自然。]`;
    }

    function savePreviewSnapshot(scope, preview) {
        lastPreviewByScope.set(String(scope ?? ''), preview);
    }

    function getLastPreviewSnapshot(scope) {
        return lastPreviewByScope.get(String(scope ?? '')) ?? null;
    }

    // --- False Trigger Recording, Undo & Desensitized Export (D3 & D02) ---
    function markFalseTrigger({
        scope = '',
        mesId = 0,
        swipeId = 0,
        world,
        uid,
        title = '',
        matchedKeys = [],
        evidenceLevel = 'direct',
        contextSnippet = '',
        note = '',
    }) {
        undoStack.push(structuredClone(state.falseTriggers));
        if (undoStack.length > 30) undoStack.shift();

        const existing = state.falseTriggers.find(
            x => x.scope === String(scope) && x.mesId === Number(mesId) && x.swipeId === Number(swipeId)
                && String(x.world) === String(world) && String(x.uid) === String(uid),
        );
        if (existing) {
            existing.active = true;
            existing.note = String(note ?? existing.note);
            existing.matchedKeys = Array.isArray(matchedKeys) ? matchedKeys : existing.matchedKeys;
            existing.evidenceLevel = evidenceLevel || existing.evidenceLevel;
            existing.contextSnippet = String(contextSnippet ?? existing.contextSnippet);
            existing.updatedAt = Date.now();
            persist();
            return existing;
        }
        const item = {
            id: makeId('ft'),
            scope: String(scope ?? ''),
            mesId: Number(mesId),
            swipeId: Number(swipeId ?? 0),
            world: String(world),
            uid: String(uid),
            title: String(title || `条目 #${uid}`),
            matchedKeys: Array.isArray(matchedKeys) ? [...matchedKeys] : [],
            evidenceLevel: ['direct', 'inferred', 'unknown'].includes(evidenceLevel) ? evidenceLevel : 'unknown',
            contextSnippet: String(contextSnippet ?? ''),
            note: String(note ?? '').trim(),
            active: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        state.falseTriggers.unshift(item);
        persist();
        return item;
    }

    function unmarkFalseTrigger(id) {
        const target = state.falseTriggers.find(x => x.id === id && x.active);
        if (!target) return false;
        undoStack.push(structuredClone(state.falseTriggers));
        target.active = false;
        target.updatedAt = Date.now();
        persist();
        return true;
    }

    function undoFalseTriggerAction() {
        const prev = undoStack.pop();
        if (!prev) return false;
        state.falseTriggers = prev;
        persist();
        return true;
    }

    /**
     * Summarize false triggers with explicit denominator & evidence breakdown.
     * `includeQuotes = false` by default so ZERO chat prose is exported unless opted in!
     */
    function buildFalseTriggerReport({ chat = [], scope = '', includeQuotes = false } = {}) {
        const activeMarks = state.falseTriggers.filter(
            x => x.active && (!scope || !x.scope || x.scope === scope),
        );

        // Count confirmed injections per `(world, uid)` across recorded reply floors in `chat` (explicit denominator)
        const confirmedCounts = new Map();
        let recordedReplyFloors = 0;
        for (const m of chat) {
            if (!isReply(m)) continue;
            const d = readDelta(m);
            if (!d) continue;
            recordedReplyFloors += 1;
            for (const [w, u] of d.inj) {
                const k = entryKey(w, u);
                confirmedCounts.set(k, (confirmedCounts.get(k) ?? 0) + 1);
            }
        }

        const byEntry = new Map();
        for (const ft of activeMarks) {
            const k = entryKey(ft.world, ft.uid);
            if (!byEntry.has(k)) {
                byEntry.set(k, {
                    world: ft.world,
                    uid: ft.uid,
                    title: ft.title,
                    falseTriggerCount: 0,
                    confirmedInjectionsInChat: confirmedCounts.get(k) ?? 0,
                    matchedKeywords: new Set(),
                    evidenceBreakdown: { direct: 0, inferred: 0, unknown: 0 },
                    samples: [],
                });
            }
            const agg = byEntry.get(k);
            agg.falseTriggerCount += 1;
            for (const mk of ft.matchedKeys || []) agg.matchedKeywords.add(mk);
            agg.evidenceBreakdown[ft.evidenceLevel] = (agg.evidenceBreakdown[ft.evidenceLevel] ?? 0) + 1;
            const sample = {
                id: ft.id,
                floor: ft.mesId,
                swipe: ft.swipeId,
                matchedKeys: ft.matchedKeys,
                evidenceLevel: ft.evidenceLevel,
                note: ft.note || undefined,
            };
            if (includeQuotes && ft.contextSnippet) {
                sample.contextSnippet = ft.contextSnippet;
            }
            agg.samples.push(sample);
        }

        const entriesSummary = [...byEntry.values()].map(item => {
            const denom = item.confirmedInjectionsInChat;
            const rate = denom > 0
                ? Number((item.falseTriggerCount / denom).toFixed(4))
                : null;
            return {
                world: item.world,
                uid: item.uid,
                title: item.title,
                falseTriggerCount: item.falseTriggerCount,
                denominatorConfirmedInjections: denom,
                denominatorDefinition: `当前聊天已记录自动开关数据的 ${recordedReplyFloors} 个回复楼层中，该条目已确认注入的总次数`,
                falseTriggerRate: rate,
                falseTriggerRateText: rate !== null ? `${(rate * 100).toFixed(1)}% (${item.falseTriggerCount}/${denom})` : `${item.falseTriggerCount} 次（当前聊天已确认注入分母为 0）`,
                matchedKeywords: [...item.matchedKeywords],
                evidenceBreakdown: item.evidenceBreakdown,
                samples: item.samples,
            };
        });

        const payload = {
            schema: 'wbw-false-trigger-report-v1',
            exportedAt: new Date().toISOString(),
            includesChatSnippets: Boolean(includeQuotes),
            denominatorRule: '比率分母 = 当前聊天已记录自动开关结果的回复楼层中，该世界书条目「已确认注入」的总次数；未确认激活与预过滤不计入分母。',
            totalActiveFalseTriggers: activeMarks.length,
            entries: entriesSummary,
        };

        return {
            payload,
            json: JSON.stringify(payload, null, 2),
        };
    }

    // --- Watched Characters Management (D4) ---
    function upsertWatchedCharacter({
        id = null,
        name,
        aliases = [],
        linkedEntries = [],
        remindAfterRounds = 5,
        remindAfterBodyChars = 12000,
    }) {
        const cleanName = String(name ?? '').trim();
        if (!cleanName) throw new Error('关注角色名称不能为空。');
        const parsedAliases = Array.isArray(aliases)
            ? aliases.map(s => String(s).trim()).filter(Boolean)
            : String(aliases ?? '').split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean);
        const rec = {
            id: id || makeId('wc'),
            name: cleanName,
            aliases: [...new Set(parsedAliases.filter(a => a !== cleanName))],
            linkedEntries: Array.isArray(linkedEntries) ? linkedEntries.map(([w, u]) => [String(w), String(u)]) : [],
            remindAfterRounds: integer(remindAfterRounds, 1),
            remindAfterBodyChars: integer(remindAfterBodyChars, 500),
            mutedAtFloor: -1,
        };
        const idx = state.watchedCharacters.findIndex(x => x.id === rec.id || x.name === rec.name);
        if (idx >= 0) state.watchedCharacters[idx] = { ...rec, id: state.watchedCharacters[idx].id };
        else state.watchedCharacters.push(rec);
        persist();
        return rec;
    }

    function muteWatchedCharacterReminder(id, currentFloorIndex) {
        const target = state.watchedCharacters.find(x => x.id === id);
        if (!target) return false;
        target.mutedAtFloor = Number(currentFloorIndex ?? 0);
        persist();
        return true;
    }

    function removeWatchedCharacter(id) {
        state.watchedCharacters = state.watchedCharacters.filter(x => x.id !== id);
        persist();
    }

    return {
        get state() { return state; },
        getPlan,
        hasActivePlan,
        setPlan,
        cancelPlan,
        consumePlanRoundOnCommit,
        buildGuideAppearPrompt,
        savePreviewSnapshot,
        getLastPreviewSnapshot,
        markFalseTrigger,
        unmarkFalseTrigger,
        undoFalseTriggerAction,
        buildFalseTriggerReport,
        upsertWatchedCharacter,
        muteWatchedCharacterReminder,
        removeWatchedCharacter,
    };
}

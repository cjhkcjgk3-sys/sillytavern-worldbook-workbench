/** Pure cooldown and per-turn green-cap rules. A round is opened by an anchor message (normally a user message). */
export const ID = 'worldbook_switch_manager';
export const VERSION = '1.5.0';
export const DEFAULTS = Object.freeze({
    enabled: true,
    automatic: true,
    delay: 0,
    cooldown: 1,
    includeConstant: false,
    aiTurns: false,
    capEnabled: false,
    capLimit: 5,
    capAiMinHits: 1,
    showFloorDetail: true,
    userBypassCooldown: true,
    keepAliveEnabled: true,
    keepAliveAiMinHits: 2,
    keepAliveExcludeTags: '',
    preSendConfirm: false,
    preSendConfirmOnlyGreen: false,
    preSendConfirmSkipContinue: true,
    confirmCancelCooldown: 1,
    listShowBlue: true,
    listShowGreen: true,
    selection: {},
});
export const entryKey = (world, uid) => JSON.stringify([String(world), String(uid)]);
// Only explicit prefixes in collection titles. No keyword or content guessing.
export function workName(entry) {
    const m = /^\s*(?:\[([^\]\r\n]+)\]|【([^】\r\n]+)】)\s*\S/u.exec(entry?.comment ?? '');
    return (m?.[1] ?? m?.[2] ?? '').trim();
}

export const workKey = (world, name) => JSON.stringify([String(world), name]);
export function workClosed(closed, entry) {
    if (!closed.size) return false;
    const name = workName(entry);
    return Boolean(name && closed.has(workKey(entry.world, name)));
}

export const parseKey = key => { try { const [world, uid] = JSON.parse(key); return { world, uid }; } catch { return null; } };
export const integer = (value, min = 0) => Math.max(min, Math.min(100000, Math.trunc(Number(value) || min)));
const own = (object, key) => object != null && Object.hasOwn(object, key) ? object[key] : undefined;
/** Selection objects never inherit Object.prototype, so book names such as "toString" stay plain data. */
export function normalizeSelection(value) {
    const out = Object.create(null);
    if (!value || typeof value !== 'object') return out;
    for (const [world, v] of Object.entries(value)) {
        if (v === '*') out[world] = '*';
        else if (Array.isArray(v) && v.length) out[world] = [...new Set(v.map(String))];
    }
    return out;
}
export function selectionOf(settings, world) { return own(settings.selection, world); }
export function settingsWithDefaults(value = {}) {
    const includeConstant = value.includeConstant !== undefined
        ? Boolean(value.includeConstant)
        : typeof value.protectConstant === 'boolean'
            ? !value.protectConstant
            : DEFAULTS.includeConstant;
    const out = {
        ...structuredClone({ ...DEFAULTS, selection: undefined }), ...value,
        enabled: value.enabled ?? DEFAULTS.enabled,
        automatic: value.automatic ?? DEFAULTS.automatic,
        includeConstant,
        aiTurns: Boolean(value.aiTurns ?? DEFAULTS.aiTurns),
        capEnabled: Boolean(value.capEnabled ?? DEFAULTS.capEnabled),
        capLimit: integer(value.capLimit ?? DEFAULTS.capLimit, 1),
        capAiMinHits: integer(value.capAiMinHits ?? DEFAULTS.capAiMinHits, 1),
        showFloorDetail: value.showFloorDetail ?? DEFAULTS.showFloorDetail,
        userBypassCooldown: value.userBypassCooldown ?? DEFAULTS.userBypassCooldown,
        keepAliveEnabled: value.keepAliveEnabled ?? DEFAULTS.keepAliveEnabled,
        keepAliveAiMinHits: Math.min(20, integer(value.keepAliveAiMinHits ?? DEFAULTS.keepAliveAiMinHits, 1)),
        keepAliveExcludeTags: typeof value.keepAliveExcludeTags === 'string' ? value.keepAliveExcludeTags.slice(0, 200) : DEFAULTS.keepAliveExcludeTags,
        preSendConfirm: Boolean(value.preSendConfirm ?? DEFAULTS.preSendConfirm),
        preSendConfirmOnlyGreen: Boolean(value.preSendConfirmOnlyGreen ?? DEFAULTS.preSendConfirmOnlyGreen),
        preSendConfirmSkipContinue: value.preSendConfirmSkipContinue ?? DEFAULTS.preSendConfirmSkipContinue,
        confirmCancelCooldown: Math.min(20, integer(value.confirmCancelCooldown ?? DEFAULTS.confirmCancelCooldown, 0)),
        listShowBlue: value.listShowBlue ?? DEFAULTS.listShowBlue,
        listShowGreen: value.listShowGreen ?? DEFAULTS.listShowGreen,
        delay: integer(value.delay), cooldown: integer(value.cooldown ?? 1, 1),
        selection: normalizeSelection(value.selection),
    };
    delete out.protectConstant;
    return out;
}
export function freshState(reason = '') {
    return { clock: 0, auto: {}, manual: {}, lastTurn: null, notice: reason };
}
export function hasSelection(settings) {
    return Object.values(settings.selection).some(x => x === '*' || (Array.isArray(x) && x.length));
}
/** Automatic management scope. Constant (blue) entries are excluded unless explicitly included. */
export function managed(settings, world, uid, constant = false) {
    if (constant && !settings.includeConstant) return false;
    if (!hasSelection(settings)) return true;
    const selection = selectionOf(settings, world);
    return selection === '*' || (Array.isArray(selection) && selection.includes(String(uid)));
}
export function setEntrySelection(settings, world, uid, selected, allUids) {
    if (Object.getPrototypeOf(settings.selection) !== null) settings.selection = normalizeSelection(settings.selection);
    const current = selectionOf(settings, world);
    const values = new Set(current === '*' ? allUids.map(String) : Array.isArray(current) ? current : []);
    selected ? values.add(String(uid)) : values.delete(String(uid));
    if (values.size) settings.selection[world] = [...values];
    else delete settings.selection[world];
}
// Shared by the actual scan and draft preview. Only explicit user text can bypass auto cooldown.
export function userCooldownMatch(entry, state, text, settings, scanOptions) {
    if (!text || !settings.userBypassCooldown || entry.disable || !state.cooldown || state.manual) return null;
    const match = matchEntryKeywords(text, entry.key, {
        caseSensitive: entry.caseSensitive ?? scanOptions.caseSensitive ?? false,
        matchWholeWords: entry.matchWholeWords ?? scanOptions.matchWholeWords ?? false,
    });
    return match.count ? match : null;
}

export function status(state, settings, world, uid, round = state.clock + 1, constant = false) {
    const key = entryKey(world, uid);
    const cycle = own(state.auto, key);
    let delay = 0, cooldown = 0;
    if (cycle && settings.automatic && managed(settings, world, uid, constant)) {
        if (round > cycle.round && round <= cycle.round + cycle.delay) delay = cycle.round + cycle.delay - round + 1;
        if (round > cycle.round + cycle.delay && round <= cycle.round + cycle.delay + cycle.cooldown) {
            cooldown = cycle.round + cycle.delay + cycle.cooldown - round + 1;
        }
    }
    const manualRule = own(state.manual, key);
    const manual = manualRule && round >= manualRule.start ? Math.max(0, manualRule.end - round + 1) : 0;
    return { delay, cooldown, manual, blocked: Boolean(settings.enabled && (cooldown || manual)), paused: !settings.enabled };
}
/** Start a cycle for each injected entry unless one is still running. Durations are captured per cycle. */
export function applyInjection(state, round, injected, delay, cooldown) {
    for (const item of injected) {
        const key = Array.isArray(item) ? entryKey(item[0], item[1]) : entryKey(item.world, item.uid);
        const cycle = own(state.auto, key);
        if (cycle && round <= cycle.round + cycle.delay + cycle.cooldown) continue;
        state.auto[key] = { round, delay: integer(delay), cooldown: integer(cooldown, 1) };
    }
}
/** Drop rules that can no longer affect `round` or any later round. */
export function prune(state, round) {
    for (const [key, rule] of Object.entries(state.auto)) if (rule.round + rule.delay + rule.cooldown < round) delete state.auto[key];
    for (const [key, rule] of Object.entries(state.manual)) if (rule.end < round) delete state.manual[key];
}
/** Legacy in-memory helper kept for the pure rule tests and stress checks. */
export function completeRound(state, settings, anchor, round, injected) {
    const prior = state.lastTurn?.anchor === anchor;
    if (!prior) {
        state.clock = Math.max(state.clock, round);
        state.lastTurn = { anchor, round };
        for (const [key, rule] of Object.entries(state.auto)) if (rule.round + rule.delay + rule.cooldown < round) delete state.auto[key];
        for (const [key, rule] of Object.entries(state.manual)) if (rule.end < round) delete state.manual[key];
    }
    if (!settings.enabled || !settings.automatic) return;
    applyInjection(state, round, injected.filter(e => managed(settings, e.world, e.uid, e.constant)), settings.delay, settings.cooldown);
}
export function freeze(state, keys, rounds, start = state.clock + 1) {
    for (const key of keys) state.manual[key] = { start, end: start + integer(rounds, 1) - 1 };
}
export function unfreeze(state, keys) {
    for (const key of keys) delete state.manual[key];
}
function collectKeyIntervals(msgCache, rawKey, { caseSensitive = false, matchWholeWords = false } = {}, out = null) {
    const text = msgCache?.raw;
    if (typeof text !== 'string' || !text || typeof rawKey !== 'string' || !rawKey.trim()) return out;
    const rxMatch = rawKey.match(/^\/(.+)\/([gimsuy]*)$/);
    if (rxMatch) {
        try {
            const flags = rxMatch[2].includes('g') ? rxMatch[2] : `${rxMatch[2]}g`;
            const rx = new RegExp(rxMatch[1], flags);
            let m;
            while ((m = rx.exec(text)) !== null) {
                if (m[0].length === 0) {
                    if (rx.lastIndex === m.index) rx.lastIndex++;
                    continue;
                }
                (out ??= []).push([m.index, m.index + m[0].length]);
            }
        } catch {
            return out;
        }
        return out;
    }
    if (matchWholeWords && rawKey.trim().split(/\s+/).length === 1) {
        const escaped = rawKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rx = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, caseSensitive ? 'g' : 'gi');
        let m;
        while ((m = rx.exec(text)) !== null) {
            if (m[0].length === 0) {
                if (rx.lastIndex === m.index) rx.lastIndex++;
                continue;
            }
            (out ??= []).push([m.index, m.index + m[0].length]);
        }
        return out;
    }
    const hay = caseSensitive ? text : (msgCache.lower ??= text.toLocaleLowerCase());
    const needle = caseSensitive ? rawKey : rawKey.toLocaleLowerCase();
    if (!needle) return out;
    let from = 0;
    while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from);
        if (idx < 0) break;
        (out ??= []).push([idx, idx + needle.length]);
        from = idx + needle.length;
    }
    return out;
}
/** Count non-overlapping keyword hits in a message so overlapping aliases count once. */
function scanKeyMatches(msgCache, keys, opts) {
    let intervals = null;
    const matchedKeys = [];
    for (const k of keys) {
        const beforeLen = intervals?.length ?? 0;
        intervals = collectKeyIntervals(msgCache, k, opts, intervals);
        if ((intervals?.length ?? 0) > beforeLen && typeof k === 'string' && k.trim() && !matchedKeys.includes(k.trim())) {
            matchedKeys.push(k.trim());
        }
    }
    if (!intervals) return { count: 0, firstPos: -1, matchedKeys };
    if (intervals.length === 1) return { count: 1, firstPos: intervals[0][0], matchedKeys };
    intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let count = 1, curEnd = intervals[0][1];
    for (let i = 1; i < intervals.length; i++) {
        const [start, end] = intervals[i];
        if (start < curEnd) {
            if (end > curEnd) curEnd = end;
        } else {
            count++;
            curEnd = end;
        }
    }
    return { count, firstPos: intervals[0][0], matchedKeys };
}

/** Public keyword matcher reusing non-overlapping interval counting across user bypass and AI keep-alive. */
export function matchEntryKeywords(text, keys, opts = {}) {
    if (typeof text !== 'string' || !text || !Array.isArray(keys) || !keys.length) {
        return { count: 0, firstPos: -1, matchedKeys: [] };
    }
    return scanKeyMatches({ raw: text, lower: null }, keys, opts);
}

/** Parse comma/whitespace-separated XML tag names; empty string yields empty array (no stripping). */
export function parseExcludeTags(raw) {
    if (typeof raw !== 'string') return [];
    const out = [];
    const seen = new Set();
    for (const part of raw.split(/[\s,，、;；]+/)) {
        const cleaned = part.trim().replace(/^<\/?/, '').replace(/\/?>$/, '').trim();
        if (!cleaned) continue;
        if (!/^[A-Za-z0-9_:\u4e00-\u9fff-]+$/.test(cleaned)) continue;
        const lower = cleaned.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(cleaned);
    }
    return out;
}

/**
 * Strip paired `<tag ...>...</tag>` blocks for user-configured tags only.
 * Unclosed tags are preserved safely so prose is never eaten.
 * When `tags` is empty, returns `text` untouched.
 */
export function stripConfiguredXmlBlocks(text, tags) {
    if (typeof text !== 'string' || !text || !Array.isArray(tags) || !tags.length) return String(text ?? '');
    const tagSet = new Set(tags.map(t => String(t).toLowerCase()));
    const escapeAttrTag = (s) => {
        // Find matching '>' outside quotes.
        let quote = '';
        for (let i = s; i < text.length; i++) {
            const ch = text[i];
            if (quote) {
                if (ch === quote) quote = '';
            } else if (ch === '"' || ch === "'") {
                quote = ch;
            } else if (ch === '>') {
                return i;
            }
        }
        return -1;
    };

    const spans = [];
    let pos = 0;
    while (pos < text.length) {
        const lt = text.indexOf('<', pos);
        if (lt < 0) break;
        const nextCh = text[lt + 1];
        if (!nextCh || nextCh === '/' || nextCh === '!' || nextCh === '?') {
            pos = lt + 1;
            continue;
        }
        let nameEnd = lt + 1;
        while (nameEnd < text.length && /[A-Za-z0-9_:\u4e00-\u9fff-]/.test(text[nameEnd])) nameEnd++;
        const tagName = text.slice(lt + 1, nameEnd);
        const tagLower = tagName.toLowerCase();
        const afterName = text[nameEnd];
        if (!tagName || !tagSet.has(tagLower) || (afterName && !/[\s/>]/.test(afterName))) {
            pos = lt + 1;
            continue;
        }
        const openGt = escapeAttrTag(nameEnd);
        if (openGt < 0) break;
        // Self-closing tag: skip block safely.
        if (text[openGt - 1] === '/') {
            spans.push([lt, openGt + 1]);
            pos = openGt + 1;
            continue;
        }
        // Scan forward for matching closing tag, tracking same-name nesting.
        let depth = 1;
        let scan = openGt + 1;
        let closeEnd = -1;
        while (scan < text.length) {
            const nextLt = text.indexOf('<', scan);
            if (nextLt < 0) break;
            if (text[nextLt + 1] === '/') {
                let cEnd = nextLt + 2;
                while (cEnd < text.length && /[A-Za-z0-9_:\u4e00-\u9fff-]/.test(text[cEnd])) cEnd++;
                const cName = text.slice(nextLt + 2, cEnd).toLowerCase();
                const cGt = text.indexOf('>', cEnd);
                if (cName === tagLower && cGt >= 0 && text.slice(cEnd, cGt).trim() === '') {
                    depth--;
                    if (depth === 0) {
                        closeEnd = cGt + 1;
                        break;
                    }
                    scan = cGt + 1;
                    continue;
                }
            } else if (text[nextLt + 1] !== '!' && text[nextLt + 1] !== '?') {
                let oEnd = nextLt + 1;
                while (oEnd < text.length && /[A-Za-z0-9_:\u4e00-\u9fff-]/.test(text[oEnd])) oEnd++;
                const oName = text.slice(nextLt + 1, oEnd).toLowerCase();
                const chAfter = text[oEnd];
                if (oName === tagLower && (!chAfter || /[\s/>]/.test(chAfter))) {
                    const oGt = escapeAttrTag(oEnd);
                    if (oGt >= 0 && text[oGt - 1] !== '/') {
                        depth++;
                        scan = oGt + 1;
                        continue;
                    }
                }
            }
            scan = nextLt + 1;
        }
        if (closeEnd >= 0) {
            spans.push([lt, closeEnd]);
            pos = closeEnd;
        } else {
            // Unclosed tag: leave untouched to avoid swallowing prose.
            pos = openGt + 1;
        }
    }

    if (!spans.length) return text;
    let out = '';
    let cursor = 0;
    for (const [start, end] of spans) {
        out += text.slice(cursor, start) + ' ';
        cursor = end;
    }
    out += text.slice(cursor);
    return out;
}

/**
 * Partition confirmed managed injections into entries that enter cooldown vs entries kept alive
 * because the AI reply mentioned them at least `keepAliveAiMinHits` non-overlapping times.
 */
export function evaluateKeepAlive(injectedEntries, replyText, settings, defaults = {}) {
    const enabled = Boolean(settings?.enabled && settings?.automatic && settings?.keepAliveEnabled);
    const minHits = Math.min(20, integer(settings?.keepAliveAiMinHits ?? DEFAULTS.keepAliveAiMinHits, 1));
    if (!enabled || !Array.isArray(injectedEntries) || !injectedEntries.length) {
        return { toCooldown: injectedEntries ?? [], keptAlive: [] };
    }
    const tags = parseExcludeTags(settings?.keepAliveExcludeTags ?? '');
    const scannedText = tags.length ? stripConfiguredXmlBlocks(replyText, tags) : String(replyText ?? '');
    const toCooldown = [];
    const keptAlive = [];
    for (const e of injectedEntries) {
        const opts = {
            caseSensitive: e.caseSensitive ?? defaults.caseSensitive ?? false,
            matchWholeWords: e.matchWholeWords ?? defaults.matchWholeWords ?? false,
        };
        const { count, matchedKeys } = matchEntryKeywords(scannedText, e.key, opts);
        if (count >= minHits) {
            keptAlive.push({
                world: String(e.world),
                uid: String(e.uid),
                title: entryDisplayTitle(e),
                constant: Boolean(e.constant),
                aiHits: count,
                minRequired: minHits,
                matchedKeys: matchedKeys.slice(0, 4),
            });
        } else {
            toCooldown.push(e);
        }
    }
    return { toCooldown, keptAlive };
}

export function entryDisplayTitle(entry) {
    const comment = typeof entry?.comment === 'string' ? entry.comment.trim() : '';
    if (comment) return comment.slice(0, 48);
    const keys = Array.isArray(entry?.key) ? entry.key.map(k => String(k ?? '').trim()).filter(Boolean) : [];
    if (keys.length) return keys.slice(0, 2).join('、').slice(0, 48);
    return `条目 #${entry?.uid ?? '?'}`;
}

/**
 * Detailed green-cap evaluation returning kept, capSkipped, aiBelowMin, and flattened victims
 * while preserving exact 0.9.3 ranking, thresholds, and reservation semantics.
 */
export function evaluateGreenCap(entries, chat, settings, defaults = {}, used = new Set()) {
    const limit = integer(settings?.capLimit ?? 5, 1);
    const aiMinHits = integer(settings?.capAiMinHits ?? 1, 1);
    if (!settings?.enabled || !settings?.capEnabled || !Array.isArray(entries)) {
        return { enabled: false, limit, aiMinHits, victims: [], kept: [], capSkipped: [], aiBelowMin: [] };
    }
    const candidates = new Map();
    let maxDepth = 0;
    for (const e of entries) {
        if (!e || e.disable || e.constant || e.vectorized || !managed(settings, e.world, e.uid, false)) continue;
        const key = entryKey(e.world, e.uid);
        const old = candidates.get(key);
        if (old) { old.copies.push(e); continue; }
        // Native eligibility has already been decided, including depth 0 / extra scan sources.
        const depth = Math.min(1000, integer(e.scanDepth ?? defaults.scanDepth ?? 2, 1));
        maxDepth = Math.max(maxDepth, depth);
        candidates.set(key, { key, copies: [e], entry: e, depth, seq: candidates.size });
    }
    // One bounded array with lazy lowercasing, no per-depth arrays or joined text cache (A05).
    const messages = [];
    for (let i = (chat?.length ?? 0) - 1; i >= 0 && messages.length < maxDepth; i--) {
        if (chat[i] && !chat[i].is_system) messages.push({ raw: chat[i].mes ?? '', lower: null, isUser: Boolean(chat[i].is_user), chatIndex: i });
    }
    const lastUser = messages.findIndex(m => m.isUser);
    const blocked = [];
    const eligible = [];
    for (const c of candidates.values()) {
        let userHits = 0, aiHits = 0, latestUserHits = 0;
        let latestUserPos = Infinity, bestAge = Infinity, bestPos = Infinity;
        const matchedKeys = [];
        const hitFloors = [];
        const keys = Array.isArray(c.entry.key) ? c.entry.key : [];
        const opts = {
            caseSensitive: c.entry.caseSensitive ?? defaults.caseSensitive ?? false,
            matchWholeWords: c.entry.matchWholeWords ?? defaults.matchWholeWords ?? false,
        };
        const depthLimit = Math.min(c.depth, messages.length);
        for (let j = 0; j < depthLimit; j++) {
            const m = messages[j];
            const { count, firstPos, matchedKeys: msgKeys } = scanKeyMatches(m, keys, opts);
            if (!count) continue;
            for (const mk of msgKeys) {
                if (matchedKeys.length < 4 && !matchedKeys.includes(mk)) matchedKeys.push(mk);
            }
            if (hitFloors.length < 4) hitFloors.push({ chatIndex: m.chatIndex, isUser: m.isUser, count, firstPos });
            if (m.isUser) {
                userHits += count;
                if (j === lastUser) {
                    latestUserHits += count;
                    latestUserPos = firstPos;
                }
            } else {
                aiHits += count;
            }
            if (j < bestAge) {
                bestAge = j;
                bestPos = firstPos;
            }
        }
        const totalHits = userHits + aiHits;
        const tier = latestUserHits > 0 ? 0 : totalHits > 0 ? 1 : 2;
        const record = {
            ...c,
            userHits,
            aiHits,
            latestUserHits,
            totalHits,
            latestUserPos,
            bestAge,
            bestPos,
            tier,
            matchedKeys,
            hitFloors,
        };
        const isAiBlocked = aiMinHits > 1 && !used.has(c.key) && userHits === 0 && aiHits > 0 && aiHits < aiMinHits;
        if (isAiBlocked) blocked.push(record);
        else eligible.push(record);
    }
    const ranked = eligible.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        if (a.tier === 0) {
            return b.latestUserHits - a.latestUserHits || b.totalHits - a.totalHits || a.latestUserPos - b.latestUserPos || a.seq - b.seq;
        }
        if (a.tier === 1) {
            return b.totalHits - a.totalHits || (b.userHits > 0 ? 1 : 0) - (a.userHits > 0 ? 1 : 0) || a.bestAge - b.bestAge || a.bestPos - b.bestPos || a.seq - b.seq;
        }
        return a.seq - b.seq;
    });
    const keep = new Set(ranked.filter(c => used.has(c.key)).slice(0, limit).map(c => c.key));
    let remaining = Math.max(0, limit - used.size);
    for (const c of ranked) if (!used.has(c.key) && remaining > 0) { keep.add(c.key); remaining--; }

    const toSummary = (c, rank = null) => ({
        key: c.key,
        world: String(c.entry.world),
        uid: String(c.entry.uid),
        title: entryDisplayTitle(c.entry),
        rank,
        tier: c.tier,
        userHits: c.userHits,
        aiHits: c.aiHits,
        latestUserHits: c.latestUserHits,
        totalHits: c.totalHits,
        matchedKeys: c.matchedKeys,
        hitFloors: c.hitFloors,
        reserved: used.has(c.key),
    });

    const kept = [];
    const capSkipped = [];
    ranked.forEach((c, idx) => {
        const summary = toSummary(c, idx + 1);
        if (keep.has(c.key)) kept.push(summary);
        else capSkipped.push(summary);
    });
    const aiBelowMin = blocked.map(c => ({
        ...toSummary(c, null),
        minRequired: aiMinHits,
    }));
    const victims = [...blocked, ...ranked.filter(c => !keep.has(c.key))].flatMap(c => c.copies);

    return {
        enabled: true,
        limit,
        aiMinHits,
        victims,
        kept,
        capSkipped,
        aiBelowMin,
    };
}

/** Rank only native-accepted candidates. Mentions are a priority hint, never activation eligibility.
 * No macros are executed, no secondary/probability/group/budget rules are reimplemented.
 * `used` contains successful, visible same-round reservations (entryKey strings).
 */
export function selectGreenCapVictims(entries, chat, settings, defaults = {}, used = new Set()) {
    return evaluateGreenCap(entries, chat, settings, defaults, used).victims;
}
export function promptText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(promptText).filter(Boolean).join('\n');
    if (value && typeof value === 'object') {
        if (value.type === 'text') return value.text ?? '';
        if ('content' in value) return promptText(value.content);
    }
    return '';
}

export function supportedVersion(version) {
    return /^1\.(18|19)\.\d+(?:\+[0-9A-Za-z.-]+)?$/.test(version ?? '');
}

export function isCompatibleVersion(version) {
    if (!version || typeof version !== 'string') return false;
    const match = version.match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:[+-].*)?$/);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > 1 || (major === 1 && minor >= 18);
}

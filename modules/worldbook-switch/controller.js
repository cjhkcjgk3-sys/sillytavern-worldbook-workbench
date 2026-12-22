import { workKey, workClosed, ID, settingsWithDefaults, status, managed, evaluateGreenCap, evaluateKeepAlive, userCooldownMatch, entryDisplayTitle, entryKey, promptText, integer, normalizeSelection } from './core.js';
import {
    analyzeWatchedCharacters,
    buildPreSendPreview,
    createSwitchInterventionService,
    evaluateGreenCapWithIntervention,
    inspectTriggerEvidence,
    WSM_GUIDE_PROMPT_KEY,
} from './intervention.js';
import { CLOSED_WORKS, DRAFT, derive, nextRound, draftFor, applyDraft, buildStart, readStart, readDelta, writeStart, writeDelta, writeWsm, writeDeltaToSwipes, removeDelta, clearInherited, stripAll, findAnchor, isReply } from './timeline.js';

const EVENTS = ['WORLDINFO_ENTRIES_LOADED', 'WORLD_INFO_ACTIVATED', 'GENERATE_AFTER_DATA', 'CHAT_COMPLETION_SETTINGS_READY', 'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_RECEIVED', 'CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'WORLDINFO_SETTINGS_UPDATED', 'WORLDINFO_UPDATED', 'CHARACTER_EDITED', 'PERSONA_CHANGED'];
const OPTIONAL_EVENTS = ['WORLDINFO_SCAN_DONE','TOOL_CALLS_PERFORMED', 'MESSAGE_SWIPE_DELETED', 'MESSAGE_SENT'];
const LAST_EVENTS = new Set(['GENERATE_AFTER_DATA', 'CHAT_COMPLETION_SETTINGS_READY', 'WORLDINFO_ENTRIES_LOADED', 'WORLDINFO_SCAN_DONE']);
/** Generation types that answer the chat. quiet/impersonate never count. */
const SIDE = new Set(['quiet', 'impersonate']);
/** MESSAGE_RECEIVED types that are never the reply of a pending generation. */
const FOREIGN = new Set(['first_message', 'command', 'extension', 'quiet', 'impersonate']);

export function preflight(ctx, adapter, { hasCustomOnEvent = false } = {}) {
    const missing = EVENTS.filter(name => !ctx.eventTypes?.[name]);
    for (const name of ['saveSettingsDebounced', 'getCurrentChatId', 'loadWorldInfo']) {
        if (typeof ctx[name] !== 'function') missing.push(name);
    }
    if (!hasCustomOnEvent) {
        for (const name of ['on', 'removeListener', 'makeLast']) {
            if (typeof ctx.eventSource?.[name] !== 'function') missing.push(`eventSource.${name}`);
        }
    }
    if (!ctx.extensionSettings || !ctx.chatMetadata || !Array.isArray(ctx.chat)) missing.push('chat/settings');
    if (typeof adapter?.list !== 'function' || typeof adapter?.render !== 'function') missing.push('world-info adapter');
    return missing;
}
const uuid = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * Event glue. Cooldown state is never kept here: it is derived from the
 * visible chat (see timeline.js), so swipes, branches, deletions and reloads
 * are handled by SillyTavern's own message storage.
 */
export class Manager {
    constructor(getContext, adapter, onChange = () => {}, { onEvent = null, isCurrent = () => true, track = null, storage = null, confirmBeforeSend = null } = {}) {
        this.context = getContext;
        this.adapter = adapter;
        this.onChange = onChange;
        this.customOnEvent = onEvent;
        this.isCurrent = isCurrent;
        this.track = track;
        this.confirmBeforeSendHandler = confirmBeforeSend;
        this.interventionService = createSwitchInterventionService({
            storage: storage ?? globalThis.localStorage,
            onChange: () => this.touch(),
        });
        this.listeners = [];
        this.entries = [];
        this.bookNames = [];
        this.pending = null;
        this.revision = 0;
        this.error = '';
        this.evidenceWarning = '';
        this.notice = '';
        this.sessionRevision = 0;
        this.viewCache = null;
        this.lastCapSkipped = 0;
        this.capStages = new WeakMap();
        this.filterStages = new WeakMap();
        this.inDryRun = false;
        this.capWarning = '';
    }
    get settings() {
        const ctx = this.context();
        if (!ctx.extensionSettings[ID]) ctx.extensionSettings[ID] = settingsWithDefaults();
        return ctx.extensionSettings[ID];
    }
    get chatIdentity() {
        const c = this.context();
        return JSON.stringify([c.groupId ?? null, c.groupId ? null : c.characters?.[c.characterId]?.avatar ?? null, c.getCurrentChatId()]);
    }
    start() {
        if (this.listeners.length) return;
        const ctx = this.context();
        const hasCustomOnEvent = typeof this.customOnEvent === 'function';
        const missing = preflight(ctx, this.adapter, { hasCustomOnEvent });
        if (missing.length) throw new Error(`酒馆缺少所需能力：${missing.join('、')}`);
        ctx.extensionSettings[ID] = settingsWithDefaults(ctx.extensionSettings[ID]);
        this.capWarning = ctx.eventTypes.WORLDINFO_SCAN_DONE ? '' : '酒馆缺少 WORLDINFO_SCAN_DONE，绿灯上限已停用；冷却与冻结仍可使用。';
        const handlers = {
            GENERATION_STARTED: (type, options, dryRun) => this.begin(type, dryRun),
            WORLDINFO_ENTRIES_LOADED: payload => this.filter(payload),
            WORLDINFO_SCAN_DONE: args => this.scanDone(args),
            WORLD_INFO_ACTIVATED: entries => this.activated(entries),
            GENERATE_AFTER_DATA: (data, dryRun) => { if (this.context().mainApi !== 'openai') this.payload(data?.prompt, dryRun); },
            CHAT_COMPLETION_SETTINGS_READY: data => { if (!SIDE.has(data?.type)) this.payload(data?.messages, false); },
            GENERATION_STOPPED: () => this.stopped(),
            GENERATION_ENDED: () => this.ended(),
            MESSAGE_RECEIVED: (id, type) => this.received(id, type),
            TOOL_CALLS_PERFORMED: () => this.toolCalls(),
            CHAT_CHANGED: () => this.changeChat(),
            MESSAGE_EDITED: () => this.touch(),
            MESSAGE_UPDATED: () => this.touch(),
            MESSAGE_DELETED: () => this.touch(),
            MESSAGE_SWIPED: () => this.touch(),
            MESSAGE_SWIPE_DELETED: () => this.touch(),
            MESSAGE_SENT: () => this.touch(),
            WORLDINFO_SETTINGS_UPDATED: () => this.refresh(),
            WORLDINFO_UPDATED: () => this.refresh(),
            CHARACTER_EDITED: () => this.refresh(),
            PERSONA_CHANGED: () => this.refresh(),
        };
        for (const [name, fn] of Object.entries(handlers)) {
            const event = ctx.eventTypes[name];
            if (!event) continue; // optional events (OPTIONAL_EVENTS) on older hosts
            if (hasCustomOnEvent) {
                const off = this.customOnEvent(event, fn, { last: LAST_EVENTS.has(name) });
                this.listeners.push(typeof off === 'function' ? off : () => {});
            } else {
                ctx.eventSource.on(event, fn);
                // Observe the final payload after existing extension listeners.
                if (LAST_EVENTS.has(name)) ctx.eventSource.makeLast(event, fn);
                this.listeners.push(() => ctx.eventSource.removeListener(event, fn));
            }
        }
        this.changeChat();
    }
    stop() {
        for (const off of this.listeners) {
            try { off(); } catch {}
        }
        this.listeners = [];
        try { this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0); } catch {}
        this.pending = null;
        this.inDryRun = false;
        this.revision++;
        this.sessionRevision++;
        this.viewCache = null;
        this.lastCapSkipped = 0;
    }
    touch() {
        if (!this.isCurrent()) return;
        this.viewCache = null;
        this.onChange();
    }
    updateSettings(patch) {
        if (patch && Object.hasOwn(patch, 'selection')) patch = { ...patch, selection: normalizeSelection(patch.selection) };
        Object.assign(this.settings, patch);
        if (patch && Object.hasOwn(patch, 'enabled')) this.track?.(patch.enabled ? 'enable_manager' : 'pause_manager');
        if (patch && Object.hasOwn(patch, 'capEnabled')) this.track?.(patch.capEnabled ? 'enable_cap' : 'disable_cap');
        if (!this.settings.capEnabled) this.lastCapSkipped = 0;
        this.context().saveSettingsDebounced();
        this.touch();
    }
    get closedWorks() {
        const saved = this.context().chatMetadata?.[CLOSED_WORKS];
        return new Set(Array.isArray(saved) ? saved : []);
    }
    setWorks(world, changes) {
        const ctx = this.context();
        if (this.busy || !ctx.getCurrentChatId() || !ctx.chatMetadata) return false;
        const closed = this.closedWorks;
        for (const [name, enabled] of changes) {
            const key = workKey(world, name);
            if (enabled) closed.delete(key);
            else closed.add(key);
        }
        if (closed.size) ctx.chatMetadata[CLOSED_WORKS] = [...closed];
        else delete ctx.chatMetadata[CLOSED_WORKS];
        (ctx.saveMetadataDebounced ?? ctx.saveMetadata)?.call(ctx);
        this.touch();
        return true;
    }
    changeChat() {
        try { this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0); } catch {}
        this.pending = null;
        this.inDryRun = false;
        this.error = '';
        this.evidenceWarning = '';
        this.notice = '';
        this.entries = [];
        this.bookNames = [];
        this.sessionRevision++;
        this.lastCapSkipped = 0;
        this.touch();
        this.refresh();
    }
    refresh() {
        const chat = this.chatIdentity;
        if (this.refreshTask?.chat === chat && this.refreshTask.revision === this.revision) {
            this.refreshTask.again = true;
            return this.refreshTask.promise;
        }
        const task = { chat, revision: ++this.revision, again: false };
        this.refreshTask = task;
        task.promise = (async () => {
            // Merge same-tick notifications, then allow at most one trailing reload.
            await Promise.resolve();
            do {
                task.again = false;
                if (!this.isCurrent() || task.revision !== this.revision || chat !== this.chatIdentity) return;
                try {
                    const { entries, books } = await this.adapter.list(this.context());
                    if (!this.isCurrent() || task.revision !== this.revision || chat !== this.chatIdentity) return;
                    this.error = '';
                    this.entries = entries;
                    this.bookNames = books;
                    this.touch();
                } catch {
                    if (!this.isCurrent() || task.revision !== this.revision || chat !== this.chatIdentity) return;
                    this.error = '世界书读取失败，请检查连接后点击刷新。';
                    this.touch();
                }
            } while (task.again && this.isCurrent() && task.revision === this.revision);
        })().finally(() => { if (this.refreshTask === task) this.refreshTask = null; });
        return task.promise;
    }

    /** Derived state of the visible chat, used by the panel and by scans outside a tracked generation. */
    get view() {
        const ctx = this.context();
        const chat = ctx.chat ?? [];
        const key = [chat, chat.length, chat[chat.length - 1], chat[chat.length - 1]?.swipe_id, this.settings.aiTurns, ctx.chatMetadata?.[DRAFT]];
        if (this.viewCache && this.viewCache.key.every((v, i) => v === key[i])) return this.viewCache.value;
        const d = derive(chat, { aiTurns: this.settings.aiTurns });
        const draft = draftFor(ctx.chatMetadata, d.lastSnapId, d.after);
        const state = applyDraft(structuredClone(d.state), draft);
        const value = { state, round: nextRound(d), completed: d.tailIsUser ? d.round - 1 : d.round, lastSnapId: d.lastSnapId, after: d.after, draft };
        this.viewCache = { key, value };
        return value;
    }
    /** Compatibility view used by the panel and older scripts. */
    get state() { const v = this.view; return { clock: v.completed, auto: v.state.auto, manual: v.state.manual, notice: this.notice }; }
    get busy() { const p = this.pending; return Boolean(p && p.phase !== 'done' && !p.ended); }

    begin(type = 'normal', dryRun = false) {
        // Dry runs (token counting, prompt previews) never take part.
        if (dryRun) {
            this.inDryRun = true;
            this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0);
            return;
        }
        this.inDryRun = false;
        const p = this.pending;
        if (SIDE.has(type)) {
            this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0);
            // A side request that overlaps a tracked one emits its own events. Chat
            // Completion payloads carry a type and are filtered; Text Completion ones
            // cannot be told apart, so that round is not counted (no cooldown starts).
            if (p && p.phase !== 'done') {
                p.nested++;
                if (this.context().mainApi !== 'openai') p.tainted = true;
            }
            return;
        }
        // Apply 1-turn guide_appear writing prompt ONLY when user explicitly chose "guide_appear" (never on "lore_only"!)
        const closed = this.closedWorks;
        const guidePrompt = this.settings.enabled ? this.interventionService.buildGuideAppearPrompt(this.chatIdentity, key => {
            if (!closed.size) return true;
            const entry = this.entries.find(e => entryKey(e.world, e.uid) === key);
            return entry && !workClosed(closed, entry);
        }) : '';
        this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, guidePrompt, 1, 0, false, 0);
        if (p && p.toolContinuation && p.phase !== 'done' && p.chat === this.chatIdentity) {
            // Tool-call follow-up request: same reply, same round, keep earlier evidence.
            // The binding stays locked: the follow-up answers the same anchor.
            p.toolContinuation = false;
            p.phase = 'collecting';
            p.ended = false;
            p.capStageSeen = false;
            p.provisionalCapStage = null;
            p.provisionalPreFilter = null;
            p.confirmedCapStage = null;
            return;
        }
        const ctx = this.context();
        if (type === 'swipe') {
            // The new swipe starts as a copy of the shown one; never inherit its record.
            const last = ctx.chat[ctx.chat.length - 1];
            if (isReply(last)) clearInherited(last);
        }
        this.pending = { id: uuid(), type, chat: this.chatIdentity, phase: 'collecting', locked: false, committed: null, target: null, swipeFrom: 0, anchor: null, round: 0, base: null, filterState: null,
            activated: new Map(), activatedAll: new Map(), injected: new Map(), unconfirmed: new Map(), capChosen: new Map(),
            userBypassed: new Map(), confirmCancelled: new Map(), confirmCancelCooldownKeys: new Map(), keptAlive: [], confirmDone: false,
            provisionalPreFilter: null, confirmedPreFilter: null, provisionalCapStage: null, confirmedCapStage: null,
            capStageSeen: false, tainted: false, stopped: false, ended: false, nested: 0, toolContinuation: false, cache: null };
        this.touch();
    }
    /**
     * (Re)bind the generation to its anchor. Scans may come from a concurrent dry run
     * (e.g. the prompt manager's preview, seen on 1.18 before the user message is added),
     * so the binding is recomputed on every scan and only locked by events a dry run never
     * emits: WORLD_INFO_ACTIVATED and the final payload.
     */
    bind() {
        const p = this.pending;
        if (!p || p.phase !== 'collecting' || p.chat !== this.chatIdentity) return null;
        if (p.locked) return p;
        const ctx = this.context();
        const chat = ctx.chat;
        const aiTurns = this.settings.aiTurns;
        const last = chat[chat.length - 1];
        // swipe/continue answer the existing last reply; everything else appends one.
        const end = ['swipe', 'continue', 'append', 'appendFinal'].includes(p.type) && isReply(last) && chat.length > 0 ? chat.length - 1 : chat.length;
        p.target = end === chat.length - 1 ? last : null;
        // Swipes of the target from this index on are created by this request (n > 1).
        p.swipeFrom = !p.target ? 0 : p.type === 'swipe' ? (p.target.swipe_id ?? 0) : Infinity;
        const a = findAnchor(chat, end, aiTurns);
        p.anchor = null;
        if (a < 0) return p; // nothing to answer (e.g. greeting swipe): filter only
        const s = readStart(chat[a]);
        const d = derive(chat, { aiTurns, end: a + 1, tip: a });
        p.anchor = chat[a];
        p.round = s ? s.round : d.round;
        p.base = s ? { auto: s.auto, manual: s.manual } : { auto: d.state.auto, manual: d.state.manual };
        const full = derive(chat, { aiTurns });
        p.draft = draftFor(ctx.chatMetadata, full.lastSnapId, full.after);
        p.filterState = applyDraft(structuredClone({ ...p.base, clock: p.round }), p.draft);
        return p;
    }
    filter(payload) {
        if (!payload || !this.settings.enabled) return;
        const p = (!this.inDryRun && !this.pending?.nested) ? this.bind() : null;
        const tracked = p?.anchor ? p : null;
        const state = tracked ? tracked.filterState : this.view.state;
        const round = tracked ? tracked.round : this.view.round;
        const activePlan = tracked && !tracked.stopped
            ? this.interventionService.getPlan(this.chatIdentity)
            : null;
        const excludeSet = new Set(activePlan?.remainingRounds > 0 ? activePlan.excludeKeys : []);
        const bypassSet = new Set(activePlan?.remainingRounds > 0 ? activePlan.bypassCooldownKeys : []);
        const forceAddObj = activePlan?.remainingRounds > 0 ? (activePlan.forceAdd ?? {}) : {};

        const scanOpts = this.adapter.scanOptions?.() ?? {};
        const latestUserText = (tracked?.anchor?.is_user && !tracked.stopped)
            ? String(tracked.anchor.mes ?? '')
            : '';
        const closed = this.closedWorks;
        const pfMap = new Map();
        const surviving = [];
        for (const entries of Object.values(payload)) {
            if (!Array.isArray(entries)) continue;
            for (const e of entries) {
                if (!e) continue;
                const k = entryKey(e.world, e.uid);
                if (workClosed(closed, e)) {
                    e.disable = true;
                    continue;
                }
                const wasDisabled = Boolean(e.disable);
                delete e.__wbwUserBypassedCooldown;
                delete e.__wbwUserBypassMatchedKeys;
                if (excludeSet.has(k)) {
                    e.disable = true;
                    if (!pfMap.has(k)) {
                        pfMap.set(k, {
                            w: String(e.world),
                            u: String(e.uid),
                            t: entryDisplayTitle(e),
                            ...(e.constant ? { c: 1 } : {}),
                            rs: '发送前干预：本轮临时排除',
                        });
                    }
                    continue;
                }
                if (Object.hasOwn(forceAddObj, k)) {
                    // Ephemeral per-request lore injection without modifying worldbook on disk!
                    e.disable = false;
                    e.constant = true;
                    e.__wbwForceAdded = forceAddObj[k]?.mode || 'lore_only';
                    surviving.push(e);
                    continue;
                }
                const st = status(state, this.settings, e.world, e.uid, round, Boolean(e.constant));
                if (st.blocked && !bypassSet.has(k)) {
                    // Latest-user message bypasses AUTO cooldown ONLY (never manual freeze!).
                    const userBypassMatch = userCooldownMatch(e, st, latestUserText, this.settings, scanOpts);
                    if (userBypassMatch) {
                        e.__wbwUserBypassedCooldown = true;
                        e.__wbwUserBypassMatchedKeys = userBypassMatch.matchedKeys.slice(0, 4);
                        tracked?.userBypassed?.set(k, e.__wbwUserBypassMatchedKeys);
                        surviving.push(e);
                        continue;
                    }
                    e.disable = true;
                    if (!wasDisabled) {
                        if (!pfMap.has(k)) {
                            pfMap.set(k, {
                                w: String(e.world),
                                u: String(e.uid),
                                t: entryDisplayTitle(e),
                                ...(e.constant ? { c: 1 } : {}),
                                ...(st.cooldown > 0 ? { cd: st.cooldown } : {}),
                                ...(st.manual > 0 ? { md: st.manual } : {}),
                                ...(st.delay > 0 ? { dl: st.delay } : {}),
                            });
                        }
                    }
                } else if (!wasDisabled) {
                    if (st.blocked && bypassSet.has(k)) e.__wbwBypassedCooldown = true;
                    surviving.push(e);
                }
            }
        }
        const pfStage = { items: [...pfMap.values()] };
        for (const e of surviving) this.filterStages.set(e, pfStage);
        if (tracked && !this.inDryRun) {
            tracked.provisionalPreFilter = pfStage;
        }
    }
    /** Successful reservations on the visible branch, not a global chat counter. */
    capUsed(p) {
        const used = new Set();
        const ctx = this.context(), a = ctx.chat.indexOf(p?.anchor);
        const snap = a >= 0 ? readStart(p.anchor) : null;
        if (snap) for (let i = a + 1; i < ctx.chat.length; i++) {
            const d = readDelta(ctx.chat[i]);
            if (!d || d.anchor !== snap.id || d.round !== p.round) continue;
            for (const [w,u] of d.cap ?? []) if (managed(this.settings,w,u,false)) used.add(entryKey(w,u));
        }
        for (const [key] of p?.capChosen ?? []) used.add(key);
        return used;
    }
    /** Official ST1.19 hook: mutate accepted Map only after native scan has finished. */
    async scanDone(args) {
        if (!this.settings.enabled) return;
        const accepted = args?.activated?.entries;
        if (!(accepted instanceof Map)) {
            if (this.settings.capEnabled && !this.capWarning) {
                this.capWarning = 'WORLDINFO_SCAN_DONE 数据不兼容，绿灯上限已停用。';
            }
            return;
        }
        // Reject entries restored by other listeners before cap, confirmation and shard hydration.
        const closed = this.closedWorks;
        if (closed.size) {
            for (const [key, entry] of accepted) if (workClosed(closed, entry)) accepted.delete(key);
        }
        const opts = this.adapter.scanOptions?.() ?? {};
        const maxSteps = Number(opts.maxRecursionSteps) || 0;
        if (args.state?.next !== 0 && !(maxSteps > 0 && args.state?.loopCount >= maxSteps)) return;
        const p = (this.inDryRun || this.pending?.nested) ? null : this.bind();
        const incomingEntries = [...accepted.values()];
        const pfFromEntries = incomingEntries.map(e => this.filterStages.get(e)).find(Boolean) ?? null;

        if (this.settings.capEnabled && !this.capWarning) {
            let chat = this.context().chat;
            // Only swipe targets remain in chat while being replaced. Regenerate's target
            // has already been removed by ST: never trim another surviving reply (A04).
            if (p?.type === 'swipe' && p.target) {
                const i = chat.indexOf(p.target); if (i >= 0) chat = chat.slice(0, i);
            }
            const activePlan = p?.anchor && !p.stopped ? this.interventionService.getPlan(this.chatIdentity) : null;
            const evalResult = evaluateGreenCapWithIntervention(
                incomingEntries,
                chat,
                this.settings,
                opts,
                this.capUsed(p),
                activePlan?.remainingRounds > 0 ? activePlan : null,
            );
            const dropped = new Set(evalResult.victims);
            for (const [key, e] of accepted) if (dropped.has(e)) accepted.delete(key);
            const stage = {
                skipped: new Set(evalResult.victims.map(e => entryKey(e.world, e.uid))).size,
                evalResult,
                preFilter: pfFromEntries,
            };
            // Weak identity bridge: previews don't emit ACTIVATED; quiet is excluded below.
            // Never persist a scan's provisional choices until a real reply succeeds.
            for (const e of accepted.values()) this.capStages.set(e, stage);
            if (p && !this.inDryRun) {
                p.provisionalCapStage = stage;
                if (pfFromEntries) p.provisionalPreFilter = pfFromEntries;
            }
        }

        // Optional pre-send manual confirmation dialog (runs strictly before shard hydration and prompt build).
        if (this.settings.preSendConfirm
            && typeof this.confirmBeforeSendHandler === 'function'
            && p?.anchor
            && !p.stopped
            && !p.confirmDone
            && accepted.size > 0
            && !(this.settings.preSendConfirmSkipContinue && p.type === 'continue')) {
            const grouped = new Map();
            for (const [mapKey, e] of accepted.entries()) {
                if (!e || e.disable) continue;
                const ek = entryKey(e.world, e.uid);
                const isConst = Boolean(e.constant && !e.__wbwForceAdded);
                const bypassKeys = e.__wbwUserBypassMatchedKeys ?? p.userBypassed?.get(ek) ?? [];
                const isBypass = Boolean(e.__wbwUserBypassedCooldown || p.userBypassed?.has(ek));
                if (!grouped.has(ek)) {
                    grouped.set(ek, {
                        key: ek,
                        world: String(e.world),
                        uid: String(e.uid),
                        title: entryDisplayTitle(e),
                        constant: isConst,
                        userBypassed: isBypass,
                        userBypassKeys: bypassKeys,
                        forceAddedMode: e.__wbwForceAdded || null,
                        charLen: String(e.content ?? '').length,
                        reason: isBypass
                            ? '本轮最新用户消息命中，已穿透自动冷却'
                            : (e.__wbwForceAdded ? '本轮临时加入' : (isConst ? '常驻（蓝灯）' : '关键词触发')),
                        mapKeys: [mapKey],
                        entry: e,
                    });
                } else {
                    grouped.get(ek).mapKeys.push(mapKey);
                }
            }
            const items = [...grouped.values()];
            const hasGreenOrBypass = items.some(it => !it.constant || it.userBypassed);
            if (items.length > 0 && (!this.settings.preSendConfirmOnlyGreen || hasGreenOrBypass)) {
                p.confirmDone = true;
                const cancelCd = Math.min(20, integer(this.settings.confirmCancelCooldown ?? 1, 0));
                const decision = await this.confirmBeforeSendHandler({
                    round: p.round,
                    cancelCooldown: cancelCd,
                    items,
                });
                if (!this.isCurrent() || p.stopped) return;
                if (decision?.action === 'abort') {
                    accepted.clear();
                    p.stopped = true;
                    p.phase = 'done';
                    try { this.context()?.stopGeneration?.(); } catch {}
                    this.touch();
                    return;
                }
                const unchecked = new Set(Array.isArray(decision?.uncheckedKeys) ? decision.uncheckedKeys : []);
                for (const ek of unchecked) {
                    const item = grouped.get(ek);
                    if (!item) continue;
                    for (const mk of item.mapKeys) accepted.delete(mk);
                    const entersCooldown = !item.constant && cancelCd > 0 && managed(this.settings, item.world, item.uid, false);
                    p.confirmCancelled.set(ek, {
                        w: item.world,
                        u: item.uid,
                        t: item.title,
                        ...(item.constant ? { c: 1 } : {}),
                        ...(item.userBypassed ? { ub: 1 } : {}),
                        ...(item.userBypassKeys?.length ? { mk: item.userBypassKeys } : {}),
                        rs: entersCooldown
                            ? `发送前确认取消（回复成功后冷却 ${cancelCd} 回合）`
                            : (item.constant ? '发送前确认取消（蓝灯仅本轮不发）' : '发送前确认取消（仅本轮不发）'),
                    });
                    if (entersCooldown) {
                        p.confirmCancelCooldownKeys.set(ek, [item.world, item.uid]);
                    }
                }
            }
        }
    }
    activated(entries) {
        if (this.pending?.nested > 0 || this.inDryRun) return;
        const p = this.bind();
        if (p) p.locked = true;
        if (!p?.anchor || !Array.isArray(entries)) return;
        const settings = this.settings;
        if (!settings.enabled) return;
        const ctx = this.context();
        p.cache ??= this.adapter.prepare?.(ctx);
        const pfStage = entries.map(e => this.filterStages.get(e)).find(Boolean);
        if (pfStage) p.confirmedPreFilter = pfStage;
        const stage = entries.map(e => this.capStages.get(e)).find(Boolean);
        if (stage) {
            p.capStageSeen = true;
            p.confirmedCapStage = stage;
            if (stage.preFilter && !p.confirmedPreFilter) p.confirmedPreFilter = stage.preFilter;
        }
        for (const e of entries) {
            const key = entryKey(e.world, e.uid);
            const capEligible = settings.capEnabled && !this.capWarning && this.capStages.has(e) && !e.constant && !e.vectorized && managed(settings,e.world,e.uid,false);
            if (capEligible) p.capChosen.set(key, [String(e.world),String(e.uid)]);
            if (!e.disable && !p.activatedAll.has(key)) {
                p.activatedAll.set(key, {
                    world: String(e.world),
                    uid: String(e.uid),
                    title: entryDisplayTitle(e),
                    position: e.position,
                    constant: Boolean(e.constant && !e.__wbwForceAdded),
                    forceAddedMode: e.__wbwForceAdded || null,
                    bypassedCooldown: Boolean(e.__wbwBypassedCooldown),
                    userBypassed: Boolean(e.__wbwUserBypassedCooldown || p.userBypassed?.has(key)),
                    userBypassKeys: e.__wbwUserBypassMatchedKeys ?? p.userBypassed?.get(key) ?? [],
                    key: Array.isArray(e.key) ? e.key : [],
                    caseSensitive: e.caseSensitive,
                    matchWholeWords: e.matchWholeWords,
                    managed: managed(settings, e.world, e.uid, Boolean(e.constant && !e.__wbwForceAdded)),
                    rendered: this.adapter.render(e, ctx, p.cache ?? undefined),
                });
            }
            if (!settings.automatic || e.disable || !managed(settings, e.world, e.uid, Boolean(e.constant))) continue;
            if (p.activated.has(key)) continue;
            p.activated.set(key, { world: e.world, uid: e.uid, title: entryDisplayTitle(e), position: e.position, rendered: p.activatedAll.get(key)?.rendered ?? this.adapter.render(e, ctx, p.cache ?? undefined) });
        }
    }
    payload(prompt, dryRun) {
        if (dryRun) {
            this.inDryRun = false;
            return;
        }
        if (prompt == null) return;
        this.inDryRun = false;
        const p = this.bind();
        if (!p) return;
        p.locked = true;
        p.phase = 'sent';
        // When all green-cap candidates were skipped (accepted became empty), ST does not emit WORLD_INFO_ACTIVATED.
        // Promote provisional stage on the confirmed non-dryRun final payload (unless tainted by overlapping side request).
        if (!p.tainted) {
            if (!p.confirmedCapStage && p.provisionalCapStage) {
                p.confirmedCapStage = p.provisionalCapStage;
                p.capStageSeen = true;
            }
            if (!p.confirmedPreFilter && p.provisionalPreFilter) {
                p.confirmedPreFilter = p.provisionalPreFilter;
            }
        }
        if (!p.anchor) return;
        const ctx = this.context();
        const text = promptText(prompt);

        // Verify prompt presence for all activated entries (for detailed A2 inspection)
        for (const [key, e] of p.activatedAll) {
            if (p.injected.has(key) || p.unconfirmed.has(key)) continue;
            const needle = e.rendered?.trim();
            const ok = Boolean(needle && text.includes(needle) && (this.adapter.included ? this.adapter.included(e, ctx, p.cache ?? undefined) : true));
            if (ok) {
                if (this.settings.automatic && e.managed) {
                    p.injected.set(key, [String(e.world), String(e.uid)]);
                }
                e.confirmedInPayload = true;
            } else {
                p.unconfirmed.set(key, {
                    w: String(e.world),
                    u: String(e.uid),
                    t: e.title,
                    rs: !needle ? '动态宏或空内容无法静态比对' : '最终请求中未检出对应文本（可能被预算截断或禁用槽位）',
                });
            }
        }

        if (!this.settings.automatic) { this.evidenceWarning = ''; return; }
        let unconfirmedManaged = 0;
        for (const [key, e] of p.activated) {
            if (p.injected.has(key)) continue;
            const needle = e.rendered?.trim();
            const ok = needle && text.includes(needle) && (this.adapter.included ? this.adapter.included(e, ctx, p.cache ?? undefined) : true);
            if (ok) p.injected.set(key, [String(e.world), String(e.uid)]); else unconfirmedManaged++;
        }
        this.evidenceWarning = unconfirmedManaged ? '部分已激活条目未能确认实际注入，暂未启动这些条目的自动冷却。请核对插入位置、正则与实际请求。' : '';
    }
    stopped() {
        this.inDryRun = false;
        this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0);
        const p = this.pending;
        if (p && p.phase !== 'done') p.stopped = true;
        this.touch();
    }
    ended() {
        this.inDryRun = false;
        this.context()?.setExtensionPrompt?.(WSM_GUIDE_PROMPT_KEY, '', 1, 0, false, 0);
        const p = this.pending;
        if (!p || p.phase === 'done') return this.touch();
        if (p.nested > 0) { p.nested--; return; } // a side request finished first
        if (p.toolContinuation) return;
        const ctx = this.context();
        // Non-streaming: the reply (if any) was already received. Streaming: the
        // reply arrives right after this event, while the processor still exists.
        if (p.phase === 'collecting' || !ctx.streamingProcessor) p.phase = 'done';
        else p.ended = true;
        this.touch();
    }
    received(id, type) {
        const p = this.pending;
        const ctx = this.context();
        if (!p || p.phase !== 'sent' || p.chat !== this.chatIdentity || FOREIGN.has(type)) return this.touch();
        const sp = ctx.streamingProcessor;
        if (p.ended && !sp) { p.phase = 'done'; return this.touch(); }
        if (p.stopped || (sp && (sp.isStopped || sp.abortController?.signal?.aborted || !sp.isFinished))) { p.phase = 'done'; return this.touch(); }
        const m = ctx.chat[id];
        // Tool-call placeholders and empty replies are not the answer (yet).
        if (!isReply(m) || m.is_system || !String(m.mes ?? '').trim() || m.mes === '...' || m.extra?.tool_invocations) return this.touch();
        const a = p.anchor ? ctx.chat.indexOf(p.anchor) : -1;
        if (a < 0 || a >= id) { p.phase = 'done'; return this.touch(); }
        this.commit(p, m);
    }
    buildRoundReport(p) {
        const settings = this.settings;
        const capStage = p.confirmedCapStage;
        const evalRes = capStage?.evalResult ?? null;
        const keptMeta = new Map();
        for (const item of evalRes?.kept ?? []) keptMeta.set(item.key, item);

        const ok = [];
        const unc = [];
        if (p.tainted) {
            for (const [, e] of p.activatedAll) {
                unc.push({
                    w: e.world,
                    u: e.uid,
                    t: e.title,
                    rs: '本回合有并行后台请求，无法唯一确认注入归属',
                });
            }
        } else {
            for (const [key, e] of p.activatedAll) {
                const km = keptMeta.get(key);
                const metaFields = km ? {
                    rk: km.rank,
                    uh: km.userHits,
                    ah: km.aiHits,
                    ...(km.matchedKeys?.length ? { mk: km.matchedKeys } : {}),
                    ...(km.hitFloors?.length ? { hf: km.hitFloors.map(f => ({ i: f.chatIndex, u: f.isUser, n: f.count })) } : {}),
                } : {};
                if (e.confirmedInPayload || p.injected.has(key)) {
                    let rs = '触发并已确认注入';
                    if (e.forceAddedMode) {
                        rs = e.forceAddedMode === 'guide_appear'
                            ? '临时加入（补资料+登场引导）· 已确认注入'
                            : '临时加入（仅补资料）· 已确认注入';
                    } else if (km?.prioritizedByIntervention) {
                        rs = `临时优先保留（排序 #${km.rank}）· 已确认注入`;
                    } else if (e.userBypassed) {
                        rs = `⚡ 最新用户消息穿透冷却${e.userBypassKeys?.length ? `（命中：${e.userBypassKeys.join('、')}）` : ''}${km ? ` · 排序 #${km.rank}` : ''}`;
                    } else if (e.bypassedCooldown) {
                        rs = `临时解除冷却${km ? `（排序 #${km.rank}）` : ''} · 已确认注入`;
                    } else if (e.constant) {
                        rs = '常驻（蓝灯）已确认注入';
                    } else if (km) {
                        rs = `排名第 ${km.rank} · 已确认注入`;
                    }
                    ok.push({
                        w: e.world,
                        u: e.uid,
                        t: e.title,
                        ...(e.constant ? { c: 1 } : {}),
                        ...(e.userBypassed ? { ub: 1 } : {}),
                        ...metaFields,
                        ...(e.userBypassed && !metaFields.mk && e.userBypassKeys?.length ? { mk: e.userBypassKeys } : {}),
                        rs,
                    });
                } else {
                    const uItem = p.unconfirmed.get(key);
                    unc.push({
                        w: e.world,
                        u: e.uid,
                        t: e.title,
                        ...(e.constant ? { c: 1 } : {}),
                        ...(e.userBypassed ? { ub: 1 } : {}),
                        ...metaFields,
                        rs: uItem?.rs || '已获准激活，但未能确认实际写入最终请求',
                    });
                }
            }
        }

        const cs = (evalRes?.capSkipped ?? []).map(item => ({
            w: item.world,
            u: item.uid,
            t: item.title,
            rk: item.rank,
            lim: evalRes.limit,
            uh: item.userHits,
            ah: item.aiHits,
            ...(item.matchedKeys?.length ? { mk: item.matchedKeys } : {}),
            rs: `绿灯排名第 ${item.rank}，超出单回合上限（${evalRes.limit} 条）`,
        }));

        const ab = (evalRes?.aiBelowMin ?? []).map(item => ({
            w: item.world,
            u: item.uid,
            t: item.title,
            uh: item.userHits,
            ah: item.aiHits,
            min: item.minRequired,
            ...(item.matchedKeys?.length ? { mk: item.matchedKeys } : {}),
            rs: `仅 AI 提及 ${item.aiHits} 次，未达门槛（需 ≥${item.minRequired} 次）`,
        }));

        const pf = p.confirmedPreFilter?.items ?? [];
        const cc = [...(p.confirmCancelled?.values() ?? [])];
        const ka = (p.keptAlive ?? []).map(item => ({
            w: item.world,
            u: item.uid,
            t: item.title,
            ...(item.constant ? { c: 1 } : {}),
            ah: item.aiHits,
            min: item.minRequired,
            ...(item.matchedKeys?.length ? { mk: item.matchedKeys } : {}),
            rs: `AI 正文提及 ${item.aiHits} 次（门槛 ≥${item.minRequired}），本轮豁免冷却`,
        }));
        let st = 'ok';
        if (p.tainted) st = 'tainted';
        else if (settings.capEnabled && this.capWarning) st = 'no_scan_hook';
        else if (settings.capEnabled && !p.capStageSeen) st = 'unknown';

        return {
            st,
            capOn: Boolean(settings.capEnabled && !this.capWarning),
            lim: settings.capEnabled ? integer(settings.capLimit, 1) : undefined,
            min: settings.capEnabled ? integer(settings.capAiMinHits, 1) : undefined,
            ok,
            unc,
            cs,
            ab,
            pf,
            cc,
            ka,
        };
    }
    commit(p, reply) {
        p.phase = 'done';
        const settings = this.settings;
        if (!settings.enabled) return this.touch();
        const ctx = this.context();
        let s = readStart(p.anchor);
        const full = derive(ctx.chat, { aiTurns: settings.aiTurns });
        const draft = draftFor(ctx.chatMetadata, full.lastSnapId, full.after);
        if (!s) {
            s = buildStart(uuid(), p.round, { ...p.base, clock: p.round }, draft);
            writeStart(p.anchor, s);
        } else if (draft) {
            const merged = applyDraft({ auto: s.auto, manual: s.manual }, draft);
            s = { ...s, manual: merged.manual };
            writeStart(p.anchor, s);
        }
        if (draft && ctx.chatMetadata) delete ctx.chatMetadata[DRAFT];
        const rawInj = p.tainted || !settings.automatic ? [] : [...p.injected.entries()];
        let inj = rawInj.map(([, pair]) => pair);
        p.keptAlive = [];
        if (rawInj.length && settings.keepAliveEnabled) {
            const kaCandidates = rawInj
                .map(([key, pair]) => {
                    const meta = p.activatedAll.get(key);
                    return meta ? { ...meta, _pair: pair } : { world: pair[0], uid: pair[1], key: [], constant: false, _pair: pair };
                });
            const kaRes = evaluateKeepAlive(kaCandidates, String(reply?.mes ?? ''), settings, this.adapter.scanOptions?.() ?? {});
            inj = kaRes.toCooldown.map(x => x._pair);
            p.keptAlive = kaRes.keptAlive;
        }
        const cancelCdList = p.tainted || !settings.automatic || !settings.confirmCancelCooldown
            ? []
            : [...(p.confirmCancelCooldownKeys?.values() ?? [])];
        const cancelCdPatch = cancelCdList.length
            ? { cc: cancelCdList, ccCd: Math.min(20, integer(settings.confirmCancelCooldown, 1)) }
            : {};
        // Reservations are independent of automatic cooldown, and only successful replies commit them.
        const cap = p.capChosen.size ? { cap: [...p.capChosen.values()] } : {};
        const report = this.buildRoundReport(p);
        const prev = readDelta(reply);
        const prevCapSkipped = this.lastCapSkipped;
        if (settings.capEnabled) {
            this.lastCapSkipped = report.st === 'ok' ? (report.cs.length + report.ab.length) : null;
        } else {
            this.lastCapSkipped = 0;
        }
        const from = reply === p.target ? p.swipeFrom : 0;
        writeDelta(reply, { ...cap, ...cancelCdPatch, r: report, anchor: s.id, round: p.round, inj, delay: integer(settings.delay), cooldown: integer(settings.cooldown, 1) });
        // Multi-choice requests (n > 1) create several swipes at once; they share this outcome.
        if (Number.isFinite(from)) writeDeltaToSwipes(reply, readDelta(reply), from);
        const prevPlan = structuredClone(this.interventionService.getPlan(this.chatIdentity));
        this.interventionService.consumePlanRoundOnCommit(this.chatIdentity, { setExtensionPrompt: ctx.setExtensionPrompt });
        p.committed = { reply, prev, from, prevCapSkipped, prevPlan };
        if (p.tainted) this.evidenceWarning = '本回合生成期间有并行的后台请求，无法区分注入内容，本回合不启动自动冷却。';
        // SillyTavern saves the chat right after MESSAGE_RECEIVED; no extra save here.
        this.touch();
    }
    /**
     * A reply that turns out to be followed by tool calls is only the first part of the
     * answer: undo its record and wait for the follow-up request (or its failure).
     */
    toolCalls() {
        const p = this.pending;
        if (!p || p.chat !== this.chatIdentity) return;
        if (p.phase === 'done' && p.committed) {
            const { reply, prev, from, prevCapSkipped, prevPlan } = p.committed;
            if (prev) writeWsm(reply, { d: prev }); else removeDelta(reply, Number.isFinite(from) ? from : reply.swipe_id ?? 0);
            if (prevCapSkipped !== undefined) this.lastCapSkipped = prevCapSkipped;
            if (prevPlan) this.interventionService.setPlan(this.chatIdentity, () => prevPlan);
            p.committed = null;
            p.phase = 'sent';
            p.ended = false;
            this.viewCache = null;
        }
        if (p.phase !== 'done') p.toolContinuation = true;
    }
    /** Manual freezes are stored as a draft bound to the current timeline point; the next reply commits them. */
    editDraft(update) {
        const ctx = this.context();
        if (!ctx.getCurrentChatId() || !ctx.chatMetadata) return false;
        const v = this.view;
        const current = draftFor(ctx.chatMetadata, v.lastSnapId, v.after);
        const draft = { base: v.lastSnapId, after: v.after, ops: { ...(current?.ops ?? {}) } };
        update(draft.ops, v);
        ctx.chatMetadata[DRAFT] = draft;
        (ctx.saveMetadataDebounced ?? ctx.saveMetadata)?.call(ctx);
        this.touch();
        return true;
    }
    manualFreeze(keys, rounds) {
        if (this.busy) return false;
        const ok = this.editDraft((ops, v) => {
            const start = v.round, end = start + integer(rounds, 1) - 1;
            for (const key of keys) ops[key] = [start, end];
        });
        if (ok) this.track?.('manual_freeze');
        return ok;
    }
    manualUnfreeze(keys) {
        if (this.busy) return false;
        const ok = this.editDraft(ops => { for (const key of keys) ops[key] = 0; });
        if (ok) this.track?.('manual_unfreeze');
        return ok;
    }
    /**
     * Remove every record this extension wrote into the current chat, save, and check the
     * saved file: SillyTavern's save wrapper swallows errors, so success is only reported
     * once the file on the server is confirmed clean. Returns { removed, saved }.
     */
    async clearChatData() {
        const ctx = this.context();
        if (this.busy || !ctx.getCurrentChatId()) return { removed: 0, saved: false };
        this.track?.('clear_chat_data');
        const chat = this.chatIdentity;
        const removed = stripAll(ctx.chat, ctx.chatMetadata);
        this.pending = null;
        this.lastCapSkipped = 0;
        this.touch();
        let saved = null;
        try {
            if (typeof ctx.saveChat === 'function') await ctx.saveChat(); else await (ctx.saveMetadata ?? ctx.saveMetadataDebounced)?.call(ctx);
            if (typeof this.adapter.readSavedChat === 'function') {
                const rows = await this.adapter.readSavedChat(ctx);
                if (!Array.isArray(rows) || !rows.length) throw new Error('empty');
                saved = stripAll(structuredClone(rows.slice(1)), structuredClone(rows[0]?.chat_metadata ?? {})) === 0;
            }
        } catch {
            saved = false;
        }
        if (!this.isCurrent() || chat !== this.chatIdentity) return { removed, saved };
        if (saved === false) this.notice = `已从当前页面清除 ${removed} 条插件记录，但未能确认已保存到聊天文件（保存失败或无法读取）。请检查连接后再点一次「清除本聊天插件数据」。`;
        else if (saved === null) this.notice = removed ? `已清除本聊天中的 ${removed} 条插件记录，并已请求酒馆保存。` : '本聊天没有插件记录。';
        else this.notice = removed ? `已清除本聊天中的 ${removed} 条插件记录，并已确认保存。` : '本聊天没有插件记录（聊天文件已确认干净）。';
        this.touch();
        return { removed, saved };
    }
    entryStatus(e) { const v = this.view; return status(v.state, this.settings, e.world, e.uid, v.round, Boolean(e.constant)); }
    get activeKeys() { return new Set(this.entries.map(e => entryKey(e.world, e.uid))); }

    resolveEntryTitle(world, uid, fallback = '') {
        if (fallback) return fallback;
        const found = this.entries.find(e => String(e.world) === String(world) && String(e.uid) === String(uid));
        return found ? entryDisplayTitle(found) : `条目 #${uid}`;
    }

    /**
     * Inspect persisted round outcome for a reply floor (`chat[mesId]`).
     * Never recomputes historical facts with current rules; legacy records without `d.r`
     * show only evidence-backed `inj` and `cap`, explicitly labeling skipped/pre-filter lists as unknown.
     */
    inspectFloor(mesId) {
        const chat = this.context()?.chat ?? [];
        const msg = chat[mesId];
        if (!msg || !isReply(msg)) return null;
        const delta = readDelta(msg);
        if (!delta) {
            return {
                mesId,
                swipeId: Number(msg.swipe_id ?? 0),
                hasRecord: false,
                legacy: false,
                status: 'unknown',
                statusNote: '该楼层生成时未记录自动开关数据（未知）。',
                confirmed: [],
                unconfirmed: [],
                capSkipped: [],
                aiBelowMin: [],
                preFiltered: [],
                confirmCancelled: [],
                keptAlive: [],
            };
        }

        if (!delta.r) {
            const injSet = new Set(delta.inj.map(([w, u]) => entryKey(w, u)));
            const confirmed = delta.inj.map(([w, u]) => ({
                world: w,
                uid: u,
                title: this.resolveEntryTitle(w, u),
                reason: '旧版记录：已确认注入',
            }));
            const unconfirmed = (delta.cap ?? [])
                .filter(([w, u]) => !injSet.has(entryKey(w, u)))
                .map(([w, u]) => ({
                    world: w,
                    uid: u,
                    title: this.resolveEntryTitle(w, u),
                    reason: '旧版记录：曾占用绿灯名额，是否实际注入未知',
                }));
            return {
                mesId,
                swipeId: Number(msg.swipe_id ?? 0),
                round: delta.round,
                hasRecord: true,
                legacy: true,
                status: 'legacy',
                statusNote: '旧版楼层记录：仅包含有依据的已确认注入与绿灯占用，当时跳过的具体名单与预过滤列表未知（不按当前规则伪造重算）。',
                confirmed,
                unconfirmed,
                capSkipped: [],
                aiBelowMin: [],
                preFiltered: [],
                confirmCancelled: [],
                keptAlive: [],
            };
        }

        const r = delta.r;
        const decorate = (item, defaultReason) => ({
            world: item.w,
            uid: item.u,
            title: this.resolveEntryTitle(item.w, item.u, item.t),
            constant: Boolean(item.c),
            userBypassed: Boolean(item.ub),
            rank: item.rk ?? null,
            userHits: item.uh ?? null,
            aiHits: item.ah ?? null,
            minRequired: item.min ?? null,
            capLimit: item.lim ?? r.lim ?? null,
            cooldownRemaining: item.cd ?? 0,
            manualRemaining: item.md ?? 0,
            delayRemaining: item.dl ?? 0,
            matchedKeys: item.mk ?? [],
            hitFloors: item.hf ?? [],
            reason: item.rs || defaultReason,
        });

        let statusNote = '';
        if (r.st === 'tainted') statusNote = '该回合生成期间存在并行后台请求，无法唯一确认实际注入归属（未启动冷却）。';
        else if (r.st === 'no_scan_hook') statusNote = '宿主缺少 WORLDINFO_SCAN_DONE，跳过名单未知。';
        else if (r.st === 'unknown') statusNote = '未能捕获完整绿灯扫描阶段，跳过名单未知。';

        return {
            mesId,
            swipeId: Number(msg.swipe_id ?? 0),
            round: delta.round,
            hasRecord: true,
            legacy: false,
            status: r.st,
            capOn: r.capOn,
            capLimit: r.lim ?? null,
            capAiMinHits: r.min ?? null,
            statusNote,
            confirmed: r.ok.map(x => decorate(x, '已确认注入')),
            unconfirmed: r.unc.map(x => decorate(x, '已激活但无法确认实际注入')),
            capSkipped: r.cs.map(x => decorate(x, '因绿灯名额不足跳过')),
            aiBelowMin: r.ab.map(x => decorate(x, '仅 AI 提及未达门槛跳过')),
            preFiltered: r.pf.map(x => {
                const reasons = [];
                if (x.cd > 0) reasons.push(`自动冷却中（余 ${x.cd} 回合）`);
                if (x.md > 0) reasons.push(`手动冻结中（余 ${x.md} 回合）`);
                if (x.dl > 0) reasons.push(`延迟中（余 ${x.dl} 回合）`);
                return decorate(x, `预过滤：${reasons.join('、') || '已拦截'}（未参与本轮命中扫描）`);
            }),
            confirmCancelled: (r.cc ?? []).map(x => decorate(x, '发送前确认取消')),
            keptAlive: (r.ka ?? []).map(x => decorate(x, 'AI 正文高频提及，豁免冷却')),
        };
    }

    listReplyInspections() {
        const chat = this.context()?.chat ?? [];
        const list = [];
        for (let i = chat.length - 1; i >= 0; i--) {
            if (isReply(chat[i])) {
                const info = this.inspectFloor(i);
                if (info) list.push(info);
            }
        }
        return list;
    }

    // --- Batch D Public Methods ---
    async previewNextTurn({ draftUserText = '', includeTokens = false } = {}) {
        const ctx = this.context();
        const scope = this.chatIdentity;
        const plan = this.interventionService.getPlan(scope);
        const closed = this.closedWorks;
        const preview = await buildPreSendPreview({
            entries: this.settings.enabled && closed.size ? this.entries.filter(e => !workClosed(closed, e)) : this.entries,
            chat: ctx?.chat ?? [],
            draftUserText,
            view: this.view,
            settings: this.settings,
            scanOptions: this.adapter.scanOptions?.() ?? {},
            intervention: plan?.remainingRounds > 0 ? plan : null,
            countTokensAsync: includeTokens && typeof ctx?.getTokenCountAsync === 'function'
                ? text => ctx.getTokenCountAsync(text, 0)
                : null,
        });
        if (this.isCurrent() && scope === this.chatIdentity) this.interventionService.savePreviewSnapshot(scope, preview);
        this.track?.('preview_next_turn');
        return preview;
    }

    inspectEntryTriggerEvidence(mesId, world, uid) {
        const ctx = this.context();
        const entry = this.entries.find(e => String(e.world) === String(world) && String(e.uid) === String(uid)) ?? null;
        const floorInfo = this.inspectFloor(mesId);
        return inspectTriggerEvidence({
            entry,
            floorInfo,
            chat: ctx?.chat ?? [],
            mesId,
            scanOptions: this.adapter.scanOptions?.() ?? {},
        });
    }

    async computeWatchedCharacters({ includeTokens = false } = {}) {
        const ctx = this.context();
        return await analyzeWatchedCharacters({
            watchedCharacters: this.interventionService.state.watchedCharacters,
            chat: ctx?.chat ?? [],
            aiTurns: this.settings.aiTurns,
            countTokensAsync: includeTokens && typeof ctx?.getTokenCountAsync === 'function'
                ? text => ctx.getTokenCountAsync(text, 0)
                : null,
        });
    }
}

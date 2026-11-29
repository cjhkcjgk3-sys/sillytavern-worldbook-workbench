import { ID, settingsWithDefaults, status, managed, selectGreenCapVictims, entryKey, promptText, integer, normalizeSelection } from './core.js';
import { DRAFT, derive, nextRound, draftFor, applyDraft, buildStart, readStart, readDelta, writeStart, writeDelta, writeWsm, writeDeltaToSwipes, removeDelta, clearInherited, stripAll, findAnchor, isReply } from './timeline.js';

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
    constructor(getContext, adapter, onChange = () => {}, { onEvent = null, isCurrent = () => true, track = null } = {}) {
        this.context = getContext;
        this.adapter = adapter;
        this.onChange = onChange;
        this.customOnEvent = onEvent;
        this.isCurrent = isCurrent;
        this.track = track;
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
        this.pending = null;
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
    changeChat() {
        this.pending = null;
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
        if (dryRun) return;
        const p = this.pending;
        if (SIDE.has(type)) {
            // A side request that overlaps a tracked one emits its own events. Chat
            // Completion payloads carry a type and are filtered; Text Completion ones
            // cannot be told apart, so that round is not counted (no cooldown starts).
            if (p && p.phase !== 'done') {
                p.nested++;
                if (this.context().mainApi !== 'openai') p.tainted = true;
            }
            return;
        }
        if (p && p.toolContinuation && p.phase !== 'done' && p.chat === this.chatIdentity) {
            // Tool-call follow-up request: same reply, same round, keep earlier evidence.
            // The binding stays locked: the follow-up answers the same anchor.
            p.toolContinuation = false;
            p.phase = 'collecting';
            p.ended = false;
            p.capStageSeen = false;
            return;
        }
        const ctx = this.context();
        if (type === 'swipe') {
            // The new swipe starts as a copy of the shown one; never inherit its record.
            const last = ctx.chat[ctx.chat.length - 1];
            if (isReply(last)) clearInherited(last);
        }
        this.pending = { id: uuid(), type, chat: this.chatIdentity, phase: 'collecting', locked: false, committed: null, target: null, swipeFrom: 0, anchor: null, round: 0, base: null, filterState: null,
            activated: new Map(), injected: new Map(), capChosen: new Map(), capStageSeen: false, tainted: false, stopped: false, ended: false, nested: 0, toolContinuation: false, cache: null };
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
        const p = this.bind();
        const tracked = p?.anchor ? p : null;
        const state = tracked ? tracked.filterState : this.view.state;
        const round = tracked ? tracked.round : this.view.round;
        for (const entries of Object.values(payload)) {
            if (!Array.isArray(entries)) continue;
            for (const e of entries) if (status(state, this.settings, e.world, e.uid, round, Boolean(e.constant)).blocked) e.disable = true;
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
    scanDone(args) {
        if (!this.settings.enabled || !this.settings.capEnabled || this.capWarning) return;
        const accepted = args?.activated?.entries;
        if (!(accepted instanceof Map)) { this.capWarning = 'WORLDINFO_SCAN_DONE 数据不兼容，绿灯上限已停用。'; return; }
        const opts = this.adapter.scanOptions?.() ?? {};
        const maxSteps = Number(opts.maxRecursionSteps) || 0;
        if (args.state?.next !== 0 && !(maxSteps > 0 && args.state?.loopCount >= maxSteps)) return;
        const p = this.pending?.nested ? null : this.bind();
        let chat = this.context().chat;
        // Only swipe targets remain in chat while being replaced. Regenerate's target
        // has already been removed by ST: never trim another surviving reply (A04).
        if (p?.type === 'swipe' && p.target) {
            const i = chat.indexOf(p.target); if (i >= 0) chat = chat.slice(0,i);
        }
        const victims = selectGreenCapVictims([...accepted.values()], chat, this.settings, opts, this.capUsed(p));
        const dropped = new Set(victims);
        for (const [key,e] of accepted) if (dropped.has(e)) accepted.delete(key);
        const stage = { skipped: new Set(victims.map(e => entryKey(e.world,e.uid))).size };
        // Weak identity bridge: previews don't emit ACTIVATED; quiet is excluded below.
        // Never persist a scan's provisional choices until a real reply succeeds.
        for (const e of accepted.values()) this.capStages.set(e, stage);
    }
    activated(entries) {
        if (this.pending?.nested > 0) return;
        const p = this.bind();
        if (p) p.locked = true;
        if (!p?.anchor || !Array.isArray(entries)) return;
        const settings = this.settings;
        if (!settings.enabled || (!settings.automatic && !(settings.capEnabled && !this.capWarning))) return;
        const ctx = this.context();
        if (settings.automatic) p.cache ??= this.adapter.prepare?.(ctx);
        const stage = entries.map(e => this.capStages.get(e)).find(Boolean);
        if (stage) {
            p.capStageSeen = true;
            this.lastCapSkipped = stage.skipped;
        }
        for (const e of entries) {
            const capEligible = settings.capEnabled && !this.capWarning && this.capStages.has(e) && !e.constant && !e.vectorized && managed(settings,e.world,e.uid,false);
            if (capEligible) p.capChosen.set(entryKey(e.world,e.uid), [String(e.world),String(e.uid)]);
            if (!settings.automatic || e.disable || !managed(settings, e.world, e.uid, Boolean(e.constant))) continue;
            const key = entryKey(e.world, e.uid);
            if (p.activated.has(key)) continue;
            p.activated.set(key, { world: e.world, uid: e.uid, position: e.position, rendered: this.adapter.render(e, ctx, p.cache ?? undefined) });
        }
    }
    payload(prompt, dryRun) {
        if (dryRun || prompt == null) return;
        const p = this.bind();
        if (!p) return;
        p.locked = true;
        p.phase = 'sent';
        if (this.settings.capEnabled && !p.capStageSeen) this.lastCapSkipped = null;
        if (!p.anchor) return;
        if (!this.settings.automatic) { this.evidenceWarning = ''; return; }
        const ctx = this.context();
        const text = promptText(prompt);
        let unconfirmed = 0;
        for (const [key, e] of p.activated) {
            if (p.injected.has(key)) continue;
            const needle = e.rendered?.trim();
            const ok = needle && text.includes(needle) && (this.adapter.included ? this.adapter.included(e, ctx, p.cache ?? undefined) : true);
            if (ok) p.injected.set(key, [String(e.world), String(e.uid)]); else unconfirmed++;
        }
        this.evidenceWarning = unconfirmed ? '部分已激活条目未能确认实际注入，暂未启动这些条目的自动冷却。请核对插入位置、正则与实际请求。' : '';
    }
    stopped() {
        const p = this.pending;
        if (p && p.phase !== 'done') p.stopped = true;
        this.touch();
    }
    ended() {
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
        const inj = p.tainted || !settings.automatic ? [] : [...p.injected.values()];
        // Reservations are independent of automatic cooldown, and only successful replies commit them.
        const cap = p.capChosen.size ? { cap: [...p.capChosen.values()] } : {};
        const prev = readDelta(reply);
        const from = reply === p.target ? p.swipeFrom : 0;
        writeDelta(reply, { ...cap, anchor: s.id, round: p.round, inj, delay: integer(settings.delay), cooldown: integer(settings.cooldown, 1) });
        // Multi-choice requests (n > 1) create several swipes at once; they share this outcome.
        if (Number.isFinite(from)) writeDeltaToSwipes(reply, readDelta(reply), from);
        p.committed = { reply, prev, from };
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
            const { reply, prev, from } = p.committed;
            if (prev) writeWsm(reply, { d: prev }); else removeDelta(reply, Number.isFinite(from) ? from : reply.swipe_id ?? 0);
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
}

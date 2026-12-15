const MODES = ['body', 'total', 'split', 'all'];
const ROW = '.mes[mesid]';
const NATIVE = '.tokenCounterDisplay';
const EDITORS = 'textarea.edit_textarea, textarea.reasoning_edit_textarea';
const LIVE_MS = 800;
const EDIT_MS = 300;
const MAX_JOBS = 4;
const WORK_MS = 250;

export function readTexts(message, draftBody, draftReasoning) {
    return {
        body: typeof draftBody === 'string' ? draftBody : (typeof message?.mes === 'string' ? message.mes : ''),
        reason: typeof draftReasoning === 'string' ? draftReasoning : (typeof message?.extra?.reasoning === 'string' ? message.extra.reasoning : ''),
    };
}

export function sameSnapshot(a, b) {
    return Boolean(a && b && a.scope === b.scope && a.id === b.id && a.message === b.message &&
        a.swipe === b.swipe && a.tokenizer === b.tokenizer && a.body === b.body && a.reason === b.reason &&
        a.draft === b.draft);
}

export function formatCount(mode, body, reason, hasReason, pending = false) {
    const value = n => Number.isFinite(n) ? String(n) + 't' : '…';
    const sum = Number.isFinite(body) && Number.isFinite(reason) ? body + reason : null;
    const mark = pending ? '≈' : '';
    if (!hasReason || mode === 'body') return mark + value(body);
    if (mode === 'total') return mark + value(sum);
    const lines = ['正 ' + mark + value(body), '思 ' + mark + value(reason)];
    if (mode === 'all') lines.push('总 ' + mark + value(sum));
    return lines.join('\n');
}

export function tokenizerIdentity(c) {
    return JSON.stringify([
        c.mainApi, c.powerUserSettings?.tokenizer, c.powerUserSettings?.token_padding,
        c.getTokenizerModel?.(), c.chatCompletionSettings?.chat_completion_source,
        c.textCompletionSettings?.type, c.onlineStatus,
    ]);
}

function scopeIdentity(c) {
    return JSON.stringify([c.characterId, c.groupId, c.getCurrentChatId?.() ?? c.chatId]);
}

export async function countText(text, count) {
    if (!text.length) return 0;
    const value = await count(text, 0);
    if (!Number.isFinite(value) || value < 0) throw new Error('分词器返回无效计数');
    return value;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

export function mount(modCtx) {
    const initial = modCtx.getHostContext();
    if (!initial || typeof initial.getTokenCountAsync !== 'function') throw new Error('宿主缺少异步 Token 计数接口。');
    const settings = modCtx.getModuleSettings();
    if (!MODES.includes(settings.mode)) settings.mode = 'body';
    const panel = element('div', undefined, 'wbw-module-panel');
    panel.dataset.modulePanel = modCtx.id;
    panel.innerHTML = '<div class="wbw-card"><strong>消息统计增强</strong>' +
        '<div class="wbw-ms-modes" role="group" aria-label="统计显示方式">' +
        '<button type="button" class="wbw-ms-mode-btn" data-ms-pick="body">仅正文</button>' +
        '<button type="button" class="wbw-ms-mode-btn" data-ms-pick="total">合计</button>' +
        '<button type="button" class="wbw-ms-mode-btn" data-ms-pick="split">正文与思维链</button>' +
        '<button type="button" class="wbw-ms-mode-btn" data-ms-pick="all">完整统计</button>' +
        '</div>' +
        '<select class="text_pole" data-ms-mode aria-label="显示方式" hidden><option value="body">仅正文</option><option value="total">合计</option><option value="split">正文与思维链</option><option value="all">完整统计</option></select>' +
        '<div class="wbw-actions"><button class="menu_button wbw-ms-action" type="button" data-ms-all>重算当前聊天</button><button class="menu_button wbw-ms-action" type="button" data-ms-cancel hidden>取消重算</button></div>' +
        '<div class="wbw-status" role="status" data-ms-status></div>' +
        '<small class="wbw-muted-text">直接增强楼层 Token 区域（点击楼层数字可单楼重算）。合计为独立计数之和；不是 API 账单。使用酒馆当前分词器，远程分词器可能产生额外请求。</small></div>';
    const modeSelect = panel.querySelector('[data-ms-mode]');
    const modeButtons = [...panel.querySelectorAll('[data-ms-pick]')];
    const syncModeButtons = () => {
        for (const btn of modeButtons) {
            const on = btn.dataset.msPick === settings.mode;
            btn.dataset.active = String(on);
            btn.setAttribute('aria-pressed', String(on));
        }
    };
    const batchButton = panel.querySelector('[data-ms-all]');
    const cancelButton = panel.querySelector('[data-ms-cancel]');
    const status = panel.querySelector('[data-ms-status]');
    modeSelect.value = settings.mode;
    syncModeButtons();
    for (const btn of modeButtons) {
        btn.addEventListener('click', () => {
            modeSelect.value = btn.dataset.msPick;
            modeSelect.dispatchEvent(new Event('change'));
        });
    }
    modCtx.mountPanel(panel);
    modCtx.loadStyle(new URL('./style.css', import.meta.url).href);

    let cache = new WeakMap();
    let root = null;
    let mutation = null;
    let intersection = null;
    const rows = new Set();
    const visible = new Set();
    const mounted = new Map();
    const editedAt = new WeakMap();
    const forceRows = new Set();
    let scope = null;
    let tokenizer = null;
    let generation = 0;
    let busy = false;
    let scheduled = null;
    let batch = null;
    let stopped = false;
    let errorUntil = 0;
    let lastError = false;

    const active = () => !stopped && modCtx.isCurrent();
    const host = () => modCtx.getHostContext();
    const setStatus = (text) => { status.textContent = text; };
    function restore(row) {
        const item = mounted.get(row);
        if (!item) return;
        item.native.classList.remove('wbw-ms-native-hidden');
        item.counter.remove();
        mounted.delete(row);
    }
    function restoreAll() {
        for (const row of mounted.keys()) restore(row);
    }
    function cancelBatch(message = '') {
        batch = null;
        batchButton.disabled = false;
        cancelButton.hidden = true;
        if (message) setStatus(message);
    }
    function invalidate(message = '') {
        generation++;
        cache = new WeakMap();
        forceRows.clear();
        restoreAll();
        cancelBatch(message);
        errorUntil = 0;
        lastError = false;
    }
    function detachRoot() {
        mutation?.disconnect();
        intersection?.disconnect();
        mutation = intersection = null;
        rows.clear();
        visible.clear();
        restoreAll();
        root = null;
    }
    function syncRows() {
        if (!root) return;
        const next = new Set(root.querySelectorAll(':scope > ' + ROW));
        for (const row of rows) {
            if (!next.has(row)) {
                intersection?.unobserve(row);
                visible.delete(row);
                forceRows.delete(row);
                restore(row);
                rows.delete(row);
            }
        }
        for (const row of next) {
            if (rows.has(row)) continue;
            rows.add(row);
            intersection?.observe(row);
        }
    }
    function attachRoot() {
        const next = document.getElementById('chat');
        if (next === root) return;
        detachRoot();
        root = next;
        if (!root) return;
        if (typeof IntersectionObserver === 'function') {
            intersection = new IntersectionObserver(entries => {
                if (!active()) return;
                for (const entry of entries) {
                    if (!rows.has(entry.target)) continue;
                    if (entry.isIntersecting) visible.add(entry.target);
                    else { visible.delete(entry.target); restore(entry.target); }
                }
                schedule();
            }, { root, rootMargin: '160px 0px' });
        }
        mutation = new MutationObserver(() => { if (active()) { syncRows(); schedule(); } });
        mutation.observe(root, { childList: true });
        syncRows();
    }
    function liveRows() {
        if (intersection) return [...visible].filter(row => row.parentElement === root);
        const bounds = root?.getBoundingClientRect();
        if (!bounds) return [];
        return [...rows].filter(row => {
            const b = row.getBoundingClientRect();
            return b.bottom >= bounds.top - 160 && b.top <= bounds.bottom + 160;
        });
    }
    function snapshot(c, id, row = null) {
        const message = c.chat?.[id];
        if (!message || typeof message !== 'object') return null;
        const bodyEditor = row?.querySelector('textarea.edit_textarea');
        const reasonEditor = row?.querySelector('textarea.reasoning_edit_textarea');
        return {
            scope: scopeIdentity(c), id, message, swipe: message.swipe_id,
            tokenizer: tokenizerIdentity(c),
            draft: Boolean(bodyEditor || reasonEditor),
            ...readTexts(message, bodyEditor?.value, reasonEditor?.value),
        };
    }
    function rowId(row) {
        const raw = row?.getAttribute('mesid');
        return raw !== null && raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : -1;
    }
    function current(job, allowAppend = false) {
        if (!active() || job.generation !== generation) return null;
        if (job.row && (job.row.parentElement !== root || rowId(job.row) !== job.snap.id)) return null;
        const c = host();
        const now = snapshot(c, job.snap.id, job.row);
        if (sameSnapshot(job.snap, now)) return { now, pending: false };
        const a = job.snap;
        if (allowAppend && now && !a.draft && !now.draft && a.scope === now.scope &&
            a.id === now.id && a.message === now.message && a.swipe === now.swipe &&
            a.tokenizer === now.tokenizer && c.streamingProcessor &&
            now.body.startsWith(a.body) && now.reason.startsWith(a.reason)) return { now, pending: true };
        return null;
    }
    function record(snap) {
        let rec = cache.get(snap.message);
        if (!rec || rec.tokenizer !== snap.tokenizer || rec.swipe !== snap.swipe) {
            rec = { tokenizer: snap.tokenizer, swipe: snap.swipe };
            cache.set(snap.message, rec);
        }
        return rec;
    }
    function values(snap) {
        const rec = record(snap);
        return {
            body: !snap.body ? 0 : rec.body?.text === snap.body ? rec.body.value : null,
            reason: !snap.reason ? 0 : rec.reason?.text === snap.reason ? rec.reason.value : null,
        };
    }
    function ready(snap, all = false) {
        const counts = values(snap);
        return counts.body !== null && ((settings.mode === 'body' && !all) || counts.reason !== null);
    }
    function paint(row, snap, counts, pending = false) {
        if (!row || !active() || row.parentElement !== root) return;
        const native = row.querySelector(NATIVE);
        if (!native) { restore(row); return; }
        let item = mounted.get(row);
        if (item && item.native !== native) { restore(row); item = null; }
        if (!item) {
            const counter = element('span', '', 'wbw-ms-count');
            counter.tabIndex = 0;
            counter.setAttribute('role', 'button');
            counter.setAttribute('aria-label', '消息 Token 统计，点击重新计数');
            counter.title = '点击重算该楼层；≈ 表示流式暂计';
            const recalc = () => {
                if (!active() || !row.isConnected) return;
                const c = host();
                const msg = c.chat?.[rowId(row)];
                if (msg) cache.delete(msg);
                forceRows.add(row);
                schedule();
            };
            counter.addEventListener('click', recalc);
            counter.addEventListener('keydown', e => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); recalc(); }
            });
            native.after(counter);
            item = { native, counter };
            mounted.set(row, item);
        }
        native.classList.add('wbw-ms-native-hidden');
        const text = formatCount(settings.mode, counts.body, counts.reason, Boolean(snap.reason), pending);
        if (item.counter.textContent !== text) item.counter.textContent = text;
        item.counter.setAttribute('aria-label', '消息 Token：' + text.replaceAll('\n', '，') + '，点击重新计数');
    }
    async function calculate(job) {
        const s = job.snap;
        const previous = values(s);
        const result = { ...previous };
        const count = host().getTokenCountAsync;
        if (result.body === null) result.body = await countText(s.body, count);
        if (!current(job, true)) return false;
        if (result.reason === null && (job.all || settings.mode !== 'body')) {
            result.reason = await countText(s.reason, count);
        }
        const valid = current(job, true);
        if (!valid) return false;
        const rec = record(s);
        rec.body = { text: s.body, value: result.body };
        if (result.reason !== null) rec.reason = { text: s.reason, value: result.reason };
        if (job.row && liveRows().includes(job.row)) paint(job.row, valid.now, result, valid.pending);
        return !valid.pending;
    }
    function schedule(delay = 0) {
        if (!active() || scheduled !== null) return;
        scheduled = modCtx.setTimeout(() => {
            scheduled = null;
            void tick();
        }, delay);
    }
    async function tick() {
        if (!active() || busy) return;
        busy = true;
        const started = performance.now();
        try {
            const c = host();
            const nextScope = scopeIdentity(c);
            const nextTokenizer = tokenizerIdentity(c);
            if (scope !== nextScope || tokenizer !== nextTokenizer) {
                invalidate('聊天或分词器已切换，正在按需更新。');
                scope = nextScope;
                tokenizer = nextTokenizer;
            }
            attachRoot();
            const candidates = liveRows().sort((a, b) => {
                const ae = Boolean(a.querySelector(EDITORS));
                const be = Boolean(b.querySelector(EDITORS));
                return Number(be) - Number(ae) || rowId(b) - rowId(a);
            });
            const jobs = [];
            for (const row of candidates) {
                const snap = snapshot(c, rowId(row), row);
                if (!snap) { restore(row); continue; }
                const counts = values(snap);
                if (!ready(snap) && !snap.draft && c.streamingProcessor) {
                    const rec = record(snap);
                    const prefix = (entry, text) => entry && text.startsWith(entry.text) ? entry.value : null;
                    const approx = { body: counts.body ?? prefix(rec.body, snap.body), reason: counts.reason ?? prefix(rec.reason, snap.reason) };
                    paint(row, snap, approx, true);
                } else paint(row, snap, counts);
                const forced = forceRows.delete(row);
                if (forced || (!ready(snap) && Date.now() - (editedAt.get(row) ?? 0) >= EDIT_MS)) {
                    jobs.push({ snap, row, generation, all: false });
                }
            }
            if (Date.now() < errorUntil) return;
            let completed = 0;
            for (const job of jobs) {
                if (!active() || generation !== job.generation || completed >= MAX_JOBS || performance.now() - started >= WORK_MS) break;
                if (current(job, true)) {
                    await calculate(job);
                    completed++;
                }
            }
            // Explicit full-chat scan, bounded by the same serial/time budget as the visible jobs.
            while (batch && active() && completed < MAX_JOBS && performance.now() - started < WORK_MS) {
                const task = batch;
                if (task.generation !== generation || task.scope !== scopeIdentity(host())) { cancelBatch('聊天已切换，重算已取消。'); break; }
                if (task.next >= task.total) { cancelBatch('当前聊天重算完成：' + task.total + ' 条。'); break; }
                const id = task.next;
                const latest = host();
                const snap = snapshot(latest, id);
                if (snap && !ready(snap, true)) {
                    const ok = await calculate({ snap, row: null, generation, all: true });
                    if (batch !== task || !active()) break;
                    completed++;
                    if (!ok) break;
                } else completed++;
                if (batch !== task || !active()) break;
                task.next++;
                setStatus('正在重算：' + task.next + ' / ' + task.total);
            }
            if (lastError) { lastError = false; if (!batch) setStatus('分词器已恢复。'); }
        } catch {
            if (!active()) return;
            errorUntil = Date.now() + 10000;
            lastError = true;
            setStatus('分词失败，10 秒后重试；未将失败记为 0。');
        } finally { busy = false; }
    }
    const input = event => {
        const target = event.target;
        if (!(target instanceof Element) || !target.matches(EDITORS)) return;
        const row = target.closest(ROW);
        if (!row || row.parentElement !== root) return;
        editedAt.set(row, Date.now());
        const snap = snapshot(host(), rowId(row), row);
        if (snap) paint(row, snap, values(snap));
        schedule(EDIT_MS);
    };
    document.addEventListener('input', input, true);
    const events = initial.eventTypes ?? initial.event_types ?? {};
    if (events.CHAT_CHANGED) modCtx.onEvent(events.CHAT_CHANGED, () => {
        invalidate('聊天已切换，正在按需更新。');
        scope = null;
        schedule();
    });
    for (const key of ['MESSAGE_RECEIVED','MESSAGE_UPDATED','MESSAGE_EDITED','MESSAGE_SWIPED','MESSAGE_DELETED','MESSAGE_REASONING_EDITED','MESSAGE_REASONING_DELETED','GENERATION_ENDED','GENERATION_STOPPED']) {
        if (events[key]) modCtx.onEvent(events[key], () => schedule(), { last: true });
    }
    modeSelect.addEventListener('change', () => {
        if (!MODES.includes(modeSelect.value)) return;
        settings.mode = modeSelect.value;
        syncModeButtons();
        modCtx.saveSettings();
        schedule();
    });
    batchButton.addEventListener('click', () => {
        const c = host();
        invalidate();
        scope = scopeIdentity(c);
        tokenizer = tokenizerIdentity(c);
        batch = { scope, generation, next: 0, total: c.chat?.length ?? 0 };
        batchButton.disabled = true;
        cancelButton.hidden = false;
        setStatus('正在重算：0 / ' + batch.total);
        schedule();
    });
    cancelButton.addEventListener('click', () => { generation++; cancelBatch('已取消全量重算。'); });
    modCtx.setInterval(() => { void tick(); }, LIVE_MS);
    schedule();
    function unmount() {
        if (stopped) return;
        stopped = true;
        generation++;
        document.removeEventListener('input', input, true);
        detachRoot();
        cancelBatch();
        forceRows.clear();
        cache = new WeakMap();
        panel.remove();
    }
    modCtx.signal.addEventListener('abort', unmount, { once: true });
    return { element: panel, unmount, onPopupOpen: () => schedule() };
}

import { makeWorkbench } from '../../core.js';

const STORAGE_KEY = 'worldbook_workbench_v1';
const LEGACY_SETTINGS_KEY = 'worldbook_workbench';
const WORK_RECORD = 'worldbook_workbench_mode';
const TOOL_NAMES = ['worldbook_workbench_search', 'worldbook_workbench_read', 'worldbook_workbench_write'];

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

export async function mount(modCtx) {
    const ctx = () => modCtx.getHostContext();
    const storage = modCtx.hostApis?.storage ?? globalThis.localStorage;
    const apis = modCtx.hostApis;
    const hasDom = typeof document !== 'undefined';

    let panel = null;
    let entryLoad;
    let pendingMessage;
    let running;

    const settings = () => {
        const all = ctx().extensionSettings;
        all[LEGACY_SETTINGS_KEY] ??= { enabled: false, book: '', mode: 'direct' };
        return all[LEGACY_SETTINGS_KEY];
    };

    function loadState() {
        const raw = storage.getItem(STORAGE_KEY);
        if (!raw) return { drafts: [], history: [] };
        const data = JSON.parse(raw);
        if (!Array.isArray(data.drafts) || !Array.isArray(data.history)) {
            throw new Error('本地记录格式无效，请先备份浏览器数据。');
        }
        return data;
    }

    function saveState(data) {
        storage.setItem(STORAGE_KEY, JSON.stringify(data));
    }

    function notice(message, error = false) {
        if (panel && modCtx.isCurrent()) {
            const statusNode = panel.querySelector('[data-status]');
            if (statusNode) statusNode.textContent = message;
        }
        if (error) console.error('[世界书协作工作台]', message);
    }

    function button(label, action) {
        const node = el('button', label, 'menu_button');
        node.type = 'button';
        node.addEventListener('click', async () => {
            node.disabled = true;
            try { await action(); } catch (error) { notice(error.message, true); }
            finally { node.disabled = false; }
        });
        return node;
    }

    function workState(context = ctx()) {
        const state = context.chatMetadata?.[WORK_RECORD];
        return state && typeof state === 'object' && !Array.isArray(state) ? state : undefined;
    }

    function supportsWorkMode(context) {
        return Boolean(context.chatId && !context.groupId && context.chatMetadata && typeof context.saveReply === 'function'
            && typeof context.saveChat === 'function');
    }

    function selectedTarget(book, context = ctx()) {
        const target = workState(context)?.target;
        return target?.book === book && Number.isSafeInteger(target.uid) ? target : undefined;
    }

    function renderWorkMode() {
        if (!panel || !modCtx.isCurrent()) return;
        const context = ctx();
        const toggle = panel.querySelector('[data-work-mode]');
        toggle.disabled = !supportsWorkMode(context);
        toggle.checked = Boolean(workState(context)?.enabled);
        const output = panel.querySelector('[data-work-log]');
        const latest = workState(context)?.latest;
        output.textContent = Array.isArray(latest?.steps) ? [latest.status, ...latest.steps].join('\n') : '暂无任务记录';
    }

    function stopWork() {
        running?.abort();
    }

    function rememberSentMessage(index) {
        if (!modCtx.isCurrent()) return;
        const context = ctx();
        const message = context.chat[index];
        pendingMessage = workState(context)?.enabled && message?.is_user ? message : undefined;
    }

    function changeChat() {
        pendingMessage = undefined;
        stopWork();
        renderWorkMode();
        entryLoad = undefined;
        if (panel?.closest('dialog[open]') && !panel.hidden) void populateEntries();
    }

    const app = makeWorkbench({
        read: name => modCtx.worldbook.read(name),
        save: (name, book) => modCtx.worldbook.save(name, book),
        createEntry: (name, book) => modCtx.worldbook.createEntry(name, book),
        loadState,
        saveState,
        selectedBook: () => settings().book,
        mode: () => settings().mode,
        changed: () => renderRecords(),
        isActive: () => modCtx.isCurrent(),
    });

    async function requestWorkReply(messages, signal, api, model, toolNames) {
        const { generate_data } = await apis.createGenerationParameters(api, model, 'normal', structuredClone(messages));
        generate_data.tools = generate_data.tools?.filter(tool => toolNames.includes(tool.function?.name));
        if (generate_data.tools?.length !== toolNames.length) throw new Error('当前请求没有启用完整的工作台工具。');
        return await apis.fetchChatCompletions(generate_data, signal);
    }

    async function interceptGeneration(_chat, _contextSize, abort, type) {
        if (!modCtx.isCurrent()) return;
        const context = ctx();
        const state = workState(context);
        const message = context.chat.findLast(item => item.is_user);
        if (!state?.enabled || !supportsWorkMode(context) || type !== 'normal' || !message || message !== pendingMessage) return;
        pendingMessage = undefined;
        abort(true);
        if (running) {
            notice('上一次世界书任务正在收尾，请稍后再发送。', true);
            return;
        }

        const controller = new AbortController();
        const onModuleAbort = () => controller.abort();
        modCtx.signal.addEventListener('abort', onModuleAbort, { once: true });
        running = controller;
        const { signal } = controller;
        const { chatId, characterId } = context;
        const { enabled, book, mode } = settings();
        const target = selectedTarget(book, context);
        const toolNames = target ? TOOL_NAMES.slice(1) : TOOL_NAMES;
        const belongsToChat = () => {
            const current = ctx();
            return modCtx.isCurrent() && current.chatId === chatId && current.characterId === characterId && !current.groupId
                && current.chat.findLast(item => item.is_user) === message;
        };
        const assertScope = () => {
            signal.throwIfAborted();
            if (!belongsToChat() || !workState()?.enabled || !settings().enabled || settings().book !== book || settings().mode !== mode
                || selectedTarget(book)?.uid !== target?.uid) {
                throw new Error('聊天、世界书或工作方式已切换，已结束本次任务。');
            }
        };
        const latest = state.latest = { status: '世界书任务进行中', steps: [] };
        renderWorkMode();
        let answer;
        let finishedNormally = false;
        try {
            if (!enabled || !book) throw new Error('请先启用聊天工具并选择一本世界书。');
            if (!message.mes?.trim()) throw new Error('请输入文字指令。');
            const api = apis.getOpenAIApi();
            const model = apis.getChatCompletionModel(api);
            if (!apis.isChatCompletionSourceSupported(api.chat_completion_source) || !apis.isToolCallingSupported(api, model)) {
                throw new Error('当前工作模式需要启用函数调用的 OpenAI 或自定义聊天补全连接。');
            }
            const maxToolRounds = Math.min(50, Math.max(1, Math.floor(Number(api.tool_call_recurse_limit) || 5)));
            const entry = target ? await app.get(target.uid) : undefined;
            assertScope();
            if (entry) {
                if ((entry.title || `条目 ${target.uid}`) !== target.title) throw new Error('选中的条目标题已变更，请重新选择。');
                entry.uid = target.uid;
                latest.steps.push('读取已选条目 · 完成');
                renderWorkMode();
            }
            answer = await modCtx.runWorkTurn({
                instruction: message.mes,
                entry,
                maxToolRounds,
                signal,
                request: async (messages, requestSignal) => {
                    assertScope();
                    return requestWorkReply(messages, requestSignal, api, model, toolNames);
                },
                invoke: async (name, args) => {
                    assertScope();
                    const index = TOOL_NAMES.indexOf(name);
                    if (!toolNames.includes(name)) return JSON.stringify({ error: '该工具不在本次工作台的授权范围。' });
                    if (target) {
                        let parameters;
                        try { parameters = typeof args === 'string' ? JSON.parse(args) : args; }
                        catch { return JSON.stringify({ error: '工具参数无法解析。' }); }
                        if (parameters?.uid !== target.uid) return JSON.stringify({ error: '本次只能读取或修改已选条目。' });
                    }
                    const output = await apis.invokeFunctionTool(name, args);
                    assertScope();
                    const labels = ['搜索世界书', '读取世界书条目', '提交世界书修改'];
                    const result = output instanceof Error ? { error: output.message } : JSON.parse(output);
                    latest.steps.push(`${labels[index]} · ${result.error ? `失败：${result.error}` : result.status ?? '完成'}`);
                    renderWorkMode();
                    return JSON.stringify(result);
                },
            });
            assertScope();
            latest.status = '世界书任务已结束';
            finishedNormally = true;
        } catch (error) {
            if (modCtx.isCurrent()) {
                latest.status = signal.aborted ? '世界书任务已停止' : `世界书任务中断：${error.message}`;
                answer = latest.steps.length ? [latest.status, ...latest.steps].join('\n\n') : latest.status;
                finishedNormally = true;
            }
        } finally {
            modCtx.signal.removeEventListener('abort', onModuleAbort);
        }

        try {
            if (finishedNormally && modCtx.isCurrent() && belongsToChat()) {
                await ctx().saveReply({ type: 'normal', getMessage: answer });
                if (modCtx.isCurrent() && belongsToChat()) {
                    await ctx().saveChat();
                }
            }
        } catch (error) {
            notice('保存聊天结果时发生错误，请在工作台核对本次操作。', true);
            console.error('[世界书协作工作台]', error);
        } finally {
            if (running === controller) running = undefined;
            renderWorkMode();
        }
    }

    function renderRecords() {
        if (!panel || !modCtx.isCurrent()) return;
        const draftsNode = panel.querySelector('[data-drafts]');
        const historyNode = panel.querySelector('[data-history]');
        draftsNode.replaceChildren();
        historyNode.replaceChildren();
        let data;
        try { data = loadState(); } catch (e) { notice(e.message, true); return; }
        const book = settings().book;
        const drafts = data.drafts.filter(d => d.book === book);
        const history = data.history.filter(h => h.book === book);
        draftsNode.closest('details').hidden = !drafts.length && settings().mode === 'direct';
        if (!drafts.length) draftsNode.append(el('small', '暂无待确认修改'));
        for (const draft of drafts) {
            const details = el('details', undefined, 'wbw-record');
            const summary = el('summary');
            const badge = el('span', '✎ 待确认', 'wbw-badge');
            badge.dataset.tone = 'warn';
            summary.append(badge, el('span', `${draft.uid === null ? '新建' : '修改'}：${draft.title}`));
            details.append(summary);
            details.append(el('p', `理由：${draft.reason || '未提供'}`));
            if (draft.before) {
                details.append(el('strong', '修改前'));
                details.append(el('pre', draft.before.content || '', 'wbw-content'));
            } else details.append(el('p', `关键词：${draft.keys.join('、')}`));
            details.append(el('strong', '修改后'));
            details.append(el('pre', draft.content, 'wbw-content'));
            const actions = el('div', undefined, 'wbw-actions');
            actions.append(button('确认并应用', async () => { const result = await app.apply(draft.id); modCtx.track?.('apply_draft'); notice(`${result.status}：${result.title}`); }));
            actions.append(button('丢弃', () => { app.discard(draft.id); modCtx.track?.('discard_draft'); notice('已丢弃待确认修改。'); }));
            details.append(actions);
            draftsNode.append(details);
        }
        if (!history.length) historyNode.append(el('small', '暂无修改记录', 'wbw-muted-text'));
        for (const item of history.slice(0, 30)) {
            const details = el('details', undefined, 'wbw-record');
            const summary = el('summary');
            const badge = el('span', undefined, 'wbw-badge');
            if (item.status === '已应用') {
                badge.dataset.tone = 'ok';
                badge.textContent = '✓ 已应用';
            } else if (item.status === '已撤销') {
                badge.dataset.tone = 'muted';
                badge.textContent = '○ 已撤销';
            } else {
                badge.dataset.tone = 'warn';
                badge.textContent = `⚠ ${item.status}`;
            }
            summary.append(badge, el('span', `${item.title} · ${new Date(item.created).toLocaleString()}`));
            details.append(summary);
            if (item.status === '已应用') {
                const actions = el('div', undefined, 'wbw-actions');
                actions.append(button('撤销', async () => { await app.undo(item.id); modCtx.track?.('undo_history'); notice('已撤销。'); }));
                details.append(actions);
                if (item === history[0]) details.open = true;
            }
            details.append(el('p', `理由：${item.reason || '未提供'}`));
            details.append(el('strong', '修改前'));
            details.append(el('pre', item.before?.content ?? '（新建条目）', 'wbw-content'));
            details.append(el('strong', '修改后'));
            details.append(el('pre', item.after.content || '', 'wbw-content'));
            historyNode.append(details);
        }
    }

    let previousBooks;
    function populateBooks() {
        if (!panel || !modCtx.isCurrent()) return;
        const select = panel.querySelector('[data-book]');
        const names = modCtx.worldbook.getNames();
        const selected = settings().book || '';
        if (previousBooks?.selected === selected && previousBooks.names.length === names.length
            && names.every((name, i) => name === previousBooks.names[i])) {
            select.value = selected;
            return;
        }
        const fragment = document.createDocumentFragment();
        fragment.append(new Option('请选择世界书', ''));
        for (const name of names) fragment.append(new Option(name, name));
        if (selected && !names.includes(selected)) fragment.append(new Option(`${selected}（未找到）`, selected));
        select.replaceChildren(fragment);
        select.value = selected;
        previousBooks = { names: [...names], selected };
    }

    async function populateEntries() {
        if (!panel || !modCtx.isCurrent()) return;
        const select = panel.querySelector('[data-entry]');
        const status = panel.querySelector('[data-entry-status]');
        const { book } = settings();
        const context = ctx();
        const request = entryLoad = Symbol();
        const target = selectedTarget(book, context);
        select.replaceChildren(new Option('由模型搜索条目', ''));
        select.disabled = true;
        status.textContent = '';
        if (!book) return;
        if (!supportsWorkMode(context)) {
            status.textContent = '打开已保存的单人聊天后可点选具体条目。';
            return;
        }

        status.textContent = '正在读取条目…';
        try {
            const { entries } = await modCtx.worldbook.read(book);
            if (entryLoad !== request || !panel || !modCtx.isCurrent()) return;
            const choices = Object.values(entries ?? {}).flatMap(entry => {
                if (entry?.uid === undefined || entry.uid === null || entry.uid === '') return [];
                const uid = Number(entry.uid);
                return Number.isSafeInteger(uid) ? [{ uid, title: entry.comment || `条目 ${uid}`, keys: entry.key }] : [];
            });
            const titleCounts = new Map();
            for (const { title } of choices) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
            const fragment = document.createDocumentFragment();
            for (const { uid, title, keys } of choices) {
                const keywords = Array.isArray(keys) && keys.length ? keys.join('、') + ' · ' : '';
                const detail = titleCounts.get(title) > 1 ? `（${keywords}编号 ${uid}）` : '';
                const option = new Option(title + detail, String(uid));
                option.dataset.title = title;
                fragment.append(option);
            }
            select.append(fragment);
            select.disabled = false;
            if (target && !choices.some(item => item.uid === target.uid && item.title === target.title)) {
                const stale = new Option(`${target.title}（请选择新目标）`, 'stale', false, true);
                stale.disabled = true;
                select.add(stale);
                select.value = 'stale';
                status.textContent = '当前选择已变化，请重新选择。';
                return;
            }
            select.value = target ? String(target.uid) : '';
            status.textContent = choices.length ? '' : '这本世界书没有可选条目。';
        } catch (error) {
            if (entryLoad === request && panel && modCtx.isCurrent()) status.textContent = error.message;
        }
    }

    function buildPanel() {
        if (!hasDom) return null;
        const container = el('div', undefined, 'wbw-module-panel');
        container.dataset.modulePanel = modCtx.id;
        container.innerHTML = `<div class="wbw-card">
                <label>世界书<select data-book class="text_pole"></select></label>
                <label>编辑目标<select data-entry class="text_pole"></select></label>
                <small data-entry-status class="wbw-muted-text" role="status"></small>
                <label class="checkbox_label"><input data-work-mode type="checkbox">当前聊天使用世界书工作模式</label>
                <label class="checkbox_label"><input data-enabled type="checkbox">启用聊天工具</label>
                <label>修改方式<select data-mode class="text_pole"><option value="direct">直接修改，可撤销</option><option value="review">先确认，再应用</option></select></label>
                <div data-status class="wbw-status" role="status"></div>
            </div>
            <div class="wbw-card">
                <details open><summary>修改记录与撤销</summary><small class="wbw-muted-text">记录保存在当前浏览器。</small><div data-history></div></details>
                <details><summary>最近一次世界书任务</summary><pre data-work-log class="wbw-content"></pre></details>
                <details open><summary>待确认修改</summary><div data-drafts></div></details>
            </div>`;
        panel = container;
        const s = settings();
        panel.querySelector('[data-enabled]').checked = !!s.enabled;
        panel.querySelector('[data-mode]').value = s.mode;
        populateBooks();
        panel.querySelector('[data-enabled]').addEventListener('change', e => {
            s.enabled = e.target.checked;
            stopWork();
            ctx().saveSettingsDebounced();
        });
        panel.querySelector('[data-book]').addEventListener('change', async e => {
            if (s.book === e.target.value) return;
            s.book = e.target.value;
            stopWork();
            const state = workState();
            const hadTarget = Boolean(state?.target);
            if (hadTarget) delete state.target;
            ctx().saveSettingsDebounced();
            renderRecords();
            void populateEntries();
            if (hadTarget) await ctx().saveChat();
        });
        panel.querySelector('[data-entry]').addEventListener('change', async e => {
            const c = ctx();
            if (!supportsWorkMode(c)) return;
            const state = c.chatMetadata[WORK_RECORD] = workState(c) ?? {};
            stopWork();
            if (e.target.value === '') {
                delete state.target;
            } else {
                const uid = Number(e.target.value);
                if (!Number.isSafeInteger(uid)) return;
                const option = e.target.selectedOptions[0];
                state.target = { book: s.book, uid, title: option.dataset.title };
            }
            await c.saveChat();
        });
        panel.querySelector('[data-book]').addEventListener('focus', populateBooks);
        panel.querySelector('[data-mode]').addEventListener('change', e => {
            s.mode = e.target.value;
            stopWork();
            ctx().saveSettingsDebounced();
            renderRecords();
        });
        panel.querySelector('[data-work-mode]').addEventListener('change', async e => {
            const c = ctx();
            if (!supportsWorkMode(c)) return;
            const state = c.chatMetadata[WORK_RECORD] = workState(c) ?? {};
            state.enabled = e.target.checked;
            modCtx.track?.(e.target.checked ? 'work_mode_on' : 'work_mode_off');
            stopWork();
            await c.saveChat();
            renderWorkMode();
        });
        renderRecords();
        renderWorkMode();
        return panel;
    }

    const shouldRegister = () => modCtx.isCurrent() && !!settings().enabled && !!settings().book;
    const tools = [
        { name: TOOL_NAMES[0], displayName: '搜索世界书', description: '搜索用户指定的一本世界书。最多返回 30 条，标题完全匹配优先，其次是关键词完全匹配。返回编号、标题、关键词和摘要，正文命中时展示首处上下文。空查询按原顺序列出。修改前先搜索并读取。', parameters: { type: 'object', properties: { query: { type: 'string', description: '搜索词；多个词以空格分开' } }, required: ['query'] }, action: ({ query }) => app.list(query) },
        { name: TOOL_NAMES[1], displayName: '读取世界书条目', description: '读取搜索结果中某个条目的完整正文。修改前必须读取。', parameters: { type: 'object', properties: { uid: { type: 'integer', description: '条目编号' } }, required: ['uid'] }, action: ({ uid }) => app.get(uid) },
        { name: TOOL_NAMES[2], displayName: '提交世界书修改', description: '用户要求修改或新建世界书内容时调用。修改前必须读取已有条目，并原样传入读取结果中的 revision 作为 base_revision。正文必须是完整替换后的正文。省略 uid 表示新建，此时必须提供 title 和 keys。是否立即写入由用户的插件设置决定。未经用户要求，不要主动修改。', parameters: { type: 'object', properties: { uid: { type: 'integer', description: '已有条目编号；新建时省略' }, base_revision: { type: 'string', description: '读取已有条目时返回的 revision，新建时省略' }, title: { type: 'string', description: '新建条目标题' }, keys: { type: 'array', items: { type: 'string' }, description: '新建条目的触发关键词' }, content: { type: 'string', description: '完整的新正文' }, reason: { type: 'string', description: '修改理由' } }, required: ['content', 'reason'] }, action: args => app.propose(args) },
    ];
    for (const tool of tools) modCtx.registerTool({ ...tool, shouldRegister });

    modCtx.registerInterceptor(interceptGeneration, { priority: 100 });
    const events = ctx().eventTypes;
    modCtx.onEvent(events.MESSAGE_SENT, rememberSentMessage);
    modCtx.onEvent(events.CHAT_CHANGED, changeChat);
    modCtx.onEvent(events.GENERATION_STOPPED, stopWork);

    buildPanel();

    return {
        element: panel,
        app,
        rememberSentMessage,
        interceptGeneration,
        onPopupOpen: () => {
            populateBooks();
            renderRecords();
            renderWorkMode();
            void populateEntries();
        },
        onPopupClose: () => {
            entryLoad = undefined;
        },
        unmount: () => {
            pendingMessage = undefined;
            entryLoad = undefined;
            stopWork();
            panel?.remove();
            panel = null;
        },
    };
}

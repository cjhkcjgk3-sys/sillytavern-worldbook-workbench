import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { createWorkbenchKernel } from './kernel.js';
import { createEventBindings } from './event-bindings.js';
import { clampPopupSize, attachPopupResize } from './popup-shell.js';
import { createWorldbookService } from './worldbook-service.js';
import { runWorkTurn } from '../work-turn.js';

globalThis.crypto ??= webcrypto;

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createMockHost({
    initialBook = { entries: { '0': { uid: 0, comment: '王城', key: ['王城'], content: '位于北方', extra: { keep: true } } } },
    readHook,
    saveHook,
} = {}) {
    let disk = structuredClone(initialBook);
    const localData = new Map();
    const listeners = new Map();
    const tools = new Map();
    const chat = [];
    const savedReplies = [];
    let chatSavedCount = 0;

    const extensionSettings = {
        worldbook_workbench: { enabled: true, book: '设定', mode: 'direct' },
    };
    const chatMetadata = {
        worldbook_workbench_mode: { enabled: true },
    };
    const eventTypes = {
        MESSAGE_SENT: 'MESSAGE_SENT',
        CHAT_CHANGED: 'CHAT_CHANGED',
        GENERATION_STOPPED: 'GENERATION_STOPPED',
        PING: 'PING',
    };

    const hostContext = {
        chatId: 'chat-1',
        characterId: 0,
        groupId: null,
        chat,
        chatMetadata,
        extensionSettings,
        eventTypes,
        getWorldInfoNames: () => ['设定'],
        saveSettingsDebounced: () => {},
        saveReply: async ({ getMessage }) => {
            savedReplies.push(getMessage);
            chat.push({ is_user: false, mes: getMessage });
        },
        saveChat: async () => {
            chatSavedCount += 1;
        },
    };

    const worldbook = createWorldbookService({
        read: async name => {
            if (readHook) await readHook(name);
            return structuredClone(disk);
        },
        save: async (name, book) => {
            if (saveHook) await saveHook(name, book, () => { disk = structuredClone(book); });
            else disk = structuredClone(book);
        },
        createEntry: (_name, book) => {
            const uid = Math.max(-1, ...Object.values(book.entries).map(e => Number(e.uid))) + 1;
            return (book.entries[String(uid)] = { uid, key: [], comment: '', content: '', disable: false });
        },
        getNames: () => ['设定'],
    });

    const storage = {
        getItem: key => (localData.has(key) ? localData.get(key) : null),
        setItem: (key, val) => { localData.set(key, String(val)); },
    };

    const emitEvent = async (event, ...args) => {
        const set = listeners.get(event);
        if (!set) return;
        for (const fn of [...set]) {
            await fn(...args);
        }
    };

    const host = {
        onEvent: (event, fn) => {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
        },
        offEvent: (event, fn) => {
            listeners.get(event)?.delete(fn);
        },
        registerFunctionTool: tool => tools.set(tool.name, tool),
        unregisterFunctionTool: name => tools.delete(name),
        worldbook,
        runWorkTurn,
        hostApis: {
            createWorldInfoEntry: worldbook.createEntry,
            getOpenAIApi: () => ({ chat_completion_source: 'openai', tool_call_recurse_limit: 5 }),
            getChatCompletionModel: () => 'mock-gpt',
            isChatCompletionSourceSupported: () => true,
            isToolCallingSupported: () => true,
            createGenerationParameters: async (_api, _model, _type, messages) => ({
                generate_data: {
                    messages,
                    tools: [...tools.values()].filter(t => t.shouldRegister()).map(t => ({ function: { name: t.name } })),
                },
            }),
            invokeFunctionTool: async (name, args) => {
                const tool = tools.get(name);
                if (!tool) return new Error(`未知工具: ${name}`);
                try {
                    const parsed = typeof args === 'string' ? JSON.parse(args) : args;
                    return JSON.stringify(await tool.action(parsed));
                } catch (err) {
                    return err;
                }
            },
            fetchChatCompletions: async () => ({ content: 'ok' }),
            storage,
        },
        getContext: () => hostContext,
    };

    return {
        host,
        hostContext,
        tools,
        listeners,
        storage,
        emitEvent,
        getDisk: () => structuredClone(disk),
        setDisk: fn => fn(disk),
        getSavedReplies: () => [...savedReplies],
        getChatSavedCount: () => chatSavedCount,
        getSettings: () => extensionSettings.worldbook_workbench,
    };
}

test('最小验证模块：关闭时不加载，开启后运行，关闭与反复启停无副作用或重复监听', async () => {
    const mock = createMockHost();
    let loadCalls = 0;
    let mountCalls = 0;
    let unmountCalls = 0;
    let eventHits = 0;
    let timerHits = 0;
    let interceptorHits = 0;
    const lateGate = deferred();
    let latePersisted = false;

    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: mock.getSettings,
        saveSettings: () => {},
    });

    kernel.registerModule({
        id: 'probe',
        title: '最小验证模块',
        defaultEnabled: false,
        load: async () => {
            loadCalls += 1;
            return {
                mount: modCtx => {
                    mountCalls += 1;
                    const s = modCtx.getModuleSettings();
                    s.count ??= 0;

                    modCtx.onEvent('PING', () => { eventHits += 1; });
                    modCtx.registerTool({
                        name: 'probe_tool',
                        action: async () => {
                            await lateGate.promise;
                            if (!modCtx.isCurrent()) return { aborted: true };
                            latePersisted = true;
                            s.count += 1;
                            modCtx.saveSettings();
                            return { ok: true };
                        },
                    });
                    modCtx.registerInterceptor(() => { interceptorHits += 1; }, { priority: 50 });
                    modCtx.setTimeout(() => { timerHits += 1; }, 20);

                    return {
                        unmount: () => { unmountCalls += 1; },
                    };
                },
            };
        },
    });

    await kernel.start();
    assert.equal(loadCalls, 0, '关闭的可选模块不得触发 load()');
    assert.equal(mock.tools.has('probe_tool'), false);
    await mock.emitEvent('PING');
    await kernel.dispatchInterceptor([], 0, () => {}, 'normal');
    assert.equal(eventHits, 0);
    assert.equal(interceptorHits, 0);

    // Enable -> run -> start async tool -> disable before async completes.
    await kernel.setModuleEnabled('probe', true);
    assert.equal(loadCalls, 1);
    assert.equal(mountCalls, 1);
    assert.equal(mock.tools.has('probe_tool'), true);
    await mock.emitEvent('PING');
    await kernel.dispatchInterceptor([], 0, () => {}, 'normal');
    assert.equal(eventHits, 1);
    assert.equal(interceptorHits, 1);

    // Save state before disable and launch in-flight async tool.
    mock.getSettings().moduleData.probe.savedNote = 'keep-me';
    const inFlight = mock.tools.get('probe_tool').action();

    await kernel.setModuleEnabled('probe', false);
    assert.equal(unmountCalls, 1);
    assert.equal(mock.tools.has('probe_tool'), false);

    // Release delayed task after disable: must not persist.
    lateGate.resolve();
    const lateResult = await inFlight;
    assert.deepEqual(lateResult, { aborted: true });
    assert.equal(latePersisted, false);
    assert.equal(mock.getSettings().moduleData.probe.savedNote, 'keep-me');

    // Wait past timer window: timer cleared on disable must never fire.
    await new Promise(r => setTimeout(r, 40));
    assert.equal(timerHits, 0);

    // Events and interceptors after disable must do nothing.
    await mock.emitEvent('PING');
    await kernel.dispatchInterceptor([], 0, () => {}, 'normal');
    assert.equal(eventHits, 1);
    assert.equal(interceptorHits, 1);

    // Repeated enable/disable cycles must not duplicate listeners.
    for (let i = 0; i < 3; i++) {
        await kernel.setModuleEnabled('probe', true);
        await mock.emitEvent('PING');
        await kernel.setModuleEnabled('probe', false);
    }
    assert.equal(eventHits, 4);
    assert.equal(mock.getSettings().moduleData.probe.savedNote, 'keep-me');
});

test('模块异常隔离：故障模块在加载/事件/拦截器报错时自动隔离，基座与健康模块照常工作', async () => {
    const mock = createMockHost();
    let healthyHits = 0;

    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: mock.getSettings,
        saveSettings: () => {},
    });

    kernel.registerModule({
        id: 'broken_load',
        title: '加载报错模块',
        defaultEnabled: true,
        load: async () => { throw new Error('模拟加载爆炸'); },
    });

    kernel.registerModule({
        id: 'broken_event',
        title: '运行期报错模块',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                modCtx.onEvent('PING', () => { throw new Error('事件处理器炸了'); });
            },
        }),
    });

    kernel.registerModule({
        id: 'healthy',
        title: '健康模块',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                modCtx.onEvent('PING', () => { healthyHits += 1; });
            },
        }),
    });

    await kernel.start();
    let states = Object.fromEntries(kernel.getModuleStates().map(s => [s.id, s]));
    assert.equal(states.broken_load.status, 'error');
    assert.match(states.broken_load.lastError, /模拟加载爆炸/);
    assert.equal(states.healthy.status, 'active');

    await mock.emitEvent('PING');
    assert.equal(healthyHits, 1);

    states = Object.fromEntries(kernel.getModuleStates().map(s => [s.id, s]));
    assert.equal(states.broken_event.status, 'error');
    assert.match(states.broken_event.lastError, /事件处理器炸了/);
    assert.equal(states.healthy.status, 'active');

    // Healthy module keeps working after sibling crashed.
    await mock.emitEvent('PING');
    assert.equal(healthyHits, 2);
});

test('补充验收-对照：不开关时，真实世界书写入流程正常保存、回读复核并写回聊天', async () => {
    const mock = createMockHost();
    let saveCalls = 0;
    mock.host.worldbook = createWorldbookService({
        read: async () => mock.getDisk(),
        save: async (_name, book) => {
            saveCalls += 1;
            mock.setDisk(d => { d.entries = structuredClone(book.entries); });
        },
        createEntry: mock.host.worldbook.createEntry,
        getNames: () => ['设定'],
    });

    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: mock.getSettings,
        saveSettings: () => {},
    });
    kernel.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        defaultEnabled: true,
        load: () => import('../modules/worldbook-editor/index.js'),
    });
    await kernel.start();

    const instance = kernel.getActiveInstances()[0].instance;
    const { revision } = await instance.app.get(0);

    let step = 0;
    mock.host.hostApis.fetchChatCompletions = async () => {
        step += 1;
        if (step === 1) {
            return {
                content: null,
                tool_calls: [{
                    id: 'c1',
                    type: 'function',
                    function: {
                        name: 'worldbook_workbench_write',
                        arguments: JSON.stringify({ uid: 0, base_revision: revision, content: '位于南方', reason: '正常修改' }),
                    },
                }],
            };
        }
        return { content: '已完成正常修改' };
    };

    mock.hostContext.chat.push({ is_user: true, mes: '把王城改为位于南方' });
    await mock.emitEvent('MESSAGE_SENT', 0);
    await kernel.dispatchInterceptor(mock.hostContext.chat, 0, () => {}, 'normal');

    assert.equal(saveCalls, 1);
    assert.equal(mock.getDisk().entries['0'].content, '位于南方');
    const persisted = JSON.parse(mock.storage.getItem('worldbook_workbench_v1'));
    assert.equal(persisted.history.length, 1);
    assert.equal(persisted.history[0].status, '已应用');
    assert.deepEqual(mock.getSavedReplies(), ['已完成正常修改']);
});

test('补充验收-竞态：暂停写入前读取 -> 关闭 -> 重开 -> 放行旧读取，旧任务不得落盘或阻塞新任务', async () => {
    let pauseNextRead = false;
    const pausedRead = deferred();
    let saveCalls = 0;

    const mock = createMockHost({
        readHook: async () => {
            if (pauseNextRead) {
                pauseNextRead = false;
                await pausedRead.promise;
            }
        },
        saveHook: async (_name, _book, commit) => {
            saveCalls += 1;
            commit();
        },
    });

    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: mock.getSettings,
        saveSettings: () => {},
    });
    kernel.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        defaultEnabled: true,
        load: () => import('../modules/worldbook-editor/index.js'),
    });
    await kernel.start();

    const firstInstance = kernel.getActiveInstances()[0].instance;
    const { revision } = await firstInstance.app.get(0);

    // Pause the pre-write read inside applyProposal / propose!
    mock.host.hostApis.fetchChatCompletions = async () => ({
        content: null,
        tool_calls: [{
            id: 'c-stale',
            type: 'function',
            function: {
                name: 'worldbook_workbench_write',
                arguments: JSON.stringify({ uid: 0, base_revision: revision, content: '旧任务不应写入', reason: '旧任务' }),
            },
        }],
    });

    mock.hostContext.chat.push({ is_user: true, mes: '旧任务指令' });
    await mock.emitEvent('MESSAGE_SENT', 0);

    pauseNextRead = true;
    const oldTurnPromise = kernel.dispatchInterceptor(mock.hostContext.chat, 0, () => {}, 'normal');

    // Wait a microtask tick so old task enters the paused readHook inside propose().
    await new Promise(r => setTimeout(r, 20));

    // Close the module, then re-enable it BEFORE releasing the old read!
    await kernel.setModuleEnabled('worldbook_editor', false);
    await kernel.setModuleEnabled('worldbook_editor', true);

    // Release the paused old read.
    pausedRead.resolve();
    await oldTurnPromise;

    assert.equal(saveCalls, 0, '旧任务不得调用 save 保存世界书');
    assert.equal(mock.getDisk().entries['0'].content, '位于北方', '世界书内容不得被旧任务改写');
    assert.equal(mock.storage.getItem('worldbook_workbench_v1'), null, '旧任务不得新增写入历史或草稿');
    assert.deepEqual(mock.getSavedReplies(), [], '旧任务不得把旧回复写进聊天');

    // Verify the re-enabled module instance is NOT deadlocked and executes a new write normally.
    const secondInstance = kernel.getActiveInstances()[0].instance;
    const fresh = await secondInstance.app.get(0);
    let freshStep = 0;
    mock.host.hostApis.fetchChatCompletions = async () => {
        freshStep += 1;
        if (freshStep === 1) {
            return {
                content: null,
                tool_calls: [{
                    id: 'c-fresh',
                    type: 'function',
                    function: {
                        name: 'worldbook_workbench_write',
                        arguments: JSON.stringify({ uid: 0, base_revision: fresh.revision, content: '重开后新任务写入', reason: '新任务' }),
                    },
                }],
            };
        }
        return { content: '重开后新任务已完成' };
    };
    mock.hostContext.chat.push({ is_user: true, mes: '新任务指令' });
    await mock.emitEvent('MESSAGE_SENT', mock.hostContext.chat.length - 1);
    await kernel.dispatchInterceptor(mock.hostContext.chat, 0, () => {}, 'normal');

    assert.equal(saveCalls, 1);
    assert.equal(mock.getDisk().entries['0'].content, '重开后新任务写入');
    assert.deepEqual(mock.getSavedReplies(), ['重开后新任务已完成']);
});

test('补充验收-在途保存：关闭前保存请求已发出时，核实实际写入并保留对应记录，不标为已撤销', async () => {
    const saveStarted = deferred();
    const allowSaveFinish = deferred();

    const mock = createMockHost({
        saveHook: async (_name, _book, commit) => {
            saveStarted.resolve();
            await allowSaveFinish.promise;
            commit();
        },
    });

    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: mock.getSettings,
        saveSettings: () => {},
    });
    kernel.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        defaultEnabled: true,
        load: () => import('../modules/worldbook-editor/index.js'),
    });
    await kernel.start();

    const instance = kernel.getActiveInstances()[0].instance;
    const { revision } = await instance.app.get(0);

    mock.host.hostApis.fetchChatCompletions = async () => ({
        content: null,
        tool_calls: [{
            id: 'c-inflight',
            type: 'function',
            function: {
                name: 'worldbook_workbench_write',
                arguments: JSON.stringify({ uid: 0, base_revision: revision, content: '已发出的保存内容', reason: '在途保存' }),
            },
        }],
    });

    mock.hostContext.chat.push({ is_user: true, mes: '执行保存' });
    await mock.emitEvent('MESSAGE_SENT', 0);

    const turnPromise = kernel.dispatchInterceptor(mock.hostContext.chat, 0, () => {}, 'normal');
    await saveStarted.promise;

    // Disable module AFTER save request has been sent to host, while save is still in flight.
    await kernel.setModuleEnabled('worldbook_editor', false);

    // Let host save finish and commit to disk.
    allowSaveFinish.resolve();
    await turnPromise;

    assert.equal(mock.getDisk().entries['0'].content, '已发出的保存内容');
    const persisted = JSON.parse(mock.storage.getItem('worldbook_workbench_v1'));
    assert.equal(persisted.history.length, 1);
    assert.equal(persisted.history[0].status, '已应用', '必须保留真实已应用状态，不得标为已撤销');
    assert.equal(persisted.history[0].after.content, '已发出的保存内容');
    assert.deepEqual(mock.getSavedReplies(), [], '关闭模块后不得再往聊天写入旧回复');
});

test('popup-shell clampPopupSize 在窄屏与极小 IME 视口下安全夹紧尺寸', () => {
    assert.equal(clampPopupSize(null, { width: 390, height: 844 }), null);
    assert.deepEqual(clampPopupSize({ width: 900, height: 900 }, { width: 390, height: 844 }), { width: 374, height: 828 });
    assert.deepEqual(clampPopupSize({ width: 400, height: 600 }, { width: 320, height: 568 }), { width: 304, height: 552 });
    assert.deepEqual(clampPopupSize({ width: 100, height: 100 }, { width: 390, height: 180 }), { width: 280, height: 260 });
});

test('popup-shell attachPopupResize 在软键盘缩短视口后恢复原偏好高度且 destroy 完整卸载监听', () => {
    const prevWin = { w: globalThis.innerWidth, h: globalThis.innerHeight, vv: globalThis.visualViewport, doc: globalThis.document };
    const winListeners = new Map();
    const vvListeners = new Map();
    const origAdd = globalThis.addEventListener;
    const origRem = globalThis.removeEventListener;
    globalThis.innerWidth = 390;
    globalThis.innerHeight = 844;
    const vv = {
        width: 390,
        height: 844,
        addEventListener: (k, fn) => vvListeners.set(k, fn),
        removeEventListener: (k, fn) => { if (vvListeners.get(k) === fn) vvListeners.delete(k); },
    };
    globalThis.visualViewport = vv;
    globalThis.addEventListener = (k, fn) => winListeners.set(k, fn);
    globalThis.removeEventListener = (k, fn) => { if (winListeners.get(k) === fn) winListeners.delete(k); };
    const makeNode = () => ({
        className: '',
        dataset: {},
        children: [],
        listeners: new Map(),
        style: {
            position: 'relative',
            width: '',
            height: '',
            props: {},
            setProperty(k, v) { this.props[k] = v; },
            removeProperty(k) { delete this.props[k]; },
        },
        classList: { set: new Set(), add(...a) { a.forEach(x => this.set.add(x)); }, remove(...a) { a.forEach(x => this.set.delete(x)); } },
        setAttribute() {},
        append(...n) { this.children.push(...n); },
        remove() {},
        contains() { return false; },
        querySelectorAll() { return []; },
        addEventListener(k, fn) { this.listeners.set(k, fn); },
        removeEventListener(k, fn) { if (this.listeners.get(k) === fn) this.listeners.delete(k); },
    });
    globalThis.document = {
        activeElement: null,
        createElement: () => makeNode(),
        createElementNS: () => makeNode(),
    };
    try {
        const dlg = makeNode();
        const saved = [];
        const ctl = attachPopupResize(dlg, {
            initialSize: { width: 370, height: 760 },
            onSizeChange: s => saved.push(s),
        });
        assert.equal(dlg.style.height, '760px');
        assert.equal(dlg.dataset.wbwShort, 'false');

        // 模拟软键盘弹出：visualViewport 高度缩至 360
        vv.height = 360;
        vvListeners.get('resize')();
        assert.equal(dlg.style.height, '344px');
        assert.equal(dlg.dataset.wbwShort, 'true');
        assert.deepEqual(saved, [], '软键盘临时缩短视口不得覆盖用户保存的弹窗尺寸');

        // 模拟软键盘收起：visualViewport 恢复 844，弹窗恢复 760px
        vv.height = 844;
        vvListeners.get('resize')();
        assert.equal(dlg.style.height, '760px');
        assert.equal(dlg.dataset.wbwShort, 'false');

        ctl.destroy();
        assert.equal(vvListeners.size, 0);
        assert.equal(winListeners.size, 0);
        assert.equal(dlg.listeners.size, 0);
        assert.equal(dlg.dataset.wbwShort, undefined);
    } finally {
        globalThis.innerWidth = prevWin.w;
        globalThis.innerHeight = prevWin.h;
        globalThis.visualViewport = prevWin.vv;
        globalThis.document = prevWin.doc;
        globalThis.addEventListener = origAdd;
        globalThis.removeEventListener = origRem;
    }
});

test('dispatchInterceptor 在高优先级模块调用 abort(true) 后短路跳过后续低优先级拦截器', async () => {
    const mock = createMockHost();
    let shouldAbort = false;
    const executed = [];
    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: () => mock.hostContext.extensionSettings.worldbook_workbench,
        saveSettings: () => {},
    });

    kernel.registerModule({
        id: 'first',
        title: '高优先级模块',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                modCtx.registerInterceptor((_chat, _size, abort) => {
                    executed.push('first');
                    if (shouldAbort) abort(true);
                }, { priority: 100 });
                return {};
            },
        }),
    });

    kernel.registerModule({
        id: 'second',
        title: '低优先级模块',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                modCtx.registerInterceptor(() => {
                    executed.push('second');
                }, { priority: 200 });
                return {};
            },
        }),
    });

    await kernel.start();

    const abortCalls = [];
    await kernel.dispatchInterceptor([], 0, v => abortCalls.push(v), 'normal');
    assert.deepEqual(executed, ['first', 'second']);
    assert.deepEqual(abortCalls, []);

    executed.length = 0;
    shouldAbort = true;
    await kernel.dispatchInterceptor([], 0, v => abortCalls.push(v), 'normal');
    assert.deepEqual(executed, ['first']);
    assert.deepEqual(abortCalls, [true]);
});

test('getModuleStates 区分 active 与 passive 模块类型（默认 active）', () => {
    const mock = createMockHost();
    const kernel = createWorkbenchKernel({
        host: mock.host,
        getSettings: mock.getSettings,
        saveSettings: () => {},
    });
    kernel.registerModule({ id: 'act', title: '主动模块', load: async () => ({}) });
    kernel.registerModule({ id: 'pas', title: '被动模块', kind: 'passive', load: async () => ({}) });
    const byId = Object.fromEntries(kernel.getModuleStates().map(s => [s.id, s]));
    assert.equal(byId.act.kind, 'active');
    assert.equal(byId.pas.kind, 'passive');
});

test('event-bindings tailOrder 保证无论启用先后都按 match-guard -> switch -> shard-fast 顺序派发', () => {
    const map = new Map();
    const fakeSource = {
        on(ev, fn) {
            if (!map.has(ev)) map.set(ev, []);
            map.get(ev).push(fn);
        },
        removeListener(ev, fn) {
            const arr = map.get(ev);
            if (!arr) return;
            const i = arr.indexOf(fn);
            if (i >= 0) arr.splice(i, 1);
        },
        makeLast(ev, fn) {
            this.removeListener(ev, fn);
            this.on(ev, fn);
        },
    };
    const bindings = createEventBindings(fakeSource);
    const order = [];
    const shard = () => order.push('shard');
    const sw = () => order.push('switch');
    const guard = () => order.push('match-guard');

    // Intentionally register shard FIRST (highest tailOrder), then switch (0), then guard (non-tail).
    bindings.onEvent('WORLDINFO_SCAN_DONE', shard, { last: true, tailOrder: 10 });
    bindings.onEvent('WORLDINFO_SCAN_DONE', sw, { last: true, tailOrder: 0 });
    bindings.onEvent('WORLDINFO_SCAN_DONE', guard);

    for (const fn of map.get('WORLDINFO_SCAN_DONE')) fn();
    assert.deepEqual(order, ['match-guard', 'switch', 'shard']);

    order.length = 0;
    bindings.offEvent('WORLDINFO_SCAN_DONE', sw);
    for (const fn of map.get('WORLDINFO_SCAN_DONE')) fn();
    assert.deepEqual(order, ['match-guard', 'shard']);
});

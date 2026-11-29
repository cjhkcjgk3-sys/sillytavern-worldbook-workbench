import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createWorldbookService } from '../../core/worldbook-service.js';
import { runWorkTurn } from '../../work-turn.js';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createSwitchTestHost({ listHook, failOnLoad = false } = {}) {
    const listenerRecords = [];
    const listenerMap = new Map();
    const lastMarked = new Set();
    const tools = new Map();
    const chat = [];
    const extensionSettings = {
        worldbook_workbench: { enabled: false, book: '', mode: 'direct' },
        worldbook_switch_manager: {
            enabled: true,
            automatic: true,
            delay: 0,
            cooldown: 1,
            capEnabled: true,
            capLimit: 1,
            capAiMinHits: 1,
            selection: {},
        },
    };
    const chatMetadata = {};
    const eventTypes = {
        WORLDINFO_ENTRIES_LOADED: 'WORLDINFO_ENTRIES_LOADED',
        WORLD_INFO_ACTIVATED: 'WORLD_INFO_ACTIVATED',
        WORLDINFO_SCAN_DONE: 'WORLDINFO_SCAN_DONE',
        GENERATE_AFTER_DATA: 'GENERATE_AFTER_DATA',
        CHAT_COMPLETION_SETTINGS_READY: 'CHAT_COMPLETION_SETTINGS_READY',
        GENERATION_STARTED: 'GENERATION_STARTED',
        GENERATION_ENDED: 'GENERATION_ENDED',
        GENERATION_STOPPED: 'GENERATION_STOPPED',
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        CHAT_CHANGED: 'CHAT_CHANGED',
        MESSAGE_EDITED: 'MESSAGE_EDITED',
        MESSAGE_UPDATED: 'MESSAGE_UPDATED',
        MESSAGE_DELETED: 'MESSAGE_DELETED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        WORLDINFO_SETTINGS_UPDATED: 'WORLDINFO_SETTINGS_UPDATED',
        WORLDINFO_UPDATED: 'WORLDINFO_UPDATED',
        CHARACTER_EDITED: 'CHARACTER_EDITED',
        PERSONA_CHANGED: 'PERSONA_CHANGED',
    };

    const hostContext = {
        mainApi: 'openai',
        chatId: 'chat-wsm-1',
        characterId: 0,
        groupId: null,
        characters: [{ name: 'Seraphina', avatar: 'seraphina.png' }],
        chat,
        chatMetadata,
        extensionSettings,
        eventTypes,
        getCurrentChatId: () => hostContext.chatId,
        loadWorldInfo: async () => ({ entries: {} }),
        saveSettingsDebounced: () => {},
        saveMetadataDebounced: () => {},
        saveChat: async () => {},
        getWorldInfoNames: () => ['测试书'],
        eventSource: {
            on: (ev, fn) => {
                if (!listenerMap.has(ev)) listenerMap.set(ev, new Set());
                listenerMap.get(ev).add(fn);
                listenerRecords.push({ ev, fn });
            },
            removeListener: (ev, fn) => {
                listenerMap.get(ev)?.delete(fn);
            },
            makeLast: (ev, fn) => {
                lastMarked.add(`${ev}:${fn.name || 'anon'}`);
            },
        },
    };

    const bookEntries = [
        { world: '测试书', uid: 0, comment: '王城', key: ['王城'], content: '北方王城建立在雪山之巅。', disable: false, constant: false },
        { world: '测试书', uid: 1, comment: '森林', key: ['森林'], content: '幽暗森林终年雾气弥漫。', disable: false, constant: false },
    ];

    const worldbookSwitchAdapter = {
        async list() {
            if (listHook) return await listHook();
            return { books: ['测试书'], entries: structuredClone(bookEntries) };
        },
        allBooks: () => ['测试书'],
        prepare: () => ({ dynamic: false, charName: 'Seraphina', userName: 'User', sources: [] }),
        render: e => e.content || '',
        included: () => true,
        scanOptions: () => ({ scanDepth: 2, maxRecursionSteps: 0, caseSensitive: false, matchWholeWords: false }),
    };

    const worldbook = createWorldbookService({
        read: async () => ({ entries: {} }),
        save: async () => {},
        createEntry: (_name, book) => book.entries['0'],
        getNames: () => ['测试书'],
    });

    let lastRecorded = 0;
    const emitEvent = async (event, ...args) => {
        const set = listenerMap.get(event);
        if (!set) return;
        for (const fn of [...set]) {
            await fn(...args);
        }
    };

    const kernel = createWorkbenchKernel({
        getSettings: () => extensionSettings.worldbook_workbench,
        saveSettings: () => {},
        onStateChange: () => {},
        host: {
            onEvent: (event, fn, options) => {
                hostContext.eventSource.on(event, fn);
                if (options?.last) {
                    lastRecorded += 1;
                    hostContext.eventSource.makeLast(event, fn);
                }
            },
            offEvent: (event, fn) => hostContext.eventSource.removeListener(event, fn),
            registerFunctionTool: tool => tools.set(tool.name, tool),
            unregisterFunctionTool: name => tools.delete(name),
            worldbook,
            runWorkTurn,
            hostApis: {
                worldbookSwitchAdapter,
                worldbookSwitchHostVersion: '1.19.1',
            },
            getContext: () => hostContext,
        },
    });

    let switchLoadCount = 0;
    kernel.registerModule({
        id: 'healthy_module',
        title: '健康模块',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                let pings = 0;
                modCtx.onEvent('CHAT_CHANGED', () => { pings += 1; });
                return { pings: () => pings };
            },
        }),
    });

    kernel.registerModule({
        id: 'worldbook_switch',
        title: '世界书自动开关',
        defaultEnabled: false,
        load: async () => {
            switchLoadCount += 1;
            if (failOnLoad) throw new Error('模拟独立版冲突');
            return await import('./index.js');
        },
    });

    return {
        kernel,
        chat,
        extensionSettings,
        listenerMap,
        getLastCallCount: () => lastRecorded,
        getSwitchLoadCount: () => switchLoadCount,
        emitEvent,
    };
}

test('worldbook_switch 默认关闭时不加载，开启注册尾序事件，完成冷却与绿灯上限回合', async () => {
    const h = createSwitchTestHost();
    await h.kernel.start();

    assert.equal(h.getSwitchLoadCount(), 0);
    const initialState = h.kernel.getModuleStates().find(s => s.id === 'worldbook_switch');
    assert.equal(initialState.status, 'disabled');
    assert.equal(h.listenerMap.get('WORLDINFO_ENTRIES_LOADED')?.size ?? 0, 0);

    // 开启模块
    assert.equal(await h.kernel.setModuleEnabled('worldbook_switch', true), true);
    assert.equal(h.getSwitchLoadCount(), 1);
    assert.equal(h.getLastCallCount(), 4);
    assert.equal(h.listenerMap.get('WORLDINFO_ENTRIES_LOADED')?.size, 1);

    // Round 1: 用户发送提到「王城」和「森林」的消息；capLimit=1，应只保留 1 条并记录注入冷却
    h.chat.push({ is_user: true, mes: '我想打听王城王城和森林的情报' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);

    const payload = {
        all: [
            { world: '测试书', uid: 0, key: ['王城'], content: '北方王城建立在雪山之巅。', disable: false, constant: false },
            { world: '测试书', uid: 1, key: ['森林'], content: '幽暗森林终年雾气弥漫。', disable: false, constant: false },
        ],
    };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', payload);
    assert.equal(payload.all[0].disable, false);
    assert.equal(payload.all[1].disable, false);

    const accepted = new Map([
        ['测试书:0', payload.all[0]],
        ['测试书:1', payload.all[1]],
    ]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: accepted }, state: { next: 0, loopCount: 0 } });
    // capLimit = 1，「王城」出现 2 次优先保留，「森林」应被绿灯上限移除
    assert.equal(accepted.size, 1);
    assert.ok(accepted.has('测试书:0'));

    await h.emitEvent('WORLD_INFO_ACTIVATED', [...accepted.values()]);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', {
        type: 'normal',
        messages: [{ role: 'system', content: '北方王城建立在雪山之巅。' }, { role: 'user', content: h.chat[0].mes }],
    });
    const reply1 = { is_user: false, mes: '关于王城的消息在这里。' };
    h.chat.push(reply1);
    await h.emitEvent('MESSAGE_RECEIVED', h.chat.length - 1, 'normal');

    assert.deepEqual(reply1.extra?.wsm?.d?.inj, [['测试书', '0']]);
    assert.deepEqual(reply1.extra?.wsm?.d?.cap, [['测试书', '0']]);

    // Round 2: 「王城」在冷却 1 回合期内应被阻止
    h.chat.push({ is_user: true, mes: '继续说说王城' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const round2Payload = {
        all: [{ world: '测试书', uid: 0, key: ['王城'], content: '北方王城建立在雪山之巅。', disable: false, constant: false }],
    };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', round2Payload);
    assert.equal(round2Payload.all[0].disable, true);
});

test('worldbook_switch 关闭后立即清理监听并屏蔽迟到 refresh，保留数据且重开无重复挂载', async () => {
    let gate = null;
    const h = createSwitchTestHost({
        listHook: async () => {
            if (gate) await gate.promise;
            return {
                books: ['测试书'],
                entries: [{ world: '测试书', uid: 0, key: ['王城'], content: '北方王城建立在雪山之巅。', disable: false, constant: false }],
            };
        },
    });

    gate = deferred();
    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    const activeInst = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_switch')?.instance;
    assert.ok(activeInst?.manager);

    // 等待初次 refresh 到达 adapter.list() 挂起状态，然后关闭模块再放行旧响应
    await Promise.resolve();
    await h.kernel.setModuleEnabled('worldbook_switch', false);
    gate.resolve();
    await activeInst.manager.refreshTask?.promise;

    // 确认监听全部清空、在途 refresh 没写回 entries、且设置保留
    assert.equal(h.listenerMap.get('WORLDINFO_ENTRIES_LOADED')?.size ?? 0, 0);
    assert.equal(activeInst.manager.entries.length, 0);
    assert.ok(h.extensionSettings.worldbook_switch_manager);

    // 关闭状态下新回合不再拦截
    const passPayload = { all: [{ world: '测试书', uid: 0, disable: false, constant: false }] };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', passPayload);
    assert.equal(passPayload.all[0].disable, false);

    // 反复启停不重复监听
    gate = null;
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    await h.kernel.setModuleEnabled('worldbook_switch', false);
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    assert.equal(h.listenerMap.get('WORLDINFO_ENTRIES_LOADED')?.size, 1);
});

test('worldbook_switch 加载或冲突报错时自动隔离，健康模块照常工作', async () => {
    const h = createSwitchTestHost({ failOnLoad: true });
    await h.kernel.start();

    const enabled = await h.kernel.setModuleEnabled('worldbook_switch', true);
    assert.equal(enabled, false);

    const states = h.kernel.getModuleStates();
    const switchState = states.find(s => s.id === 'worldbook_switch');
    const healthyState = states.find(s => s.id === 'healthy_module');
    assert.equal(switchState.status, 'error');
    assert.match(switchState.lastError, /独立版冲突/);
    assert.equal(healthyState.status, 'active');

    await h.emitEvent('CHAT_CHANGED');
    const healthyInst = h.kernel.getActiveInstances().find(x => x.id === 'healthy_module')?.instance;
    assert.equal(healthyInst.pings(), 1);
});

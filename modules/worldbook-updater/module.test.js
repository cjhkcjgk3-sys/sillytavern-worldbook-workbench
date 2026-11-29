import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiagnostics } from '../../core/diagnostics.js';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createWorldbookService } from '../../core/worldbook-service.js';
import { runWorkTurn } from '../../work-turn.js';
import { WorldbookService } from './host.js';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createUpdaterTestHost({ waitHook, failOnLoad = false } = {}) {
    const books = new Map([
        ['母本', { entries: { '0': { uid: 0, comment: '王城', key: ['王城'], content: '更新后的王城正文' } } }],
        ['目标书', { entries: { '0': { uid: 0, comment: '王城', key: ['王城'], content: '旧版王城正文' } } }],
    ]);
    const cache = new Map([
        ['母本', structuredClone(books.get('母本'))],
        ['目标书', structuredClone(books.get('目标书'))],
    ]);
    let editCalls = 0;
    const emittedEvents = [];

    const extensionSettings = {
        worldbook_workbench: { enabled: false, book: '', mode: 'direct' },
    };
    const hostContext = {
        chat: [],
        chatMetadata: {},
        extensionSettings,
        eventTypes: { WORLDINFO_UPDATED: 'WORLDINFO_UPDATED' },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        getWorldInfoNames: () => [...books.keys()],
        saveSettingsDebounced: () => {},
        eventSource: {
            emit: async (ev, ...args) => {
                emittedEvents.push({ ev, args });
            },
        },
    };

    const fetcher = async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        if (url === '/api/worldinfo/list') {
            return {
                ok: true,
                status: 200,
                json: async () => [...books.keys()].map(file_id => ({ file_id })),
            };
        }
        if (url === '/api/worldinfo/get') {
            const book = books.get(body.name);
            if (!book) return { ok: false, status: 404, json: async () => ({}) };
            return { ok: true, status: 200, json: async () => structuredClone(book) };
        }
        if (url === '/api/worldinfo/edit') {
            editCalls += 1;
            books.set(body.name, structuredClone(body.data));
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };

    const worldbookUpdaterService = new WorldbookService(
        () => hostContext,
        fetcher,
        async () => cache,
        {
            checkEditor: () => {},
            wait: waitHook ?? (async () => {}),
        },
    );

    const worldbook = createWorldbookService({
        read: async name => structuredClone(books.get(name)),
        save: async (name, data) => { books.set(name, structuredClone(data)); },
        createEntry: (_name, book) => book.entries['0'],
        getNames: () => [...books.keys()],
    });

    const diagnostics = createDiagnostics();
    let updaterLoadCount = 0;

    const kernel = createWorkbenchKernel({
        diagnostics,
        getSettings: () => extensionSettings.worldbook_workbench,
        saveSettings: () => {},
        onStateChange: () => {},
        host: {
            onEvent: () => {},
            offEvent: () => {},
            registerFunctionTool: () => {},
            unregisterFunctionTool: () => {},
            worldbook,
            runWorkTurn,
            hostApis: { worldbookUpdaterService },
            getContext: () => hostContext,
        },
    });

    kernel.registerModule({
        id: 'healthy_module',
        title: '健康模块',
        defaultEnabled: true,
        load: async () => ({ mount: () => ({ ping: () => 'ok' }) }),
    });

    kernel.registerModule({
        id: 'worldbook_updater',
        title: '世界书更新器',
        defaultEnabled: false,
        load: async () => {
            updaterLoadCount += 1;
            if (failOnLoad) throw new Error('检测到独立版「世界书更新器」正在运行');
            return await import('./index.js');
        },
    });

    return {
        kernel,
        diagnostics,
        books,
        cache,
        emittedEvents,
        getEditCalls: () => editCalls,
        getUpdaterLoadCount: () => updaterLoadCount,
    };
}

test('worldbook_updater 默认关闭时不加载，开启后安全核验写入并触发 WORLDINFO_UPDATED 与统计计数', async () => {
    const h = createUpdaterTestHost();
    await h.kernel.start();

    assert.equal(h.getUpdaterLoadCount(), 0);
    assert.equal(h.kernel.getModuleStates().find(s => s.id === 'worldbook_updater').status, 'disabled');

    assert.equal(await h.kernel.setModuleEnabled('worldbook_updater', true), true);
    assert.equal(h.getUpdaterLoadCount(), 1);

    const inst = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_updater')?.instance;
    const svc = inst.getService();
    const before = await svc.read('目标书');
    const next = structuredClone(before);
    next.entries['0'].content = '更新后的王城正文';

    const result = await svc.updateDirect('目标书', before, next, { name: '母本', data: h.books.get('母本') });
    assert.equal(result.data.entries['0'].content, '更新后的王城正文');
    assert.equal(h.getEditCalls(), 1);
    assert.equal(h.books.get('目标书').entries['0'].content, '更新后的王城正文');
    assert.equal(h.cache.get('目标书').entries['0'].content, '更新后的王城正文');
    assert.equal(h.emittedEvents.length, 1);
    assert.equal(h.emittedEvents[0].ev, 'WORLDINFO_UPDATED');
    assert.equal(h.emittedEvents[0].args[0], '目标书');

    const summary = h.diagnostics.getSummary();
    assert.equal(summary.modules.worldbook_updater.actionCounts.save_update, 1);
});

test('worldbook_updater 在写入等待期间被关闭时立即中止，不得发送 edit 请求或改动目标书', async () => {
    const waitStarted = deferred();
    const allowWaitEnd = deferred();
    const h = createUpdaterTestHost({
        waitHook: async () => {
            waitStarted.resolve();
            await allowWaitEnd.promise;
        },
    });

    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_updater', true);
    const svc = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_updater')?.instance.getService();
    const before = await svc.read('目标书');
    const next = structuredClone(before);
    next.entries['0'].content = '不应写入的正文';

    const updatePromise = svc.updateDirect('目标书', before, next);
    await waitStarted.promise;

    await h.kernel.setModuleEnabled('worldbook_updater', false);
    allowWaitEnd.resolve();

    await assert.rejects(updatePromise, /插件已关闭/);
    assert.equal(h.getEditCalls(), 0);
    assert.equal(h.books.get('目标书').entries['0'].content, '旧版王城正文');
});

test('worldbook_updater 发生独立版冲突时自动隔离，健康模块不受影响', async () => {
    const h = createUpdaterTestHost({ failOnLoad: true });
    await h.kernel.start();

    assert.equal(await h.kernel.setModuleEnabled('worldbook_updater', true), false);
    const states = h.kernel.getModuleStates();
    assert.equal(states.find(s => s.id === 'worldbook_updater').status, 'error');
    assert.match(states.find(s => s.id === 'worldbook_updater').lastError, /独立版/);
    assert.equal(states.find(s => s.id === 'healthy_module').status, 'active');
    assert.equal(h.kernel.getActiveInstances().find(x => x.id === 'healthy_module').instance.ping(), 'ok');
});

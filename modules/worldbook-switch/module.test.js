import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createWorldbookService } from '../../core/worldbook-service.js';
import { runWorkTurn } from '../../work-turn.js';
import { entryKey, evaluateGreenCap } from './core.js';
import { WSM_GUIDE_PROMPT_KEY } from './intervention.js';

const SYNTHETIC_SWITCH_CASE = JSON.parse(
    fs.readFileSync(new URL('../../test-fixtures/wbw-1214-cases.json', import.meta.url), 'utf8'),
).switch;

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
        TOOL_CALLS_PERFORMED: 'TOOL_CALLS_PERFORMED',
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
        extensionPrompts: {},
        setExtensionPrompt: (key, val) => { hostContext.extensionPrompts[key] = val; },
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

test('A04：两条同名记录分书区分、AI 门槛拦截、冷却与手动冻结预过滤另列、未确认注入不标成功', async () => {
    const c = SYNTHETIC_SWITCH_CASE;
    const evalRes = evaluateGreenCap(
        structuredClone(c.accepted),
        c.chat,
        { enabled: c.enabled, selection: c.selection, capEnabled: c.capEnabled, capLimit: c.capLimit, capAiMinHits: c.capAiMinHits },
        { scanDepth: c.scanDepth },
    );
    assert.deepEqual([evalRes.kept[0].world, Number(evalRes.kept[0].uid)], c.expected.kept);
    assert.deepEqual([evalRes.capSkipped[0].world, Number(evalRes.capSkipped[0].uid)], c.expected.capSkipped);
    assert.deepEqual([evalRes.aiBelowMin[0].world, Number(evalRes.aiBelowMin[0].uid)], c.expected.aiBelowMin);

    // 完整回合事件验证：丁/4 处于自动冷却、戊/5 处于手动冻结，另加一条「己/6」常驻但最终未写入 prompt（未确认注入）
    const h = createSwitchTestHost();
    h.extensionSettings.worldbook_switch_manager.capLimit = c.capLimit;
    h.extensionSettings.worldbook_switch_manager.capAiMinHits = c.capAiMinHits;
    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    const manager = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_switch').instance.manager;

    // 先完成第 1 回合使「丁/4」进入自动冷却
    h.chat.push({ is_user: true, mes: '先见丁。' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const p1 = { all: [{ world: '丁', uid: 4, comment: '丁角色', key: ['丁'], content: '丁的设定正文。', disable: false, constant: false }] };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', p1);
    const acc1 = new Map([['丁:4', p1.all[0]]]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: acc1 }, state: { next: 0, loopCount: 0 } });
    await h.emitEvent('WORLD_INFO_ACTIVATED', [...acc1.values()]);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', { type: 'normal', messages: [{ role: 'system', content: '丁的设定正文。' }] });
    h.chat.push({ is_user: false, mes: '小雨来了，小雨还带着阿青。' });
    await h.emitEvent('MESSAGE_RECEIVED', h.chat.length - 1, 'normal');

    // 手动冻结「戊/5」1 回合
    assert.equal(manager.manualFreeze([entryKey('戊', 5)], 1), true);

    // 第 2 回合：套用 cases.json switch 样例 + 己/6 常驻（但最终请求不含己/6 内容 -> 未确认注入）
    h.chat.push({ is_user: true, mes: '我找雨姐。' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const entryA = { world: '甲', uid: 1, comment: '雨', key: ['雨姐'], content: '甲书雨姐设定。', disable: false, constant: false };
    const entryB = { world: '乙', uid: 2, comment: '雨', key: ['小雨'], content: '乙书小雨设定。', disable: false, constant: false };
    const entryC = { world: '丙', uid: 3, comment: '青', key: ['阿青'], content: '丙书阿青设定。', disable: false, constant: false };
    const entryD = { world: '丁', uid: 4, comment: '丁角色', key: ['丁'], content: '丁的设定正文。', disable: false, constant: false };
    const entryE = { world: '戊', uid: 5, comment: '戊角色', key: ['戊'], content: '戊的设定正文。', disable: false, constant: false };
    const entryF = { world: '己', uid: 6, comment: '己常驻', key: [], content: '己的常驻内容但被槽位关闭。', disable: false, constant: true };

    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [entryA, entryB, entryC, entryD, entryE, entryF] });
    assert.equal(entryD.disable, true, '丁/4 应因冷却在预过滤阶段被禁用');
    assert.equal(entryE.disable, true, '戊/5 应因手动冻结在预过滤阶段被禁用');

    const accepted2 = new Map([
        ['甲:1', entryA],
        ['乙:2', entryB],
        ['丙:3', entryC],
        ['己:6', entryF],
    ]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: accepted2 }, state: { next: 0, loopCount: 0 } });
    assert.equal(accepted2.has('甲:1'), true);
    assert.equal(accepted2.has('乙:2'), false);
    assert.equal(accepted2.has('丙:3'), false);

    await h.emitEvent('WORLD_INFO_ACTIVATED', [...accepted2.values()]);
    // 最终请求仅包含甲/1，不包含己/6
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', {
        type: 'normal',
        messages: [{ role: 'system', content: '甲书雨姐设定。' }, { role: 'user', content: '我找雨姐。' }],
    });
    h.chat.push({ is_user: false, mes: '雨姐在楼上等你。' });
    const replyIdx = h.chat.length - 1;
    await h.emitEvent('MESSAGE_RECEIVED', replyIdx, 'normal');

    const info = manager.inspectFloor(replyIdx);
    assert.equal(info.hasRecord, true);
    assert.equal(info.legacy, false);
    assert.deepEqual(info.confirmed.map(x => [x.world, Number(x.uid), x.title]), [['甲', 1, '雨']]);
    assert.deepEqual(info.unconfirmed.map(x => [x.world, Number(x.uid)]), [['己', 6]]);
    assert.deepEqual(info.capSkipped.map(x => [x.world, Number(x.uid), x.title]), [['乙', 2, '雨']]);
    assert.deepEqual(info.aiBelowMin.map(x => [x.world, Number(x.uid), x.title]), [['丙', 3, '青']]);
    assert.deepEqual(info.preFiltered.map(x => `${x.world}/${x.uid}`).sort(), ['丁/4', '戊/5']);
});

test('A05：候选全部因门槛跳过仍能关联到成功回复；中止、后台、预览、工具续轮、切备选与旧楼层均不污染不伪造', async () => {
    const h = createSwitchTestHost();
    h.extensionSettings.worldbook_switch_manager.capLimit = 2;
    h.extensionSettings.worldbook_switch_manager.capAiMinHits = 2;
    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    const manager = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_switch').instance.manager;

    // 铺垫一条旧版楼层（只有 inj，没有 r）以核对旧楼层不伪造跳过人名
    h.chat.push({ is_user: true, mes: '旧回合提问' });
    h.chat.push({
        is_user: false,
        mes: '阿青在窗边看了一眼。',
        extra: { wsm: { v: 1, d: { anchor: 'legacy-a', round: 1, inj: [['测试书', '0']], delay: 0, cooldown: 1 } } },
    });
    const legacyInfo = manager.inspectFloor(1);
    assert.equal(legacyInfo.legacy, true);
    assert.equal(legacyInfo.confirmed.length, 1);
    assert.equal(legacyInfo.capSkipped.length, 0);
    assert.match(legacyInfo.statusNote, /未知/);

    // 1) 候选全部因 AI 门槛跳过（阿青仅在 AI 楼层出现 1 次 < 2）-> ST 不会触发 WORLD_INFO_ACTIVATED，但正常回复成功后明细仍可见！
    h.chat.push({ is_user: true, mes: '今天天气不错。' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const entryQing = { world: '丙', uid: 3, comment: '青', key: ['阿青'], content: '阿青设定。', disable: false, constant: false };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [entryQing] });
    const acceptedAllSkipped = new Map([['丙:3', entryQing]]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: acceptedAllSkipped }, state: { next: 0, loopCount: 0 } });
    assert.equal(acceptedAllSkipped.size, 0, '唯一候选因门槛不足被移除');
    // 注意：此处按 ST 1.19.0 真实行为不发 WORLD_INFO_ACTIVATED
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', {
        type: 'normal',
        messages: [{ role: 'user', content: '今天天气不错。' }],
    });
    h.chat.push({ is_user: false, mes: '确实是个晴朗的午后。', swipe_id: 0, swipes: ['确实是个晴朗的午后。'], swipe_info: [{ extra: {} }] });
    const allSkippedIdx = h.chat.length - 1;
    await h.emitEvent('MESSAGE_RECEIVED', allSkippedIdx, 'normal');

    const allSkippedInfo = manager.inspectFloor(allSkippedIdx);
    assert.equal(allSkippedInfo.confirmed.length, 0);
    assert.equal(allSkippedInfo.aiBelowMin.length, 1);
    assert.deepEqual([allSkippedInfo.aiBelowMin[0].world, Number(allSkippedInfo.aiBelowMin[0].uid)], ['丙', 3]);
    assert.equal(manager.lastCapSkipped, 1);

    // 2) 预览 (dryRun = true) + 后台 quiet 请求 + 中止请求：均不得改动 lastCapSkipped 或污染下一轮
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, true);
    const dryEntry = { world: '测试书', uid: 1, comment: '森林', key: ['晴朗'], content: '森林设定。', disable: false, constant: false };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [dryEntry] });
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: new Map([['测试书:1', dryEntry]]) }, state: { next: 0, loopCount: 0 } });
    await h.emitEvent('GENERATE_AFTER_DATA', { prompt: '森林设定。' }, true);
    await h.emitEvent('GENERATION_ENDED');
    assert.equal(manager.lastCapSkipped, 1, '预览请求不得覆盖上一轮计数');

    await h.emitEvent('GENERATION_STARTED', 'quiet', {}, false);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', { type: 'quiet', messages: [] });
    await h.emitEvent('GENERATION_ENDED');
    assert.equal(manager.lastCapSkipped, 1, '后台 quiet 请求不得污染记录');

    // 中止请求
    h.chat.push({ is_user: true, mes: '询问森林情报' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const abortEntry = { world: '测试书', uid: 1, comment: '森林', key: ['森林'], content: '幽暗森林终年雾气弥漫。', disable: false, constant: false };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [abortEntry] });
    const accAbort = new Map([['测试书:1', abortEntry]]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: accAbort }, state: { next: 0, loopCount: 0 } });
    await h.emitEvent('WORLD_INFO_ACTIVATED', [...accAbort.values()]);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', { type: 'normal', messages: [{ role: 'system', content: '幽暗森林终年雾气弥漫。' }] });
    await h.emitEvent('GENERATION_STOPPED');
    await h.emitEvent('GENERATION_ENDED');
    // 下一轮森林不应被误扣冷却
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const nextCheckEntry = { world: '测试书', uid: 1, comment: '森林', key: ['森林'], content: '幽暗森林终年雾气弥漫。', disable: false, constant: false };
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [nextCheckEntry] });
    assert.equal(nextCheckEntry.disable, false, '中止的请求不得误扣冷却');

    // 3) 工具续轮 (TOOL_CALLS_PERFORMED) + 最终回复，随后 swipe 新备选不继承旧备选名单
    const accTool = new Map([['测试书:1', nextCheckEntry]]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: accTool }, state: { next: 0, loopCount: 0 } });
    await h.emitEvent('WORLD_INFO_ACTIVATED', [...accTool.values()]);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', { type: 'normal', messages: [{ role: 'system', content: '幽暗森林终年雾气弥漫。' }] });
    const toolReply = { is_user: false, mes: '先调工具查一下', swipe_id: 0, swipes: ['先调工具查一下'], swipe_info: [{ extra: {} }] };
    h.chat.push(toolReply);
    const toolReplyIdx = h.chat.length - 1;
    await h.emitEvent('MESSAGE_RECEIVED', toolReplyIdx, 'normal');
    // 紧接着触发工具续轮：撤回中间提交，续轮完成后再正式落盘
    await h.emitEvent('TOOL_CALLS_PERFORMED');
    assert.equal(toolReply.extra?.wsm?.d, undefined, '工具续轮中间消息应撤回暂态提交');
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', { type: 'normal', messages: [{ role: 'system', content: '幽暗森林终年雾气弥漫。' }] });
    toolReply.mes = '工具查询完毕：森林北侧有哨塔。';
    toolReply.swipes[0] = toolReply.mes;
    await h.emitEvent('MESSAGE_RECEIVED', toolReplyIdx, 'normal');
    assert.deepEqual(manager.inspectFloor(toolReplyIdx).confirmed.map(x => [x.world, Number(x.uid)]), [['测试书', 1]]);

    // 切换生成新备选 (swipe)：新备选未注入任何条目时，不应沿用备选 1 的森林名单，而切回备选 1 仍能看到原名单
    toolReply.swipes.push('');
    toolReply.swipe_info.push({ extra: structuredClone(toolReply.swipe_info[0].extra) });
    toolReply.swipe_id = 1;
    toolReply.extra = structuredClone(toolReply.swipe_info[0].extra);
    await h.emitEvent('GENERATION_STARTED', 'swipe', {}, false);
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [] });
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: new Map() }, state: { next: 0, loopCount: 0 } });
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', { type: 'swipe', messages: [{ role: 'user', content: '询问森林情报' }] });
    toolReply.mes = '另一条完全未触发世界书的备选回复。';
    toolReply.swipes[1] = toolReply.mes;
    await h.emitEvent('MESSAGE_RECEIVED', toolReplyIdx, 'swipe');

    assert.equal(manager.inspectFloor(toolReplyIdx).confirmed.length, 0, '新备选不得沿用旧备选注入名单');
    // 切回 swipe 0
    toolReply.swipe_id = 0;
    toolReply.mes = toolReply.swipes[0];
    toolReply.extra = structuredClone(toolReply.swipe_info[0].extra);
    await h.emitEvent('MESSAGE_SWIPED', toolReplyIdx);
    assert.deepEqual(manager.inspectFloor(toolReplyIdx).confirmed.map(x => [x.world, Number(x.uid)]), [['测试书', 1]]);
});

test('D01：预览、取消、再预览无副作用；优先保留某人+临时仅补另一人资料发送（不附加登场要求），正式请求生效且下一轮自动恢复', async () => {
    const bookEntries = [
        { world: '角色书', uid: 10, comment: '甲角色', key: ['甲'], content: '甲角色详细资料。', disable: false, constant: false },
        { world: '角色书', uid: 11, comment: '乙角色', key: ['乙'], content: '乙角色详细资料。', disable: false, constant: false },
        { world: '角色书', uid: 12, comment: '丙未提及', key: ['丙专属词'], content: '丙角色背景设定。', disable: false, constant: false },
    ];
    const h = createSwitchTestHost({
        listHook: async () => ({ books: ['角色书'], entries: structuredClone(bookEntries) }),
    });
    h.extensionSettings.worldbook_switch_manager.capLimit = 1;
    h.extensionSettings.worldbook_switch_manager.capAiMinHits = 1;
    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    const manager = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_switch').instance.manager;
    await manager.refresh();

    // 用户消息提到「甲甲」（2次）与「乙」（1次），默认 capLimit=1 时原本甲排第 1、乙因名额不足跳过
    h.chat.push({ is_user: true, mes: '甲甲今天去见了乙。' });

    // 1) 第一次预览：甲保留，乙因名额跳过，不产生真实请求或聊天改动
    const chatSnapshotBefore = structuredClone(h.chat);
    const prev1 = await manager.previewNextTurn();
    assert.deepEqual(prev1.greenKept.map(x => Number(x.uid)), [10]);
    assert.deepEqual(prev1.capSkipped.map(x => Number(x.uid)), [11]);
    assert.deepEqual(h.chat, chatSnapshotBefore);

    // 2) 配置干预后点击「取消」：不写入聊天，再预览仍回到默认结果
    const sc = manager.chatIdentity;
    manager.interventionService.setPlan(sc, p => {
        p.excludeKeys.push(entryKey('角色书', 10));
    });
    manager.interventionService.cancelPlan(sc, { setExtensionPrompt: manager.context().setExtensionPrompt });
    assert.equal(manager.interventionService.hasActivePlan(sc), false);
    const prev2 = await manager.previewNextTurn();
    assert.deepEqual(prev2.greenKept.map(x => Number(x.uid)), [10]);

    // 3) 正式设置本轮临时干预：优先保留「乙(11)」+ 单次临时加入未触发的「丙(12)」且选择「仅补资料 (lore_only)」
    manager.interventionService.setPlan(sc, p => {
        p.remainingRounds = 1;
        p.totalRounds = 1;
        p.priorityKeys.push(entryKey('角色书', 11));
        p.forceAdd[entryKey('角色书', 12)] = { mode: 'lore_only', title: '丙未提及' };
    });

    const prev3 = await manager.previewNextTurn();
    assert.deepEqual(prev3.greenKept.map(x => Number(x.uid)), [11], '优先保留的乙应在绿灯竞争中胜出');
    assert.deepEqual(prev3.capSkipped.map(x => Number(x.uid)), [10], '原本排第一的甲因名额让位给优先保留的乙而跳过');
    assert.deepEqual(prev3.forceAddedPredicted.map(x => Number(x.uid)), [12]);
    assert.ok(prev3.addedInterventionChars > 0);

    // 发起正式生成：验证「仅补资料」不会附加登场写作要求 (WSM_GUIDE_PROMPT_KEY 为空字符串)！
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    assert.equal(manager.context().extensionPrompts[WSM_GUIDE_PROMPT_KEY], '', '仅补充资料模式严禁附加登场写作要求');

    const liveEntries = structuredClone(bookEntries);
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: liveEntries });
    assert.equal(liveEntries[2].constant, true, '未触发的丙在本次请求的副本上被临时标记为注入');
    assert.equal(bookEntries[2].constant, false, '原世界书数据绝不被修改');

    const accepted = new Map([
        ['角色书:10', liveEntries[0]],
        ['角色书:11', liveEntries[1]],
        ['角色书:12', liveEntries[2]],
    ]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: accepted }, state: { next: 0, loopCount: 0 } });
    assert.equal(accepted.has('角色书:11'), true, '优先保留的乙保留');
    assert.equal(accepted.has('角色书:12'), true, '临时加入的丙保留');
    assert.equal(accepted.has('角色书:10'), false, '甲因名额上限跳过');

    await h.emitEvent('WORLD_INFO_ACTIVATED', [...accepted.values()]);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', {
        type: 'normal',
        messages: [{ role: 'system', content: '乙角色详细资料。\n丙角色背景设定。' }],
    });
    h.chat.push({ is_user: false, mes: '乙在街角停下脚步。' });
    const replyIdx = h.chat.length - 1;
    await h.emitEvent('MESSAGE_RECEIVED', replyIdx, 'normal');

    const roundInfo = manager.inspectFloor(replyIdx);
    assert.deepEqual(roundInfo.confirmed.map(x => Number(x.uid)).sort(), [11, 12]);
    assert.ok(roundInfo.confirmed.some(x => /临时加入（仅补资料）/.test(x.reason)));
    assert.ok(roundInfo.confirmed.some(x => /临时优先保留/.test(x.reason)));

    // 4) 下一轮自动恢复：干预计划已自动到期清除
    assert.equal(manager.interventionService.hasActivePlan(sc), false);
    const nextRoundEntries = structuredClone(bookEntries);
    h.chat.push({ is_user: true, mes: '新的一轮甲甲继续行动。' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: nextRoundEntries });
    assert.equal(nextRoundEntries[2].constant, false, '下一轮丙恢复普通未触发状态');
});

test('D02：星期日日期误触发直接证据识别、撤销后再次标记、明确分母且默认导出不带聊天正文；关注角色长文缺席统计', async () => {
    const bookEntries = [
        { world: '星穹书', uid: 77, comment: '星期日（角色）', key: ['星期日'], content: '星期日是匹诺康尼橡木家系家主。', disable: false, constant: false },
        { world: '星穹书', uid: 88, comment: '知更鸟', key: ['知更鸟', '小鸟'], content: '知更鸟是闻名银河的歌者。', disable: false, constant: false },
    ];
    const h = createSwitchTestHost({
        listHook: async () => ({ books: ['星穹书'], entries: structuredClone(bookEntries) }),
    });
    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    const manager = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_switch').instance.manager;
    await manager.refresh();

    // 第 0 楼：早期提及过知更鸟，且该楼无插件记录（测试未知注入统计）
    h.chat.push({ is_user: false, mes: '知更鸟在舞台上唱完最后一首歌后暂别众人。' });

    // 第 1-2 楼：普通日常日期提到「今天是星期日」，误触发了角色「星期日(77)」
    h.chat.push({ is_user: true, mes: '今天是星期日，街上的面包店打折。' });
    await h.emitEvent('GENERATION_STARTED', 'normal', {}, false);
    const live = structuredClone(bookEntries);
    await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: live });
    const acc = new Map([['星穹书:77', live[0]]]);
    await h.emitEvent('WORLDINFO_SCAN_DONE', { activated: { entries: acc }, state: { next: 0, loopCount: 0 } });
    await h.emitEvent('WORLD_INFO_ACTIVATED', [...acc.values()]);
    await h.emitEvent('CHAT_COMPLETION_SETTINGS_READY', {
        type: 'normal',
        messages: [{ role: 'system', content: live[0].content }, { role: 'user', content: h.chat[1].mes }],
    });
    const longChapter = '清晨的阳光洒在石板路上，人们排队买着刚出炉的可颂。'.repeat(120); // ~3000 正文字，完全没提知更鸟
    h.chat.push({ is_user: false, mes: longChapter + '\n<note>作者备忘：知更鸟下章再出场</note>' });
    const replyIdx = h.chat.length - 1;
    await h.emitEvent('MESSAGE_RECEIVED', replyIdx, 'normal');

    // 1) 检查星期日误触发的直接证据链（来源楼层 #1、命中词「星期日」、短上下文）
    const ev = manager.inspectEntryTriggerEvidence(replyIdx, '星穹书', 77);
    assert.equal(ev.evidenceLevel, 'direct');
    assert.deepEqual(ev.matchedKeys, ['星期日']);
    assert.equal(ev.matches[0].sourceFloor, 1);
    assert.match(ev.matches[0].contextSnippet, /今天是【星期日】/);

    // 标记误触发 -> 撤销 -> 再次标记
    const sc = manager.chatIdentity;
    const marked1 = manager.interventionService.markFalseTrigger({
        scope: sc,
        mesId: replyIdx,
        swipeId: 0,
        world: '星穹书',
        uid: 77,
        title: '星期日（角色）',
        matchedKeys: ev.matchedKeys,
        evidenceLevel: ev.evidenceLevel,
        contextSnippet: ev.matches[0].contextSnippet,
        note: '普通星期日期误触发角色词条',
    });
    assert.equal(manager.interventionService.unmarkFalseTrigger(marked1.id), true);
    assert.equal(
        manager.interventionService.buildFalseTriggerReport({ chat: h.chat, scope: sc }).payload.totalActiveFalseTriggers,
        0,
    );

    // 再次标记
    manager.interventionService.markFalseTrigger({
        scope: sc,
        mesId: replyIdx,
        swipeId: 0,
        world: '星穹书',
        uid: 77,
        title: '星期日（角色）',
        matchedKeys: ev.matchedKeys,
        evidenceLevel: ev.evidenceLevel,
        contextSnippet: ev.matches[0].contextSnippet,
        note: '再次确认日期误触发',
    });

    // 验证指标分母明确（已记录回复楼层中已确认注入 1 次 -> 1/1 = 100%），且默认导出完全不带聊天正文！
    const reportDefault = manager.interventionService.buildFalseTriggerReport({ chat: h.chat, scope: sc, includeQuotes: false });
    assert.equal(reportDefault.payload.includesChatSnippets, false);
    assert.ok(!reportDefault.json.includes('面包店打折'), '默认导出绝不能包含聊天原文');
    assert.equal(reportDefault.payload.entries[0].falseTriggerCount, 1);
    assert.equal(reportDefault.payload.entries[0].denominatorConfirmedInjections, 1);
    assert.equal(reportDefault.payload.entries[0].falseTriggerRate, 1);

    // 2) 关注角色「知更鸟」长文缺席统计：<note> 里的备忘不计入正文提及！区分正文提及、间隔字量、实际确认注入与未知楼层，零模型调用
    manager.interventionService.upsertWatchedCharacter({
        name: '知更鸟',
        aliases: ['小鸟'],
        linkedEntries: [['星穹书', '88']],
        remindAfterRounds: 1,
        remindAfterBodyChars: 1000,
    });
    const watched = await manager.computeWatchedCharacters();
    assert.equal(watched.length, 1);
    const robin = watched[0];
    assert.equal(robin.mentionOccurrences, 1, '仅第 0 楼正文计入，第 2 楼 <note> 内文字不计为正文提及');
    assert.equal(robin.lastMentionFloor, 0);
    assert.equal(robin.roundsSinceLastMention, 1);
    assert.ok(robin.bodyCharsSinceLastMention >= 2800);
    assert.equal(robin.confirmedInjectCount, 0);
    assert.equal(robin.unknownInjectFloorCount, 1, '第 0 楼无 wsm 记录应明确统计为未知注入楼层');
    assert.equal(robin.shouldRemind, true);
    assert.match(robin.reminderNote, /提及≠在场发言/);
});

test('临时加入只用于启用中的正式回合，后台、预演和停用期间不得带入计划或写作要求', async () => {
    const h = createSwitchTestHost();
    await h.kernel.start();
    await h.kernel.setModuleEnabled('worldbook_switch', true);
    const manager = h.kernel.getActiveInstances().find(x => x.id === 'worldbook_switch').instance.manager;
    h.chat.push({ is_user: true, mes: '测试普通请求。' });
    const scope = manager.chatIdentity;
    manager.interventionService.setPlan(scope, plan => {
        plan.remainingRounds = plan.totalRounds = 1;
        plan.forceAdd[entryKey('书', 7)] = { mode: 'guide_appear', title: '临时角色' };
    });
    for (const [type, dryRun, enabled, apply] of [
        ['quiet', false, true, false], ['impersonate', false, true, false],
        ['normal', true, true, false], ['normal', false, false, false],
        ['normal', false, true, true],
    ]) {
        manager.settings.enabled = enabled;
        const entry = { world: '书', uid: 7, key: ['临时角色'], constant: false, disable: false };
        await h.emitEvent('GENERATION_STARTED', type, {}, dryRun);
        await h.emitEvent('WORLDINFO_ENTRIES_LOADED', { all: [entry] });
        assert.equal(entry.constant, apply, type);
        assert.equal(Boolean(manager.context().extensionPrompts[WSM_GUIDE_PROMPT_KEY]), apply, type);
        await h.emitEvent('GENERATION_ENDED');
        assert.equal(manager.interventionService.hasActivePlan(scope), true);
    }
    await h.kernel.stop();
});

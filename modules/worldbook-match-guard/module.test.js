import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventBindings } from '../../core/event-bindings.js';
import { createWorkbenchKernel } from '../../core/kernel.js';
import {
    CHAT_META_KEY,
    entryKey,
    evaluateScanDone,
    filterLoadedEntriesByScope,
    normalizeSettings,
} from './core.js';

function makeEntry(world, uid, comment, key, extra = {}) {
    return { world, uid, comment, key, disable: false, constant: false, vectorized: false, ...extra };
}

function runGuard({ entries, chat, settings = {}, chatMeta = { workScope: [], namePins: {} }, scanOptions = { scanDepth: 4 }, hostHints = [] }) {
    return evaluateScanDone({
        acceptedEntries: entries,
        allLoadedEntries: entries,
        chat,
        settings: normalizeSettings(settings),
        chatMeta,
        scanOptions,
        hostHints,
    });
}

test('中文全词边界：女仆不误触女仆长，米娅不误触阿米娅，白雪不误触白雪公主，可可不误触热可可', () => {
    const entries = [
        makeEntry('all', 1, '女仆', ['女仆']),
        makeEntry('all', 2, '[尘白禁区] 米娅', ['米娅']),
        makeEntry('all', 3, '[明日方舟] 阿米娅', ['阿米娅']),
        makeEntry('all', 4, '[碧蓝航线] 白雪', ['白雪']),
        makeEntry('all', 5, '[妮姬] 白雪公主', ['白雪公主']),
        makeEntry('all', 6, '[妮姬] 可可', ['可可']),
        makeEntry('all', 7, '[原神] 胡桃', ['胡桃']),
    ];

    // 1. 仅出现复合词 → 子词全部拦截
    const r1 = runGuard({
        entries: [entries[0], entries[1], entries[2], entries[3], entries[4], entries[5]],
        chat: [{ mes: '女仆长走了过来，阿米娅和白雪公主正在喝热可可。', is_user: true }],
    });
    assert.ok(r1.dropKeys.has(entryKey('all', 1)), '女仆 should be blocked by 女仆长');
    assert.ok(r1.dropKeys.has(entryKey('all', 2)), '米娅 should be blocked by 阿米娅');
    assert.ok(r1.dropKeys.has(entryKey('all', 3)) === false, '阿米娅 should stay');
    assert.ok(r1.dropKeys.has(entryKey('all', 4)), '白雪 should be blocked by 白雪公主');
    assert.ok(r1.dropKeys.has(entryKey('all', 5)) === false, '白雪公主 should stay');
    assert.ok(r1.dropKeys.has(entryKey('all', 6)), '可可 should be blocked by 热可可');

    // 2. 独立出现角色名 / 带常规称谓 → 正常放行
    const r2 = runGuard({
        entries: [entries[0], entries[1], entries[3], entries[5], entries[6]],
        chat: [{ mes: '女仆端来红茶，我去找米娅和白雪聊聊，可可端上蛋包饭，胡桃小姐笑了笑。', is_user: true }],
    });
    assert.equal(r2.dropKeys.size, 0, `expected 0 drops, got ${[...r2.dropKeys]}`);
});

test('自身长别名不自锁，外部触发/蓝灯/正则关键词不被误删', () => {
    const entries = [
        makeEntry('all', 1, '[碧蓝航线] 约克城II', ['约克城', '约克城II']),
        makeEntry('all', 2, '[测试] 蓝灯条目', ['女仆'], { constant: true }),
        makeEntry('all', 3, '[测试] 正则条目', ['/女仆/']),
        makeEntry('all', 4, '[测试] 角色卡描述触发条目', ['米娅']),
        makeEntry('all', 5, '[测试] 英文短词', ['A2']),
    ];

    const r = runGuard({
        entries,
        chat: [{ mes: '约克城II出击，女仆长看着A20型号机体。', is_user: true }],
    });
    assert.equal(r.dropKeys.has(entryKey('all', 1)), false, '约克城II must not self-block');
    assert.equal(r.dropKeys.has(entryKey('all', 2)), false, 'constant entry must never drop');
    assert.equal(r.dropKeys.has(entryKey('all', 3)), false, 'regex match must never drop');
    assert.equal(r.dropKeys.has(entryKey('all', 4)), false, 'non-chat trigger (rawHit=false) must never drop');
    assert.equal(r.dropKeys.has(entryKey('all', 5)), true, 'A2 should not match inside A20');
});

test('跨作品主名消歧：专属词 > 本聊天固定偏好 > 上下文；联动同角色自动放行；普通无标签条目不受影响', () => {
    const huTaoGenshin = makeEntry('all', 10, '[原神] 胡桃', ['胡桃', '原神胡桃', '往生堂']);
    const huTaoNikke = makeEntry('all', 11, '[妮姬] 胡桃', ['胡桃', '妮姬胡桃', 'Walnut']);
    const zhongli = makeEntry('all', 12, '[原神] 钟离', ['钟离']);
    const b2Az = makeEntry('all', 20, '[碧蓝航线] 2B', ['2B', '寄叶二号B型']);
    const b2Pgr = makeEntry('all', 21, '[战双帕弥什] 2B', ['2B', '寄叶二号B型']);
    const plain = makeEntry('other', 30, '普通角色', ['普通角色']);

    // 1. 命中专属词直接胜出
    const rUnique = runGuard({
        entries: [huTaoGenshin, huTaoNikke, plain],
        chat: [{ mes: '我在往生堂找胡桃。', is_user: true }],
    });
    assert.equal(rUnique.dropKeys.has(entryKey('all', 10)), false);
    assert.equal(rUnique.dropKeys.has(entryKey('all', 11)), true);
    assert.equal(rUnique.dropKeys.has(entryKey('other', 30)), false);

    // 2. 仅裸名撞车 → 按当前上下文所属作品胜出
    const rCtx = runGuard({
        entries: [huTaoGenshin, huTaoNikke, zhongli],
        chat: [{ mes: '钟离喝茶，胡桃跑了过来。', is_user: true }],
    });
    assert.equal(rCtx.dropKeys.has(entryKey('all', 10)), false);
    assert.equal(rCtx.dropKeys.has(entryKey('all', 11)), true);
    assert.equal(rCtx.disambiguated[0]?.reason, '当前作品上下文');

    // 3. 本聊天固定偏好优先级高于上下文与默认顺序
    const rPin = runGuard({
        entries: [huTaoGenshin, huTaoNikke, zhongli],
        chat: [{ mes: '钟离喝茶，胡桃跑了过来。', is_user: true }],
        chatMeta: { workScope: [], namePins: { '胡桃': '妮姬' } },
    });
    assert.equal(rPin.dropKeys.has(entryKey('all', 11)), false);
    assert.equal(rPin.dropKeys.has(entryKey('all', 10)), true);
    assert.equal(rPin.disambiguated[0]?.reason, '本聊天固定偏好');

    // 4. 联动白名单默认放行共存
    const rCollab = runGuard({
        entries: [b2Az, b2Pgr],
        chat: [{ mes: '2B 准备好了。', is_user: true }],
    });
    assert.equal(rCollab.dropKeys.has(entryKey('all', 20)), false);
    assert.equal(rCollab.dropKeys.has(entryKey('all', 21)), false);
});

test('可选按聊天作品范围过滤：仅内存禁用非勾选作品的 [作品名] 条目，不影响无前缀普通条目', () => {
    const payload = {
        all: [
            makeEntry('all', 1, '[原神] 胡桃', ['胡桃']),
            makeEntry('all', 2, '[妮姬] 胡桃', ['胡桃']),
            makeEntry('other', 3, '酒馆通用设定', ['通用']),
        ],
    };
    const res = filterLoadedEntriesByScope(payload, { workScope: ['原神'], namePins: {} });
    assert.deepEqual(res.discoveredWorks, ['妮姬', '原神']);
    assert.equal(res.scopeBlockedCount, 1);
    assert.equal(payload.all[0].disable, false);
    assert.equal(payload.all[1].disable, true);
    assert.equal(payload.all[2].disable, false);
});

test('kernel 集成：kind=passive 默认关闭不加载，开启后在 WORLDINFO_SCAN_DONE 尾序绿灯上限之前执行并干净清理', async () => {
    const listeners = new Map();
    const orderLog = [];
    const ctx = {
        eventTypes: {
            WORLDINFO_ENTRIES_LOADED: 'WORLDINFO_ENTRIES_LOADED',
            WORLDINFO_SCAN_DONE: 'WORLDINFO_SCAN_DONE',
            CHAT_CHANGED: 'CHAT_CHANGED',
            WORLDINFO_UPDATED: 'WORLDINFO_UPDATED',
            WORLDINFO_SETTINGS_UPDATED: 'WORLDINFO_SETTINGS_UPDATED',
        },
        chat: [{ mes: '女仆长走了过来，然后胡桃出现了。', is_user: true }],
        chatMetadata: { [CHAT_META_KEY]: { workScope: [], namePins: { '胡桃': '妮姬' } } },
        worldInfoDepth: 4,
        worldInfoMaxRecursionSteps: 0,
        worldInfoCaseSensitive: false,
        saveMetadataDebounced: () => {},
    };
    const settings = { modules: {}, moduleData: {} };
    const kernel = createWorkbenchKernel({
        host: {
            ...createEventBindings({
                on(ev, fn) {
                    const list = listeners.get(ev) || [];
                    list.push(fn);
                    listeners.set(ev, list);
                },
                removeListener(ev, fn) {
                    listeners.set(ev, (listeners.get(ev) || []).filter(item => item !== fn));
                },
                makeLast(ev, fn) {
                    this.removeListener(ev, fn);
                    this.on(ev, fn);
                },
            }),
            registerFunctionTool: () => {},
            unregisterFunctionTool: () => {},
            getContext: () => ctx,
        },
        getSettings: () => settings,
        saveSettings: () => {},
    });

    kernel.registerModule({
        id: 'worldbook_match_guard',
        title: '中文全词与同名防撞',
        kind: 'passive',
        defaultEnabled: false,
        load: () => import('./index.js'),
    });
    kernel.registerModule({
        id: 'tail_cap_mock',
        title: '模拟绿灯上限',
        kind: 'active',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                modCtx.onEvent('WORLDINFO_SCAN_DONE', args => {
                    orderLog.push(`cap:${args.activated.entries.size}`);
                }, { last: true });
                return {};
            },
        }),
    });

    await kernel.start();
    const stateBefore = kernel.getModuleStates().find(s => s.id === 'worldbook_match_guard');
    assert.equal(stateBefore.kind, 'passive');
    assert.equal(stateBefore.status, 'disabled');

    const originalScanHandlers = [...listeners.get('WORLDINFO_SCAN_DONE')];
    assert.equal(await kernel.setModuleEnabled('worldbook_match_guard', true), true);

    const eMaid = makeEntry('all', 1, '女仆', ['女仆']);
    const eHtG = makeEntry('all', 2, '[原神] 胡桃', ['胡桃']);
    const eHtN = makeEntry('all', 3, '[妮姬] 胡桃', ['胡桃']);
    const payload = { all: [eMaid, eHtG, eHtN] };
    for (const h of listeners.get('WORLDINFO_ENTRIES_LOADED') || []) h(payload);

    const accepted = new Map([
        ['all:1', eMaid],
        ['all:2', eHtG],
        ['all:3', eHtN],
    ]);
    // Dispatch in registration order, as the host does. Never sort in the test.
    for (const h of listeners.get('WORLDINFO_SCAN_DONE')) h({ activated: { entries: accepted }, state: { next: 0, loopCount: 0 } });

    assert.deepEqual([...accepted.keys()], ['all:3'], 'only pinned [妮姬] 胡桃 should survive');
    assert.deepEqual(orderLog, ['cap:1'], 'guard must run before { last: true } green cap');

    await kernel.setModuleEnabled('worldbook_match_guard', false);
    assert.equal((listeners.get('WORLDINFO_ENTRIES_LOADED') || []).length, 0);
    assert.deepEqual(listeners.get('WORLDINFO_SCAN_DONE'), originalScanHandlers);
    await kernel.stop();
    assert.equal(listeners.get('WORLDINFO_SCAN_DONE').length, 0);
});

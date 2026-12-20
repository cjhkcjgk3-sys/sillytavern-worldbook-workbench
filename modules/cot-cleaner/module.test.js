import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchKernel } from '../../core/kernel.js';
import {
    applyCotCleanupBatch,
    buildBackupJsonPayload,
    DEFAULT_COT_TAGS,
    normalizeSettings,
    scanChatLeadingCot,
    scanLeadingXmlBlocks,
    undoCotCleanupBatch,
} from './core.js';

test('scanLeadingXmlBlocks：严格只删开头成对标签，兼容嵌套/连续/中文/冒号/属性引号，绝不碰正文中间或末尾', () => {
    // 1. 单个开头 + BOM + 空白
    const s1 = scanLeadingXmlBlocks('\uFEFF \n<think>\n先思考一下。\n</think>\n\n正式正文开始。');
    assert.equal(s1.blocks.length, 1);
    assert.equal(s1.unclosedTag, null);
    assert.equal(s1.afterRaw, '正式正文开始。');

    // 2. 连续多个开头标签 + 同名嵌套 + 属性里含 >
    const s2 = scanLeadingXmlBlocks('<think note="a > b">外层<think>内层</think>外层完</think>\n<analysis>分析</analysis>\n正文在这里。');
    assert.equal(s2.blocks.length, 2);
    assert.deepEqual(s2.blocks.map(b => b.tag), ['think', 'analysis']);
    assert.equal(s2.afterRaw, '正文在这里。');

    // 3. 中文与冒号标签
    const s3 = scanLeadingXmlBlocks('<seed:think>s</seed:think>\n<思考>c</思考>\n真正正文内容。', ['seed:think', '思考']);
    assert.equal(s3.blocks.length, 2);
    assert.equal(s3.afterRaw, '真正正文内容。');

    // 4. 正文中间与末尾的同名标签必须完全忽略！
    const midText = '正文开头第一句。<think>这是剧情里出现的标签</think>正文结尾。';
    const s4 = scanLeadingXmlBlocks(midText);
    assert.equal(s4.blocks.length, 0);
    assert.equal(s4.afterRaw, midText);

    // 5. 未闭合标签阻断
    const s5 = scanLeadingXmlBlocks('<think>这里忘了闭合，后面全是正文。');
    assert.equal(s5.blocks.length, 0);
    assert.equal(s5.unclosedTag, 'think');

    // 6. 未在白名单的开头成对标签仅作只读发现提示
    const s6 = scanLeadingXmlBlocks('<planning>计划内容</planning>\n正文内容。');
    assert.equal(s6.blocks.length, 0);
    assert.equal(s6.unknownLeadingTag, 'planning');
});

test('scanChatLeadingCot：五大安全红线拦截（用户消息、未闭合、删空、display_text、未知标签不自动选）', () => {
    const chat = [
        { is_user: true, mes: '<think>用户写的设定</think>\n你好' },
        { is_user: false, swipe_id: 0, mes: '<think>正常思考</think>\n她推开木门走了进来。', extra: { reasoning: '原生思考' } },
        { is_user: false, swipe_id: 0, mes: '<think>没有闭合的思考\n正文内容。' },
        { is_user: false, swipe_id: 0, mes: '<think>整楼都在标签里</think>  \n' },
        { is_user: false, swipe_id: 0, mes: '<think>缓存副本</think>\n这是一段很长的正文。', extra: { display_text: '插件渲染文本' } },
        { is_user: false, swipe_id: 0, mes: '<planning>未知标签</planning>\n这是正常正文。' },
    ];
    const scan = scanChatLeadingCot({ scope: 'c1', chat, settings: { tags: [...DEFAULT_COT_TAGS], minRemainingChars: 5 } });
    assert.equal(scan.userOrSystemSkipped, 1);
    assert.equal(scan.nativeReasoningCount, 1);
    assert.equal(scan.hitCount, 4);
    assert.equal(scan.safeCount, 1);
    assert.equal(scan.blockedCount, 3);
    assert.deepEqual(scan.items.filter(x => x.safe).map(x => x.mesId), [1]);
    assert.deepEqual(scan.unknownTags, [{ tag: 'planning', count: 1 }]);
    assert.equal(scan.items.find(x => x.mesId === 2)?.selected, false);
    assert.equal(scan.items.find(x => x.mesId === 3)?.selected, false);
    assert.equal(scan.items.find(x => x.mesId === 4)?.selected, false);
});

test('applyCotCleanupBatch & undoCotCleanupBatch：备选隔离、原生字段默认保留/可选清空、保存失败全量回滚与撤销冲突保护', async () => {
    const orig1 = '<think>思考1</think>\n第一楼正文内容在这里。';
    const otherSwipe = '<think>另一备选</think>\n不能碰我。';
    const orig2 = '<cot>思考2</cot>\n第二楼正文内容在这里。';
    const chat = [
        { is_user: true, mes: '你好' },
        { is_user: false, swipe_id: 0, mes: orig1, swipes: [orig1, otherSwipe], extra: { reasoning: '保留的原生思考' } },
        { is_user: false, swipe_id: 0, mes: orig2, swipes: [orig2] },
    ];

    const scan = scanChatLeadingCot({ scope: 'chat-a', chat });
    const backup = buildBackupJsonPayload(scan, [1, 2]);
    assert.equal(backup.entryCount, 2);
    assert.equal(backup.entries[0].beforeRaw, orig1);

    // 跨聊天拒绝
    const cross = await applyCotCleanupBatch({
        scanResult: scan,
        selectedMesIds: [1, 2],
        currentScope: 'chat-b',
        chat,
    });
    assert.equal(cross.ok, false);
    assert.equal(cross.code, 'CHAT_SWITCHED');

    // 保存失败全量回滚
    const failRes = await applyCotCleanupBatch({
        scanResult: scan,
        selectedMesIds: [1, 2],
        currentScope: 'chat-a',
        chat,
        clearNativeReasoning: false,
        saveChat: async () => { throw new Error('disk full'); },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'SAVE_FAILED');
    assert.equal(chat[1].mes, orig1);
    assert.equal(chat[2].mes, orig2);

    // 默认不动 extra.reasoning，不动未选中 swipe
    const okRes = await applyCotCleanupBatch({
        scanResult: scan,
        selectedMesIds: [1, 2],
        currentScope: 'chat-a',
        chat,
        clearNativeReasoning: false,
        saveChat: async () => {},
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.appliedCount, 2);
    assert.equal(chat[1].mes, '第一楼正文内容在这里。');
    assert.equal(chat[1].swipes[1], otherSwipe);
    assert.equal(chat[1].extra.reasoning, '保留的原生思考');
    assert.equal(chat[2].mes, '第二楼正文内容在这里。');

    // 若其中一楼清理后又被编辑，撤销时只还原未冲突的楼层
    chat[2].mes = '用户刚改了第二楼';
    const undoPartial = await undoCotCleanupBatch({
        undoRecord: okRes.undoRecord,
        currentScope: 'chat-a',
        chat,
        saveChat: async () => {},
    });
    assert.equal(undoPartial.ok, true);
    assert.equal(undoPartial.restoredCount, 1);
    assert.equal(undoPartial.conflicts.length, 1);
    assert.equal(chat[1].mes, orig1);
    assert.equal(chat[2].mes, '用户刚改了第二楼');

    // 测试可选清空 extra.reasoning 并完整撤销恢复
    const scan2 = scanChatLeadingCot({ scope: 'chat-a', chat });
    const clearRes = await applyCotCleanupBatch({
        scanResult: scan2,
        selectedMesIds: [1],
        currentScope: 'chat-a',
        chat,
        clearNativeReasoning: true,
        saveChat: async () => {},
    });
    assert.equal(clearRes.ok, true);
    assert.equal(chat[1].extra.reasoning, '');
    const undoClear = await undoCotCleanupBatch({
        undoRecord: clearRes.undoRecord,
        currentScope: 'chat-a',
        chat,
        saveChat: async () => {},
    });
    assert.equal(undoClear.ok, true);
    assert.equal(chat[1].extra.reasoning, '保留的原生思考');
    assert.equal(chat[1].mes, orig1);
});

test('normalizeSettings & kernel 生命周期：默认关闭零监听，停用后无残留', async () => {
    const cfg = normalizeSettings({ tags: '<Think>, 思考, think, !bad!', minRemainingChars: 0 });
    assert.deepEqual(cfg.tags, ['think', '思考']);
    assert.equal(cfg.minRemainingChars, 5);
    assert.equal(cfg.clearNativeReasoning, false);

    const listeners = new Map();
    const store = { modules: {} };
    const kernel = createWorkbenchKernel({
        host: {
            onEvent: (name, fn) => {
                if (!listeners.has(name)) listeners.set(name, new Set());
                listeners.get(name).add(fn);
            },
            offEvent: (name, fn) => listeners.get(name)?.delete(fn),
            registerFunctionTool: () => {},
            unregisterFunctionTool: () => {},
            mountPanel: () => {},
            unmountPanel: () => {},
            loadStyle: () => {},
            unloadStyle: () => {},
            getContext: () => ({ chat: [], eventTypes: { CHAT_CHANGED: 'cc' }, eventSource: { emit: () => {} } }),
            hostApis: { storage: { getItem: () => null, setItem: () => {} } },
        },
        getSettings: () => store,
        saveSettings: () => {},
    });
    kernel.registerModule({
        id: 'cot_cleaner',
        title: '思维链批量清理',
        kind: 'passive',
        defaultEnabled: false,
        load: () => import('./index.js'),
    });
    await kernel.start();
    assert.equal(kernel.getModuleStates()[0].status, 'disabled');
    assert.equal(listeners.size, 0);

    await kernel.setModuleEnabled('cot_cleaner', true);
    assert.equal(listeners.get('cc')?.size, 1);

    await kernel.setModuleEnabled('cot_cleaner', false);
    assert.equal(listeners.get('cc')?.size, 0);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createAnchor, locateOccurrenceInRaw } from '../../core/text-anchor.js';
import {
    computeQuickEditReplacement,
    createLocalRewriteController,
    DEFAULT_QUICK_EDIT_SETTINGS,
    normalizeQuickEditSettings,
    parseNumberedRewriteResponse,
    REQ_PROMPT_KEY,
    REWRITE_STORAGE_KEY,
    shouldConfirmQuickDelete,
} from './core.js';

const REPLACE_CASE = JSON.parse(
    fs.readFileSync(new URL('../../test-fixtures/wbw-1214-cases.json', import.meta.url), 'utf8'),
).replace;

function memoryStorage() {
    const map = new Map();
    return {
        getItem: k => map.get(k) ?? null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: k => map.delete(k),
    };
}

test('B01：重复行样例只选中第 2 处，预览并确认附件提示后接受，未选中备选不变，模拟刷新后撤销逐字符匹配 original', async () => {
    const storage = memoryStorage();
    const ctrl1 = createLocalRewriteController({ storage });

    const otherSwipeText = '这是另一页备选回复，完全不能被改动。';
    const chat = [
        { is_user: true, mes: '开场' },
        {
            is_user: false,
            swipe_id: 0,
            mes: REPLACE_CASE.original,
            swipes: [REPLACE_CASE.original, otherSwipeText],
        },
    ];

    const hit2 = locateOccurrenceInRaw(REPLACE_CASE.original, REPLACE_CASE.target, REPLACE_CASE.occurrenceOneBased);
    assert.equal(hit2.ok, true);
    const anchor2 = createAnchor({
        scope: 'chat-b01',
        mesId: 1,
        swipeId: 0,
        rawText: REPLACE_CASE.original,
        rawStart: hit2.rawStart,
        rawEnd: hit2.rawEnd,
    });

    const prop = ctrl1.createProposal({
        scope: 'chat-b01',
        mesId: 1,
        swipeId: 0,
        rawText: chat[1].mes,
        items: [{ anchor: anchor2 }],
        mode: 'rewrite',
    });

    const modelRes = ctrl1.applyModelResponseToProposal(
        prop.proposalId,
        `<<<ITEM 1>>>\n${REPLACE_CASE.replacement}\n<<<END 1>>>`,
    );
    assert.equal(modelRes.ok, true);

    // 因为含有 <table>原样</table>，首次提交会提示核对附件可能失配，未经确认不静默写入
    const preCheck = await ctrl1.commitProposal({
        currentScope: 'chat-b01',
        chat,
        saveChat: async () => {},
        confirmAttachmentMismatch: false,
    });
    assert.equal(preCheck.ok, false);
    assert.equal(preCheck.needsConfirmation, true);
    assert.equal(chat[1].mes, REPLACE_CASE.original);

    // 用户确认保留原表格后写入
    const committed = await ctrl1.commitProposal({
        currentScope: 'chat-b01',
        chat,
        saveChat: async () => {},
        confirmAttachmentMismatch: true,
    });
    assert.equal(committed.ok, true);
    assert.equal(chat[1].mes, REPLACE_CASE.expected);
    assert.equal(chat[1].swipes[0], REPLACE_CASE.expected);
    assert.equal(chat[1].swipes[1], otherSwipeText, '其他备选版本必须完全不变');

    // 模拟刷新页面：重新从 storage 创建 ctrl2 并执行撤销
    const ctrl2 = createLocalRewriteController({ storage });
    assert.equal(ctrl2.state.history.length, 1);
    const histId = ctrl2.state.history[0].id;

    const undone = await ctrl2.undoHistory(histId, {
        currentScope: 'chat-b01',
        chat,
        saveChat: async () => {},
    });
    assert.equal(undone.ok, true);
    assert.equal(chat[1].mes, REPLACE_CASE.original);
    assert.equal(chat[1].swipes[0], REPLACE_CASE.original);
    assert.equal(chat[1].swipes[1], otherSwipeText);
});

test('B02：切聊天、换备选、改原文、缺号/重号/越界/空结果/乱序编号、重叠选区、部分拒绝与保存失败回滚恢复', async () => {
    // 1. 编号协议异常校验
    assert.equal(parseNumberedRewriteResponse('<<<ITEM 1>>>\n甲\n<<<END 1>>>', 2).ok, false, '缺号必须拒绝');
    assert.equal(
        parseNumberedRewriteResponse('<<<ITEM 1>>>\n甲\n<<<END 1>>>\n<<<ITEM 1>>>\n乙\n<<<END 1>>>', 2).ok,
        false,
        '重号必须拒绝',
    );
    assert.equal(parseNumberedRewriteResponse('<<<ITEM 3>>>\n甲\n<<<END 3>>>', 1).ok, false, '越界必须拒绝');
    assert.equal(parseNumberedRewriteResponse('<<<ITEM 1>>>\n   \n<<<END 1>>>', 1).ok, false, '空结果必须拒绝');

    // 乱序返回 #2 在前、#1 在后：按显式编号精确对号入座，绝不错写；若开启严格顺序模式也可显式拒绝
    const outOfOrder = parseNumberedRewriteResponse(
        '<<<ITEM 2>>>\n第二处新文\n<<<END 2>>>\n<<<ITEM 1>>>\n第一处新文\n<<<END 1>>>',
        2,
    );
    assert.equal(outOfOrder.ok, true);
    assert.deepEqual(outOfOrder.results, [
        { id: 1, replacement: '第一处新文' },
        { id: 2, replacement: '第二处新文' },
    ]);
    assert.equal(
        parseNumberedRewriteResponse(
            '<<<ITEM 2>>>\n第二处新文\n<<<END 2>>>\n<<<ITEM 1>>>\n第一处新文\n<<<END 1>>>',
            2,
            { rejectOutOfOrder: true },
        ).ok,
        false,
    );

    const storage = memoryStorage();
    const ctrl = createLocalRewriteController({ storage });
    const raw = '第一句太阳升起。\n第二句微风吹过。\n第三句门轻轻开了。';

    // 2. 重叠选区拒绝
    const aOverlap1 = createAnchor({ scope: 'chat-b02', mesId: 0, swipeId: 0, rawText: raw, rawStart: 0, rawEnd: 10 });
    const aOverlap2 = createAnchor({ scope: 'chat-b02', mesId: 0, swipeId: 0, rawText: raw, rawStart: 6, rawEnd: 16 });
    assert.throws(() => {
        ctrl.createProposal({
            scope: 'chat-b02',
            mesId: 0,
            swipeId: 0,
            rawText: raw,
            items: [{ anchor: aOverlap1 }, { anchor: aOverlap2 }],
        });
    }, /重叠/);

    // 3. 批量两处改写：拒绝第 1 项，只接受第 2 项；分别测试切聊天、换备选、改原文、保存失败后重试成功
    const a1 = createAnchor({ scope: 'chat-b02', mesId: 0, swipeId: 0, rawText: raw, rawStart: 0, rawEnd: 8 });
    const s2 = raw.indexOf('第二句微风吹过。');
    const a2 = createAnchor({ scope: 'chat-b02', mesId: 0, swipeId: 0, rawText: raw, rawStart: s2, rawEnd: s2 + 8 });

    const prop = ctrl.createProposal({
        scope: 'chat-b02',
        mesId: 0,
        swipeId: 0,
        rawText: raw,
        items: [{ anchor: a1 }, { anchor: a2 }],
    });
    ctrl.applyModelResponseToProposal(
        prop.proposalId,
        '<<<ITEM 2>>>\n第二句山风掠过树梢。\n<<<END 2>>>\n<<<ITEM 1>>>\n第一句朝阳跃出地平线。\n<<<END 1>>>',
    );
    // 用户拒绝第 1 项
    ctrl.setItemDecision(1, 'rejected');

    const chat = [{ is_user: false, swipe_id: 0, mes: raw, swipes: [raw, '备选二'] }];

    // 模拟切聊天
    const wrongChat = await ctrl.commitProposal({ currentScope: 'other-chat', chat, saveChat: async () => {} });
    assert.equal(wrongChat.ok, false);
    assert.equal(wrongChat.code, 'CHAT_SWITCHED');
    assert.equal(chat[0].mes, raw);

    // 模拟换备选
    chat[0].swipe_id = 1;
    const wrongSwipe = await ctrl.commitProposal({ currentScope: 'chat-b02', chat, saveChat: async () => {} });
    assert.equal(wrongSwipe.ok, false);
    assert.equal(wrongSwipe.code, 'SWIPE_CHANGED');
    chat[0].swipe_id = 0;

    // 模拟原文被外部修改
    chat[0].mes = raw + '（外部插入）';
    const modifiedErr = await ctrl.commitProposal({ currentScope: 'chat-b02', chat, saveChat: async () => {} });
    assert.equal(modifiedErr.ok, false);
    assert.equal(modifiedErr.code, 'RAW_MODIFIED');
    chat[0].mes = raw;

    // 模拟保存失败：自动回滚内存原文且保留提案供重试
    const saveFail = await ctrl.commitProposal({
        currentScope: 'chat-b02',
        chat,
        saveChat: async () => { throw new Error('磁盘写入超时'); },
    });
    assert.equal(saveFail.ok, false);
    assert.equal(saveFail.code, 'SAVE_FAILED');
    assert.equal(chat[0].mes, raw, '保存失败后内存消息应回滚，避免假成功');
    assert.ok(ctrl.activeProposal, '提案仍保留，用户可直接重试');

    // 重试保存成功：被拒绝的第 1 项保持原样，第 2 项精确替换
    const retryOk = await ctrl.commitProposal({
        currentScope: 'chat-b02',
        chat,
        saveChat: async () => {},
    });
    assert.equal(retryOk.ok, true);
    assert.equal(chat[0].mes, '第一句太阳升起。\n第二句山风掠过树梢。\n第三句门轻轻开了。');
});

test('B03：普通重抽/空要求重抽无额外注入，附加要求按轮生效且预览/后台/失败/切聊天不扣次数，从中间重写到正文末尾保留附加块', async () => {
    const storage = memoryStorage();
    const ctrl = createLocalRewriteController({ storage });
    const extensionPrompts = new Map();
    const setExtensionPrompt = (key, value) => extensionPrompts.set(key, value);

    // 1. 默认普通重抽与空要求重抽：零注入
    assert.equal(
        ctrl.onGenerationStarted({ currentScope: 'chat-1', type: 'swipe', dryRun: false, setExtensionPrompt }).injected,
        false,
    );
    assert.equal(extensionPrompts.get(REQ_PROMPT_KEY), '');

    ctrl.armWritingRequirement({ scope: 'chat-1', text: '   ', rounds: 1 });
    assert.equal(ctrl.armedRequirement, null);

    // 2. 挂起 1 轮附加要求：测试 dryRun 预览、quiet 后台、跨聊天、中止失败均不消耗次数
    ctrl.armWritingRequirement({ scope: 'chat-1', text: '让阿青主动接话，少用形容词', rounds: 1 });
    assert.equal(ctrl.armedRequirement.remainingRounds, 1);

    // 预览 dryRun
    assert.equal(
        ctrl.onGenerationStarted({ currentScope: 'chat-1', type: 'swipe', dryRun: true, setExtensionPrompt }).injected,
        false,
    );
    assert.equal(ctrl.armedRequirement.remainingRounds, 1);

    // 后台 quiet 请求
    assert.equal(
        ctrl.onGenerationStarted({ currentScope: 'chat-1', type: 'quiet', dryRun: false, setExtensionPrompt }).injected,
        false,
    );
    assert.equal(ctrl.armedRequirement.remainingRounds, 1);

    // 切到别的聊天：不泄漏、不消耗
    assert.equal(
        ctrl.onGenerationStarted({ currentScope: 'chat-other', type: 'normal', dryRun: false, setExtensionPrompt }).injected,
        false,
    );
    assert.equal(extensionPrompts.get(REQ_PROMPT_KEY), '');
    assert.equal(ctrl.armedRequirement.remainingRounds, 1);

    // 本聊天发起正式请求但中途停止/失败：不扣次数
    const startedAbort = ctrl.onGenerationStarted({ currentScope: 'chat-1', type: 'swipe', dryRun: false, setExtensionPrompt });
    assert.equal(startedAbort.injected, true);
    assert.match(extensionPrompts.get(REQ_PROMPT_KEY), /让阿青主动接话/);
    ctrl.onGenerationStopped({ setExtensionPrompt });
    assert.equal(extensionPrompts.get(REQ_PROMPT_KEY), '');
    ctrl.onMessageReceived({
        currentScope: 'chat-1',
        message: { is_user: false, mes: '残缺文本' },
        type: 'swipe',
        isStopped: true,
        setExtensionPrompt,
    });
    assert.equal(ctrl.armedRequirement.remainingRounds, 1, '中止或失败的生成不得消耗写作要求次数');

    // 本聊天正式重抽成功：本次注入生效，完成后自动到期归零，下一轮恢复默认无注入
    const startedReal = ctrl.onGenerationStarted({ currentScope: 'chat-1', type: 'swipe', dryRun: false, setExtensionPrompt });
    assert.equal(startedReal.injected, true);
    const consumed = ctrl.onMessageReceived({
        currentScope: 'chat-1',
        message: { is_user: false, mes: '阿青放下茶杯，主动接过了话头。' },
        type: 'swipe',
        isStopped: false,
        setExtensionPrompt,
    });
    assert.equal(consumed.consumed, true);
    assert.equal(consumed.remainingRounds, 0);
    assert.equal(ctrl.armedRequirement, null);
    assert.equal(extensionPrompts.get(REQ_PROMPT_KEY), '');

    // 3. 从中间重写到正文末尾：前半段和末尾 <summary> / <table> 附加数据保持不变，撤销并模拟重载后仍一致
    const rawMid = '<note>顶部设定备忘</note>\n第一段保留不变。\n第二段从这里开始需要推倒重写。\n第三段原本的旧结尾。\n<summary>本集摘要保留</summary>\n<table><tr><td>好感度+1</td></tr></table>';
    const midIdx = rawMid.indexOf('第二段从这里开始');
    const midAnchor = createAnchor({
        scope: 'chat-1',
        mesId: 2,
        swipeId: 0,
        rawText: rawMid,
        rawStart: midIdx,
        rawEnd: midIdx + 8,
    });
    const chat = [{}, {}, { is_user: false, swipe_id: 0, mes: rawMid, swipes: [rawMid] }];
    const midProp = ctrl.createProposal({
        scope: 'chat-1',
        mesId: 2,
        swipeId: 0,
        rawText: rawMid,
        items: [{ anchor: midAnchor }],
        mode: 'to_body_end',
    });
    ctrl.applyModelResponseToProposal(midProp.proposalId, '<<<ITEM 1>>>\n第二段全新展开的剧情。\n第三段干净利落的新收束。\n<<<END 1>>>');
    const midCommit = await ctrl.commitProposal({
        currentScope: 'chat-1',
        chat,
        saveChat: async () => {},
        confirmAttachmentMismatch: true,
    });
    assert.equal(midCommit.ok, true);
    assert.equal(
        chat[2].mes,
        '<note>顶部设定备忘</note>\n第一段保留不变。\n第二段全新展开的剧情。\n第三段干净利落的新收束。\n<summary>本集摘要保留</summary>\n<table><tr><td>好感度+1</td></tr></table>',
    );

    const ctrlReloaded = createLocalRewriteController({ storage });
    const undoMid = await ctrlReloaded.undoHistory(ctrlReloaded.state.history[0].id, {
        currentScope: 'chat-1',
        chat,
        saveChat: async () => {},
    });
    assert.equal(undoMid.ok, true);
    assert.equal(chat[2].mes, rawMid);
});

test('快删快改设置：兼容旧存储默认值、独立开关持久化与阈值边界钳制', () => {
    const storage = memoryStorage();
    // 模拟旧版无 quickEdit 字段的本地数据
    storage.setItem(REWRITE_STORAGE_KEY, JSON.stringify({ version: 1, history: [], savedRequirements: [] }));
    const ctrl = createLocalRewriteController({ storage });
    assert.deepEqual(ctrl.state.quickEdit, DEFAULT_QUICK_EDIT_SETTINGS);
    assert.equal(ctrl.state.quickEdit.enabled, false);
    assert.equal(ctrl.state.quickEdit.confirmDeleteMode, 'always');
    assert.equal(ctrl.state.quickEdit.confirmDeleteThreshold, 200);

    ctrl.updateQuickEditSettings({ enabled: true, confirmDeleteMode: 'threshold', confirmDeleteThreshold: 88.9 });
    const reloaded = createLocalRewriteController({ storage });
    assert.equal(reloaded.state.quickEdit.enabled, true);
    assert.equal(reloaded.state.quickEdit.confirmDeleteMode, 'threshold');
    assert.equal(reloaded.state.quickEdit.confirmDeleteThreshold, 88);

    assert.equal(normalizeQuickEditSettings({ confirmDeleteThreshold: 0 }).confirmDeleteThreshold, 200);
    assert.equal(normalizeQuickEditSettings({ confirmDeleteThreshold: -10 }).confirmDeleteThreshold, 200);
    assert.equal(normalizeQuickEditSettings({ confirmDeleteThreshold: 99999 }).confirmDeleteThreshold, 5000);
    assert.equal(normalizeQuickEditSettings({ confirmDeleteMode: 'invalid' }).confirmDeleteMode, 'always');
});

test('快删确认策略：每次确认、自定义字数阈值、HTML/代码块标签边界强制确认与超长提示', () => {
    const plain = '这是一段普通正文，没有标签。';
    const alwaysRes = shouldConfirmQuickDelete({
        quote: '普通',
        rawText: plain,
        rawStart: 4,
        rawEnd: 6,
        settings: { enabled: true, confirmDeleteMode: 'always', confirmDeleteThreshold: 200 },
    });
    assert.equal(alwaysRes.confirm, true);

    const withinThr = shouldConfirmQuickDelete({
        quote: '1234567890',
        rawText: '前缀1234567890后缀',
        rawStart: 2,
        rawEnd: 12,
        settings: { enabled: true, confirmDeleteMode: 'threshold', confirmDeleteThreshold: 10 },
    });
    assert.equal(withinThr.confirm, false);

    const overThr = shouldConfirmQuickDelete({
        quote: '12345678901',
        rawText: '前缀12345678901后缀',
        rawStart: 2,
        rawEnd: 13,
        settings: { enabled: true, confirmDeleteMode: 'threshold', confirmDeleteThreshold: 10 },
    });
    assert.equal(overThr.confirm, true);
    assert.equal(overThr.reasons.some(r => r.includes('11 字') && r.includes('10 字')), true);

    const insideTagRaw = '正文<div class="stat">数值</div>末尾';
    const insideTag = shouldConfirmQuickDelete({
        quote: 'stat',
        rawText: insideTagRaw,
        rawStart: insideTagRaw.indexOf('stat'),
        rawEnd: insideTagRaw.indexOf('stat') + 4,
        settings: { enabled: true, confirmDeleteMode: 'threshold', confirmDeleteThreshold: 200 },
    });
    assert.equal(insideTag.confirm, true);
    assert.equal(insideTag.tagRisk, true);

    const codeFenceRaw = '前\n```js\nconst a = 1;\n```\n后';
    const codeFence = shouldConfirmQuickDelete({
        quote: '```js',
        rawText: codeFenceRaw,
        rawStart: codeFenceRaw.indexOf('```js'),
        rawEnd: codeFenceRaw.indexOf('```js') + 5,
        settings: { enabled: true, confirmDeleteMode: 'threshold', confirmDeleteThreshold: 200 },
    });
    assert.equal(codeFence.confirm, true);
    assert.equal(codeFence.tagRisk, true);

    const longText = '字'.repeat(1200);
    const longRes = shouldConfirmQuickDelete({
        quote: longText,
        rawText: longText,
        rawStart: 0,
        rawEnd: longText.length,
        settings: { enabled: true, confirmDeleteMode: 'threshold', confirmDeleteThreshold: 2000 },
    });
    assert.equal(longRes.longRisk, true);
    assert.equal(longRes.reasons.some(r => r.includes('约一屏以上')), true);
});

test('computeQuickEditReplacement：删除、替换、前插、后插与空输入拦截', () => {
    assert.deepEqual(computeQuickEditReplacement('旧词', 'delete', ''), { ok: true, mode: 'quick_delete', replacement: '' });
    assert.deepEqual(computeQuickEditReplacement('旧词', 'replace', '新词'), { ok: true, mode: 'quick_replace', replacement: '新词' });
    assert.equal(computeQuickEditReplacement('旧词', 'replace', '').ok, false);
    assert.deepEqual(computeQuickEditReplacement('句中', 'insert_before', '前缀'), { ok: true, mode: 'quick_insert_before', replacement: '前缀句中' });
    assert.deepEqual(computeQuickEditReplacement('句中', 'insert_after', '后缀'), { ok: true, mode: 'quick_insert_after', replacement: '句中后缀' });
    assert.equal(computeQuickEditReplacement('句中', 'insert_after', '').ok, false);
    assert.equal(computeQuickEditReplacement('句中', 'unknown', 'x').ok, false);
});

test('commitQuickEdit：原地连续前插/替换/删除隔离备选、支持重载后多步撤销、拦 display_text 与保存失败回滚', async () => {
    const storage = memoryStorage();
    const ctrl = createLocalRewriteController({ storage });
    const orig = '第一句。多余的废话在这里。最后一句。';
    const otherSwipe = '另一条备选，不能受任何影响。';
    const chat = [
        { is_user: true, mes: '你好' },
        { is_user: false, swipe_id: 0, mes: orig, swipes: [orig, otherSwipe] },
    ];
    let rendered = 0;

    // 1. display_text 存在时拒绝盲改原文
    const dtChat = [{}, { is_user: false, swipe_id: 0, mes: orig, swipes: [orig], extra: { display_text: '插件缓存文本' } }];
    const dtAnchor = createAnchor({ scope: 'c1', mesId: 1, swipeId: 0, rawText: orig, rawStart: 4, rawEnd: 9 });
    const dtRes = await ctrl.commitQuickEdit({
        currentScope: 'c1',
        chat: dtChat,
        mesId: 1,
        swipeId: 0,
        anchor: dtAnchor,
        action: 'delete',
        saveChat: async () => {},
    });
    assert.equal(dtRes.ok, false);
    assert.equal(dtRes.code, 'DISPLAY_TEXT_PRESENT');
    assert.equal(dtChat[1].mes, orig);

    // 2. 连续 3 次修改：后插 -> 替换 -> 删除
    const a1 = createAnchor({ scope: 'c1', mesId: 1, swipeId: 0, rawText: chat[1].mes, rawStart: 0, rawEnd: 4 });
    const r1 = await ctrl.commitQuickEdit({
        currentScope: 'c1',
        chat,
        mesId: 1,
        swipeId: 0,
        anchor: a1,
        action: 'insert_after',
        inputText: '（轻声）',
        saveChat: async () => {},
        updateMessageBlock: () => { rendered += 1; },
    });
    assert.equal(r1.ok, true);
    assert.equal(chat[1].mes, '第一句。（轻声）多余的废话在这里。最后一句。');

    const s2Idx = chat[1].mes.indexOf('多余');
    const a2 = createAnchor({ scope: 'c1', mesId: 1, swipeId: 0, rawText: chat[1].mes, rawStart: s2Idx, rawEnd: s2Idx + 2 });
    const r2 = await ctrl.commitQuickEdit({
        currentScope: 'c1',
        chat,
        mesId: 1,
        swipeId: 0,
        anchor: a2,
        action: 'replace',
        inputText: '冗长',
        saveChat: async () => {},
        updateMessageBlock: () => { rendered += 1; },
    });
    assert.equal(r2.ok, true);
    assert.equal(chat[1].mes, '第一句。（轻声）冗长的废话在这里。最后一句。');

    const s3Idx = chat[1].mes.indexOf('冗长的废话在这里。');
    const a3 = createAnchor({ scope: 'c1', mesId: 1, swipeId: 0, rawText: chat[1].mes, rawStart: s3Idx, rawEnd: s3Idx + 9 });
    const r3 = await ctrl.commitQuickEdit({
        currentScope: 'c1',
        chat,
        mesId: 1,
        swipeId: 0,
        anchor: a3,
        action: 'delete',
        saveChat: async () => {},
        updateMessageBlock: () => { rendered += 1; },
    });
    assert.equal(r3.ok, true);
    assert.equal(chat[1].mes, '第一句。（轻声）最后一句。');
    assert.equal(chat[1].swipes[0], chat[1].mes);
    assert.equal(chat[1].swipes[1], otherSwipe);
    assert.equal(rendered, 3);

    // 3. 保存失败自动回滚
    const beforeFail = chat[1].mes;
    const failAnchor = createAnchor({ scope: 'c1', mesId: 1, swipeId: 0, rawText: beforeFail, rawStart: 0, rawEnd: 4 });
    const failRes = await ctrl.commitQuickEdit({
        currentScope: 'c1',
        chat,
        mesId: 1,
        swipeId: 0,
        anchor: failAnchor,
        action: 'delete',
        saveChat: async () => { throw new Error('磁盘只读'); },
        updateMessageBlock: () => { rendered += 1; },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'SAVE_FAILED');
    assert.equal(chat[1].mes, beforeFail);
    assert.equal(chat[1].swipes[0], beforeFail);

    // 4. 模拟刷新后按逆序撤销 3 笔已应用修改，逐字还原至 orig
    const reloaded = createLocalRewriteController({ storage });
    for (const id of [r3.historyRecord.id, r2.historyRecord.id, r1.historyRecord.id]) {
        const u = await reloaded.undoHistory(id, {
            currentScope: 'c1',
            chat,
            saveChat: async () => {},
            updateMessageBlock: () => { rendered += 1; },
        });
        assert.equal(u.ok, true);
    }
    assert.equal(chat[1].mes, orig);
    assert.equal(chat[1].swipes[0], orig);
    assert.equal(chat[1].swipes[1], otherSwipe);
});

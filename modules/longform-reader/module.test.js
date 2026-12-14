import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { createAnchor } from '../../core/text-anchor.js';
import {
    buildFilteredDisplaySegments,
    buildFloorToc,
    createLongformReaderStore,
    runCrossFloorBatchScan,
} from './core.js';

function memoryStorage() {
    const map = new Map();
    return {
        getItem: k => map.get(k) ?? null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: k => map.delete(k),
    };
}

test('C01：不同规则生成的两条消息来回切预设后仍按各自原规则折叠，换备选再返回与刷新后书签/目录/进度匹配，恢复原显示不改 mes', () => {
    const storage = memoryStorage();
    const store1 = createLongformReaderStore({ storage });

    // 创建规则 A（预设甲：折叠 note）与规则 B（预设乙：折叠 status 与 summary）
    const profA = store1.upsertFilterProfile({ name: '预设甲规则', excludeTags: ['note'], excludeMarkdownTables: true });
    const profB = store1.upsertFilterProfile({ name: '预设乙规则', excludeTags: ['status', 'summary'], excludeMarkdownTables: true });

    const rawFloor1Swipe0 = '<note>预设甲的内部构思</note>\n# 第一幕 夜雨\n雨落了下来。\n***\n门外响起脚步声。';
    const rawFloor1Swipe1 = '<note>备选二的构思</note>\n另一条世界线的故事。';
    const rawFloor2Swipe0 = '<status>体力：88</status>\n<note>这条在预设乙里是正文信件标签不该折</note>\n她打开了信封。\n<summary>第二幕小结</summary>';

    const chat = [
        { is_user: true, mes: '开始故事' },
        { is_user: false, swipe_id: 0, mes: rawFloor1Swipe0, swipes: [rawFloor1Swipe0, rawFloor1Swipe1] },
        { is_user: false, swipe_id: 0, mes: rawFloor2Swipe0, swipes: [rawFloor2Swipe0] },
    ];

    // 1. 楼层 1 在预设甲下生成，绑定 profA
    store1.updatePreferences({ activeProfileId: profA.id, displayScope: 'body_only' });
    store1.bindFloorRuleSnapshot({ scope: 'chat-c01', mesId: 1, swipeId: 0, presetName: '预设甲' });

    // 2. 切换到预设乙生成楼层 2，绑定 profB
    store1.updatePreferences({ activeProfileId: profB.id });
    store1.bindFloorRuleSnapshot({ scope: 'chat-c01', mesId: 2, swipeId: 0, presetName: '预设乙' });

    // 3. 在楼层 1 备选 0 阅读到中段：保存进度 + 添加书签
    const bmStart = rawFloor1Swipe0.indexOf('门外响起脚步声。');
    const bm = store1.addBookmark({
        anchor: createAnchor({
            scope: 'chat-c01',
            mesId: 1,
            swipeId: 0,
            rawText: rawFloor1Swipe0,
            rawStart: bmStart,
            rawEnd: bmStart + 8,
        }),
        note: '关键悬念切入点',
    });
    store1.saveReadingProgress({
        scope: 'chat-c01',
        mesId: 1,
        swipeId: 0,
        rawText: rawFloor1Swipe0,
        rawStart: bmStart,
        ratio: 0.62,
    });

    // 4. 来回切换当前预设（回到预设甲，再切预设乙），并把楼层 1 切到备选 1，然后模拟刷新页面
    store1.updatePreferences({ activeProfileId: profA.id });
    store1.updatePreferences({ activeProfileId: profB.id });
    chat[1].swipe_id = 1;
    chat[1].mes = rawFloor1Swipe1;

    const store2 = createLongformReaderStore({ storage });

    // 验证刷新后：楼层 1 备选 0 仍锁定 profA（只折 note），楼层 2 备选 0 仍锁定 profB（折 status+summary，不折 note）
    const r1 = store2.resolveFloorRule({ scope: 'chat-c01', mesId: 1, swipeId: 0 });
    const r2 = store2.resolveFloorRule({ scope: 'chat-c01', mesId: 2, swipeId: 0 });
    assert.equal(r1.profileName, '预设甲规则');
    assert.equal(r2.profileName, '预设乙规则');

    const seg1 = buildFilteredDisplaySegments(rawFloor1Swipe0, r1.rules);
    assert.equal(seg1.foldedCount, 1);
    assert.equal(seg1.segments.find(s => s.kind === 'folded').label, 'note');

    const seg2 = buildFilteredDisplaySegments(rawFloor2Swipe0, r2.rules);
    assert.equal(seg2.foldedCount, 2);
    assert.ok(seg2.segments.filter(s => s.kind === 'body').some(s => s.text.includes('<note>这条在预设乙里是正文信件标签不该折</note>')));

    // 验证书签跨备选定位回备选 0，且切回备选 0 后进度与目录精确恢复
    const locatedBm = store2.locateBookmark(bm.id, { chat, scope: 'chat-c01' });
    assert.equal(locatedBm.relocation.ok, true);
    assert.equal(locatedBm.relocation.needsSwipeSwitch, true);
    assert.equal(locatedBm.relocation.swipeId, 0);

    chat[1].swipe_id = 0;
    chat[1].mes = rawFloor1Swipe0;
    const prog = store2.getReadingProgress({ scope: 'chat-c01', mesId: 1, swipeId: 0 });
    assert.equal(prog.ratio, 0.62);
    assert.ok(prog.quote.includes('门外响起脚步声'));

    const toc = buildFloorToc(rawFloor1Swipe0, r1.rules);
    assert.equal(toc.length, 2);
    assert.equal(toc[0].title, '第一幕 夜雨');
    assert.match(toc[1].title, /场景分隔 2/);

    // 验证原消息内容（chat[i].mes 与 swipes）从头到尾零改动
    assert.equal(chat[1].mes, rawFloor1Swipe0);
    assert.equal(chat[2].mes, rawFloor2Swipe0);
});

test('C02：合成短文、约 1 万 Token 与 2 万 Token 长文跨楼批扫、每万字频率核对、缺来源标注未知与中途取消', async () => {
    // 合成精确可控词频样本（中文约 0.7~0.8 字/Token，8500 字≈1万 Token，17000 字≈2万 Token）
    const unitBlock = '她看着窗外的雨幕，微微叹了口气，仿佛昨日重现一般。门边的烛火轻轻摇晃，空气里弥漫着潮湿的气息。\n';
    const shortText = unitBlock.repeat(4); // ~180 字
    const long10kTokenText = '<note>隐藏大纲：微微微微</note>\n' + unitBlock.repeat(200) + '\n<table><tr><td>微微</td></tr></table>'; // ~9,000 正文字 (≈1.1万 ST CJK Tokens)
    const long20kTokenText = '<summary>长章总结</summary>\n' + unitBlock.repeat(400); // ~18,000 正文字 (≈2.2万 ST CJK Tokens)

    // 模拟宿主 CJK 分词器（每个汉字 1.2 Token 确定性模拟，便于记录调用与基准）
    let tokenizerCalls = 0;
    const syntheticTokenizer = async (text) => {
        tokenizerCalls += 1;
        return Math.ceil(text.length * 1.2);
    };

    const records = [
        {
            scope: 'chat-c02',
            chatLabel: '合成基准聊天',
            workName: '合成测试集',
            mesId: 1,
            message: { is_user: false, name: '小雨', mes: shortText, extra: { wbw_preset: '预设甲', model: 'mock-model-a' }, send_date: '2026-12-14' },
            bodyRules: { excludeTags: ['note', 'table', 'summary'] },
        },
        {
            scope: 'chat-c02',
            chatLabel: '合成基准聊天',
            workName: '合成测试集',
            mesId: 2,
            message: { is_user: false, name: '小雨', mes: long10kTokenText, extra: { wbw_preset: '预设甲', model: 'mock-model-a' }, send_date: '2026-12-14' },
            bodyRules: { excludeTags: ['note', 'table', 'summary'] },
        },
        {
            scope: 'chat-c02',
            chatLabel: '合成基准聊天',
            workName: '', // 缺来源 -> 应标未知
            mesId: 3,
            message: { is_user: false, name: '阿青', mes: long20kTokenText }, // 无 preset/model/send_date -> 应标未知
            bodyRules: { excludeTags: ['note', 'table', 'summary'] },
        },
    ];

    const cpuModel = os.cpus()?.[0]?.model || 'unknown-cpu';
    const res = await runCrossFloorBatchScan({
        records,
        groupBy: 'preset',
        countTokensAsync: syntheticTokenizer,
        tokenizerName: 'synthetic-cjk-1.2x-tokenizer',
        chunkBudgetMs: 10,
    });

    assert.equal(res.cancelled, false);
    assert.equal(res.scannedFloors, 3);
    assert.equal(tokenizerCalls, 3);
    assert.ok(res.elapsedMs >= 0);

    const groupA = res.groups.find(g => g.groupKey === '预设甲');
    const groupUnknown = res.groups.find(g => g.groupKey === '未知');
    assert.ok(groupA);
    assert.ok(groupUnknown, '缺少预设元数据的楼层必须归入「未知」');
    assert.equal(groupA.sampleFloors, 2); // 4 + 200 = 204 个 unitBlock，<note> 与 <table> 内的「微微」未计入！
    const weiStat = groupA.words.find(w => w.term === '微微');
    assert.equal(weiStat.rawCount, 204, '非正文 <note> 与 <table> 内的「微微」不得计入跨楼词频');
    assert.ok(weiStat.per10k > 200);
    assert.ok(groupUnknown.totalTokens >= 20000, `2万 Token 样本实测=${groupUnknown.totalTokens} tokens on ${cpuModel}`);

    // 验证长任务中途可取消
    const ac = new AbortController();
    const cancelRes = await runCrossFloorBatchScan({
        records: Array.from({ length: 40 }, (_, i) => ({
            scope: 'chat-c02',
            mesId: i,
            message: { is_user: false, mes: long10kTokenText },
            bodyRules: { excludeTags: ['note', 'table'] },
        })),
        groupBy: 'preset',
        chunkBudgetMs: 0, // 每扫一楼让出事件循环，测试即时取消
        onProgress: ({ scannedFloors }) => {
            if (scannedFloors >= 3) ac.abort();
        },
        signal: ac.signal,
    });
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.scannedFloors, 3);
});

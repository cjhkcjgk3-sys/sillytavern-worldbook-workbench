import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createAnchor } from '../../core/text-anchor.js';
import { analyzeMessageBody, createProseReviewStore } from './core.js';

const CASES = JSON.parse(
    fs.readFileSync(new URL('../../test-fixtures/wbw-1214-cases.json', import.meta.url), 'utf8'),
);

function memoryStorage() {
    const map = new Map();
    return {
        getItem: k => map.get(k) ?? null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: k => map.delete(k),
    };
}

test('A01：导入审校样例，按指定标签排除非正文并扫描，验证「微微」3 处一组与频率阈值边界', () => {
    const { raw, excludeTags, rules, expectedBodyHits } = CASES.review;

    const result = analyzeMessageBody(raw, {
        bodyRules: { excludeTags },
        rules,
        useExampleLexicon: false,
        enableHeuristics: false,
    });

    const weiGroup = result.lexiconGroups.find(g => g.word === '微微');
    const currentGroup = result.lexiconGroups.find(g => g.word === '高压电流');

    assert.ok(weiGroup, '「微微」达到阈值 3 应提醒一组');
    assert.equal(weiGroup.count, expectedBodyHits['微微']);
    assert.equal(weiGroup.occurrences.length, 3);
    // 验证每处都在正文中，不在 <note> 或 <table> 内
    for (const occ of weiGroup.occurrences) {
        assert.equal(raw.slice(occ.rawStart, occ.rawEnd), '微微');
        assert.ok(!occ.sentence.includes('<note>'));
        assert.ok(!occ.sentence.includes('<table>'));
    }

    assert.ok(currentGroup);
    assert.equal(currentGroup.count, expectedBodyHits['高压电流']);

    // 阈值边界测试：minHits = 4 时（当前正文仅 3 处）不应触发提醒；minHits = 2 时正常触发
    const aboveThreshold = analyzeMessageBody(raw, {
        bodyRules: { excludeTags },
        rules: [{ word: '微微', mode: 'frequency', minHits: 4 }],
        enableHeuristics: false,
    });
    assert.equal(aboveThreshold.lexiconGroups.length, 0);

    const twoHitsSample = '<note>微微</note>她微微点头，又微微笑了。<table><tr><td>微微</td></tr></table>';
    const belowBoundary = analyzeMessageBody(twoHitsSample, {
        bodyRules: { excludeTags },
        rules: [{ word: '微微', mode: 'frequency', minHits: 3 }],
        enableHeuristics: false,
    });
    assert.equal(belowBoundary.lexiconGroups.length, 0);

    const exactBoundary = analyzeMessageBody(twoHitsSample + '眼神微微一黯。', {
        bodyRules: { excludeTags },
        rules: [{ word: '微微', mode: 'frequency', minHits: 3 }],
        enableHeuristics: false,
    });
    assert.equal(exactBoundary.lexiconGroups.length, 1);
    assert.equal(exactBoundary.lexiconGroups[0].count, 3);
});

test('A02：关闭示例词库无默认禁词，手动标记「脊骨」为个人偏好、另存佳句、刷新持久化、删除与切备选返回原段', () => {
    const storage = memoryStorage();
    const store1 = createProseReviewStore({ storage });

    // 默认关闭示例词库，没有任何默认禁词命中
    assert.equal(store1.state.settings.useExampleLexicon, false);
    const initialScan = analyzeMessageBody(CASES.review.raw, {
        bodyRules: { excludeTags: CASES.review.excludeTags },
        rules: store1.state.rules,
        useExampleLexicon: store1.state.settings.useExampleLexicon,
        enableHeuristics: false,
    });
    assert.equal(initialScan.lexiconGroups.length, 0);

    // 手动标记「脊骨」为个人偏好并收入个人词库
    const rawSwipe0 = CASES.review.raw;
    const jiguStart = rawSwipe0.indexOf('脊骨');
    const jiguAnchor = createAnchor({
        scope: 'chat-a02',
        mesId: 1,
        swipeId: 0,
        rawText: rawSwipe0,
        rawStart: jiguStart,
        rawEnd: jiguStart + 2,
    });
    store1.addMark({
        category: 'dislike',
        anchor: jiguAnchor,
        reason: '个人不太喜欢频繁写脊骨',
        addToLexicon: true,
    });

    // 另存一条佳句（正向样本，带动作与节奏维度）
    const favQuote = '她微微侧身，微微笑了笑，指尖微微一顿。';
    const favStart = rawSwipe0.indexOf(favQuote);
    const favAnchor = createAnchor({
        scope: 'chat-a02',
        mesId: 1,
        swipeId: 0,
        rawText: rawSwipe0,
        rawStart: favStart,
        rawEnd: favStart + favQuote.length,
    });
    const { record: savedFav } = store1.addMark({
        category: 'favorite',
        anchor: favAnchor,
        reason: '动作衔接很自然',
        dimensions: ['动作', '节奏'],
    });

    // 模拟刷新页面：重新从 storage 实例化 store2
    const store2 = createProseReviewStore({ storage });
    assert.equal(store2.state.negativeMarks.length, 1);
    assert.equal(store2.state.favorites.length, 1);
    assert.equal(store2.state.rules.length, 1);
    assert.equal(store2.state.rules[0].word, '脊骨');
    // 原文未被任何自动替换破坏
    assert.equal(CASES.review.raw.includes('后背的衣料贴着脊骨。'), true);

    // 默认导出不含原文片段，且错字与个人审美、佳句严格分栏
    const reportDefault = store2.buildExportReport({ includeQuotes: false });
    assert.equal(reportDefault.payload.includesRawQuotes, false);
    assert.ok(!reportDefault.markdown.includes('后背的衣料贴着脊骨'));
    assert.equal(reportDefault.payload.personalAestheticPreferences.marks.length, 1);
    assert.equal(reportDefault.payload.objectiveTyposAndGrammar.marks.length, 0);
    assert.equal(reportDefault.payload.positiveFavorites.samples.length, 1);

    // 勾选包含原文后才输出片段
    const reportWithQuotes = store2.buildExportReport({ includeQuotes: true });
    assert.ok(reportWithQuotes.markdown.includes(favQuote));

    // 切换到备选 1 后点击收藏，可准确定位回原备选 0 的原段
    const chatAfterSwipe = [
        { is_user: true, mes: '你好' },
        {
            is_user: false,
            swipe_id: 1,
            mes: '这是备选二，没有原来那句话。',
            swipes: [rawSwipe0, '这是备选二，没有原来那句话。'],
        },
    ];
    const locatedFav = store2.locateStoredMark(savedFav.id, { chat: chatAfterSwipe, scope: 'chat-a02' });
    assert.equal(locatedFav.relocation.ok, true);
    assert.equal(locatedFav.relocation.needsSwipeSwitch, true);
    assert.equal(locatedFav.relocation.swipeId, 0);
    assert.equal(rawSwipe0.slice(locatedFav.relocation.rawStart, locatedFav.relocation.rawEnd), favQuote);

    // 删除单条并测试撤销
    const negId = store2.state.negativeMarks[0].id;
    assert.equal(store2.deleteMark(negId), true);
    assert.equal(store2.state.negativeMarks.length, 0);
    assert.ok(store2.undo());
    assert.equal(store2.state.negativeMarks.length, 1);
});

test('A03：对比真实电气场景和比喻中的「高压电流」，两条均提示结合上下文复核，用户可仅忽略前者且原文不变', () => {
    const storage = memoryStorage();
    const store = createProseReviewStore({ storage });
    store.updateSettings({ useExampleLexicon: true, enableHeuristics: false, bodyRules: { excludeTags: ['note', 'table'] } });

    const raw = CASES.review.raw;
    const beforeIgnore = analyzeMessageBody(raw, {
        bodyRules: store.state.settings.bodyRules,
        rules: store.state.rules,
        useExampleLexicon: true,
        enableHeuristics: false,
        ignoredOccurrences: store.state.ignored,
        scope: 'chat-a03',
        mesId: 2,
        swipeId: 0,
    });

    const group1 = beforeIgnore.lexiconGroups.find(g => g.word === '高压电流');
    assert.ok(group1);
    assert.equal(group1.count, 2);
    // 第一条检测到真实场景词「电工」，第二条为比喻场景提示
    assert.equal(group1.occurrences[0].contextCue, '电工');
    assert.match(group1.occurrences[0].reason, /电工/);
    assert.equal(group1.occurrences[1].contextCue, null);

    // 用户仅忽略第一条（真实电气场景）
    const firstOcc = group1.occurrences[0];
    store.ignoreOccurrence({
        scope: 'chat-a03',
        mesId: 2,
        swipeId: 0,
        rawStart: firstOcc.rawStart,
        rawEnd: firstOcc.rawEnd,
        quote: firstOcc.quote,
        sentence: firstOcc.sentence,
        ruleKey: firstOcc.ruleKey,
    });

    const afterIgnore = analyzeMessageBody(raw, {
        bodyRules: store.state.settings.bodyRules,
        rules: store.state.rules,
        useExampleLexicon: true,
        enableHeuristics: false,
        ignoredOccurrences: store.state.ignored,
        scope: 'chat-a03',
        mesId: 2,
        swipeId: 0,
    });

    const group2 = afterIgnore.lexiconGroups.find(g => g.word === '高压电流');
    assert.ok(group2);
    assert.equal(group2.count, 1);
    assert.match(group2.occurrences[0].sentence, /仿佛被高压电流击中/);
    // 原文未被改动任何一字
    assert.equal(raw, CASES.review.raw);
});

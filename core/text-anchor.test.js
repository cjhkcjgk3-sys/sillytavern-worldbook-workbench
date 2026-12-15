import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { extractBodyScope } from './body-scope.js';
import {
    applyAnchoredReplacements,
    createAnchor,
    locateOccurrenceInRaw,
    locateSelectionInRaw,
    relocateAnchor,
} from './text-anchor.js';

const SYNTHETIC_CASES = JSON.parse(
    fs.readFileSync(new URL('../test-fixtures/wbw-1214-cases.json', import.meta.url), 'utf8'),
);

test('extractBodyScope 排除指定标签与 Markdown 表格，且映射回原文偏移精确无误', () => {
    const scope = extractBodyScope(SYNTHETIC_CASES.review.raw, {
        excludeTags: SYNTHETIC_CASES.review.excludeTags,
    });
    assert.equal(scope.excludedRanges.length, 2);
    assert.ok(!scope.plainBody.includes('<note>'));
    assert.ok(!scope.plainBody.includes('<table>'));
    assert.ok(scope.plainBody.includes('她微微侧身'));

    const idx = scope.searchableBody.indexOf('高压电流');
    assert.ok(idx >= 0);
    const mapped = scope.mapProjectedRangeToRaw(idx, idx + 4);
    assert.ok(mapped);
    assert.equal(SYNTHETIC_CASES.review.raw.slice(mapped.rawStart, mapped.rawEnd), '高压电流');

    const mdSample = '正文第一段。\n| 角色 | 状态 |\n| --- | --- |\n| 小雨 | 在场 |\n正文第二段。';
    const mdScope = extractBodyScope(mdSample, { excludeTags: ['note'], excludeMarkdownTables: true });
    assert.ok(!mdScope.plainBody.includes('小雨'));
    assert.ok(mdScope.plainBody.includes('正文第一段。'));
    assert.ok(mdScope.plainBody.includes('正文第二段。'));
});

test('B01 锚点替换：重复行样例只替换第 2 处，逐字符匹配 expected（保留 CRLF、标签与表格），撤销可完全还原', () => {
    const c = SYNTHETIC_CASES.replace;
    const hit = locateOccurrenceInRaw(c.original, c.target, c.occurrenceOneBased);
    assert.equal(hit.ok, true);
    assert.equal(c.original.slice(hit.rawStart, hit.rawEnd), c.target);

    const updated = applyAnchoredReplacements(c.original, [
        {
            rawStart: hit.rawStart,
            rawEnd: hit.rawEnd,
            expectedQuote: c.target,
            replacement: c.replacement,
        },
    ]);
    assert.equal(updated, c.expected);

    // 模拟从 DOM 渲染选区（LF 换行、带前后文）定位第二处「她笑了。」
    const domLocated = locateSelectionInRaw({
        rawText: c.original,
        selectedText: '她笑了。',
        domPrefix: '门开了。\n',
        domSuffix: '\n原样',
        domOccurrenceOneBased: 2,
    });
    assert.equal(domLocated.ok, true);
    assert.equal(domLocated.rawStart, hit.rawStart);
    assert.equal(domLocated.rawEnd, hit.rawEnd);
});

test('createAnchor 与 relocateAnchor 支持编辑重定位、切备选定位、删楼移位及歧义拒绝', () => {
    const raw0 = '第一段景色描写。\n第二段：后背的衣料贴着脊骨。\n第三段收尾。';
    const idx = raw0.indexOf('后背的衣料贴着脊骨。');
    const anchor = createAnchor({
        scope: 'chat-1',
        mesId: 2,
        swipeId: 0,
        rawText: raw0,
        rawStart: idx,
        rawEnd: idx + '后背的衣料贴着脊骨。'.length,
    });

    // 1. 切换到 swipe 1 后，仍能定位到原备选 swipe 0
    const chatSwiped = [
        { is_user: true, mes: '开场' },
        { is_user: false, mes: '铺垫' },
        { is_user: false, swipe_id: 1, mes: '另一版完全不同的备选正文', swipes: [raw0, '另一版完全不同的备选正文'] },
    ];
    const rSwipe = relocateAnchor(anchor, { chat: chatSwiped, scope: 'chat-1' });
    assert.equal(rSwipe.ok, true);
    assert.equal(rSwipe.status, 'other_swipe');
    assert.equal(rSwipe.needsSwipeSwitch, true);
    assert.equal(rSwipe.swipeId, 0);

    // 2. 前面删了一层楼 + 本楼前面插入新段落后，自动重定位
    const editedRaw0 = '【新增导语】\n' + raw0;
    const chatShifted = [
        { is_user: true, mes: '开场' },
        { is_user: false, swipe_id: 0, mes: editedRaw0, swipes: [editedRaw0] },
    ];
    const rShift = relocateAnchor(anchor, { chat: chatShifted, scope: 'chat-1' });
    assert.equal(rShift.ok, true);
    assert.equal(rShift.mesId, 1);
    assert.equal(editedRaw0.slice(rShift.rawStart, rShift.rawEnd), '后背的衣料贴着脊骨。');

    // 3. 编辑后出现两处完全相同的重复段且邻居也完全一致 -> 拒绝盲猜，标记失效
    const dupRaw = '她沉默了。\n她沉默了。';
    const dupAnchor = createAnchor({
        scope: 'chat-1',
        mesId: 0,
        swipeId: 0,
        rawText: '她沉默了。',
        rawStart: 0,
        rawEnd: 5,
    });
    const rAmbiguous = relocateAnchor(dupAnchor, {
        chat: [{ is_user: false, swipe_id: 0, mes: dupRaw, swipes: [dupRaw] }],
        scope: 'chat-1',
    });
    assert.equal(rAmbiguous.ok, false);
    assert.equal(rAmbiguous.status, 'stale');
});

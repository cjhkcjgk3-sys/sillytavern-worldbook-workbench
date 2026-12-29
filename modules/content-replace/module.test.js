import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildDiffSummary,
    createUndoStore,
    extractFencedBlocks,
    extractOuterXmlWrapper,
    extractSourcePlan,
    extractTopLevelXmlBlocks,
    extractVisibleBody,
    inspectXmlWrapper,
    normalizeSettings,
    rankCandidates,
    readPinnedSource,
    resolveSingleText,
    sha256Hex,
    writePinnedSource,
} from './core.js';
import {
    collectPresetCandidates,
    collectWorldbookCandidates,
    replacePresetPrompt,
    replaceWorldbookEntry,
    undoReplaceRecord,
} from './adapters.js';

function makeMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

function makeWorldbookService(initialBooks) {
    const store = new Map(Object.entries(initialBooks).map(([k, v]) => [k, structuredClone(v)]));
    let failNextSave = null;
    let corruptNextSave = false;
    const locks = new Map();
    return {
        store,
        setFailNextSave(err) { failNextSave = err; },
        setCorruptNextSave(flag) { corruptNextSave = flag; },
        getNames: () => [...store.keys()],
        async read(name) {
            if (!store.has(name)) throw new Error(`missing book: ${name}`);
            return structuredClone(store.get(name));
        },
        async save(name, data) {
            if (failNextSave) {
                const err = failNextSave;
                failNextSave = null;
                throw err;
            }
            if (corruptNextSave) {
                corruptNextSave = false;
                return; // Simulates fake HTTP 200/500 silent drop
            }
            store.set(name, structuredClone(data));
        },
        async withBookLock(bookName, fn) {
            const prev = locks.get(bookName) || Promise.resolve();
            let release;
            const cur = new Promise(r => { release = r; });
            locks.set(bookName, cur);
            await prev;
            try { return await fn(); } finally {
                release();
                if (locks.get(bookName) === cur) locks.delete(bookName);
            }
        },
    };
}

test('extractVisibleBody strips thinking blocks while keeping fenced code blocks', () => {
    const raw = `<thinking>\n草稿：\n\`\`\`xml\n<old_draft>不要抓我</old_draft>\n\`\`\`\n</thinking>\n\n这是修改说明。\n\n\`\`\`xml\n<combat_style>\n近战优先\n</combat_style>\n\`\`\`\n\n希望能帮到你！`;
    const visible = extractVisibleBody(raw);
    assert.ok(!visible.includes('不要抓我'));
    assert.ok(visible.includes('<combat_style>'));

    const blocks = extractFencedBlocks(raw);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].lang, 'xml');
    assert.equal(blocks[0].outerXmlTag, 'combat_style');
    assert.ok(!blocks[0].content.includes('修改说明'));
    assert.ok(!blocks[0].content.includes('希望能帮到你'));
});

test('extractFencedBlocks preserves literal <thinking>/<status> tags inside real code blocks while skipping thinking drafts', () => {
    const raw = [
        '<thinking>',
        '草稿：',
        '```xml',
        '<draft>不要抓我</draft>',
        '```',
        '</thinking>',
        '',
        '这是改好的预设提示词：',
        '```xml',
        '<cot_guide>',
        '<thinking>',
        '1. 先分析当前场景',
        '</thinking>',
        '<status>HP: 100</status>',
        '</cot_guide>',
        '```',
    ].join('\n');
    const blocks = extractFencedBlocks(raw);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].outerXmlTag, 'cot_guide');
    assert.ok(blocks[0].content.includes('<thinking>'));
    assert.ok(blocks[0].content.includes('<status>HP: 100</status>'));
    assert.ok(!blocks[0].content.includes('不要抓我'));
});

test('extractFencedBlocks handles nested triple-backticks inside four-backtick fences', () => {
    const raw = '````markdown\n<guide_card>\n示例：\n```text\ninner code\n```\n</guide_card>\n````';
    const blocks = extractFencedBlocks(raw);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].outerXmlTag, 'guide_card');
    assert.ok(blocks[0].content.includes('inner code'));
});

test('extractSourcePlan prefers fenced code blocks and splits multiple blocks cleanly', () => {
    const raw = [
        '下面一次改好了两条：',
        '```xml',
        '<npc_lin>林羽：冷静剑客，擅长观察对手破绽。</npc_lin>',
        '```',
        '中间是解释文字，不应该带进去。',
        '```xml',
        '<npc_su>苏晴：医术精湛，性格温和但原则坚定。</npc_su>',
        '```',
    ].join('\n');
    const plan = extractSourcePlan(raw, { preferCodeBlock: true });
    assert.equal(plan.defaultMode, 'code');
    assert.equal(plan.hasMultiple, true);
    assert.equal(plan.multiBlocks.length, 2);
    assert.equal(plan.multiBlocks[0].outerXmlTag, 'npc_lin');
    assert.equal(plan.multiBlocks[1].outerXmlTag, 'npc_su');
    assert.ok(!resolveSingleText(plan, 'code').includes('中间是解释文字'));
});

test('extractTopLevelXmlBlocks falls back cleanly when no code blocks exist', () => {
    const raw = '<analysis>思考中</analysis>\n说明。\n<first_rule>这里是第一条规则正文，长度超过十个字。</first_rule>\n<second_rule>这里是第二条规则正文，同样超过十个字。</second_rule>';
    const blocks = extractTopLevelXmlBlocks(raw);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].outerXmlTag, 'first_rule');
    assert.equal(blocks[1].outerXmlTag, 'second_rule');
});

test('inspectXmlWrapper detects missing outer shell, mismatch, and restores exact opening attributes', () => {
    const oldText = '<combat_style version="2">\n旧正文\n</combat_style>';
    const wrap = extractOuterXmlWrapper(oldText);
    assert.equal(wrap.tag, 'combat_style');
    assert.equal(wrap.openToken, '<combat_style version="2">');

    const missing = inspectXmlWrapper(oldText, '新正文内容');
    assert.equal(missing.status, 'missing_in_new');
    assert.equal(missing.canRestoreShell, true);
    assert.equal(missing.restoredText, '<combat_style version="2">\n新正文内容\n</combat_style>');

    const mismatch = inspectXmlWrapper(oldText, '<other_tag>新正文</other_tag>');
    assert.equal(mismatch.status, 'tag_mismatch');
    assert.equal(inspectXmlWrapper(oldText, '<combat_style>ok</combat_style>').status, 'match');
});

test('rankCandidates locks pinned ref, prioritizes exclusive XML tag, and downweights common boilerplate', () => {
    const candidates = [
        { kind: 'worldbook', targetName: '主书', entryKey: '1', title: '通用礼貌', keys: ['礼貌'], content: '你好啊\n请注意遵守基本格式。\n无关的日常闲聊条目。', isShard: false },
        { kind: 'worldbook', targetName: '主书', entryKey: '2', title: '港口卫兵', keys: ['卫兵'], content: '你好啊\n请注意遵守基本格式。\n负责南门盘查与夜间巡逻的港口卫兵。', isShard: false },
        { kind: 'worldbook', targetName: '主书', entryKey: '3', title: '剑道流派', keys: ['剑道'], content: '<blade_school>\n你好啊\n请注意遵守基本格式。\n霜月流注重步法收放与借力化劲。\n</blade_school>', isShard: false },
        { kind: 'preset', targetName: '主预设', entryKey: 'p_main', title: '主文风', keys: [], content: '你好啊\n保持简洁克制的叙事节奏。', isShard: false },
    ];

    // Tag + unique content beats boilerplate-only collision
    const r1 = rankCandidates('<blade_school>\n霜月流步法沉稳，擅长借力化劲与反击。\n</blade_school>', candidates);
    assert.equal(r1[0].candidate.entryKey, '3');
    assert.equal(r1[0].confidence, 'high');
    assert.ok(r1[0].reasons.some(r => r.includes('blade_school')));

    // Boilerplate "你好啊" alone does not hijack an unrelated specific match
    const r2 = rankCandidates('你好啊\n负责南门盘查与夜间巡逻的港口卫兵，最近增加了换岗频率。', candidates);
    assert.equal(r2[0].candidate.entryKey, '2');

    // Pinned source always ranks #1 even when rewritten from scratch
    const r3 = rankCandidates('彻底重写，一句旧话都没有留下来。', candidates, {
        pinnedRef: { kind: 'preset', targetName: '主预设', entryKey: 'p_main' },
    });
    assert.equal(r3[0].candidate.entryKey, 'p_main');
    assert.equal(r3[0].confidence, 'locked');
});

test('undo store respects rolling cap, byte cap, and batch pop', () => {
    const storage = makeMemoryStorage();
    const store = createUndoStore({ storage, maxEntries: 3, maxBytes: 100 });
    assert.equal(store.push({ kind: 'worldbook', targetName: 'B', entryKey: '1', oldContent: 'x'.repeat(120) }).saved, false);

    store.push({ kind: 'worldbook', targetName: 'B', entryKey: '1', oldContent: 'a', batchId: 'b1' });
    store.push({ kind: 'worldbook', targetName: 'B', entryKey: '2', oldContent: 'b', batchId: 'b1' });
    store.push({ kind: 'worldbook', targetName: 'B', entryKey: '3', oldContent: 'c' });
    store.push({ kind: 'worldbook', targetName: 'B', entryKey: '4', oldContent: 'd' });
    assert.equal(store.list().length, 3);
    assert.equal(store.latest().entryKey, '4');
    assert.equal(store.popBatch('b1').length, 1); // '1' was evicted, only '2' remains
});

test('replaceWorldbookEntry preserves characterFilter/extensions, detects conflicts, verifies readback, and supports undo', async () => {
    const wb = makeWorldbookService({
        '测试书': {
            entries: {
                0: {
                    uid: 0,
                    comment: '霜月流',
                    key: ['霜月流'],
                    content: '旧剑道设定',
                    order: 77,
                    characterFilter: { isExclude: false, names: ['林羽'] },
                    extensions: { customFlag: true },
                },
                1: {
                    uid: 1,
                    comment: '林羽',
                    key: ['林羽'],
                    content: '林羽曾在霜月流习剑三年。',
                },
            },
        },
    });
    const undoStore = createUndoStore({ storage: makeMemoryStorage() });
    const oldHash = await sha256Hex('旧剑道设定');

    // Conflict guard
    const conflictRes = await replaceWorldbookEntry({
        worldbook: wb, shardClient: null, bookName: '测试书', uid: '0',
        expectedHash: 'deadbeef', newContent: '新内容', undoStore,
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflict, true);

    // Silent drop fake-success guard (read-back check)
    wb.setCorruptNextSave(true);
    const dropRes = await replaceWorldbookEntry({
        worldbook: wb, shardClient: null, bookName: '测试书', uid: '0',
        expectedHash: oldHash, newContent: '新剑道设定', undoStore,
    });
    assert.equal(dropRes.ok, false);
    assert.equal(undoStore.list().length, 0);

    // Real replace + preserve fields + related ref count + undo
    const okRes = await replaceWorldbookEntry({
        worldbook: wb, shardClient: null, bookName: '测试书', uid: '0',
        expectedHash: oldHash, newContent: '新剑道设定', undoStore,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.relatedRefs, 1);
    const saved = wb.store.get('测试书').entries[0];
    assert.equal(saved.content, '新剑道设定');
    assert.equal(saved.order, 77);
    assert.deepEqual(saved.characterFilter, { isExclude: false, names: ['林羽'] });
    assert.deepEqual(saved.extensions, { customFlag: true });

    const undoRes = await undoReplaceRecord({ record: undoStore.popLatest(), worldbook: wb, shardClient: null, presetManager: null });
    assert.equal(undoRes.ok, true);
    assert.equal(wb.store.get('测试书').entries[0].content, '旧剑道设定');
});

test('replaceWorldbookEntry routes shard entries to wbw-shard-store and refuses when offline', async () => {
    const wb = makeWorldbookService({
        '合集壳': {
            entries: {
                5: { uid: 5, comment: '分片条目', key: ['角色A'], content: '', extensions: { wbwShard: { bookId: 'big-book', uid: '5' } } },
            },
        },
    });
    const undoStore = createUndoStore({ storage: makeMemoryStorage() });

    const offlineClient = { async checkHealth() { return { ready: false, error: '离线' }; } };
    const refused = await replaceWorldbookEntry({
        worldbook: wb, shardClient: offlineClient, bookName: '合集壳', uid: '5',
        expectedHash: null, newContent: '绝不能写进壳里', undoStore,
    });
    assert.equal(refused.ok, false);
    assert.equal(wb.store.get('合集壳').entries[5].content, '');

    let shardText = '分片原文';
    const onlineClient = {
        async checkHealth() { return { ready: true, error: '' }; },
        async getEntry() { return { ok: true, content: shardText, hash: await sha256Hex(shardText) }; },
        async putEntry(_b, _u, payload) {
            assert.equal(payload.expectedHash, await sha256Hex(shardText));
            shardText = payload.content;
            return { ok: true, hash: await sha256Hex(shardText) };
        },
    };
    const ok = await replaceWorldbookEntry({
        worldbook: wb, shardClient: onlineClient, bookName: '合集壳', uid: '5',
        expectedHash: await sha256Hex('分片原文'), newContent: '分片新正文', undoStore,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.isShard, true);
    assert.equal(shardText, '分片新正文');
    assert.equal(wb.store.get('合集壳').entries[5].content, ''); // index shell untouched!
});

test('replacePresetPrompt updates only target openai prompt content, preserves fields, and handles HTTP 500', async () => {
    const presetObj = {
        temperature: 0.9,
        prompts: [
            {
                identifier: 'main_style',
                name: '文风设定',
                role: 'system',
                system_prompt: true,
                injection_position: 1,
                injection_depth: 4,
                content: '旧文风内容',
                fields: { keepMe: 123 },
            },
            {
                identifier: 'chat_marker',
                name: '对话历史',
                marker: true,
                content: '',
            },
        ],
    };
    const presets = [presetObj];
    const preset_names = { '衡预设': 0 };
    let updatedCalled = false;
    const pm = {
        getSelectedPresetName: () => '衡预设',
        getPresetList: (api) => (api === 'openai' ? { presets, preset_names } : null),
        updateList: (name, nextPreset) => {
            assert.equal(name, '衡预设');
            updatedCalled = true;
            presets[0] = nextPreset;
        },
    };
    const undoStore = createUndoStore({ storage: makeMemoryStorage() });

    const cands = collectPresetCandidates(pm);
    assert.equal(cands.candidates.length, 1); // marker excluded

    // Simulate HTTP 500
    const failRes = await replacePresetPrompt({
        presetManager: pm,
        fetchImpl: async () => ({ ok: false, status: 500 }),
        presetName: '衡预设',
        identifier: 'main_style',
        expectedHash: await sha256Hex('旧文风内容'),
        newContent: '新文风内容',
        undoStore,
    });
    assert.equal(failRes.ok, false);
    assert.equal(presets[0].prompts[0].content, '旧文风内容');
    assert.equal(undoStore.list().length, 0);
    assert.equal(updatedCalled, false);

    // Real save
    const okRes = await replacePresetPrompt({
        presetManager: pm,
        fetchImpl: async (url, init) => {
            assert.equal(url, '/api/presets/save');
            const body = JSON.parse(init.body);
            assert.equal(body.apiId, 'openai');
            assert.equal(body.preset.prompts[0].content, '新文风内容');
            assert.deepEqual(body.preset.prompts[0].fields, { keepMe: 123 });
            return { ok: true, status: 200, async json() { return { name: '衡预设' }; } };
        },
        presetName: '衡预设',
        identifier: 'main_style',
        expectedHash: await sha256Hex('旧文风内容'),
        newContent: '新文风内容',
        undoStore,
    });
    assert.equal(okRes.ok, true);
    assert.equal(updatedCalled, true);
    assert.equal(presets[0].prompts[0].content, '新文风内容');
    assert.equal(presets[0].prompts[0].injection_depth, 4);
    assert.deepEqual(presets[0].prompts[0].fields, { keepMe: 123 });
});

test('settings normalization, pinned metadata, diff summary, and worldbook collection', () => {
    const cfg = normalizeSettings({ singleEnabled: false, batchEnabled: true });
    assert.equal(cfg.singleEnabled, false);
    assert.equal(cfg.batchEnabled, true);
    assert.equal(cfg.preferCodeBlock, true);

    const meta = {};
    writePinnedSource(meta, { kind: 'worldbook', targetName: '主书', entryKey: '9', title: '测试' });
    assert.equal(readPinnedSource(meta).entryKey, '9');
    writePinnedSource(meta, null);
    assert.equal(readPinnedSource(meta), null);

    const diff = buildDiffSummary('甲\n乙', '甲\n丙\n丁');
    assert.equal(diff.addedLines, 2);
    assert.equal(diff.removedLines, 1);
    assert.equal(diff.identical, false);

    const wbList = collectWorldbookCandidates('壳书', {
        entries: { 3: { uid: 3, comment: 'A', key: ['A'], content: '', extensions: { wbwShard: { bookId: 'bk', uid: '3' } } } },
    });
    assert.equal(wbList[0].isShard, true);
    assert.equal(wbList[0].content, '');
});

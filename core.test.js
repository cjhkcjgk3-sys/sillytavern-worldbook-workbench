import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { makeWorkbench } from './core.js';

import { priority } from './core/worldbook-search.js';

globalThis.crypto ??= webcrypto;
function setup(initialMode = 'review') {
    let disk = { entries: { '1': { uid: 1, comment: '王城', key: ['王城'], content: '位于北方', extra: { keep: true } } } };
    let data = { drafts: [], history: [] };
    let selected = '设定';
    let mode = initialMode;
    let failSave = false;
    const app = makeWorkbench({
        read: async () => structuredClone(disk),
        save: async (_name, book) => { if (failSave) throw new Error('模拟故障'); disk = structuredClone(book); },
        createEntry: (_name, book) => { const uid = Math.max(0, ...Object.values(book.entries).map(e => e.uid)) + 1; return book.entries[uid] = { uid, key: [], comment: '', content: '', disable: false }; },
        loadState: () => structuredClone(data), saveState: value => { data = structuredClone(value); },
        selectedBook: () => selected, mode: () => mode, changed: () => {},
    });
    return { app, disk: () => disk, state: () => data, edit: fn => fn(disk), fail: () => { failSave = true; }, select: name => { selected = name; }, setMode: value => { mode = value; } };
}

test('确认模式先保存提案，应用时只修改正文并可撤销', async () => {
    const s = setup();
    const { revision } = await s.app.get(1);
    const proposal = await s.app.propose({ uid: 1, base_revision: revision, content: '位于南方', reason: '修正方位' });
    assert.match(proposal.status, /等待/);
    assert.equal(s.disk().entries[1].content, '位于北方');
    await s.app.apply(proposal.id);
    assert.equal(s.disk().entries[1].content, '位于南方');
    assert.deepEqual(s.disk().entries[1].extra, { keep: true });
    assert.equal(s.state().drafts.length, 0);
    await s.app.undo(s.state().history[0].id);
    assert.equal(s.disk().entries[1].content, '位于北方');
});

test('外部修改后拒绝应用旧提案，避免覆盖', async () => {
    const s = setup();
    const { revision } = await s.app.get(1);
    const draft = await s.app.propose({ uid: 1, base_revision: revision, content: '南方', reason: '修正' });
    s.edit(book => { book.entries[1].content = '东方'; });
    await assert.rejects(s.app.apply(draft.id), /已发生变化/);
    assert.equal(s.disk().entries[1].content, '东方');
});

test('读取之后条目变化时，拒绝基于旧内容提交修改', async () => {
    const s = setup('direct');
    const { revision } = await s.app.get(1);
    s.edit(book => { book.entries[1].content = '东方'; });
    await assert.rejects(s.app.propose({ uid: 1, base_revision: revision, content: '南方', reason: '修正' }), /读取后已变化/);
    assert.equal(s.disk().entries[1].content, '东方');
});

test('直接模式可以创建条目并撤销，切换世界书时拒绝跨书撤销', async () => {
    const s = setup('direct');
    const result = await s.app.propose({ title: '城区', keys: ['城区'], content: '旧城区', reason: '新增' });
    assert.equal(s.disk().entries[result.uid].content, '旧城区');
    s.select('其他');
    await assert.rejects(s.app.undo(s.state().history[0].id), /所属/);
    s.select('设定');
    await s.app.undo(s.state().history[0].id);
    assert.equal(s.disk().entries[result.uid], undefined);
});

test('保存失败时保留修改前快照并标记结果待核实', async () => {
    const s = setup('direct');
    const { revision } = await s.app.get(1);
    s.fail();
    await assert.rejects(s.app.propose({ uid: 1, base_revision: revision, content: '南方', reason: '修正' }), /保存或复核失败/);
    assert.equal(s.state().history[0].before.content, '位于北方');
    assert.equal(s.state().history[0].status, '写入结果待核实');
});

test('完整标题、关键词和普通命中按三级区分', () => {
    const cases = [
        [{ comment: '  Release Notes \t', key: ['RELEASE NOTES'] }, 'release notes', 0],
        [{ comment: 'Archive', key: ['Draft', ' \tQuick Start\n'] }, 'quick start', 1],
        [{ comment: ' 使用说明 ', key: ['文档'] }, '使用说明', 0],
        [{ key: ['  安装指南  '] }, '安装指南', 1],
        [{ comment: 'Pineapple', key: ['Apple Pie'] }, 'apple', 2],
        [{ comment: '  ALPHA  ' }, 'alpha', 0],
        [{}, 'absent', 2],
        [{ comment: ' \t', key: ['', '  '] }, '', 2],
        [{ comment: 'Blue  Sky', key: ['BLUE\tSKY'] }, 'blue sky', 2],
        [{ comment: 'Quick Start Guide', key: ['QUICK START'] }, 'quick start', 1]
    ];
    for (const [entry, query, expected] of cases) assert.equal(priority(entry, query), expected);
});

test('先分级再截取，统计全部命中，同级和空查询保持原顺序', async () => {
    const s = setup();
    const entries = Array.from({ length: 35 }, (_, uid) => ({ uid, content: '王城外' }));
    entries.push({ uid: 35, key: [' 王城 '] }, { uid: 36, comment: '王城' }, { uid: 37, comment: '王城' });
    s.edit(book => { book.entries = entries; });
    const result = await s.app.list(' 王城 ');
    assert.equal(result.total, 38);
    assert.equal(result.entries.length, 30);
    assert.deepEqual(result.entries.slice(0, 5).map(e => e.uid), [36, 37, 35, 0, 1]);
    assert.deepEqual((await s.app.list('  ')).entries.map(e => e.uid), entries.slice(0, 30).map(e => e.uid));
});

test('多词跨字段匹配，摘要定位正文最早命中，搜索不授予修改权限', async () => {
    const s = setup('direct');
    s.edit(book => Object.assign(book.entries[1], {
        key: ['Sea'], content: 'İ🌊'.repeat(120) + '北港' + '桥'.repeat(300) + '旧址',
    }));
    const before = structuredClone(s.disk());
    const { entries: [entry] } = await s.app.list('王城 SEA 旧址 北港');
    assert.match(entry.excerpt, /^….*北港.*…$/);
    assert.ok(entry.excerpt.length <= 180 && entry.excerpt.isWellFormed());
    assert.equal((await s.app.list('王城 南港')).total, 0);
    assert.equal(entry.revision, undefined);
    await assert.rejects(s.app.propose({ uid: 1, content: '南港', reason: '测试' }), /重新读取/);
    assert.deepEqual(s.disk(), before);
    await assert.rejects(s.app.list('字'.repeat(201)), /搜索词无效/);
    await assert.rejects(s.app.list(null), /搜索词无效/);
});

test('仅标题匹配保护开头的表情边界，跨窗口和末尾命中均可见', async () => {
    const s = setup();
    s.edit(book => { book.entries[1].content = '字'.repeat(179) + '🌊' + '岸'.repeat(200) + '灯塔'; });
    assert.equal((await s.app.list('王城')).entries[0].excerpt, '字'.repeat(179));
    assert.match((await s.app.list('🌊岸')).entries[0].excerpt, /🌊岸/);
    assert.match((await s.app.list('灯塔')).entries[0].excerpt, /灯塔$/);
});

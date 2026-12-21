import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkbenchKernel } from '../../core/kernel.js';
import { createShardStoreController } from '../../server-plugins/wbw-shard-store/index.mjs';
import {
    applyHydratedContent,
    buildMergedWorldbookJson,
    computeShardFillPlan,
    fastFilterEntries,
    parseShardPointer,
} from './core.js';
import { mount } from './index.js';

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'wbw-shard-test-'));
}

test('wbw-shard-store：单条读写、哈希并发冲突拦截、无变化不存冗余快照与导出还原', () => {
    const tmp = makeTempDir();
    try {
        let clock = 1_700_000_000_000;
        const ctrl = createShardStoreController({
            resolveUserRoot: (req) => path.join(tmp, req.user?.profile?.handle || 'u1'),
            now: () => (clock += 1000),
        });
        const req = { user: { profile: { handle: 'alice' } } };

        const imp = ctrl.batchPut(req, 'all_works_v1', {
            worldName: '全部作品合集',
            entries: { 0: '初始正文A', 1: '初始正文B：双马尾少女' },
            comments: { 0: '[碧蓝航线] 企业', 1: '[原神] 芙宁娜' },
        });
        assert.equal(imp.written, 2);
        assert.equal(imp.entryCount, 2);

        const g0 = ctrl.getEntry(req, 'all_works_v1', '0');
        assert.equal(g0.content, '初始正文A');
        assert.equal(g0.snapshotCount, 0);

        // No-op write should NOT create snapshot
        const same = ctrl.putEntry(req, 'all_works_v1', '0', {
            content: '初始正文A',
            expectedHash: g0.hash,
        });
        assert.equal(same.unchanged, true);
        assert.equal(same.snapshotCreated, null);

        // Real edit creates snapshot of previous content
        const upd = ctrl.putEntry(req, 'all_works_v1', '0', {
            content: '第二版正文A',
            expectedHash: g0.hash,
        });
        assert.equal(upd.unchanged, false);
        assert.equal(upd.snapshotCreated?.reason, 'before_edit');

        // Optimistic lock rejects stale hash
        assert.throws(() => {
            ctrl.putEntry(req, 'all_works_v1', '0', {
                content: '冲突覆盖',
                expectedHash: g0.hash,
            });
        }, (err) => err.status === 409);

        // Body search returns only matching UIDs
        const sr = ctrl.searchBody(req, 'all_works_v1', { query: '双马尾' });
        assert.deepEqual(sr.uids, ['1']);

        // Rollback restores initial content and saves before_rollback safety snapshot
        const snaps1 = ctrl.listEntrySnapshots(req, 'all_works_v1', '0');
        assert.equal(snaps1.snapshots.length, 1);
        const rb = ctrl.rollback(req, 'all_works_v1', '0', { snapshotId: snaps1.snapshots[0].id });
        assert.equal(rb.content, '初始正文A');
        assert.equal(rb.safetySnapshot?.reason, 'before_rollback');

        const afterRollback = ctrl.getEntry(req, 'all_works_v1', '0');
        assert.equal(afterRollback.content, '初始正文A');
        assert.equal(afterRollback.snapshotCount, 2);

        // Can undo the rollback via the before_rollback safety snapshot
        const undoRb = ctrl.rollback(req, 'all_works_v1', '0', { snapshotId: rb.safetySnapshot.id });
        assert.equal(undoRb.content, '第二版正文A');

        // Search cache stays fresh after edit & rollback
        assert.deepEqual(ctrl.searchBody(req, 'all_works_v1', { query: '第二版' }).uids, ['0']);

        // Export returns all latest shard contents
        const exp = ctrl.exportBook(req, 'all_works_v1');
        assert.equal(exp.entryCount, 2);
        assert.equal(exp.entries['0'], '第二版正文A');
        assert.equal(exp.entries['1'], '初始正文B：双马尾少女');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('wbw-shard-store：滚动快照淘汰（单条上限、整书上限、天数过期）与路径越界/跨用户隔离', () => {
    const tmp = makeTempDir();
    try {
        let clock = 1_700_000_000_000;
        const ctrl = createShardStoreController({
            resolveUserRoot: (req) => path.join(tmp, req.user?.profile?.handle || 'u1'),
            maxSnapshotsPerEntry: 3,
            maxSnapshotsPerBook: 4,
            maxSnapshotAgeDays: 7,
            now: () => clock,
        });
        const alice = { user: { profile: { handle: 'alice' } } };
        const bob = { user: { profile: { handle: 'bob' } } };

        ctrl.batchPut(alice, 'book1', { entries: { 0: 'v0', 1: 'b0' } });
        for (let i = 1; i <= 5; i++) {
            clock += 1000;
            ctrl.putEntry(alice, 'book1', '0', { content: `v${i}` });
        }
        // Per-entry cap = 3 -> only latest 3 snapshots kept for uid 0 (v4, v3, v2)
        const s0 = ctrl.listEntrySnapshots(alice, 'book1', '0').snapshots;
        assert.equal(s0.length, 3);
        assert.ok(s0[0].preview.includes('v4'));
        assert.ok(s0[2].preview.includes('v2'));

        // Book-wide cap = 4: add 2 snapshots on uid 1 -> total must stay <= 4
        clock += 1000;
        ctrl.putEntry(alice, 'book1', '1', { content: 'b1' });
        clock += 1000;
        ctrl.putEntry(alice, 'book1', '1', { content: 'b2' });
        const bookSnaps = ctrl.listBookSnapshots(alice, 'book1', 20);
        assert.equal(bookSnaps.total, 4);

        // Age TTL = 7 days: advance 10 days -> old snapshots pruned on next write
        clock += 10 * 86400 * 1000;
        const aged = ctrl.putEntry(alice, 'book1', '1', { content: 'b3' });
        assert.ok(aged.pruned >= 4);
        assert.equal(ctrl.listBookSnapshots(alice, 'book1', 20).total, 1);

        // Cross-user isolation
        assert.equal(ctrl.listBooks(bob).books.length, 0);
        assert.throws(() => ctrl.getEntry(bob, 'book1', '0'), (err) => err.status === 404);

        // Path traversal blocked
        assert.throws(() => ctrl.getEntry(alice, '../etc', '0'), (err) => err.status === 400);
        assert.throws(() => ctrl.getEntry(alice, 'book1', '../secret'), (err) => err.status === 400);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('fastFilterEntries 与 buildMergedWorldbookJson：精准快搜与无损还原', () => {
    const entries = [
        { uid: 0, comment: '[碧蓝航线] 企业', key: ['企业', '灰色幽灵'], keysecondary: ['白鹰'], group: '碧蓝', content: '', extensions: { wbwShard: { bookId: 'b1', uid: '0' } } },
        { uid: 1, comment: '[原神] 芙宁娜', key: ['芙宁娜'], keysecondary: ['枫丹'], group: '原神', content: '', extensions: { wbwShard: { bookId: 'b1', uid: '1' } } },
        { uid: 2, comment: '[明日方舟] 阿米娅', key: ['阿米娅'], keysecondary: [], group: '方舟', content: '黑发双马尾兔耳少女' },
    ];

    const r1 = fastFilterEntries(entries, '企业');
    assert.deepEqual(r1.filtered.map((e) => e.uid), [0]);

    // Multi-token across comment + secondary key
    const r2 = fastFilterEntries(entries, '碧蓝 白鹰');
    assert.deepEqual(r2.filtered.map((e) => e.uid), [0]);

    // Local body search on non-shard entry
    const r3 = fastFilterEntries(entries, '双马尾', { includeBody: true });
    assert.deepEqual(r3.filtered.map((e) => e.uid), [2]);

    // Server body hit UIDs on shard entry
    const r4 = fastFilterEntries(entries, '企业专属词', { includeBody: true, bodyHitUids: new Set(['0']) });
    assert.deepEqual(r4.filtered.map((e) => e.uid), [0]);

    // Parse shard pointer
    assert.deepEqual(parseShardPointer(entries[0]), { bookId: 'b1', uid: '0' });
    assert.equal(parseShardPointer(entries[2]), null);

    // Lossless merge removes wbwShard marker and empty extensions object
    const merged = buildMergedWorldbookJson(
        { entries: { 0: entries[0], 1: entries[1] } },
        'b1',
        { 0: '完整企业内容', 1: '完整芙宁娜内容' },
    );
    assert.equal(merged.restoredCount, 2);
    assert.equal(merged.missingCount, 0);
    assert.equal(merged.data.entries[0].content, '完整企业内容');
    assert.equal(merged.data.entries[0].extensions, undefined);
});

test('kernel 集成：原生搜索过滤器挂载/卸载无损还原与 WORLDINFO_SCAN_DONE 按需补填', async () => {
    const tmp = makeTempDir();
    try {
        const ctrl = createShardStoreController({
            resolveUserRoot: () => tmp,
        });
        const reqStub = { user: { profile: { handle: 'u1' } } };
        ctrl.batchPut(reqStub, 'all_works', {
            entries: { 0: '完整企业设定内容', 1: '完整芙宁娜设定内容', 2: '超预算测试'.repeat(300) },
        });

        const origFilterFn = (arr) => arr.filter(() => true);
        const fakeFilter = {
            filterData: { world_info_search: '企业' },
            filterFunctions: { world_info_search: origFilterFn },
            scoreCache: new Map(),
            cacheScores(type, map) { this.scoreCache.set(type, map); },
            onDataChanged() {},
        };

        const listeners = new Map();
        const eventTypes = { WORLDINFO_SCAN_DONE: 'wi_scan_done', WORLDINFO_UPDATED: 'wi_updated' };
        const fakeFetch = async (url, init) => {
            const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
            let status = 200;
            let payload;
            try {
                if (url.endsWith('/health')) payload = ctrl.health();
                else if (url.endsWith('/batch-get')) {
                    const bookId = url.split('/books/')[1].split('/')[0];
                    payload = ctrl.batchGet(reqStub, decodeURIComponent(bookId), parsedBody);
                } else {
                    status = 404;
                    payload = { ok: false, error: 'not found' };
                }
            } catch (err) {
                status = err.status || 500;
                payload = { ok: false, error: err.message };
            }
            return {
                ok: status >= 200 && status < 300,
                status,
                json: async () => payload,
            };
        };

        const settingsObj = {};
        const kernel = createWorkbenchKernel({
            host: {
                onEvent: (name, fn, opts) => {
                    if (!listeners.has(name)) listeners.set(name, []);
                    listeners.get(name).push({ fn, last: Boolean(opts?.last) });
                },
                offEvent: (name, fn) => {
                    const arr = listeners.get(name) || [];
                    const idx = arr.findIndex((x) => x.fn === fn);
                    if (idx >= 0) arr.splice(idx, 1);
                },
                registerFunctionTool: () => {},
                unregisterFunctionTool: () => {},
                mountPanel: () => {},
                unmountPanel: () => {},
                loadStyle: () => {},
                unloadStyle: () => {},
                hostApis: {
                    worldInfoFilter: fakeFilter,
                    worldInfoSearchFilterType: 'world_info_search',
                    shardStoreFetchImpl: fakeFetch,
                },
                getContext: () => ({ eventTypes }),
            },
            getSettings: () => settingsObj,
            saveSettings: () => {},
        });

        kernel.registerModule({
            id: 'worldbook_shard_fast',
            title: '大书分片与极速检索',
            kind: 'passive',
            defaultEnabled: false,
            load: () => Promise.resolve({ mount }),
        });

        await kernel.start();
        assert.equal(fakeFilter.filterFunctions.world_info_search, origFilterFn);

        await kernel.setModuleEnabled('worldbook_shard_fast', true);
        assert.notEqual(fakeFilter.filterFunctions.world_info_search, origFilterFn);

        // Hooked native filter MUST work when invoked unbound like ST FilterHelper.applyFilters:
        // Object.values(this.filterFunctions).reduce((d, fn) => fn(d), data)
        const sample = [
            { uid: 0, comment: '[碧蓝航线] 企业', key: ['企业'], content: '' },
            { uid: 1, comment: '[原神] 芙宁娜', key: ['芙宁娜'], content: '' },
        ];
        const runLikeHostApplyFilters = (entries) => Object.values(fakeFilter.filterFunctions).reduce((d, fn) => fn(d), entries);
        fakeFilter.filterData.world_info_search = '';
        const unfiltered = runLikeHostApplyFilters(sample);
        assert.deepEqual(unfiltered.map((e) => e.uid), [0, 1]);

        fakeFilter.filterData.world_info_search = '企业';
        const filtered = runLikeHostApplyFilters(sample);
        assert.deepEqual(filtered.map((e) => e.uid), [0]);
        assert.ok(fakeFilter.scoreCache.get('world_info_search')?.has(0));

        // WORLDINFO_SCAN_DONE hydrates only triggered shard entries
        const e0 = { uid: 0, comment: '[碧蓝航线] 企业', disable: false, content: '', extensions: { wbwShard: { bookId: 'all_works', uid: '0' } } };
        const e1 = { uid: 1, comment: '[原神] 芙宁娜', disable: false, content: '', extensions: { wbwShard: { bookId: 'all_works', uid: '1' } } };
        const activatedMap = new Map([['shell.0', e0], ['shell.1', e1]]);
        const scanHandlers = listeners.get(eventTypes.WORLDINFO_SCAN_DONE) || [];
        assert.equal(scanHandlers.length, 1);
        assert.equal(scanHandlers[0].last, true);
        await scanHandlers[0].fn({ activated: { entries: activatedMap } });

        assert.equal(e0.content, '完整企业设定内容');
        assert.equal(e1.content, '完整芙宁娜设定内容');

        // Budget guard test on pure helper
        const bigPlan = computeShardFillPlan(new Map([['a', { uid: 2, content: '', extensions: { wbwShard: { bookId: 'all_works', uid: '2' } } }], ['b', { uid: 0, content: '', extensions: { wbwShard: { bookId: 'all_works', uid: '0' } } }]]));
        const applied = applyHydratedContent(bigPlan.plan, new Map([['all_works', new Map([['2', 'a'.repeat(100)], ['0', 'b'.repeat(100)]])]]), { maxChars: 120 });
        assert.equal(applied.filled, 1);
        assert.equal(applied.budgetSkipped.length, 1);

        // Disabling module cleanly restores native Fuse filter & removes listeners
        await kernel.setModuleEnabled('worldbook_shard_fast', false);
        assert.equal(fakeFilter.filterFunctions.world_info_search, origFilterFn);
        assert.equal((listeners.get(eventTypes.WORLDINFO_SCAN_DONE) || []).length, 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

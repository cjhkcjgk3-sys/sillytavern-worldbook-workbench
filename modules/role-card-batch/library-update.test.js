import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryUpdateFingerprint, planLibraryUpdate } from './src/novel/libraryUpdate.js';
import { applyArchiveSkips, hydrateRoleBatch, updateRoleNames } from './src/novel/roleBatchState.js';
import { createSillyTavernHost } from './src/host/sillyTavern.js';
import { importRoleImageZip } from './src/novel/roleImageLibrary.js';

const library = (roles, items = []) => ({
    workName: '作品', workNames: ['作品'], workGroups: [], checklist: { roles, skins: [] }, items,
});
const image = (name, path) => ({ name, fileName: name, path });

test('更新名单保留已完成记录，删除待生成项并增加新角色', () => {
    const batch = hydrateRoleBatch({ names: ['甲', '乙', '丙'], items: [
        { id: 'done', processed: true, swipe: 3 }, { id: 'pending' }, { id: 'failed', failed: true },
    ] });
    const oldLibrary = library(['甲', '乙', '丙'], [image('甲', 'old')]);
    const newLibrary = library(['乙', '丁'], [image('乙', 'new-b'), image('丁', 'new-d')]);
    const plan = planLibraryUpdate({ roster: '甲\n乙\n丙', batch, archive: ['甲'], oldLibrary, newLibrary });
    assert.deepEqual(plan.next, ['乙', '丁']);
    assert.deepEqual(plan.protectedNames, ['甲']);
    assert.deepEqual(plan.removed, ['丙']);
    assert.deepEqual(plan.added, ['丁']);
    updateRoleNames(batch, plan.next);
    assert.equal(batch.history.find(item => item.name === '甲').id, 'done');
    assert.equal(batch.history.find(item => item.name === '甲').swipe, 3);
    assert.equal(batch.items.find(item => item.name === '乙').id, 'pending');
    assert.equal(batch.history.find(item => item.name === '丙').id, 'failed');
});

test('重名图片必须报告，作品前缀的已完成角色自动跳过', () => {
    const oldLibrary = library(['甲'], [image('甲', 'old')]);
    const newLibrary = library(['作品·甲', '乙'], [image('乙', 'one'), image('乙', 'two')]);
    const plan = planLibraryUpdate({ roster: '甲', batch: { items: [{ name: '甲', processed: true }] }, archive: ['甲'], oldLibrary, newLibrary });
    assert.deepEqual(plan.completedAliases, ['作品·甲']);
    assert.deepEqual(plan.ambiguousImages.map(item => item.name), ['乙']);
    assert.deepEqual(plan.protectedNames, ['甲']);
});

test('作品别名变化会阻止应用，缺图则明确列出', () => {
    const oldLibrary = library(['甲'], [image('甲', 'old')]);
    const newLibrary = library(['乙'], []);
    const plan = planLibraryUpdate({ roster: '甲', batch: null, archive: [], oldLibrary, newLibrary });
    assert.deepEqual(plan.missingImages, ['乙']);
    assert.throws(() => planLibraryUpdate({ roster: '甲', archive: [], oldLibrary,
        newLibrary: { ...newLibrary, workNames: ['另一作品'] } }), /作品名称或别名/);
});

test('同一角色的不同写法标记为疑似重复，而不同作品的同名不合并', () => {
    const oldLibrary = library(['甲'], [image('甲', 'old')]);
    const newLibrary = library(['乙', '作品·乙', '甲（作品甲）', '甲（作品乙）'], []);
    const plan = planLibraryUpdate({ roster: '甲', batch: null, archive: [], oldLibrary, newLibrary });
    assert.ok(plan.duplicateNames.some(pair => pair.includes('乙') && pair.includes('作品·乙')));
});

test('只有酒馆保存并回读一致时才确认成功', async () => {
    const settings = {};
    let saved;
    const host = createSillyTavernHost({ extensionSettings: settings, saveAndReadSettings: async name => {
        if (saved === 'fail') return { roleNames: '旧名单' };
        saved = structuredClone(settings[name]);
        return saved;
    } });
    await host.writeSettingsVerified('st-role-card-batch', { roleNames: '甲\n乙', roleArchive: ['甲'] });
    assert.deepEqual(saved, { roleNames: '甲\n乙', roleArchive: ['甲'] });
    saved = 'fail';
    await assert.rejects(host.writeSettingsVerified('st-role-card-batch', { roleNames: '新名单' }), /不一致/);
    await assert.rejects(createSillyTavernHost().writeSettingsVerified('x', {}), /无法核对/);
});

test('刷新时补齐默认字段不影响恢复核对，真实进度变化仍被发现', () => {
    const batch = hydrateRoleBatch({ id:'batch', identity:'chat', names:['甲'], items:[{id:'x', name:'甲'}], history:[], revision:1 });
    const original = { identity:'chat', roster:'甲', batch, archive:[], parked:[], library:library(['甲']) };
    const before = libraryUpdateFingerprint(original);
    batch.items[0].processing = false;
    batch.items[0].legacy = false;
    assert.equal(libraryUpdateFingerprint(original), before);
    batch.items[0].processed = true;
    assert.notEqual(libraryUpdateFingerprint(original), before);
    const other = hydrateRoleBatch({ id:'other', identity:'other-chat', names:['乙'], items:[{id:'y'}], history:[], revision:1 });
    original.batches = { 'other-chat': other };
    const crossChat = libraryUpdateFingerprint(original);
    other.items[0].processed = true;
    assert.notEqual(libraryUpdateFingerprint(original), crossChat);
});

test('暂存记录写入失败时终止导入并清理已上传的新图片', async () => {
    const deleted = [];
    const host = {
        uploadRoleImage: async () => '/user/images/st-role-card-batch-role-images/test.png',
        deleteRoleImage: async path => deleted.push(path),
    };
    const entries = [{ name: '作品/00-角色清单.md' }, { name: '作品/甲.png' }];
    const open = async () => ({ entries, readEntry: async entry => new Blob([
        entry.name.endsWith('.md') ? '# 作品角色图片清单\n- [x] [甲](甲.png)' : 'fake',
    ]) });
    await assert.rejects(importRoleImageZip({ name:'test.zip', size:100 }, host, {
        open, makeThumbnail: async () => ({ok:true}), onUploaded: () => { throw new Error('磁盘记录失败'); },
    }), /磁盘记录失败/);
    assert.deepEqual(deleted, ['/user/images/st-role-card-batch-role-images/test.png']);
});

test('可以从完整图片包中选择子名单，未选择的图片不会自动排队', () => {
    const oldLibrary = library(['甲', '乙'], [image('甲', 'old')]);
    const newLibrary = library(['甲', '乙', '丙'], [image('甲', 'a'), image('乙', 'b'), image('丙', 'c')]);
    const plan = planLibraryUpdate({ roster:'甲\n乙', batch:null, archive:['甲'], oldLibrary, newLibrary, desiredRoster:'乙' });
    assert.deepEqual(plan.next, ['乙']);
    assert.deepEqual(plan.added, []);
    assert.throws(() => planLibraryUpdate({ roster:'甲', archive:[], oldLibrary, newLibrary, desiredRoster:'' }), /名单为空/);
});

test('清单明确的别名与其他聊天已完成记录匹配，不合并本体与 META', () => {
    const oldLibrary = library(['旧名'], [image('旧名', 'old')]);
    const newLibrary = library(['企业', '企业（META）', '拉菲'], [
        { ...image('企业', 'base'), aliases: ['Enterprise'] },
        { ...image('企业（META）', 'meta'), aliases: ['企业·META'] },
        image('拉菲', 'laffey'),
    ]);
    const plan = planLibraryUpdate({ roster: '旧名', batch: { items: [] },
        batches: { other: { items: [{ name: 'Enterprise', processed: true }], history: [] } },
        archive: ['企业·META'], oldLibrary, newLibrary });
    assert.deepEqual(plan.completedAliases, ['企业', '企业（META）']);
    assert.ok(!plan.completedAliases.includes('拉菲'));
    assert.deepEqual(plan.suspicious, []);
    const onlyBase = planLibraryUpdate({ roster:'旧名', batch:null, archive:['Enterprise'], oldLibrary, newLibrary });
    assert.deepEqual(onlyBase.completedAliases, ['企业']);
});

test('大名单中已完成角色在替换后全部跳过', () => {
    const names = Array.from({ length: 899 }, (_, i) => `角色${i + 1}`);
    const completed = names.slice(0, 225);
    const items = names.map((name, i) => image(name, `image-${i}`));
    const images = library(names, items);
    const plan = planLibraryUpdate({ roster: names.join('\n'), batch:null, archive:completed, oldLibrary:images, newLibrary:images });
    const batch = hydrateRoleBatch({ names: plan.next, items: [], history: [] });
    applyArchiveSkips(batch, [...new Set([...completed, ...plan.completedAliases])], images.workNames);
    assert.equal(batch.items.filter(item => item.processed).length, 225);
    assert.equal(batch.items.slice(225).filter(item => item.processed).length, 0);
});

test('已完成新泽西不应导致另一角色泽西被跳过', () => {
    const images = library(['新泽西', '泽西'], [image('新泽西', 'new-jersey'), image('泽西', 'jersey')]);
    const plan = planLibraryUpdate({ roster:'新泽西\n泽西', batch:null, archive:['新泽西'], oldLibrary:images, newLibrary:images });
    assert.deepEqual(plan.completedAliases, ['新泽西']);
    const batch = hydrateRoleBatch({ names:plan.next, items:[], history:[] });
    applyArchiveSkips(batch, ['新泽西'], images.workNames);
    assert.equal(batch.items[0].processed, true);
    assert.notEqual(batch.items[1].processed, true);
});

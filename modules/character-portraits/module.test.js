import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createPortraitsBridge } from '../../core/portraits-bridge.js';
import { createPortraitsStoreController } from '../../server-plugins/wbw-portraits-store/index.mjs';
import {
    buildFlatPreviewList,
    computeBoardLayout,
    computeTightCropBox,
    createPortraitSessionTracker,
    DEFAULT_PORTRAIT_HINT,
    DEFAULT_SETTINGS,
    filterAndSortCharacters,
    findCharacterForImport,
    formatBatchRosterName,
    hasWholeWordMatch,
    injectEphemeralPortraits,
    listWorksFromManifest,
    matchCharacterForBatchName,
    matchCharactersInText,
    normalizeSettings,
    parsePortraitFilename,
    stripCommonRootFolder,
} from './core.js';
import {
    reviewQueue, reviewScope, SKIN_REVIEW_KEY,
    clearReviewState,
    formatReviewReport,
    getCharacterReviewSummary,
    getReviewMark,
    loadReviewState,
    REVIEW_STORAGE_KEY,
    saveReviewState,
    setReviewMark,
    summarizeReview,
} from './review.js';
import { parseZipEntries } from './zip-reader.js';

// Minimal valid 1x1 PNG bytes (magic bytes + IHDR/IDAT/IEND)
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_WEBP_BUF = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4, 16), Buffer.from('WEBP'), Buffer.from('VP8L'), Buffer.alloc(8, 0)]);

test('wbw-portraits-store：登记角色、多皮肤原子写入、读取、删除回退默认皮、魔数校验、防越界与跨用户隔离', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wbw-port-'));
    try {
        const ctrl = createPortraitsStoreController({
            resolveUserRoot: (req) => path.join(tmpRoot, req.user.profile.handle),
        });
        const reqA = { user: { profile: { handle: 'alice' } } };
        const reqB = { user: { profile: { handle: 'bob' } } };

        assert.equal(ctrl.health(reqA).characterCount, 0);

        ctrl.upsertCharacter(reqA, { id: 'char_ent', name: '企业', aliases: ['灰色幽灵', 'Enterprise'], work: '碧蓝航线' });
        assert.equal(ctrl.health(reqA).characterCount, 1);
        assert.equal(ctrl.health(reqB).characterCount, 0, '不同用户必须目录隔离');

        const s1 = ctrl.putSkin(reqA, 'char_ent', 'skin_base', {
            label: '原皮',
            mimeType: 'image/png',
            base64: TINY_PNG_B64,
            width: 800,
            height: 1200,
            hasFaceInset: true,
        });
        assert.equal(s1.ok, true);
        assert.equal(s1.character.defaultSkinId, 'skin_base');

        const s2 = ctrl.putSkin(reqA, 'char_ent', 'skin_dress', {
            label: '礼服',
            mimeType: 'image/webp',
            base64: TINY_WEBP_BUF.toString('base64'),
            width: 1024,
            height: 1024,
            setDefault: true,
        });
        assert.equal(s2.ok, true);
        assert.equal(s2.character.defaultSkinId, 'skin_dress');

        const got = ctrl.getSkin(reqA, 'char_ent', 'skin_base');
        assert.equal(got.mimeType, 'image/png');
        assert.equal(got.dataUrl, `data:image/png;base64,${TINY_PNG_B64}`);

        // 拒绝伪造魔数
        assert.throws(
            () => ctrl.putSkin(reqA, 'char_ent', 'skin_fake', {
                label: '伪图',
                mimeType: 'image/png',
                base64: Buffer.from('not a real png file at all').toString('base64'),
            }),
            /校验未通过/,
        );

        // 拒绝路径越界
        assert.throws(() => ctrl.upsertCharacter(reqA, { id: '../escape', name: '越界' }), /非法标识/);
        assert.throws(() => ctrl.getSkin(reqA, 'char_ent', '../secret'), /非法标识/);

        // 删除当前默认皮肤后自动回退到剩余皮肤
        const delSkin = ctrl.deleteSkin(reqA, 'char_ent', 'skin_dress');
        assert.equal(delSkin.character.defaultSkinId, 'skin_base');
        assert.equal(ctrl.health(reqA).skinCount, 1);

        // 删除角色同时删除磁盘图片目录
        const delChar = ctrl.deleteCharacter(reqA, 'char_ent');
        assert.equal(delChar.deleted, true);
        assert.equal(ctrl.health(reqA).characterCount, 0);
        assert.equal(fs.existsSync(path.join(tmpRoot, 'alice', 'wbw-portraits', 'images', 'char_ent')), false);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('normalizeSettings：默认值与边界钳制', () => {
    assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
    const s = normalizeSettings({
        storageBackend: 'invalid',
        sendMode: 'always_mentioned',
        maxImagesPerRequest: 99,
        scanMessageCount: 0,
        detailLevel: 'low',
        bgColor: 'bad-color',
        maxLongSide: 100,
        quality: 2,
    });
    assert.equal(s.storageBackend, 'auto');
    assert.equal(s.sendMode, 'always_mentioned');
    assert.equal(s.maxImagesPerRequest, 6);
    assert.equal(s.scanMessageCount, 1);
    assert.equal(s.detailLevel, 'low');
    assert.equal(s.bgColor, '#D8DCE3');
    assert.equal(s.maxLongSide, 512);
    assert.equal(s.quality, 0.98);
});

test('hasWholeWordMatch & matchCharactersInText：防中文子串/英文词内误撞且忽略无皮肤角色', () => {
    assert.equal(hasWholeWordMatch('女仆长端来红茶', '女仆').matched, false);
    assert.equal(hasWholeWordMatch('阿米娅微笑点头', '米娅', ['阿米娅']).matched, false);
    assert.equal(hasWholeWordMatch('Enterprises moved ahead', 'Enterprise').matched, false);
    assert.equal(hasWholeWordMatch('Enterprise smiled at Yorktown', 'Enterprise').matched, true);
    assert.equal(hasWholeWordMatch('企业推开了门', '企业').matched, true);

    const manifest = {
        characters: {
            c1: { id: 'c1', name: '米娅', aliases: [], defaultSkinId: 's1', skins: { s1: { id: 's1', label: '原皮' } } },
            c2: { id: 'c2', name: '阿米娅', aliases: [], defaultSkinId: 's1', skins: { s1: { id: 's1', label: '原皮' } } },
            c3: { id: 'c3', name: '无图角色', aliases: [], defaultSkinId: '', skins: {} },
        },
    };
    const hits = matchCharactersInText('阿米娅和无图角色一起走进大厅。', manifest);
    assert.deepEqual(hits.map(h => h.charId), ['c2']);
});

test('createPortraitSessionTracker：首次发送/中止重试/切皮肤重发/一键补发/每次都发', () => {
    const manifest = {
        characters: {
            ent: {
                id: 'ent',
                name: '企业',
                aliases: ['灰色幽灵'],
                defaultSkinId: 's_base',
                skins: {
                    s_base: { id: 's_base', label: '原皮' },
                    s_dress: { id: 's_dress', label: '礼服' },
                },
            },
            bel: {
                id: 'bel',
                name: '贝尔法斯特',
                aliases: ['贝法'],
                defaultSkinId: 's_b',
                skins: { s_b: { id: 's_b', label: '女仆装' } },
            },
        },
    };

    const tracker = createPortraitSessionTracker();
    // 1. 首次出现
    const pick1 = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业走进港口', sendMode: 'first_seen', maxImages: 2 });
    assert.deepEqual(pick1.map(x => [x.charId, x.skinId, x.reason]), [['ent', 's_base', 'first_seen']]);

    // 2. 生成中止不标记已发，下一轮自动重试
    tracker.beginPending('chat1', pick1);
    assert.equal(tracker.abortPending(), true);
    assert.equal(tracker.abortPending(), false);
    const pickRetry = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业再次开口', sendMode: 'first_seen', maxImages: 2 });
    assert.equal(pickRetry.length, 1);

    // 3. 正式收到回复后标记已发并记录该楼层附带详情，下一轮不重复发送
    tracker.beginPending('chat1', pickRetry.map(x => ({ ...x, bytes: 12345, width: 1000, height: 1200, detailLevel: 'high' })));
    assert.equal(tracker.commitPending('chat1', 7), true);
    const floorLog = tracker.getFloorAttachments('chat1', 7);
    assert.equal(floorLog?.length, 1);
    assert.equal(floorLog[0].charName, '企业');
    assert.equal(floorLog[0].skinLabel, '原皮');
    assert.equal(floorLog[0].bytes, 12345);
    const pickRepeat = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业喝了口咖啡', sendMode: 'first_seen', maxImages: 2 });
    assert.equal(pickRepeat.length, 0);

    // 重置本聊天同时清空楼层附带日志
    tracker.resetChat('chat1');
    assert.equal(tracker.getFloorAttachments('chat1', 7), null);

    // 4. 切换皮肤自动重置，下一轮发送新皮肤
    tracker.setSkinOverride('chat1', 'ent', 's_dress');
    const pickSkin = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业换上了礼服', sendMode: 'first_seen', maxImages: 2 });
    assert.deepEqual(pickSkin.map(x => [x.charId, x.skinId, x.reason]), [['ent', 's_dress', 'first_seen']]);
    tracker.beginPending('chat1', pickSkin);
    tracker.commitPending('chat1');

    // 5. 手动一键补发：即使未在最后两楼提及，也排在最前且仅发 1 次
    tracker.queueResend('chat1', 'bel');
    const pickResend = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '雨声停了', sendMode: 'first_seen', maxImages: 2 });
    assert.deepEqual(pickResend.map(x => [x.charId, x.reason]), [['bel', 'manual_resend']]);
    tracker.beginPending('chat1', pickResend);
    tracker.commitPending('chat1');
    assert.equal(tracker.getPendingResendList('chat1').length, 0);

    // 6. always_mentioned 模式每次提到都发
    const pickAlways = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业和贝法站在码头', sendMode: 'always_mentioned', maxImages: 2 });
    assert.equal(pickAlways.length, 2);
});

test('injectEphemeralPortraits：dryRun 跳过、浅拷贝合并至末条 user、不污染原消息对象', () => {
    const origUserMsg = { role: 'user', content: '你今天穿着什么？' };
    const genData = { messages: [{ role: 'system', content: 'sys' }, origUserMsg] };
    const atts = [{ charName: '企业', skinLabel: '原皮', dataUrl: `data:image/png;base64,${TINY_PNG_B64}` }];

    const dryRes = injectEphemeralPortraits(genData, atts, { dryRun: true });
    assert.equal(dryRes.injected, false);
    assert.equal(genData.messages[1], origUserMsg);

    const okRes = injectEphemeralPortraits(genData, atts, { detailLevel: 'high', includePromptHint: true });
    assert.equal(okRes.injected, true);
    assert.equal(okRes.count, 1);
    assert.equal(typeof origUserMsg.content, 'string', '原消息对象不得被原地改写');
    assert.equal(Array.isArray(genData.messages[1].content), true);
    const imgPart = genData.messages[1].content.find(p => p.type === 'image_url');
    assert.equal(imgPart.image_url.detail, 'high');
    assert.equal(imgPart.image_url.url, atts[0].dataUrl);
});

test('computeTightCropBox & computeBoardLayout：透明边紧裁、不透明保留、二合一特写参考板尺寸约束', () => {
    const w = 20;
    const h = 20;
    const buf = new Uint8ClampedArray(w * h * 4);
    // Only center 6..13 x 4..15 opaque
    for (let y = 4; y <= 15; y++) {
        for (let x = 6; x <= 13; x++) {
            buf[(y * w + x) * 4 + 3] = 255;
        }
    }
    const cropped = computeTightCropBox(buf, w, h, { padRatio: 0 });
    assert.deepEqual(cropped, { sx: 6, sy: 4, sw: 8, sh: 12, trimmed: true });

    // Fully opaque image kept untouched
    const opaque = new Uint8ClampedArray(w * h * 4);
    opaque.fill(255);
    assert.equal(computeTightCropBox(opaque, w, h).trimmed, false);

    // 2-in-1 board keeps total width within maxLongSide
    const board = computeBoardLayout(800, 1200, { sw: 300, sh: 300 }, { maxLongSide: 1200 });
    assert.equal(board.hasFaceInset, true);
    assert.equal(board.canvasW <= 1200, true);
    assert.equal(board.canvasH <= 1200, true);
    assert.equal(board.insetRect.dx > board.bodyRect.dw, true);
});

test('kernel 生命周期：character_portraits 为被动增强默认关闭，启停不挂残留监听', async () => {
    const listeners = new Map();
    const store = {
        modules: {},
    };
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
            getContext: () => ({
                chat: [],
                eventTypes: {
                    CHAT_COMPLETION_PROMPT_READY: 'ccpr',
                    CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
                    MESSAGE_RECEIVED: 'mr',
                    GENERATION_STOPPED: 'gs',
                    CHAT_CHANGED: 'cc',
                },
                eventSource: { emit: () => {} },
            }),
            hostApis: { storage: { getItem: () => null, setItem: () => {} } },
        },
        getSettings: () => store,
        saveSettings: () => {},
    });

    kernel.registerModule({
        id: 'character_portraits',
        title: '角色立绘临时挂载',
        kind: 'passive',
        defaultEnabled: false,
        load: () => import('./index.js'),
    });

    await kernel.start();
    assert.equal(kernel.getModuleStates()[0].status, 'disabled');
    assert.equal(listeners.size, 0);

    await kernel.setModuleEnabled('character_portraits', true);
    assert.equal(kernel.getModuleStates()[0].status, 'active');
    assert.equal(listeners.get('ccsr')?.size, 1);

    await kernel.setModuleEnabled('character_portraits', false);
    assert.equal(listeners.get('ccsr')?.size, 0);
});

function buildTestZip(items) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const it of items) {
        const nameBuf = Buffer.from(it.name, 'utf8');
        const raw = Buffer.isBuffer(it.data) ? it.data : Buffer.from(it.data);
        const method = it.method ?? 0;
        const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
        const flags = (it.utf8 === false ? 0 : 0x0800) | (it.encrypted ? 0x0001 : 0);

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(flags, 6);
        lh.writeUInt16LE(method, 8);
        lh.writeUInt32LE(comp.length, 18);
        lh.writeUInt32LE(raw.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        locals.push(lh, nameBuf, comp);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(flags, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE(comp.length, 20);
        cd.writeUInt32LE(raw.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        centrals.push(cd, nameBuf);

        offset += lh.length + nameBuf.length + comp.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(items.length, 8);
    eocd.writeUInt16LE(items.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
}

test('parseZipEntries：真实 STORE/DEFLATE 大体积(>256KB)不死锁解压、中文名、跳过 __MACOSX/非图/加密条目', async () => {
    const pngBuf = Buffer.from(TINY_PNG_B64, 'base64');
    // >256 KB incompressible-ish buffer triggers DecompressionStream writable backpressure deadlock if misused!
    const largeBuf = Buffer.alloc(300 * 1024);
    for (let i = 0; i < largeBuf.length; i++) largeBuf[i] = (i * 31 + (i >> 7) * 17) & 0xff;
    const zip = buildTestZip([
        { name: '立绘包/企业_原皮.png', data: pngBuf, method: 0 },
        { name: '立绘包/企业_礼服.avif', data: largeBuf, method: 8 },
        { name: '__MACOSX/._企业_原皮.png', data: pngBuf, method: 0 },
        { name: '立绘包/说明.txt', data: Buffer.from('readme'), method: 0 },
        { name: '立绘包/加密.png', data: pngBuf, method: 0, encrypted: true },
    ]);
    const res = parseZipEntries(zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength));
    assert.equal(res.entries.length, 2);
    assert.equal(res.skipped.length, 2);
    assert.equal(Buffer.from(await res.entries[0].readBytes()).equals(pngBuf), true);
    assert.equal(Buffer.from(await res.entries[1].readBytes()).equals(largeBuf), true);
    assert.equal(res.entries[1].mimeType, 'image/avif');
});

test('parsePortraitFilename / stripCommonRootFolder / findCharacterForImport / 全面视觉提示词', () => {
    const stripped = stripCommonRootFolder(['立绘合集/企业_原皮.png', '立绘合集/碧蓝航线/企业_礼服.png']);
    assert.deepEqual(stripped, ['企业_原皮.png', '碧蓝航线/企业_礼服.png']);

    assert.deepEqual(parsePortraitFilename('企业.png'), { work: '', charName: '企业', skinLabel: '原皮', isDefaultHint: true });
    assert.deepEqual(parsePortraitFilename('企业_礼服.png'), { work: '', charName: '企业', skinLabel: '礼服', isDefaultHint: false });
    assert.deepEqual(parsePortraitFilename('企业-泳装.jpg'), { work: '', charName: '企业', skinLabel: '泳装', isDefaultHint: false });
    assert.deepEqual(parsePortraitFilename('企业（婚纱）.webp'), { work: '', charName: '企业', skinLabel: '婚纱', isDefaultHint: false });
    assert.deepEqual(parsePortraitFilename('企业_礼服_破损.png'), { work: '', charName: '企业', skinLabel: '礼服_破损', isDefaultHint: false });
    assert.deepEqual(parsePortraitFilename('2B.png'), { work: '', charName: '2B', skinLabel: '原皮', isDefaultHint: true });
    assert.deepEqual(parsePortraitFilename('碧蓝航线/企业_原皮.png'), { work: '碧蓝航线', charName: '企业', skinLabel: '原皮', isDefaultHint: true });
    assert.deepEqual(parsePortraitFilename('[碧蓝航线] 企业_婚纱.png'), { work: '碧蓝航线', charName: '企业', skinLabel: '婚纱', isDefaultHint: false });
    assert.deepEqual(
        parsePortraitFilename('碧蓝航线/企业/礼服.png', { folderMode: 'character' }),
        { work: '碧蓝航线', charName: '企业', skinLabel: '礼服', isDefaultHint: false },
    );

    const manifest = {
        characters: {
            c1: { id: 'c1', name: '企业', work: '', skins: {} },
        },
    };
    assert.equal(findCharacterForImport(manifest, '企业', '碧蓝航线')?.id, 'c1');

    // 视觉提示必须覆盖全部可见特征，而非只看眼睛
    for (const kw of ['发型发色', '五官', '瞳色', '服饰', '配饰', '全部可见特征']) {
        assert.equal(DEFAULT_PORTRAIT_HINT.includes(kw), true, `缺少视觉提示关键词：${kw}`);
    }
});

test('wbw-portraits-store：归一化 image/jpg 与 image/x-png MIME 别名', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wbw-port-mime-'));
    try {
        const ctrl = createPortraitsStoreController({
            resolveUserRoot: () => tmpRoot,
        });
        const req = { user: { profile: { handle: 'u' } } };
        ctrl.upsertCharacter(req, { id: 'c_mime', name: '测试' });
        const pngRes = ctrl.putSkin(req, 'c_mime', 's_png', {
            label: 'PNG别名',
            mimeType: 'image/x-png',
            base64: TINY_PNG_B64,
        });
        assert.equal(pngRes.skin.mimeType, 'image/png');
        const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
        const jpgRes = ctrl.putSkin(req, 'c_mime', 's_jpg', {
            label: 'JPG别名',
            mimeType: 'image/jpg',
            base64: jpgBuf.toString('base64'),
        });
        assert.equal(jpgRes.skin.mimeType, 'image/jpeg');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('立绘浏览筛选、方案A连续预览队列、跨模块批量制卡匹配与 portraitsBridge 暂存队列', async () => {
    const manifest = {
        characters: {
            c1: {
                id: 'c1',
                name: '企业',
                aliases: ['Enterprise'],
                work: '碧蓝航线',
                defaultSkinId: 's_def',
                skins: {
                    s_def: { id: 's_def', label: '原皮', width: 1000, height: 1400, bytes: 90000, updatedAt: 10 },
                    s_dress: { id: 's_dress', label: '礼服', width: 1200, height: 1600, bytes: 110000, updatedAt: 20 },
                },
            },
            c2: {
                id: 'c2',
                name: '光辉',
                aliases: [],
                work: '碧蓝航线',
                defaultSkinId: 's_g',
                skins: {
                    s_g: { id: 's_g', label: '原皮', width: 900, height: 1200, bytes: 80000, updatedAt: 30 },
                },
            },
            c3: {
                id: 'c3',
                name: ' enterprise-alt ',
                aliases: ['企业'],
                work: '其他作品',
                defaultSkinId: 's_o',
                skins: {
                    s_o: { id: 's_o', label: '默认', width: 800, height: 1000, bytes: 70000, updatedAt: 40 },
                },
            },
            c4: {
                id: 'c4',
                name: '拉菲',
                aliases: [],
                work: '碧蓝航线',
                defaultSkinId: 's_l1',
                skins: {
                    s_l1: { id: 's_l1', label: '原皮', width: 800, height: 1000, bytes: 70000, updatedAt: 50 },
                },
            },
            c5: {
                id: 'c5',
                name: '拉菲',
                aliases: [],
                work: '测试作品',
                defaultSkinId: 's_l2',
                skins: {
                    s_l2: { id: 's_l2', label: '原皮', width: 800, height: 1000, bytes: 70000, updatedAt: 60 },
                },
            },
        },
    };

    assert.deepEqual(listWorksFromManifest(manifest), ['碧蓝航线', '测试作品', '其他作品']);
    assert.deepEqual(filterAndSortCharacters(manifest, { query: '礼服' }).map(c => c.id), ['c1']);
    assert.deepEqual(filterAndSortCharacters(manifest, { work: '碧蓝航线', query: '光辉' }).map(c => c.id), ['c2']);

    const alChars = filterAndSortCharacters(manifest, { work: '碧蓝航线' });
    const flat = buildFlatPreviewList(alChars, { getActiveSkinId: ch => ch.id === 'c1' ? 's_dress' : ch.defaultSkinId });
    assert.equal(flat.length, 4);
    assert.equal(flat[0].charId, 'c2'); // 光辉
    assert.equal(flat[2].charId, 'c1'); // 企业
    assert.equal(flat[2].skinId, 's_dress'); // Active skin placed first!
    assert.equal(flat[3].skinId, 's_def');

    // Batch name matching
    assert.equal(matchCharacterForBatchName(manifest, '企业').item?.charId, 'c1');
    assert.equal(matchCharacterForBatchName(manifest, '[碧蓝航线] 企业').item?.skinId, 's_def');
    assert.equal(matchCharacterForBatchName(manifest, '碧蓝航线·企业（礼服）').item?.skinId, 's_dress');
    assert.equal(matchCharacterForBatchName(manifest, '企业', { preferredSkinId: 's_dress' }).item?.skinId, 's_dress');
    assert.equal(matchCharacterForBatchName(manifest, '拉菲').status, 'ambiguous');
    assert.equal(matchCharacterForBatchName(manifest, '[测试作品] 拉菲').item?.charId, 'c5');
    assert.equal(matchCharacterForBatchName(manifest, '企业（不存在皮肤）').status, 'none');

    assert.equal(formatBatchRosterName(manifest, manifest.characters.c2), '光辉');
    assert.equal(formatBatchRosterName(manifest, manifest.characters.c4), '[碧蓝航线] 拉菲');

    // portraitsBridge queue & lifecycle
    const bridge = createPortraitsBridge();
    const ac1 = new AbortController();
    const queued = bridge.enqueueBatchRole({ name: '企业', skinId: 's_dress', skinLabel: '礼服' });
    assert.equal(queued.status, 'queued_pending_module');

    const received = [];
    const ac2 = new AbortController();
    bridge.registerBatchEnqueuer((item) => {
        received.push(item);
        return { status: 'enqueued', name: item.name };
    }, ac2.signal);
    assert.equal(received.length, 1);
    assert.equal(received[0].name, '企业');
    assert.equal(received[0].skinId, 's_dress');

    let changedCount = 0;
    bridge.onChange(() => { changedCount += 1; });
    bridge.registerProvider({
        getSummary: () => ({ charCount: 1, skinCount: 2, backend: 'server' }),
        getManifest: () => manifest,
        matchByName: (n, o) => matchCharacterForBatchName(manifest, n, o),
        resolveRequestImage: async () => ({ path: '/api/plugins/wbw-portraits-store/characters/c1/skins/s_def/raw', skipImageExists: true }),
    }, ac1.signal);
    assert.equal(bridge.isAvailable(), true);
    assert.equal(changedCount, 1);
    assert.equal((await bridge.resolveRequestImage('企业')).skipImageExists, true);

    ac1.abort();
    assert.equal(bridge.isAvailable(), false);
    assert.equal(changedCount, 2);
    ac2.abort();
    assert.equal(bridge.hasBatchTarget(), false);
});

test('portrait review mode：✓/✗ 标记持久化、覆盖/清除、进度汇总与精确 ID 日志导出', () => {
    const entries = [
        { charId: 'aoliege', skinId: 'aoliege', charName: '奥列格', skinLabel: '原皮', work: '碧蓝航线', width: 1024, height: 1280 },
        { charId: 'aoliege', skinId: 'aoliege_2', charName: '奥列格', skinLabel: '换装', work: '碧蓝航线', width: 900, height: 1200 },
        { charId: 'qiye', skinId: 'qiye', charName: '企业', skinLabel: '原皮', work: '碧蓝航线', width: 800, height: 1200 },
    ];
    const mem = new Map();
    const fakeStore = {
        getItem: (k) => mem.get(k) ?? null,
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: (k) => mem.delete(k),
    };

    let state = loadReviewState(fakeStore);
    assert.equal(summarizeReview(state, entries).firstUnreviewedIndex, 0);

    state = setReviewMark(state, entries[0], 'ok', 0, 1000);
    state = setReviewMark(state, entries[1], 'bad', 1, 2000);
    assert.equal(saveReviewState(fakeStore, state), true);
    assert.ok(mem.has(REVIEW_STORAGE_KEY));

    const reloaded = loadReviewState(fakeStore);
    assert.equal(getReviewMark(reloaded, entries[0]), 'ok');
    assert.equal(getReviewMark(reloaded, entries[1]), 'bad');
    assert.equal(getReviewMark(reloaded, entries[2]), '');

    const chSum = getCharacterReviewSummary(reloaded, {
        id: 'aoliege',
        skins: { aoliege: {}, aoliege_2: {} },
    }, 'aoliege');
    assert.deepEqual(chSum, { total: 2, okCount: 1, badCount: 1, bgCount: 0, effStatus: 'ok' });

    const sum = summarizeReview(reloaded, entries);
    assert.equal(sum.reviewed, 2);
    assert.equal(sum.okCount, 1);
    assert.equal(sum.badCount, 1);
    assert.equal(sum.remaining, 1);
    assert.equal(sum.firstUnreviewedIndex, 2);
    assert.equal(sum.flaggedItems.length, 1);
    assert.equal(sum.flaggedItems[0].index, 2);

    // Filtered report keeps out-of-scope flagged items visible
    const filteredReport = formatReviewReport(reloaded, [entries[2]], {
        filterLabel: '仅企业',
        generatedAt: new Date(2026, 11, 22, 18, 10),
    });
    assert.match(filteredReport, /仅企业/);
    assert.match(filteredReport, /范围外另有 ✗ 异常（1 张）/);
    assert.match(filteredReport, /#2 \| aoliege \| aoliege_2 \| \[碧蓝航线\] 奥列格 · 换装 \| 900×1200/);

    // Overwrite and clear work cleanly
    const updated = setReviewMark(reloaded, entries[1], 'ok', 1, 3000);
    assert.equal(getReviewMark(updated, entries[1]), 'ok');
    const cleared = setReviewMark(updated, entries[1], null, 1, 4000);
    assert.equal(getReviewMark(cleared, entries[1]), '');

    clearReviewState(fakeStore);
    assert.equal(loadReviewState(fakeStore).updatedAt, 0);
});

test('仅换装按单张分流，旧轮次独立，异常和缺背景分组导出', () => {
    const data = new Map();
    const store = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
    const entries = ['原皮', '泳装', '礼服', '誓约', '改造'].map((skinLabel, i) => ({
        charId: 'a', skinId: 's' + i, skinLabel,
    }));
    saveReviewState(store, setReviewMark(null, entries[1], 'ok'));
    const scope = reviewScope(entries, true);
    assert.deepEqual(scope, entries.slice(1));
    let state = loadReviewState(store, SKIN_REVIEW_KEY);
    for (const [i, mark] of ['bg', 'bad', 'ok'].entries()) state = setReviewMark(state, scope[i], mark, i);
    saveReviewState(store, state, SKIN_REVIEW_KEY);
    state = loadReviewState(store, SKIN_REVIEW_KEY);
    for (const [i, filter] of ['bg', 'bad', 'ok', 'pending'].entries()) {
        assert.deepEqual(reviewQueue(state, scope, filter), [scope[i]]);
    }
    assert.equal(summarizeReview(state, scope).remaining, 1);
    const report = formatReviewReport(state, scope);
    assert.match(report, /异常清单.*\n.*礼服\n缺背景清单.*\n.*泳装/);
    assert.doesNotMatch(formatReviewReport(state, [scope[0]], { includeExtra: false }), /礼服/);
    clearReviewState(store, SKIN_REVIEW_KEY);
    assert.equal(getReviewMark(loadReviewState(store), entries[1]), 'ok');
    assert.equal(getReviewMark(loadReviewState(store, SKIN_REVIEW_KEY), entries[1]), '');
});

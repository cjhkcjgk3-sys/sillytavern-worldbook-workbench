import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createPortraitsStoreController } from '../../server-plugins/wbw-portraits-store/index.mjs';
import {
    computeBoardLayout,
    computeTightCropBox,
    createPortraitSessionTracker,
    DEFAULT_SETTINGS,
    hasWholeWordMatch,
    injectEphemeralPortraits,
    matchCharactersInText,
    normalizeSettings,
} from './core.js';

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
    tracker.abortPending();
    const pickRetry = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业再次开口', sendMode: 'first_seen', maxImages: 2 });
    assert.equal(pickRetry.length, 1);

    // 3. 正式收到回复后标记已发，下一轮不重复发送
    tracker.beginPending('chat1', pickRetry);
    assert.equal(tracker.commitPending('chat1'), true);
    const pickRepeat = tracker.selectForTurn({ scope: 'chat1', manifest, scanText: '企业喝了口咖啡', sendMode: 'first_seen', maxImages: 2 });
    assert.equal(pickRepeat.length, 0);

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

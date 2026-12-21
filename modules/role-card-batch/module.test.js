import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createWorldbookService } from '../../core/worldbook-service.js';
import { runWorkTurn } from '../../work-turn.js';
import { createRoleResultIsolation } from './src/host/resultIsolation.js';
import { createRoleNameMatcher } from './src/novel/roleName.js';
import { LEGACY_SETTINGS_KEY, SETTINGS_KEY, resolveExtensionSettings } from './src/core/identity.js';

function createKernelHarness() {
    const tools = new Map();
    const listeners = new Map();
    const mountedPanels = [];
    const loadedStyles = [];
    const extensionSettings = {
        worldbook_workbench: { enabled: true, book: '设定', mode: 'direct' },
    };

    const kernel = createWorkbenchKernel({
        host: {
            onEvent: (event, fn) => {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(fn);
            },
            offEvent: (event, fn) => listeners.get(event)?.delete(fn),
            registerFunctionTool: tool => tools.set(tool.name, tool),
            unregisterFunctionTool: name => tools.delete(name),
            mountPanel: (id, el) => mountedPanels.push({ id, el }),
            unmountPanel: (id, el) => {
                const idx = mountedPanels.findIndex(item => item.id === id && item.el === el);
                if (idx >= 0) mountedPanels.splice(idx, 1);
            },
            loadStyle: (id, href) => loadedStyles.push({ id, href }),
            unloadStyle: (id, href) => {
                const idx = loadedStyles.findIndex(item => item.id === id && item.href === href);
                if (idx >= 0) loadedStyles.splice(idx, 1);
            },
            worldbook: createWorldbookService({
                read: async () => ({ entries: {} }),
                save: async () => {},
                createEntry: (_n, b) => (b.entries['0'] = { uid: 0, key: [], comment: '', content: '' }),
                getNames: () => ['设定'],
            }),
            runWorkTurn,
            hostApis: {},
            getContext: () => ({
                chatId: 'c1',
                characterId: 0,
                chat: [],
                chatMetadata: {},
                extensionSettings,
                eventTypes: {
                    MESSAGE_SENT: 'MESSAGE_SENT',
                    CHAT_CHANGED: 'CHAT_CHANGED',
                    GENERATION_STOPPED: 'GENERATION_STOPPED',
                },
                getWorldInfoNames: () => ['设定'],
                saveSettingsDebounced: () => {},
            }),
        },
        getSettings: () => extensionSettings.worldbook_workbench,
        saveSettings: () => {},
    });

    return { kernel, tools, listeners, mountedPanels, loadedStyles, extensionSettings };
}

test('role_card_batch 默认关闭时不触发加载，且开启/关闭/异常隔离不影响基座与 worldbook_editor', async () => {
    const h = createKernelHarness();
    let roleBatchLoads = 0;
    let roleBatchUnmounted = 0;
    let interceptorRuns = 0;
    let wbInterceptorRuns = 0;

    h.kernel.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        defaultEnabled: true,
        load: async () => ({
            mount: modCtx => {
                modCtx.registerInterceptor(() => { wbInterceptorRuns += 1; }, { priority: 100 });
                return { unmount: () => {} };
            },
        }),
    });

    h.kernel.registerModule({
        id: 'role_card_batch',
        title: '角色卡批量生成',
        defaultEnabled: false,
        load: async () => {
            roleBatchLoads += 1;
            return {
                mount: modCtx => {
                    const fakePanel = { id: 'panel-rcb', removed: false, remove() { this.removed = true; } };
                    modCtx.loadStyle('/modules/role-card-batch/style.css');
                    modCtx.mountPanel(fakePanel);
                    modCtx.registerInterceptor(() => { interceptorRuns += 1; }, { priority: 200 });
                    return {
                        unmount: () => {
                            roleBatchUnmounted += 1;
                        },
                    };
                },
            };
        },
    });

    await h.kernel.start();
    assert.equal(roleBatchLoads, 0, '默认关闭的模块不得被加载');
    assert.equal(h.mountedPanels.length, 0);
    assert.equal(h.loadedStyles.length, 0);

    await h.kernel.dispatchInterceptor([], 0, () => {}, 'normal');
    assert.equal(wbInterceptorRuns, 1);
    assert.equal(interceptorRuns, 0);

    // Enable role_card_batch -> mounts panel, loads style, joins interceptor chain.
    await h.kernel.setModuleEnabled('role_card_batch', true);
    assert.equal(roleBatchLoads, 1);
    assert.equal(h.mountedPanels.length, 1);
    assert.equal(h.loadedStyles.length, 1);
    await h.kernel.dispatchInterceptor([], 0, () => {}, 'normal');
    assert.equal(wbInterceptorRuns, 2);
    assert.equal(interceptorRuns, 1);

    // Disable role_card_batch -> cleans up panel, style, interceptor; worldbook_editor still runs.
    await h.kernel.setModuleEnabled('role_card_batch', false);
    assert.equal(roleBatchUnmounted, 1);
    assert.equal(h.mountedPanels.length, 0);
    assert.equal(h.loadedStyles.length, 0);
    await h.kernel.dispatchInterceptor([], 0, () => {}, 'normal');
    assert.equal(wbInterceptorRuns, 3);
    assert.equal(interceptorRuns, 1);
});

test('role_card_batch 发生冲突或异常时自动隔离，基座与 worldbook_editor 保持正常', async () => {
    const h = createKernelHarness();
    let wbMounted = false;

    h.kernel.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        defaultEnabled: true,
        load: async () => ({
            mount: () => {
                wbMounted = true;
                return {};
            },
        }),
    });

    h.kernel.registerModule({
        id: 'role_card_batch',
        title: '角色卡批量生成',
        defaultEnabled: false,
        load: async () => ({
            mount: () => {
                throw new Error('检测到独立版「角色卡批量生成器」已启用');
            },
        }),
    });

    await h.kernel.start();
    const ok = await h.kernel.setModuleEnabled('role_card_batch', true);
    assert.equal(ok, false);
    const states = Object.fromEntries(h.kernel.getModuleStates().map(s => [s.id, s]));
    assert.equal(states.role_card_batch.status, 'error');
    assert.match(states.role_card_batch.lastError, /独立版/);
    assert.equal(states.worldbook_editor.status, 'active');
    assert.equal(wbMounted, true);
});

test('createRoleResultIsolation 支持注册到基座统一拦截器，不覆盖全局拦截器名', async () => {
    const registered = [];
    const previousGlobal = globalThis.RoleBatch_isolateRoleResult;
    const isolation = createRoleResultIsolation({
        getContext: () => ({ eventSource: null, eventTypes: {} }),
        getChat: () => [],
        snapshot: () => ({ identity: 'chat-1' }),
        getDocument: () => null,
        getBatch: () => null,
        registerInterceptor: fn => registered.push(fn),
    });
    assert.equal(registered.length, 1);
    assert.equal(globalThis.RoleBatch_isolateRoleResult, previousGlobal);
    isolation.dispose();
});

test('迁移后的名字匹配与旧设置单向复制保持兼容且不改写旧键', () => {
    const matcher = createRoleNameMatcher(['碧蓝航线·约克城II', '胜利（Victory）'], ['碧蓝航线']);
    assert.equal(matcher.has('约克城II'), true);
    assert.equal(matcher.has('胜利'), true);

    const legacy = { roleNames: '安比\n妮可', roleArchive: ['安比'] };
    const store = { [LEGACY_SETTINGS_KEY]: legacy };
    const resolved = resolveExtensionSettings(store);
    assert.equal(resolved.migrated, true);
    assert.equal(resolved.source, 'legacy');
    assert.deepEqual(resolved.settings, legacy);
    resolved.settings.roleNames = '已修改';
    assert.equal(store[LEGACY_SETTINGS_KEY].roleNames, '安比\n妮可');
    assert.equal(SETTINGS_KEY, 'st-role-card-batch');
});

test('createRoleResultIsolation：wbw-portraits 的 skipImageExists 图片直通 media 且不误调 imageExists', async () => {
    let interceptorFn = null;
    let imageExistsCalled = false;
    let skippedReason = '';
    const isolation = createRoleResultIsolation({
        getContext: () => ({ eventSource: null, eventTypes: {} }),
        getChat: () => [],
        snapshot: () => ({ identity: 'chat-1' }),
        getDocument: () => null,
        getBatch: () => null,
        registerInterceptor: fn => { interceptorFn = fn; },
        getRoleImage: async () => ({
            path: '/api/plugins/wbw-portraits-store/characters/c1/skins/s1/raw?v=1',
            name: '企业',
            fileName: '企业_原皮',
            source: 'wbw-portraits',
            skipImageExists: true,
        }),
        onImageSkipped: ({ reason }) => { skippedReason = reason; },
        mediaApi: {
            MEDIA_TYPE: { IMAGE: 'image' },
            MEDIA_SOURCE: { UPLOAD: 'upload' },
            MEDIA_DISPLAY: { LIST: 'list', GALLERY: 'gallery' },
            canInlineImages: () => true,
            getMediaDisplay: () => 'list',
            getMediaIndex: () => 0,
            imageExists: async () => { imageExistsCalled = true; return false; },
        },
    });
    const { ROLE_BATCH_REQUEST } = await import('./src/core/identity.js');
    const msgs = [{ is_user: true, extra: { [ROLE_BATCH_REQUEST]: { taskId: 't1', itemId: 'i1', attemptId: 'a1' } } }];
    await interceptorFn(msgs, 0, () => {});
    assert.equal(imageExistsCalled, false);
    assert.equal(skippedReason, '');
    assert.equal(msgs[0].extra.media?.length, 1);
    assert.equal(msgs[0].extra.media[0].url, '/api/plugins/wbw-portraits-store/characters/c1/skins/s1/raw?v=1');
    isolation.dispose();
});

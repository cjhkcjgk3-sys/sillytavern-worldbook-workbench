import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiagnostics, sanitizeDiagnosticText } from './diagnostics.js';
import { createWorkbenchKernel } from './kernel.js';

function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: key => (map.has(key) ? map.get(key) : null),
        setItem: (key, val) => { map.set(key, String(val)); },
        removeItem: key => { map.delete(key); },
    };
}

test('sanitizeDiagnosticText 自动脱敏常见密钥、Token 并限制长度', () => {
    const raw = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret\nkey=sk-proj1234567890abcdef https://x.test?api_key=abc999&password=hello';
    const clean = sanitizeDiagnosticText(raw, 160);
    assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!clean.includes('sk-proj1234567890abcdef'));
    assert.ok(!clean.includes('abc999'));
    assert.ok(!clean.includes('hello'));
    assert.match(clean, /Bearer \[REDACTED\]/);
    assert.match(clean, /\[REDACTED_KEY\]/);
    assert.match(clean, /api_key=\[REDACTED\]/);
    assert.match(clean, /password=\[REDACTED\]/);

    const truncated = sanitizeDiagnosticText('a'.repeat(50), 20);
    assert.equal(truncated.length, 20);
    assert.ok(truncated.endsWith('…'));
});

test('diagnostics 环形缓冲封顶 100、异常落盘封顶 30 且可跨实例恢复与容错存储失败', () => {
    const storage = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const diag = createDiagnostics({
        storage,
        maxEvents: 100,
        maxPersistedIssues: 30,
        now: () => (clock += 10),
    });

    for (let i = 0; i < 120; i += 1) {
        diag.recordAction('worldbook_editor', `act_${i % 5}`);
    }
    for (let i = 0; i < 40; i += 1) {
        diag.recordError('role_card_batch', 'runtime', new Error(`err_${i} sk-1234567890abcdef`));
    }

    const summary = diag.getSummary();
    assert.equal(summary.recentEvents.length, 100);
    assert.equal(summary.recentIssues.length, 30);
    assert.equal(summary.modules.role_card_batch.errorCount, 40);
    assert.ok(!summary.recentIssues[0].detail.includes('sk-1234567890abcdef'));

    // 跨实例恢复
    const restored = createDiagnostics({ storage, now: () => clock });
    const restoredSummary = restored.getSummary();
    assert.equal(restoredSummary.recentIssues.length, 30);
    assert.equal(restoredSummary.modules.worldbook_editor.actionCounts.act_0, 24);

    // clear 同时清空内存与存储
    restored.clear();
    const afterClear = restored.getSummary();
    assert.deepEqual(afterClear.modules, {});
    assert.equal(afterClear.recentIssues.length, 0);
    assert.equal(afterClear.recentEvents.length, 0);
    assert.equal(storage.getItem('worldbook_workbench_diag_v1'), null);

    // 存储抛错不得拖垮运行时
    const failingStorage = {
        getItem: () => '{broken json',
        setItem: () => { throw new Error('QuotaExceededError'); },
        removeItem: () => { throw new Error('SecurityError'); },
    };
    const safeDiag = createDiagnostics({ storage: failingStorage });
    safeDiag.recordModuleLifecycle('m1', 'enable', { durationMs: 12 });
    safeDiag.clear();
});

test('diagnostics 正确标记慢操作并输出脱敏诊断摘要', () => {
    let perf = 100;
    const diag = createDiagnostics({
        storage: createMemoryStorage(),
        slowThresholdMs: 50,
        now: () => 1_700_000_000_000,
        perfNow: () => perf,
    });

    diag.recordTiming('worldbook_editor', 'event:CHAT_CHANGED', 12.4);
    diag.recordTiming('worldbook_editor', 'interceptor', 85.6);
    diag.recordError('role_card_batch', 'runtime', 'token=supersecret999 请求失败');

    const summary = diag.getSummary();
    assert.equal(summary.modules.worldbook_editor.slowCount, 1);
    assert.equal(summary.modules.worldbook_editor.maxHookMs, 85.6);
    assert.equal(summary.recentIssues.length, 2);

    const report = diag.formatSanitizedReport({
        pluginVersion: '0.4.0',
        viewport: '390x844',
        moduleStates: [
            { id: 'worldbook_editor', title: '世界书协作编辑', status: 'active' },
            { id: 'role_card_batch', title: '角色卡批量生成', status: 'error' },
        ],
    });
    assert.match(report, /插件版本: 0\.4\.0 \| 视口: 390x844/);
    assert.match(report, /世界书协作编辑 \(worldbook_editor\)/);
    assert.match(report, /慢:1/);
    assert.match(report, /异常:1/);
    assert.ok(!report.includes('supersecret999'));
    assert.match(report, /token=\[REDACTED\]/);
});

test('kernel 自动统计模块启停、回调耗时、modCtx.track 与隔离异常', async () => {
    let perf = 0;
    const diag = createDiagnostics({
        storage: createMemoryStorage(),
        slowThresholdMs: 50,
        now: () => 1_700_000_000_123,
        perfNow: () => perf,
    });

    const listeners = new Map();
    const tools = new Map();
    const settings = { modules: { demo_ok: true, demo_fail: false }, moduleData: {} };
    const kernel = createWorkbenchKernel({
        diagnostics: diag,
        getSettings: () => settings,
        saveSettings: () => {},
        onStateChange: () => {},
        host: {
            onEvent: (ev, fn) => {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            offEvent: (ev, fn) => listeners.get(ev)?.delete(fn),
            registerFunctionTool: tool => tools.set(tool.name, tool),
            unregisterFunctionTool: name => tools.delete(name),
            worldbook: {},
            runWorkTurn: async () => '',
            hostApis: {},
            getContext: () => ({}),
        },
    });

    kernel.registerModule({
        id: 'demo_ok',
        title: '正常模块',
        defaultEnabled: true,
        load: async () => {
            perf += 12;
            return {
                mount(modCtx) {
                    modCtx.track('apply_draft');
                    modCtx.onEvent('PING', () => {
                        perf += 75;
                    });
                    modCtx.registerInterceptor(() => {
                        perf += 5;
                    });
                    modCtx.registerTool({
                        name: 'demo_tool',
                        action: async () => {
                            perf += 4;
                            return 'ok';
                        },
                    });
                    return {};
                },
            };
        },
    });

    kernel.registerModule({
        id: 'demo_fail',
        title: '报错模块',
        defaultEnabled: false,
        load: async () => ({
            mount(modCtx) {
                modCtx.onEvent('PING', () => {
                    throw new Error('api_key=badsecret42 崩溃');
                });
                return {};
            },
        }),
    });

    await kernel.start();
    for (const fn of [...(listeners.get('PING') || [])]) {
        await fn();
    }
    await kernel.dispatchInterceptor([], 100, () => {}, 'normal');
    await tools.get('demo_tool').action();

    await kernel.setModuleEnabled('demo_fail', true);
    for (const fn of [...(listeners.get('PING') || [])]) {
        await fn();
    }
    await kernel.setModuleEnabled('demo_ok', false);

    const summary = diag.getSummary();
    const okStats = summary.modules.demo_ok;
    assert.equal(okStats.enableCount, 1);
    assert.equal(okStats.disableCount, 1);
    assert.equal(okStats.lastLoadMs, 12);
    assert.equal(okStats.slowCount, 2);
    assert.equal(okStats.maxHookMs, 75);
    assert.equal(okStats.actionCounts.apply_draft, 1);
    assert.equal(okStats.actionCounts['tool:demo_tool'], 1);

    const failStats = summary.modules.demo_fail;
    assert.equal(failStats.enableCount, 1);
    assert.equal(failStats.errorCount, 1);
    assert.ok(summary.recentIssues.some(i => i.moduleId === 'demo_fail' && i.detail.includes('[REDACTED]') && !i.detail.includes('badsecret42')));
});

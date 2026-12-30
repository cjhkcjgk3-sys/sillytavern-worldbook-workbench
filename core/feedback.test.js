import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiagnostics } from './diagnostics.js';
import { buildFeedback, sendFeedback } from './feedback.js';

test('反馈只含枚举和整数，不附带仓库、书名、提示词、错误原文或密钥', () => {
    const secret = 'private-user-value';
    const report = buildFeedback({ recentEvents: [
        { at: 1000, moduleId: 'worldbook_editor', type: 'action', detail: 'tool:' + secret },
        { at: 1001, moduleId: secret, type: 'slow_op', detail: 'event:' + secret, durationMs: 199.3 },
        { at: 1002, moduleId: secret, type: secret, level: 'error', detail: secret, durationMs: Infinity, url: secret },
        { at: secret, moduleId: 'kernel', type: 'timing', detail: secret },
    ] }, secret);
    assert.deepEqual(report, { version: '0.0.0', events: [
        { kind: 'error', action: 'runtime', ms: 0, at: 1002, code: 'kernel' },
        { kind: 'slow', action: 'event', ms: 199, at: 1001, code: 'kernel' },
        { kind: 'action', action: 'tool', ms: 0, at: 1000, code: 'worldbook_editor' },
    ] });
});

test('快速连续切页仍保留近期异常，重复缓冲条目只提交一次，清空可生效', () => {
    let time = 123;
    const log = createDiagnostics({ now: () => ++time });
    const report = () => buildFeedback(log.getSummary(), '0.17.0');
    log.recordError('plugin_repos', 'request', 'private');
    log.recordTiming('kernel', 'read', 70, { trace: true });
    log.recordTiming('kernel', 'open', 2.3, { trace: true });
    assert.deepEqual(report().events.map(x => x.kind), ['timing', 'slow', 'error']);
    for (let i = 0; i < 110; i++) log.recordTabView('__modules__');
    const events = report().events;
    assert.equal(events.length, 80);
    assert.equal(events.at(-1).kind, 'error');
    assert.equal(events.at(-2).kind, 'slow');
    assert.ok(events.every((e, i) => !i || events[i - 1].at > e.at));
    log.clear();
    assert.deepEqual(report().events, []);
});

test('只向本机同源接口 POST，拒绝重定向，报告缺失或编号不符不触发分享', async t => {
    const payload = { events: [], version: '0.17.0' };
    const headers = { 'x-csrf-token': 'example' };
    const { signal } = new AbortController();
    const id = 'MT-01234567-89ab-cdef-0123-456789abcdef';
    const fn = t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, '/api/mytavern/feedback');
        assert.deepEqual(init, { method: 'POST', headers, body: JSON.stringify(payload), mode: 'same-origin', redirect: 'error', signal });
        return { ok: true, json: async () => ({ id, report: { id: id + '1' } }) };
    });
    await assert.rejects(sendFeedback(payload, headers, signal), /反馈报告缺失/);
    assert.equal(fn.mock.callCount(), 1);
});

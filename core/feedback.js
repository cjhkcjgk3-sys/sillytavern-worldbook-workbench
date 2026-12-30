// Only these fixed identifiers and bounded numbers can leave the browser.
const MODULES = new Set([
    'kernel', '__modules__', 'worldbook_editor', 'role_card_batch', 'worldbook_switch',
    'worldbook_updater', 'worldbook_audit', 'worldbook_match_guard', 'worldbook_shard_fast',
    'stream_buffer', 'character_portraits', 'cot_cleaner', 'message_stats', 'prose_review',
    'local_rewrite', 'longform_reader', 'content_replace', 'plugin_repos',
]);
const ACTIONS = new Set(['tab', 'open', 'render', 'read', 'save', 'enable', 'disable', 'runtime', 'request', 'tool', 'event']);

function safeEvent(entry) {
    if (!entry || !Number.isSafeInteger(entry.at) || entry.at < 1 || entry.at > 8640000000000000) return;
    const { type, level, durationMs } = entry;
    const code = MODULES.has(entry.moduleId) ? entry.moduleId : 'kernel';
    const ms = Number.isFinite(durationMs) ? Math.max(0, Math.min(3600000, Math.round(durationMs))) : 0;
    const slow = type === 'slow_op' || type === 'load_slow';
    const kind = slow ? 'slow' : level === 'error' || level === 'warn' ? 'error' : type === 'timing' ? 'timing' : 'action';
    const value = type === 'tab_view' ? 'tab' : type === 'load_slow' ? 'enable'
        : ['action', 'timing', 'slow_op'].includes(type) ? entry.detail : type;
    const action = ACTIONS.has(value) ? value : 'runtime';
    return { kind, action, ms, at: entry.at, code };
}

export function buildFeedback(summary, version) {
    const recent = summary.recentEvents || [];
    // Warnings are present in both buffers. Keep older persisted failures after a reload.
    const seen = new Set(recent.map(item => JSON.stringify(safeEvent(item))));
    const older = (summary.recentIssues || []).map(safeEvent).filter(e => e && !seen.has(JSON.stringify(e)));
    const events = [...recent.map(safeEvent).filter(Boolean), ...older]
        .sort((a, b) => b.at - a.at).slice(0, 80);
    return { version: /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? String(version) : '0.0.0', events };
}

export async function sendFeedback(payload, headers, signal) {
    const response = await fetch('/api/mytavern/feedback', {
        method: 'POST', headers, body: JSON.stringify(payload), mode: 'same-origin', redirect: 'error', signal,
    });
    if (!response.ok) throw new Error('工作台诊断提交失败');
    const { id, report } = await response.json();
    if (!id || !report || typeof report !== 'object') throw new Error('反馈报告缺失');
    window.dispatchEvent(new CustomEvent('mytavern:share', { detail: { id, report } }));
}

export function downloadFeedback(payload) {
    const link = document.createElement('a');
    link.download = 'workbench-' + Date.now() + '.json';
    link.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

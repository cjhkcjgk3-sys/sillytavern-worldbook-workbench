export function sanitizeDiagnosticText(input, maxLen = 160) {
    const raw = input && typeof input === 'object' && 'message' in input
        ? String(input.message ?? '')
        : String(input ?? '');
    let text = raw.replace(/[\r\n\t]+/g, ' ').trim();
    if (!text) return '';

    text = text
        .replace(/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._\-~+/=]+/gi, 'Bearer [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_\-]{8,}\b/g, '[REDACTED_KEY]')
        .replace(/([?&](?:api[_-]?key|key|token|secret|password|auth)=)(?!\[REDACTED\])[^&\s]+/gi, '$1[REDACTED]')
        .replace(/((?:api[_-]?key|authorization|token|secret|password)\s*[:=]\s*)(?!Bearer\b)(?!\[REDACTED)(["']?)[^\s"',;}\]]+\2/gi, '$1[REDACTED]');

    if (maxLen > 0 && text.length > maxLen) {
        return text.slice(0, Math.max(0, maxLen - 1)) + '…';
    }
    return text;
}

function createEmptyModuleStats() {
    return {
        enableCount: 0,
        disableCount: 0,
        tabViews: 0,
        actionCounts: {},
        errorCount: 0,
        slowCount: 0,
        lastUsedAt: 0,
        lastLoadMs: 0,
        maxLoadMs: 0,
        maxHookMs: 0,
    };
}

function normalizePersistedState(raw) {
    const base = { version: 1, updatedAt: 0, modules: {}, recentIssues: [] };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
    if (Number.isFinite(raw.updatedAt)) base.updatedAt = raw.updatedAt;
    if (raw.modules && typeof raw.modules === 'object' && !Array.isArray(raw.modules)) {
        for (const [id, item] of Object.entries(raw.modules)) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const stats = createEmptyModuleStats();
            for (const key of ['enableCount', 'disableCount', 'tabViews', 'errorCount', 'slowCount', 'lastUsedAt', 'lastLoadMs', 'maxLoadMs', 'maxHookMs']) {
                if (Number.isFinite(item[key]) && item[key] >= 0) stats[key] = item[key];
            }
            if (item.actionCounts && typeof item.actionCounts === 'object' && !Array.isArray(item.actionCounts)) {
                for (const [act, count] of Object.entries(item.actionCounts)) {
                    if (Number.isFinite(count) && count >= 0) stats.actionCounts[act] = count;
                }
            }
            base.modules[id] = stats;
        }
    }
    if (Array.isArray(raw.recentIssues)) {
        base.recentIssues = raw.recentIssues
            .filter(item => item && typeof item === 'object')
            .map(item => ({
                at: Number.isFinite(item.at) ? item.at : 0,
                level: item.level === 'warn' ? 'warn' : 'error',
                moduleId: sanitizeDiagnosticText(item.moduleId, 64) || 'kernel',
                type: sanitizeDiagnosticText(item.type, 48) || 'issue',
                detail: sanitizeDiagnosticText(item.detail, 160),
                ...(Number.isFinite(item.durationMs) ? { durationMs: item.durationMs } : {}),
            }));
    }
    return base;
}

export function createDiagnostics({
    storage = null,
    storageKey = 'worldbook_workbench_diag_v1',
    maxEvents = 100,
    maxPersistedIssues = 30,
    maxActionsPerModule = 30,
    slowThresholdMs = 50,
    now = () => Date.now(),
    perfNow = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now()),
} = {}) {
    let state = { version: 1, updatedAt: 0, modules: {}, recentIssues: [] };
    try {
        const raw = storage?.getItem?.(storageKey);
        if (raw) state = normalizePersistedState(JSON.parse(raw));
    } catch {
        state = { version: 1, updatedAt: 0, modules: {}, recentIssues: [] };
    }
    if (state.recentIssues.length > maxPersistedIssues) {
        state.recentIssues.length = maxPersistedIssues;
    }

    const events = [];

    function ensureModule(moduleId) {
        const key = sanitizeDiagnosticText(moduleId, 64) || 'kernel';
        if (!state.modules[key]) {
            state.modules[key] = createEmptyModuleStats();
        }
        return [key, state.modules[key]];
    }

    function persist() {
        state.updatedAt = now();
        try {
            storage?.setItem?.(storageKey, JSON.stringify(state));
        } catch {}
    }

    function pushEvent(entry) {
        events.unshift(entry);
        if (events.length > maxEvents) events.length = maxEvents;
        if (entry.level === 'warn' || entry.level === 'error') {
            state.recentIssues.unshift({ ...entry });
            if (state.recentIssues.length > maxPersistedIssues) {
                state.recentIssues.length = maxPersistedIssues;
            }
        }
    }

    function startTimer() {
        const t0 = perfNow();
        return () => Math.max(0, Math.round((perfNow() - t0) * 10) / 10);
    }

    function recordModuleLifecycle(moduleId, action, { durationMs } = {}) {
        const [key, mod] = ensureModule(moduleId);
        const at = now();
        if (action === 'enable') {
            mod.enableCount += 1;
            mod.lastUsedAt = at;
            let ms;
            if (Number.isFinite(durationMs) && durationMs >= 0) {
                ms = Math.round(durationMs * 10) / 10;
                mod.lastLoadMs = ms;
                if (ms > mod.maxLoadMs) mod.maxLoadMs = ms;
            }
            if (ms !== undefined && ms > slowThresholdMs) {
                mod.slowCount += 1;
                pushEvent({ at, level: 'warn', moduleId: key, type: 'load_slow', detail: '模块加载较慢', durationMs: ms });
            } else {
                pushEvent({
                    at,
                    level: 'info',
                    moduleId: key,
                    type: 'enable',
                    detail: '模块已启用',
                    ...(ms !== undefined ? { durationMs: ms } : {}),
                });
            }
            persist();
            return;
        }
        if (action === 'disable') {
            mod.disableCount += 1;
            pushEvent({ at, level: 'info', moduleId: key, type: 'disable', detail: '模块已停用' });
            persist();
        }
    }

    function recordTabView(tabId) {
        const [key, mod] = ensureModule(tabId);
        const at = now();
        mod.tabViews += 1;
        mod.lastUsedAt = at;
        pushEvent({ at, level: 'info', moduleId: key, type: 'tab_view', detail: '切换页签' });
        persist();
    }

    function recordAction(moduleId, actionName) {
        const [key, mod] = ensureModule(moduleId);
        const action = sanitizeDiagnosticText(actionName, 48) || 'action';
        const at = now();
        mod.lastUsedAt = at;
        if (Object.hasOwn(mod.actionCounts, action) || Object.keys(mod.actionCounts).length < maxActionsPerModule) {
            mod.actionCounts[action] = (mod.actionCounts[action] || 0) + 1;
        }
        pushEvent({ at, level: 'info', moduleId: key, type: 'action', detail: action });
        persist();
    }

    function recordTiming(moduleId, hookName, durationMs, { trace = false } = {}) {
        if (!Number.isFinite(durationMs) || durationMs < 0) return;
        const [key, mod] = ensureModule(moduleId);
        const ms = Math.round(durationMs * 10) / 10;
        const prevMax = mod.maxHookMs;
        if (ms > mod.maxHookMs) mod.maxHookMs = ms;

        if (ms > slowThresholdMs) {
            mod.slowCount += 1;
            pushEvent({
                at: now(),
                level: 'warn',
                moduleId: key,
                type: 'slow_op',
                detail: sanitizeDiagnosticText(hookName, 64) || 'hook',
                durationMs: ms,
            });
            persist();
            return;
        }

        if (trace) {
            pushEvent({ at: now(), level: 'info', moduleId: key, type: 'timing',
                detail: sanitizeDiagnosticText(hookName, 64), durationMs: ms });
        }

        if (mod.maxHookMs - prevMax >= 5 || (prevMax === 0 && ms >= 1)) {
            persist();
        }
    }

    function recordError(moduleId, source, error, { level = 'error' } = {}) {
        const [key, mod] = ensureModule(moduleId);
        const src = sanitizeDiagnosticText(source, 48) || 'error';
        const detail = sanitizeDiagnosticText(error, 160) || '未知错误';
        const normalizedLevel = level === 'warn' ? 'warn' : 'error';
        if (normalizedLevel === 'error') {
            mod.errorCount += 1;
        }
        pushEvent({ at: now(), level: normalizedLevel, moduleId: key, type: src, detail });
        persist();
    }

    function getSummary() {
        return {
            updatedAt: state.updatedAt,
            slowThresholdMs,
            modules: structuredClone(state.modules),
            recentIssues: structuredClone(state.recentIssues),
            recentEvents: structuredClone(events),
        };
    }

    function formatSanitizedReport({ pluginVersion = '', viewport = '', moduleStates = [] } = {}) {
        const lines = [
            '=== 酒馆工作台运行诊断摘要（已脱敏） ===',
            `生成时间: ${new Date(now()).toISOString()}`,
            `插件版本: ${pluginVersion || '未知'} | 视口: ${viewport || '未知'} | 慢操作阈值: >${slowThresholdMs}ms`,
            '',
            '[模块使用与耗时统计]',
        ];

        const seenIds = new Set();
        const rows = [];
        for (const modState of moduleStates) {
            if (!modState?.id) continue;
            seenIds.add(modState.id);
            rows.push({
                id: modState.id,
                title: modState.title || modState.id,
                status: modState.status || 'unknown',
                stats: state.modules[modState.id] || createEmptyModuleStats(),
            });
        }
        for (const [id, stats] of Object.entries(state.modules)) {
            if (seenIds.has(id)) continue;
            rows.push({ id, title: id, status: 'unregistered', stats });
        }

        if (!rows.length) {
            lines.push('- 暂无模块统计记录');
        } else {
            for (const row of rows) {
                const s = row.stats;
                const actionEntries = Object.entries(s.actionCounts || {});
                const totalActions = actionEntries.reduce((sum, [, count]) => sum + count, 0);
                const topActions = actionEntries
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 3)
                    .map(([name, count]) => `${name}:${count}`)
                    .join(', ');
                const lastUsedText = s.lastUsedAt ? new Date(s.lastUsedAt).toISOString() : '尚未使用';
                lines.push(
                    `- ${row.title} (${row.id}) | 状态:${row.status} | 启用:${s.enableCount} 停用:${s.disableCount} 切页:${s.tabViews} 动作:${totalActions}${topActions ? ` [${topActions}]` : ''} | 加载:${s.lastLoadMs}ms(峰值${s.maxLoadMs}ms) 回调峰值:${s.maxHookMs}ms | 慢:${s.slowCount} 异常:${s.errorCount} | 最近:${lastUsedText}`,
                );
            }
        }

        lines.push('', '[最近异常与慢操作]');
        if (!state.recentIssues.length) {
            lines.push('- 无');
        } else {
            for (const issue of state.recentIssues.slice(0, 10)) {
                const timeText = issue.at ? new Date(issue.at).toISOString() : '-';
                const durationText = Number.isFinite(issue.durationMs) ? ` (${issue.durationMs}ms)` : '';
                lines.push(`- [${issue.level.toUpperCase()}] ${timeText} | ${issue.moduleId} | ${issue.type}${durationText}: ${issue.detail}`);
            }
        }

        lines.push('', '注：本报告已过滤密钥/Token 字段，且不包含任何聊天、世界书或角色卡正文内容。');
        return lines.join('\n');
    }

    function clear() {
        state.modules = {};
        state.recentIssues = [];
        state.updatedAt = now();
        events.length = 0;
        try {
            storage?.removeItem?.(storageKey);
        } catch {}
    }

    return {
        startTimer,
        recordModuleLifecycle,
        recordTabView,
        recordAction,
        recordTiming,
        recordError,
        getSummary,
        formatSanitizedReport,
        clear,
    };
}

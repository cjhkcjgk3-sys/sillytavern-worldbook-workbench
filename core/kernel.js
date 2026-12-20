function createInactiveError(message = '模块已停用，操作已中止。') {
    const error = new Error(message);
    error.name = 'AbortError';
    error.code = 'MODULE_INACTIVE';
    return error;
}

export function createWorkbenchKernel({ host, getSettings, saveSettings, onStateChange, diagnostics = null }) {
    const modules = new Map();
    const interceptors = [];
    let started = false;

    function ensureModulesConfig() {
        const settings = getSettings();
        if (!settings.modules || typeof settings.modules !== 'object' || Array.isArray(settings.modules)) {
            settings.modules = {};
        }
        return settings.modules;
    }

    function readConfiguredEnabled(entry) {
        const cfg = ensureModulesConfig();
        if (typeof cfg[entry.descriptor.id] === 'boolean') return cfg[entry.descriptor.id];
        return Boolean(entry.descriptor.defaultEnabled);
    }

    function notify() {
        try { onStateChange?.(getModuleStates()); } catch (err) { console.error('[工作台基座]', err); }
    }

    function sortInterceptors() {
        interceptors.sort((a, b) => a.priority - b.priority || a.order - b.order);
    }

    async function teardownRuntime(entry, runtime) {
        if (!runtime) return;
        if (entry.activeRuntime === runtime) entry.activeRuntime = null;

        try { runtime.controller.abort(); } catch (err) {
            console.error(`[工作台基座:${entry.descriptor.id}] abort 失败`, err);
            diagnostics?.recordError(entry.descriptor.id, 'teardown', err, { level: 'warn' });
        }

        for (const handle of runtime.timers) {
            try { globalThis.clearTimeout(handle); } catch {}
        }
        runtime.timers.clear();

        for (const handle of runtime.intervals) {
            try { globalThis.clearInterval(handle); } catch {}
        }
        runtime.intervals.clear();

        for (const token of runtime.interceptors) {
            const idx = interceptors.indexOf(token);
            if (idx >= 0) interceptors.splice(idx, 1);
        }
        runtime.interceptors.length = 0;

        for (const toolName of runtime.tools) {
            try { host.unregisterFunctionTool(toolName); } catch (err) {
                console.error(`[工作台基座:${entry.descriptor.id}] 注销工具失败`, err);
                diagnostics?.recordError(entry.descriptor.id, 'teardown', err, { level: 'warn' });
            }
        }
        runtime.tools.length = 0;

        for (const { event, wrapped } of runtime.listeners) {
            try { host.offEvent(event, wrapped); } catch (err) {
                console.error(`[工作台基座:${entry.descriptor.id}] 解绑事件失败`, err);
                diagnostics?.recordError(entry.descriptor.id, 'teardown', err, { level: 'warn' });
            }
        }
        runtime.listeners.length = 0;

        for (const panel of runtime.panels) {
            try { host.unmountPanel?.(entry.descriptor.id, panel); } catch (err) {
                console.error(`[工作台基座:${entry.descriptor.id}] 卸载面板失败`, err);
                diagnostics?.recordError(entry.descriptor.id, 'teardown', err, { level: 'warn' });
            }
            try { panel?.remove?.(); } catch {}
        }
        runtime.panels.length = 0;

        for (const href of runtime.styles) {
            try { host.unloadStyle?.(entry.descriptor.id, href); } catch (err) {
                console.error(`[工作台基座:${entry.descriptor.id}] 卸载样式失败`, err);
                diagnostics?.recordError(entry.descriptor.id, 'teardown', err, { level: 'warn' });
            }
        }
        runtime.styles.length = 0;

        if (runtime.instance?.unmount) {
            try { await runtime.instance.unmount(); } catch (err) {
                console.error(`[工作台基座:${entry.descriptor.id}] unmount 失败`, err);
                diagnostics?.recordError(entry.descriptor.id, 'teardown', err, { level: 'warn' });
            }
        }
    }

    function isolateModuleError(entry, epoch, error) {
        if (entry.epoch !== epoch) return;
        const message = error?.message || String(error);
        console.error(`[工作台基座:${entry.descriptor.id}] 模块运行异常已隔离：`, error);
        diagnostics?.recordError(entry.descriptor.id, 'runtime', error, { level: 'error' });
        const runtime = entry.activeRuntime;
        entry.epoch += 1;
        entry.enabled = false;
        entry.status = 'error';
        entry.lastError = message;
        void teardownRuntime(entry, runtime);
        notify();
    }

    function registerModule(descriptor) {
        if (!descriptor?.id || typeof descriptor.load !== 'function') {
            throw new Error('模块描述缺少 id 或 load 函数。');
        }
        if (modules.has(descriptor.id)) {
            throw new Error(`模块 ${descriptor.id} 已重复注册。`);
        }
        const entry = {
            descriptor,
            enabled: false,
            status: 'disabled',
            epoch: 0,
            lastError: null,
            activeRuntime: null,
            orderSeq: 0,
        };
        entry.enabled = readConfiguredEnabled(entry);
        modules.set(descriptor.id, entry);
        return entry;
    }

    async function enableModule(id, { persist = true } = {}) {
        const entry = modules.get(id);
        if (!entry) throw new Error(`未知模块：${id}`);
        if (entry.status === 'active' && entry.activeRuntime) return true;

        entry.epoch += 1;
        const epoch = entry.epoch;
        entry.enabled = true;
        entry.status = 'loading';
        entry.lastError = null;
        if (persist) {
            ensureModulesConfig()[id] = true;
            saveSettings?.();
        }
        notify();

        if (!started) return false;

        const controller = new AbortController();
        const runtime = {
            epoch,
            controller,
            listeners: [],
            tools: [],
            interceptors: [],
            panels: [],
            styles: [],
            timers: new Set(),
            intervals: new Set(),
            instance: null,
        };
        entry.activeRuntime = runtime;

        const isEpochCurrent = () => started && entry.epoch === epoch;
        const isCurrent = () => isEpochCurrent() && entry.status === 'active';

        const modCtx = {
            id,
            epoch,
            signal: controller.signal,
            isCurrent,
            assertCurrent: () => {
                if (!isCurrent()) throw createInactiveError();
            },
            track: (actionName) => {
                if (isCurrent()) diagnostics?.recordAction(id, actionName);
            },
            onEvent: (event, handler, options) => {
                if (!isEpochCurrent()) return () => {};
                const wrapped = (...args) => {
                    if (!isCurrent()) return;
                    const stopTimer = diagnostics?.startTimer?.();
                    try {
                        const result = handler(...args);
                        if (result && typeof result.then === 'function') {
                            return result.then(
                                value => {
                                    diagnostics?.recordTiming(id, `event:${event}`, stopTimer?.());
                                    return value;
                                },
                                err => {
                                    diagnostics?.recordTiming(id, `event:${event}`, stopTimer?.());
                                    isolateModuleError(entry, epoch, err);
                                },
                            );
                        }
                        diagnostics?.recordTiming(id, `event:${event}`, stopTimer?.());
                        return result;
                    } catch (err) {
                        diagnostics?.recordTiming(id, `event:${event}`, stopTimer?.());
                        isolateModuleError(entry, epoch, err);
                    }
                };
                host.onEvent(event, wrapped, options);
                runtime.listeners.push({ event, wrapped });
                return () => {
                    try { host.offEvent(event, wrapped); } catch {}
                    const idx = runtime.listeners.findIndex(item => item.wrapped === wrapped);
                    if (idx >= 0) runtime.listeners.splice(idx, 1);
                };
            },
            registerTool: (toolDef) => {
                if (!isEpochCurrent()) return;
                const wrappedTool = {
                    ...toolDef,
                    shouldRegister: () => isCurrent() && (toolDef.shouldRegister ? Boolean(toolDef.shouldRegister()) : true),
                    action: async (...args) => {
                        if (!isCurrent()) throw createInactiveError();
                        const stopTimer = diagnostics?.startTimer?.();
                        diagnostics?.recordAction(id, `tool:${toolDef.name}`);
                        try {
                            return await toolDef.action(...args);
                        } catch (err) {
                            if (err?.code !== 'MODULE_INACTIVE') {
                                diagnostics?.recordError(id, `tool:${toolDef.name}`, err, { level: 'warn' });
                            }
                            throw err;
                        } finally {
                            diagnostics?.recordTiming(id, `tool:${toolDef.name}`, stopTimer?.());
                        }
                    },
                };
                host.registerFunctionTool(wrappedTool);
                runtime.tools.push(toolDef.name);
            },
            registerInterceptor: (handler, { priority = 100 } = {}) => {
                if (!isEpochCurrent()) return;
                const token = {
                    id,
                    epoch,
                    priority,
                    order: ++entry.orderSeq,
                    handler,
                };
                interceptors.push(token);
                sortInterceptors();
                runtime.interceptors.push(token);
            },
            mountPanel: (element) => {
                if (!isEpochCurrent() || !element) return;
                if (!runtime.panels.includes(element)) runtime.panels.push(element);
                host.mountPanel?.(id, element);
            },
            loadStyle: (href) => {
                if (!isEpochCurrent() || !href) return;
                if (!runtime.styles.includes(href)) runtime.styles.push(href);
                host.loadStyle?.(id, href);
            },
            setTimeout: (fn, ms) => {
                if (!isEpochCurrent()) return null;
                const handle = globalThis.setTimeout(() => {
                    runtime.timers.delete(handle);
                    if (!isCurrent()) return;
                    try {
                        const result = fn();
                        if (result && typeof result.then === 'function') {
                            result.catch(err => isolateModuleError(entry, epoch, err));
                        }
                    } catch (err) {
                        isolateModuleError(entry, epoch, err);
                    }
                }, ms);
                runtime.timers.add(handle);
                return handle;
            },
            setInterval: (fn, ms) => {
                if (!isEpochCurrent()) return null;
                const handle = globalThis.setInterval(() => {
                    if (!isCurrent()) {
                        globalThis.clearInterval(handle);
                        runtime.intervals.delete(handle);
                        return;
                    }
                    try {
                        const result = fn();
                        if (result && typeof result.then === 'function') {
                            result.catch(err => isolateModuleError(entry, epoch, err));
                        }
                    } catch (err) {
                        isolateModuleError(entry, epoch, err);
                    }
                }, ms);
                runtime.intervals.add(handle);
                return handle;
            },
            clearTimer: (handle) => {
                if (runtime.timers.has(handle)) {
                    globalThis.clearTimeout(handle);
                    runtime.timers.delete(handle);
                }
                if (runtime.intervals.has(handle)) {
                    globalThis.clearInterval(handle);
                    runtime.intervals.delete(handle);
                }
            },
            worldbook: host.worldbook,
            runWorkTurn: host.runWorkTurn,
            hostApis: host.hostApis,
            getHostContext: () => host.getContext?.(),
            getModuleSettings: () => {
                const settings = getSettings();
                settings.moduleData ??= {};
                settings.moduleData[id] ??= {};
                return settings.moduleData[id];
            },
            saveSettings: () => saveSettings?.(),
        };

        const stopLoadTimer = diagnostics?.startTimer?.();
        try {
            const loaded = await entry.descriptor.load();
            if (!isEpochCurrent()) {
                await teardownRuntime(entry, runtime);
                return false;
            }
            const mountFn = loaded?.mount || loaded?.default?.mount || loaded?.default;
            if (typeof mountFn !== 'function') {
                throw new Error('模块未导出 mount(modCtx) 函数。');
            }
            entry.status = 'active';
            runtime.instance = (await mountFn(modCtx)) || {};
            if (!isEpochCurrent()) {
                await teardownRuntime(entry, runtime);
                return false;
            }
            diagnostics?.recordModuleLifecycle(id, 'enable', { durationMs: stopLoadTimer?.() });
            notify();
            return true;
        } catch (error) {
            if (!isEpochCurrent()) {
                await teardownRuntime(entry, runtime);
                return false;
            }
            isolateModuleError(entry, epoch, error);
            return false;
        }
    }

    async function disableModule(id, { persist = true } = {}) {
        const entry = modules.get(id);
        if (!entry) throw new Error(`未知模块：${id}`);
        const runtime = entry.activeRuntime;
        const wasActiveOrEnabled = Boolean(runtime || entry.enabled);
        entry.epoch += 1;
        entry.enabled = false;
        entry.status = 'disabled';
        entry.lastError = null;
        if (persist) {
            ensureModulesConfig()[id] = false;
            saveSettings?.();
        }
        await teardownRuntime(entry, runtime);
        if (wasActiveOrEnabled) {
            diagnostics?.recordModuleLifecycle(id, 'disable');
        }
        notify();
    }

    async function setModuleEnabled(id, enabled) {
        if (enabled) return await enableModule(id, { persist: true });
        await disableModule(id, { persist: true });
        return false;
    }

    async function start() {
        if (started) return;
        started = true;
        for (const [id, entry] of modules.entries()) {
            entry.enabled = readConfiguredEnabled(entry);
            if (entry.enabled) {
                await enableModule(id, { persist: false });
            }
        }
        notify();
    }

    async function stop() {
        if (!started) return;
        started = false;
        for (const entry of modules.values()) {
            const runtime = entry.activeRuntime;
            entry.epoch += 1;
            entry.status = 'disabled';
            await teardownRuntime(entry, runtime);
        }
        notify();
    }

    async function dispatchInterceptor(chat, contextSize, abort, type) {
        let aborted = false;
        const wrappedAbort = value => {
            if (value) aborted = true;
            return abort?.(value);
        };
        for (const token of [...interceptors]) {
            if (aborted) break;
            const entry = modules.get(token.id);
            if (!started || !entry || entry.status !== 'active' || entry.epoch !== token.epoch) continue;
            const stopTimer = diagnostics?.startTimer?.();
            try {
                await token.handler(chat, contextSize, wrappedAbort, type);
            } catch (error) {
                isolateModuleError(entry, token.epoch, error);
            } finally {
                diagnostics?.recordTiming(token.id, 'interceptor', stopTimer?.());
            }
        }
    }

    function getActiveInstances() {
        const list = [];
        for (const entry of modules.values()) {
            if (entry.status === 'active' && entry.activeRuntime?.instance) {
                list.push({ id: entry.descriptor.id, instance: entry.activeRuntime.instance });
            }
        }
        return list;
    }

    function getModuleStates() {
        return [...modules.values()].map(entry => ({
            id: entry.descriptor.id,
            title: entry.descriptor.title,
            tabLabel: entry.descriptor.tabLabel || entry.descriptor.title,
            kind: entry.descriptor.kind === 'passive' ? 'passive' : 'active',
            description: entry.descriptor.description || '',
            enabled: entry.enabled,
            status: entry.status,
            lastError: entry.lastError,
        }));
    }

    return {
        registerModule,
        enableModule,
        disableModule,
        setModuleEnabled,
        start,
        stop,
        dispatchInterceptor,
        getActiveInstances,
        getModuleStates,
    };
}

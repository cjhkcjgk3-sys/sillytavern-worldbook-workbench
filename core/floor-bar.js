/**
 * Shared per-floor lightweight chip bar & inline drawer coordinator on `#chat .mes[mesid]`,
 * plus a cross-module workbench bus (zero cross-module imports).
 */

const ROW_SELECTOR = '.mes[mesid]';

export function createFloorBarService({ getContext, openModuleTab }) {
    const providers = new Map();
    const listeners = new Map();
    let chatRoot = null;
    let mutation = null;
    let intersection = null;
    const observedRows = new Set();
    const visibleRows = new Set();
    const openDrawers = new Map(); // `${mesId}:${providerId}` -> boolean
    let scheduled = null;

    function rowId(row) {
        const raw = row?.getAttribute?.('mesid');
        return raw !== null && raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : -1;
    }

    function cleanupRowDom(row) {
        if (!row) return;
        for (const node of row.querySelectorAll(':scope > .mes_block > .wbw-floor-host, .wbw-floor-host')) {
            node.remove();
        }
    }

    function detachRoot() {
        mutation?.disconnect();
        intersection?.disconnect();
        mutation = null;
        intersection = null;
        for (const row of observedRows) cleanupRowDom(row);
        observedRows.clear();
        visibleRows.clear();
        chatRoot = null;
    }

    function syncRows() {
        if (!chatRoot) return;
        const next = new Set(chatRoot.querySelectorAll(`:scope > ${ROW_SELECTOR}`));
        for (const row of observedRows) {
            if (!next.has(row)) {
                intersection?.unobserve(row);
                visibleRows.delete(row);
                cleanupRowDom(row);
                observedRows.delete(row);
            }
        }
        for (const row of next) {
            if (observedRows.has(row)) continue;
            observedRows.add(row);
            if (intersection) intersection.observe(row);
            else visibleRows.add(row);
        }
    }

    function attachRoot() {
        if (typeof document === 'undefined' || !providers.size) return;
        const next = document.getElementById('chat');
        if (next === chatRoot) return;
        detachRoot();
        chatRoot = next;
        if (!chatRoot) return;
        if (typeof IntersectionObserver === 'function') {
            intersection = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (!observedRows.has(entry.target)) continue;
                    if (entry.isIntersecting) visibleRows.add(entry.target);
                    else visibleRows.delete(entry.target);
                }
                scheduleRender();
            }, { root: chatRoot, rootMargin: '240px 0px' });
        }
        if (typeof MutationObserver === 'function') {
            mutation = new MutationObserver(() => {
                syncRows();
                scheduleRender();
            });
            mutation.observe(chatRoot, { childList: true });
        }
        syncRows();
    }

    function renderRow(row) {
        if (!row || !row.isConnected) return;
        if (!providers.size) {
            cleanupRowDom(row);
            return;
        }
        const mesId = rowId(row);
        if (mesId < 0) return;
        const ctx = getContext?.();
        const message = ctx?.chat?.[mesId];
        if (!message || typeof message !== 'object') {
            cleanupRowDom(row);
            return;
        }

        const chips = [];
        for (const [providerId, providerFn] of providers.entries()) {
            try {
                const item = providerFn({ mesId, message, row, ctx });
                if (item && item.label) {
                    chips.push({ providerId, ...item });
                }
            } catch (err) {
                console.error(`[工作台楼层栏:${providerId}]`, err);
            }
        }

        const mesBlock = row.querySelector('.mes_block');
        if (!mesBlock || !chips.length) {
            cleanupRowDom(row);
            return;
        }

        let host = mesBlock.querySelector(':scope > .wbw-floor-host');
        if (!host) {
            host = document.createElement('div');
            host.className = 'wbw-floor-host';
            const chName = mesBlock.querySelector(':scope > .ch_name');
            if (chName) chName.after(host);
            else mesBlock.prepend(host);
        }

        let bar = host.querySelector(':scope > .wbw-floor-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'wbw-floor-bar';
            host.append(bar);
        }
        let drawer = host.querySelector(':scope > .wbw-floor-drawer');
        if (!drawer) {
            drawer = document.createElement('div');
            drawer.className = 'wbw-floor-drawer';
            drawer.hidden = true;
            host.append(drawer);
        }

        bar.replaceChildren();
        let activeChip = null;

        for (const chip of chips) {
            const key = `${mesId}:${chip.providerId}`;
            const isOpen = Boolean(openDrawers.get(key) && typeof chip.renderDrawer === 'function');
            if (isOpen) activeChip = chip;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wbw-floor-chip';
            btn.dataset.provider = chip.providerId;
            if (chip.tone) btn.dataset.tone = chip.tone;
            btn.dataset.open = String(isOpen);
            btn.setAttribute('aria-expanded', String(isOpen));
            if (Array.isArray(chip.segments) && chip.segments.length) {
                // 0.9.5：分段渲染，窄屏时按段整体换行（如“冷却/冻结1”不拆开）；label 仍作为无障碍名称。
                btn.setAttribute('aria-label', chip.label);
                for (const seg of chip.segments) {
                    const span = document.createElement('span');
                    span.className = 'wbw-floor-seg';
                    if (seg.kind) span.dataset.kind = seg.kind;
                    span.textContent = seg.text;
                    btn.append(span);
                }
            } else {
                btn.textContent = chip.label;
            }
            if (chip.title) btn.title = chip.title;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof chip.onClick === 'function' && typeof chip.renderDrawer !== 'function') {
                    chip.onClick({ mesId, message, row, ctx });
                    return;
                }
                if (isOpen) {
                    openDrawers.delete(key);
                } else {
                    for (const k of [...openDrawers.keys()]) {
                        if (k.startsWith(`${mesId}:`)) openDrawers.delete(k);
                    }
                    openDrawers.set(key, true);
                }
                renderRow(row);
            });
            bar.append(btn);
        }

        if (activeChip && typeof activeChip.renderDrawer === 'function') {
            drawer.hidden = false;
            drawer.dataset.provider = activeChip.providerId;
            drawer.replaceChildren();
            activeChip.renderDrawer(drawer, {
                mesId,
                message,
                row,
                ctx,
                close: () => {
                    openDrawers.delete(`${mesId}:${activeChip.providerId}`);
                    renderRow(row);
                },
                rerender: () => renderRow(row),
            });
        } else {
            drawer.hidden = true;
            drawer.replaceChildren();
        }
    }

    function renderVisible() {
        if (!providers.size) {
            detachRoot();
            return;
        }
        attachRoot();
        syncRows();
        const targets = intersection ? [...visibleRows] : [...observedRows];
        for (const row of targets) {
            if (row.parentElement === chatRoot) renderRow(row);
        }
    }

    function scheduleRender(delay = 32) {
        if (scheduled !== null) return;
        scheduled = globalThis.setTimeout(() => {
            scheduled = null;
            renderVisible();
        }, delay);
    }

    function renderFloor(mesId) {
        if (typeof document === 'undefined') return;
        const row = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
        if (row) renderRow(row);
    }

    function registerProvider(id, providerFn, signal) {
        providers.set(id, providerFn);
        scheduleRender(0);
        const unregister = () => {
            providers.delete(id);
            for (const key of [...openDrawers.keys()]) {
                if (key.endsWith(`:${id}`)) openDrawers.delete(key);
            }
            if (providers.size === 0) detachRoot();
            else scheduleRender(0);
        };
        signal?.addEventListener?.('abort', unregister, { once: true });
        return unregister;
    }

    function on(topic, fn, signal) {
        if (!listeners.has(topic)) listeners.set(topic, new Set());
        listeners.get(topic).add(fn);
        const off = () => listeners.get(topic)?.delete(fn);
        signal?.addEventListener?.('abort', off, { once: true });
        return off;
    }

    function emit(topic, payload) {
        const set = listeners.get(topic);
        if (set) {
            for (const fn of [...set]) {
                try { fn(payload); } catch (err) { console.error(`[工作台事件:${topic}]`, err); }
            }
        }
        if (topic === 'floor:changed' && Number.isInteger(payload?.mesId)) {
            renderFloor(payload.mesId);
        }
    }

    function clearOpenDrawers() {
        openDrawers.clear();
        scheduleRender(0);
    }

    function destroy() {
        if (scheduled !== null) {
            globalThis.clearTimeout(scheduled);
            scheduled = null;
        }
        providers.clear();
        listeners.clear();
        openDrawers.clear();
        detachRoot();
    }

    return {
        registerProvider,
        scheduleRender,
        renderFloor,
        clearOpenDrawers,
        on,
        emit,
        openModule: (moduleId, payload) => openModuleTab?.(moduleId, payload),
        destroy,
    };
}

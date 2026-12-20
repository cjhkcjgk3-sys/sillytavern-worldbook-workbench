/**
 * Shared chat selection floating toolbar coordinator.
 * Active modules register selection actions; when zero actions are registered, no DOM listeners exist.
 * Compatible with desktop drag selection, mobile long-press selection, native Copy, and sibling extensions.
 */

import { readRenderedSelection } from './text-anchor.js';

export function createSelectionMenuService({ getContext }) {
    const providers = new Map();
    let toolbar = null;
    let listening = false;
    let debounceTimer = null;
    let currentPayload = null;
    let lastPointerType = 'mouse';

    function ensureToolbar() {
        if (toolbar || typeof document === 'undefined') return toolbar;
        const bar = document.createElement('div');
        bar.className = 'wbw-selection-toolbar';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', '酒馆工作台选区工具');
        bar.hidden = true;
        // Prevent clicking toolbar buttons from collapsing the text selection before the click handler runs.
        bar.addEventListener('pointerdown', e => {
            if (e.target instanceof Element && e.target.closest('button')) {
                e.preventDefault();
            }
        });
        document.body.appendChild(bar);
        toolbar = bar;
        return bar;
    }

    function hideToolbar() {
        currentPayload = null;
        if (toolbar) {
            toolbar.hidden = true;
            toolbar.replaceChildren();
        }
    }

    function scopeOfContext(c) {
        if (!c) return '';
        return JSON.stringify([c.groupId ?? null, c.groupId ? null : c.characters?.[c.characterId]?.avatar ?? null, c.getCurrentChatId?.() ?? c.chatId ?? null]);
    }

    function computeSelectionPayload() {
        if (typeof window === 'undefined' || typeof document === 'undefined') return null;
        const sel = window.getSelection?.();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
        const range = sel.getRangeAt(0);
        const startEl = range.commonAncestorContainer.nodeType === 1
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        if (!(startEl instanceof Element)) return null;
        // Never trigger inside editors, inputs, or workbench popups.
        if (startEl.closest('textarea, input, [contenteditable="true"], #worldbook-workbench, .wbw-selection-toolbar, .wbw-floor-drawer')) {
            return null;
        }
        const mesText = startEl.closest('#chat .mes[mesid] .mes_text');
        if (!mesText) return null;
        const mesRow = mesText.closest('.mes[mesid]');
        if (!mesRow) return null;
        const rawId = mesRow.getAttribute('mesid');
        if (rawId === null || !/^\d+$/.test(rawId)) return null;
        const mesId = Number(rawId);

        const c = getContext?.();
        const message = c?.chat?.[mesId];
        if (!message || typeof message.mes !== 'string') return null;

        const rendered = readRenderedSelection(mesText, sel);
        if (!rendered) return null;

        return {
            scope: scopeOfContext(c),
            mesId,
            swipeId: Number(message.swipe_id ?? 0),
            rawText: message.mes,
            isUser: Boolean(message.is_user),
            characterName: message.name || '',
            mesRow,
            mesText,
            ...rendered,
        };
    }

    function positionToolbar(bar, rect) {
        if (!bar || typeof window === 'undefined') return;
        const vw = window.visualViewport?.width || window.innerWidth || 390;
        const vh = window.visualViewport?.height || window.innerHeight || 640;
        const offsetTop = window.visualViewport?.offsetTop || 0;
        const offsetLeft = window.visualViewport?.offsetLeft || 0;

        bar.style.maxWidth = `${Math.max(240, vw - 16)}px`;
        const barRect = bar.getBoundingClientRect();
        const bw = barRect.width || 240;
        const bh = barRect.height || 38;

        let targetX = rect ? (rect.left + rect.right) / 2 - bw / 2 : (vw - bw) / 2;
        targetX = Math.max(offsetLeft + 8, Math.min(offsetLeft + vw - bw - 8, targetX));

        // On touch devices, native OS copy menu usually opens above the selection; place ours below selection to avoid blocking native Copy!
        const formRect = typeof document !== 'undefined'
            ? document.querySelector('#form_sheld')?.getBoundingClientRect?.()
            : null;
        const bottomEdge = (formRect && formRect.height > 0 && formRect.top > offsetTop + 80 && formRect.top < offsetTop + vh)
            ? formRect.top
            : offsetTop + vh;
        const isTallSelection = Boolean(
            rect && (
                rect.height > vh * 0.55
                || (rect.top < offsetTop + 60 && rect.bottom > bottomEdge - 20)
            ),
        );
        const preferBelow = lastPointerType === 'touch' || (rect && rect.top < bh + 56);
        let targetY;
        if (!rect || (rect.width === 0 && rect.height === 0) || isTallSelection) {
            targetY = Math.max(offsetTop + 8, bottomEdge - bh - 10);
        } else if (preferBelow) {
            targetY = rect.bottom + 10;
            if (targetY + bh > bottomEdge - 8) {
                targetY = Math.max(offsetTop + 8, rect.top - bh - 10);
            }
        } else {
            targetY = rect.top - bh - 10;
            if (targetY < offsetTop + 8) {
                targetY = Math.min(bottomEdge - bh - 8, rect.bottom + 10);
            }
        }

        bar.style.left = `${Math.round(targetX)}px`;
        bar.style.top = `${Math.round(targetY)}px`;
    }

    function refreshToolbar() {
        if (!providers.size) {
            hideToolbar();
            return;
        }
        const payload = computeSelectionPayload();
        if (!payload) {
            hideToolbar();
            return;
        }
        const actions = [];
        for (const provider of providers.values()) {
            try {
                const items = provider(payload) || [];
                for (const item of items) {
                    if (item && typeof item.label === 'string' && typeof item.onSelect === 'function') {
                        actions.push(item);
                    }
                }
            } catch (err) {
                console.error('[工作台选区菜单]', err);
            }
        }
        if (!actions.length) {
            hideToolbar();
            return;
        }

        currentPayload = payload;
        const bar = ensureToolbar();
        if (!bar) return;
        bar.replaceChildren();
        for (const action of actions) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wbw-sel-btn';
            if (action.tone) btn.dataset.tone = action.tone;
            if (action.id) btn.dataset.selAction = action.id;
            btn.textContent = action.label;
            if (action.title) btn.title = action.title;
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const snap = currentPayload;
                hideToolbar();
                if (snap) void action.onSelect(snap);
            });
            bar.append(btn);
        }
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'wbw-sel-btn wbw-sel-close';
        closeBtn.textContent = '×';
        closeBtn.setAttribute('aria-label', '关闭选区菜单');
        closeBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            hideToolbar();
        });
        bar.append(closeBtn);
        bar.hidden = false;
        positionToolbar(bar, payload.rect);
    }

    function scheduleRefresh(delay = 140) {
        if (debounceTimer !== null) globalThis.clearTimeout(debounceTimer);
        debounceTimer = globalThis.setTimeout(() => {
            debounceTimer = null;
            refreshToolbar();
        }, delay);
    }

    const onPointerDown = (e) => {
        if (e.pointerType) lastPointerType = e.pointerType;
        if (toolbar && !toolbar.hidden && e.target instanceof Element && !toolbar.contains(e.target)) {
            hideToolbar();
        }
    };
    const onPointerUp = (e) => {
        if (e.pointerType) lastPointerType = e.pointerType;
        scheduleRefresh(e.pointerType === 'touch' ? 240 : 80);
    };
    const onSelectionChange = () => {
        const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
        if (!sel || sel.isCollapsed) {
            hideToolbar();
            return;
        }
        scheduleRefresh(lastPointerType === 'touch' ? 260 : 140);
    };
    const onKeyDown = (e) => {
        if (e.key === 'Escape' && toolbar && !toolbar.hidden) {
            hideToolbar();
        }
    };
    const onScroll = () => {
        if (toolbar && !toolbar.hidden) hideToolbar();
    };

    function bindListeners() {
        if (listening || typeof document === 'undefined') return;
        listening = true;
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('pointerup', onPointerUp, true);
        document.addEventListener('selectionchange', onSelectionChange);
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('scroll', onScroll, true);
    }

    function unbindListeners() {
        if (!listening || typeof document === 'undefined') return;
        listening = false;
        if (debounceTimer !== null) {
            globalThis.clearTimeout(debounceTimer);
            debounceTimer = null;
        }
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('pointerup', onPointerUp, true);
        document.removeEventListener('selectionchange', onSelectionChange);
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('scroll', onScroll, true);
        hideToolbar();
        toolbar?.remove();
        toolbar = null;
    }

    function registerProvider(id, providerFn, signal) {
        providers.set(id, providerFn);
        if (providers.size === 1) bindListeners();
        const unregister = () => {
            providers.delete(id);
            if (providers.size === 0) unbindListeners();
            else refreshToolbar();
        };
        signal?.addEventListener?.('abort', unregister, { once: true });
        return unregister;
    }

    function destroy() {
        providers.clear();
        unbindListeners();
    }

    return {
        registerProvider,
        refresh: refreshToolbar,
        hide: hideToolbar,
        destroy,
    };
}

import { bindRoleImageGestures } from '../../core/image-gestures.js';

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(2)} MB`;
}

/**
 * Fullscreen top-layer portrait viewer (Option A: continuous swipe across filtered list & skins).
 * Reuses shared pinch/wheel/pan/swipe gesture handler and adds Android back-button history guard.
 */
export function createPortraitViewer({
    resolveImageUrl,
    onSetActiveSkin = null,
    onQueueResend = null,
    onSendToBatch = null,
} = {}) {
    let entries = [];
    let position = -1;
    let loadSeq = 0;
    let historyGuard = false;
    let dialog = null;
    let viewport = null;
    let imgEl = null;
    let counterEl = null;
    let captionEl = null;
    let zoomLabelEl = null;
    let prevBtn = null;
    let nextBtn = null;
    let setSkinBtn = null;
    let resendBtn = null;
    let batchBtn = null;
    let gestures = null;
    let keyHandler = null;
    let popHandler = null;

    function pushHistoryGuard() {
        if (historyGuard || typeof history?.pushState !== 'function') return;
        try {
            history.pushState({ wbwPortraitViewer: true }, '');
            historyGuard = true;
        } catch {}
    }

    function releaseHistoryGuard() {
        if (!historyGuard) return;
        historyGuard = false;
        try { history.back(); } catch {}
    }

    function ensureDom() {
        if (dialog) return;
        const useDialog = typeof HTMLDialogElement !== 'undefined' && typeof document.createElement('dialog').showModal === 'function';
        dialog = el(useDialog ? 'dialog' : 'div', undefined, 'wbw-cp-viewer-layer');
        dialog.setAttribute('aria-label', '立绘全屏预览');
        dialog.hidden = true;

        const shell = el('div', undefined, 'wbw-cp-viewer-shell');

        const topBar = el('div', undefined, 'wbw-cp-viewer-top');
        counterEl = el('span', '0 / 0', 'wbw-cp-viewer-counter');
        const zoomGroup = el('div', undefined, 'wbw-cp-viewer-zoom');
        const zoomOutBtn = el('button', '−', 'menu_button');
        zoomOutBtn.type = 'button';
        zoomOutBtn.setAttribute('aria-label', '缩小');
        zoomOutBtn.addEventListener('click', () => gestures?.zoomOut());
        zoomLabelEl = el('button', '100%', 'menu_button wbw-cp-viewer-zoom-reset');
        zoomLabelEl.type = 'button';
        zoomLabelEl.title = '点击重置为 100%';
        zoomLabelEl.addEventListener('click', () => gestures?.reset());
        const zoomInBtn = el('button', '+', 'menu_button');
        zoomInBtn.type = 'button';
        zoomInBtn.setAttribute('aria-label', '放大');
        zoomInBtn.addEventListener('click', () => gestures?.zoomIn());
        zoomGroup.append(zoomOutBtn, zoomLabelEl, zoomInBtn);

        const closeBtn = el('button', '×', 'menu_button wbw-cp-viewer-close');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', '关闭预览');
        closeBtn.addEventListener('click', () => close());
        topBar.append(counterEl, zoomGroup, closeBtn);

        viewport = el('div', undefined, 'wbw-cp-viewer-viewport');
        imgEl = document.createElement('img');
        imgEl.alt = '';
        imgEl.draggable = false;
        viewport.append(imgEl);

        const bottomBar = el('div', undefined, 'wbw-cp-viewer-bar');
        const navRow = el('div', undefined, 'wbw-cp-viewer-nav');
        prevBtn = el('button', '‹', 'menu_button');
        prevBtn.type = 'button';
        prevBtn.setAttribute('aria-label', '上一张');
        prevBtn.addEventListener('click', () => move(-1));

        captionEl = el('div', '', 'wbw-cp-viewer-caption');
        captionEl.setAttribute('aria-live', 'polite');

        nextBtn = el('button', '›', 'menu_button');
        nextBtn.type = 'button';
        nextBtn.setAttribute('aria-label', '下一张');
        nextBtn.addEventListener('click', () => move(1));
        navRow.append(prevBtn, captionEl, nextBtn);

        const actionRow = el('div', undefined, 'wbw-cp-viewer-actions');
        setSkinBtn = el('button', '设为本聊天皮肤', 'menu_button');
        setSkinBtn.type = 'button';
        setSkinBtn.addEventListener('click', () => {
            const entry = entries[position];
            if (entry) onSetActiveSkin?.(entry);
        });
        resendBtn = el('button', '下轮补发', 'menu_button');
        resendBtn.type = 'button';
        resendBtn.addEventListener('click', () => {
            const entry = entries[position];
            if (entry) onQueueResend?.(entry);
        });
        batchBtn = el('button', '送去批量制卡', 'menu_button');
        batchBtn.type = 'button';
        batchBtn.addEventListener('click', () => {
            const entry = entries[position];
            if (entry) {
                close();
                onSendToBatch?.(entry);
            }
        });
        if (!onSetActiveSkin) setSkinBtn.hidden = true;
        if (!onQueueResend) resendBtn.hidden = true;
        if (!onSendToBatch) batchBtn.hidden = true;
        actionRow.append(setSkinBtn, resendBtn, batchBtn);

        bottomBar.append(navRow, actionRow);
        shell.append(topBar, viewport, bottomBar);
        dialog.append(shell);

        dialog.addEventListener('click', (e) => {
            if (e.target === dialog || e.target === shell) close();
        });
        if (useDialog) {
            dialog.addEventListener('cancel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                close();
            });
        }
        gestures = bindRoleImageGestures(viewport, imgEl, (step) => move(step), {
            onZoomChange: (scale) => {
                if (zoomLabelEl) zoomLabelEl.textContent = `${Math.round(scale * 100)}%`;
            },
        });

        keyHandler = (e) => {
            if (!dialog || dialog.hidden) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                e.stopPropagation();
                move(1);
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                e.stopPropagation();
                move(-1);
            } else if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                gestures?.zoomIn();
            } else if (e.key === '-') {
                e.preventDefault();
                gestures?.zoomOut();
            } else if (e.key === '0') {
                e.preventDefault();
                gestures?.reset();
            }
        };
        popHandler = () => {
            if (!historyGuard) return;
            historyGuard = false;
            close({ fromPopstate: true });
        };
        window.addEventListener('keydown', keyHandler, true);
        window.addEventListener('popstate', popHandler);
    }

    async function renderAt(idx) {
        const entry = entries[idx];
        if (!entry || !dialog) return;
        position = idx;
        const mySeq = ++loadSeq;
        gestures?.reset();
        counterEl.textContent = `${idx + 1} / ${entries.length}`;
        prevBtn.disabled = idx <= 0;
        nextBtn.disabled = idx >= entries.length - 1;
        const titlePrefix = entry.work ? `[${entry.work}] ` : '';
        const dim = entry.width && entry.height ? `${entry.width}×${entry.height}` : '';
        const sz = entry.bytes ? formatBytes(entry.bytes) : '';
        const meta = [dim, sz, entry.isDefault ? '默认皮' : ''].filter(Boolean).join(' · ');
        captionEl.replaceChildren(
            el('strong', `${titlePrefix}${entry.charName} · ${entry.skinLabel}`),
            meta ? el('small', meta) : '',
        );
        imgEl.alt = `${entry.charName} - ${entry.skinLabel}`;
        imgEl.removeAttribute('src');
        try {
            const url = await resolveImageUrl(entry.charId, entry.skinId);
            if (mySeq !== loadSeq || position !== idx) return;
            if (url) imgEl.src = url;
        } catch {
            if (mySeq === loadSeq) captionEl.append(el('small', '（图片读取失败）'));
        }
    }

    function move(step) {
        const nextIdx = position + step;
        if (nextIdx < 0 || nextIdx >= entries.length) return;
        void renderAt(nextIdx);
    }

    function open(nextEntries, startIndex = 0) {
        if (!Array.isArray(nextEntries) || !nextEntries.length || typeof document === 'undefined') return;
        ensureDom();
        entries = nextEntries;
        const clamped = Math.max(0, Math.min(entries.length - 1, startIndex));
        if (dialog.parentElement !== document.body) document.body.appendChild(dialog);
        dialog.hidden = false;
        pushHistoryGuard();
        if (typeof dialog.showModal === 'function' && !dialog.open) {
            try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
        } else {
            dialog.setAttribute('open', '');
        }
        void renderAt(clamped);
    }

    function close({ fromPopstate = false } = {}) {
        loadSeq += 1;
        if (!dialog) return;
        if (typeof dialog.close === 'function' && dialog.open) {
            try { dialog.close(); } catch {}
        }
        dialog.removeAttribute('open');
        dialog.hidden = true;
        entries = [];
        position = -1;
        gestures?.reset();
        imgEl?.removeAttribute('src');
        if (!fromPopstate) releaseHistoryGuard();
    }

    function dispose() {
        historyGuard = false;
        close({ fromPopstate: true });
        gestures?.dispose();
        gestures = null;
        if (keyHandler) window.removeEventListener('keydown', keyHandler, true);
        if (popHandler) window.removeEventListener('popstate', popHandler);
        keyHandler = null;
        popHandler = null;
        dialog?.remove();
        dialog = null;
    }

    return {
        open,
        close,
        move,
        dispose,
        isOpen: () => Boolean(dialog && !dialog.hidden),
    };
}

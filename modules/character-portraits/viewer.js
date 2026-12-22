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
    getReviewMark = null,
    onReviewMark = null,
    getReviewSummary = null,
    onReviewExport = null,
    onClose = null,
} = {}) {
    let entries = [];
    let position = -1;
    let loadSeq = 0;
    let historyGuard = false;
    let reviewMode = false;
    let flashTimer = null;
    let prefetchCache = new Map();
    let dialog = null;
    let viewport = null;
    let imgEl = null;
    let counterEl = null;
    let reviewPillEl = null;
    let reviewExportBtn = null;
    let captionEl = null;
    let zoomLabelEl = null;
    let prevBtn = null;
    let nextBtn = null;
    let setSkinBtn = null;
    let resendBtn = null;
    let batchBtn = null;
    let actionRow = null;
    let reviewRow = null;
    let reviewPrevBtn = null;
    let reviewBadBtn = null;
    let reviewOkBtn = null;
    let reviewSkipBtn = null;
    let reviewClearBtn = null;
    let reviewNoticeEl = null;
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
        const leftGroup = el('div', undefined, 'wbw-cp-viewer-top-left');
        counterEl = el('span', '0 / 0', 'wbw-cp-viewer-counter');
        reviewPillEl = el('span', '', 'wbw-cp-viewer-review-pill');
        reviewPillEl.hidden = true;
        reviewExportBtn = el('button', '复制异常', 'menu_button wbw-cp-viewer-export');
        reviewExportBtn.type = 'button';
        reviewExportBtn.hidden = true;
        reviewExportBtn.addEventListener('click', () => onReviewExport?.(entries));
        leftGroup.append(counterEl, reviewPillEl, reviewExportBtn);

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
        topBar.append(leftGroup, zoomGroup, closeBtn);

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

        actionRow = el('div', undefined, 'wbw-cp-viewer-actions');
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

        reviewRow = el('div', undefined, 'wbw-cp-viewer-review-row');
        reviewRow.hidden = true;
        reviewPrevBtn = el('button', '← 上一张', 'menu_button');
        reviewPrevBtn.type = 'button';
        reviewPrevBtn.addEventListener('click', () => move(-1));
        reviewBadBtn = el('button', '✗ 有问题 [X]', 'menu_button wbw-cp-btn-bad');
        reviewBadBtn.type = 'button';
        reviewBadBtn.title = '记录编号与名称并自动切下一张（快捷键 X / F / 2）';
        reviewBadBtn.addEventListener('click', () => markAndAdvance('bad'));
        const bgBtn = el('button', '缺背景 [B]', 'menu_button wbw-cp-btn-bg');
        bgBtn.type = 'button';
        bgBtn.title = '缺少场景或家具，标记后自动下一张（B / 3）';
        bgBtn.addEventListener('click', () => markAndAdvance('bg'));
        reviewOkBtn = el('button', '✓ 没问题 [空格]', 'menu_button wbw-cp-btn-ok');
        reviewOkBtn.type = 'button';
        reviewOkBtn.title = '标记通过并自动切下一张（快捷键 空格 / Enter / G / 1）';
        reviewOkBtn.addEventListener('click', () => markAndAdvance('ok'));
        reviewSkipBtn = el('button', '跳过 →', 'menu_button');
        reviewSkipBtn.type = 'button';
        reviewSkipBtn.title = '不改当前标记，直接看下一张（快捷键 → / D）';
        reviewSkipBtn.addEventListener('click', () => move(1));
        reviewClearBtn = el('button', '清除标记 [U]', 'menu_button wbw-cp-btn-clear');
        reviewClearBtn.type = 'button';
        reviewClearBtn.title = '取消当前这张的审核标记（快捷键 U）';
        reviewClearBtn.addEventListener('click', () => clearCurrentMark());
        reviewRow.append(reviewPrevBtn, reviewBadBtn, bgBtn, reviewOkBtn, reviewSkipBtn, reviewClearBtn);

        reviewNoticeEl = el('div', '', 'wbw-cp-viewer-review-notice');
        reviewNoticeEl.setAttribute('aria-live', 'polite');
        reviewNoticeEl.hidden = true;

        bottomBar.append(navRow, reviewRow, reviewNoticeEl, actionRow);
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
            const targetTag = e.target?.tagName?.toLowerCase?.() || '';
            if (targetTag === 'input' || targetTag === 'textarea' || targetTag === 'select') return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
                return;
            }
            if (reviewMode) {
                if (e.key === ' ' || e.key === 'Enter' || e.key === 'g' || e.key === 'G' || e.key === '1') {
                    e.preventDefault();
                    e.stopPropagation();
                    markAndAdvance('ok');
                    return;
                }
                if (!e.ctrlKey && !e.metaKey && !e.altKey && ['b', 'B', '3'].includes(e.key)) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!e.repeat) markAndAdvance('bg');
                    return;
                }
                if (e.key === 'x' || e.key === 'X' || e.key === 'f' || e.key === 'F' || e.key === '2') {
                    e.preventDefault();
                    e.stopPropagation();
                    markAndAdvance('bad');
                    return;
                }
                if (e.key === 'u' || e.key === 'U') {
                    e.preventDefault();
                    e.stopPropagation();
                    clearCurrentMark();
                    return;
                }
                if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A' || e.key === 'Backspace') {
                    e.preventDefault();
                    e.stopPropagation();
                    move(-1);
                    return;
                }
                if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') {
                    e.preventDefault();
                    e.stopPropagation();
                    move(1);
                    return;
                }
            } else {
                if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    e.stopPropagation();
                    move(1);
                    return;
                }
                if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    e.stopPropagation();
                    move(-1);
                    return;
                }
            }
            if (e.key === '+' || e.key === '=') {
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

    function flashViewport(tone) {
        if (!viewport) return;
        viewport.classList.remove('is-flash-ok', 'is-flash-bad', 'is-flash-bg');
        if (flashTimer !== null) clearTimeout(flashTimer);
        if (!tone) return;
        // Force CSS animation restart for repeated rapid taps
        void viewport.offsetWidth;
        viewport.classList.add('is-flash-' + tone);
        flashTimer = setTimeout(() => {
            viewport?.classList.remove('is-flash-ok', 'is-flash-bad', 'is-flash-bg');
            flashTimer = null;
        }, 220);
    }

    function updateReviewChrome(entry, idx) {
        if (!dialog) return;
        dialog.dataset.review = reviewMode ? '1' : '0';
        if (actionRow) actionRow.hidden = reviewMode;
        if (reviewRow) reviewRow.hidden = !reviewMode;
        if (reviewPillEl) reviewPillEl.hidden = !reviewMode;
        if (reviewExportBtn) reviewExportBtn.hidden = !(reviewMode && onReviewExport);
        if (!reviewMode) {
            if (reviewNoticeEl) { reviewNoticeEl.hidden = true; reviewNoticeEl.textContent = ''; }
            return;
        }
        const sum = getReviewSummary?.(entries) || null;
        if (reviewPillEl) {
            reviewPillEl.textContent = sum
                ? `审核 · ✓ ${sum.okCount} · ✗ ${sum.badCount} · 缺背景 ${sum.bgCount} · 剩 ${sum.remaining}`
                : '审核模式';
        }
        const curMark = entry ? (getReviewMark?.(entry) || '') : '';
        if (reviewClearBtn) reviewClearBtn.disabled = !curMark;
        if (reviewPrevBtn) reviewPrevBtn.disabled = idx <= 0;
        if (reviewSkipBtn) reviewSkipBtn.disabled = idx >= entries.length - 1;
    }

    function prefetchAhead(idx) {
        if (typeof Image === 'undefined') return;
        for (const offset of [1, 2]) {
            const target = entries[idx + offset];
            if (!target) continue;
            const key = `${target.charId}/${target.skinId}`;
            if (prefetchCache.has(key)) continue;
            void resolveImageUrl(target.charId, target.skinId).then((url) => {
                if (!url || !dialog || dialog.hidden) return;
                const im = new Image();
                im.decoding = 'async';
                im.src = url;
                prefetchCache.set(key, im);
                if (prefetchCache.size > 8) {
                    const firstKey = prefetchCache.keys().next().value;
                    prefetchCache.delete(firstKey);
                }
            }).catch(() => {});
        }
    }

    function markAndAdvance(status) {
        const entry = entries[position];
        if (!entry || !onReviewMark) return;
        onReviewMark(entry, status, position);
        flashViewport(status);
        const label = `${entry.charName} · ${entry.skinLabel}`;
        if (position < entries.length - 1) {
            if (reviewNoticeEl) {
                reviewNoticeEl.hidden = false;
                reviewNoticeEl.textContent = status === 'bg'
                    ? `已标缺背景：#${position + 1} ${label}`
                    : status === 'bad'
                    ? `已标 ✗：#${position + 1} ${label}`
                    : `已标 ✓：#${position + 1} ${label}`;
            }
            move(1);
        } else {
            updateReviewChrome(entry, position);
            renderCaption(entry, position);
            if (reviewNoticeEl) {
                reviewNoticeEl.hidden = false;
                reviewNoticeEl.textContent = `已到达最后一张（#${position + 1} ${label}），可点上方「复制异常」导出日志！`;
            }
        }
    }

    function clearCurrentMark() {
        const entry = entries[position];
        if (!entry || !onReviewMark) return;
        onReviewMark(entry, null, position);
        updateReviewChrome(entry, position);
        renderCaption(entry, position);
        if (reviewNoticeEl) {
            reviewNoticeEl.hidden = false;
            reviewNoticeEl.textContent = `已清除 #${position + 1} ${entry.charName} · ${entry.skinLabel} 的标记`;
        }
    }

    function renderCaption(entry, idx) {
        const titlePrefix = entry.work ? `[${entry.work}] ` : '';
        const dim = entry.width && entry.height ? `${entry.width}×${entry.height}` : '';
        const sz = entry.bytes ? formatBytes(entry.bytes) : '';
        const meta = [dim, sz, entry.isDefault ? '默认皮' : ''].filter(Boolean).join(' · ');
        const mark = getReviewMark?.(entry) || '';
        const titleLine = el('div', undefined, 'wbw-cp-viewer-title-line');
        titleLine.append(el('strong', `${titlePrefix}${entry.charName} · ${entry.skinLabel}`));
        if (reviewMode || mark) {
            const badge = el('span', mark === 'ok' ? '✓ 正常' : (mark === 'bad' ? '✗ 异常' : mark === 'bg' ? '缺背景' : '未审'), 'wbw-cp-viewer-mark-badge');
            badge.dataset.status = mark || 'none';
            titleLine.append(badge);
        }
        captionEl.replaceChildren(titleLine, meta ? el('small', meta) : '');
        imgEl.alt = `${entry.charName} - ${entry.skinLabel}`;
        counterEl.textContent = `${idx + 1} / ${entries.length}`;
    }

    async function renderAt(idx) {
        const entry = entries[idx];
        if (!entry || !dialog) return;
        position = idx;
        const mySeq = ++loadSeq;
        gestures?.reset();
        prevBtn.disabled = idx <= 0;
        nextBtn.disabled = idx >= entries.length - 1;
        updateReviewChrome(entry, idx);
        renderCaption(entry, idx);
        try {
            const url = await resolveImageUrl(entry.charId, entry.skinId);
            if (mySeq !== loadSeq || position !== idx) return;
            if (url) {
                if (imgEl.getAttribute('src') !== url) imgEl.src = url;
            } else {
                imgEl.removeAttribute('src');
            }
        } catch {
            if (mySeq === loadSeq) {
                imgEl.removeAttribute('src');
                captionEl.append(el('small', '（图片读取失败）'));
            }
        }
        prefetchAhead(idx);
    }

    function move(step) {
        const nextIdx = position + step;
        if (nextIdx < 0 || nextIdx >= entries.length) return;
        void renderAt(nextIdx);
    }

    function open(nextEntries, startIndex = 0, { reviewMode: nextReviewMode = false } = {}) {
        if (!Array.isArray(nextEntries) || !nextEntries.length || typeof document === 'undefined') return;
        ensureDom();
        entries = nextEntries;
        reviewMode = Boolean(nextReviewMode);
        if (reviewNoticeEl) { reviewNoticeEl.hidden = true; reviewNoticeEl.textContent = ''; }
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
        const wasOpen = Boolean(dialog && !dialog.hidden);
        if (flashTimer !== null) {
            clearTimeout(flashTimer);
            flashTimer = null;
        }
        prefetchCache.clear();
        if (!dialog) return;
        if (typeof dialog.close === 'function' && dialog.open) {
            try { dialog.close(); } catch {}
        }
        dialog.removeAttribute('open');
        dialog.hidden = true;
        reviewMode = false;
        entries = [];
        position = -1;
        gestures?.reset();
        imgEl?.removeAttribute('src');
        if (!fromPopstate) releaseHistoryGuard();
        if (wasOpen) onClose?.();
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

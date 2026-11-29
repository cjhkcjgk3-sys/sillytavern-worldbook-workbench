/** Clamp popup dimensions within safe viewport bounds (guarded against transient mobile IME viewports). */
export function clampPopupSize(size, viewport) {
    if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height)) return null;
    const vw = Math.max(300, Number(viewport?.width) || 390);
    const vh = Math.max(360, Number(viewport?.height) || 640);
    const maxW = Math.max(260, vw - 16);
    const maxH = Math.max(260, vh - 16);
    const minW = Math.min(280, maxW);
    const minH = Math.min(260, maxH);
    return {
        width: Math.round(Math.min(maxW, Math.max(minW, size.width))),
        height: Math.round(Math.min(maxH, Math.max(minH, size.height))),
    };
}

/** Attach a single bottom-right resize handle to SillyTavern's native popup dialog. */
export function attachPopupResize(dlg, { initialSize = null, onSizeChange } = {}) {
    if (!dlg) return null;
    dlg.classList.add('wbw-dialog');
    const prevPos = dlg.style.position;
    if (globalThis.getComputedStyle?.(dlg).position === 'static') dlg.style.position = 'relative';
    for (const stale of dlg.querySelectorAll('.wbw-resize-handle')) stale.remove();

    let currentSize = null;
    const applySize = size => {
        const clamped = clampPopupSize(size, { width: window.innerWidth, height: window.innerHeight });
        if (!clamped) {
            dlg.style.width = '';
            dlg.style.height = '';
            currentSize = null;
            return null;
        }
        dlg.style.width = `${clamped.width}px`;
        dlg.style.height = `${clamped.height}px`;
        currentSize = clamped;
        return clamped;
    };
    const resetSize = () => {
        applySize(null);
        onSizeChange?.(null);
    };
    if (initialSize) applySize(initialSize);

    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'wbw-resize-handle';
    handle.setAttribute('aria-label', '拖动右下角调整窗口大小，双击恢复默认');
    handle.title = '拖动调整大小（双击恢复默认）';
    const svgNs = 'http://www.w3.org/2000/svg';
    const grip = document.createElementNS(svgNs, 'svg');
    grip.setAttribute('viewBox', '0 0 16 16');
    grip.setAttribute('width', '16');
    grip.setAttribute('height', '16');
    grip.setAttribute('aria-hidden', 'true');
    for (const d of ['M4 14 L14 4', 'M9 14 L14 9']) {
        const line = document.createElementNS(svgNs, 'path');
        line.setAttribute('d', d);
        line.setAttribute('stroke', 'currentColor');
        line.setAttribute('stroke-width', '1.8');
        line.setAttribute('stroke-linecap', 'round');
        grip.append(line);
    }
    handle.append(grip);
    dlg.append(handle);

    let drag = null;
    let lastTapAt = 0;

    const onPointerDown = event => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.pointerType !== 'mouse') {
            const now = Date.now();
            if (now - lastTapAt <= 320) {
                lastTapAt = 0;
                resetSize();
                return;
            }
        }
        const rect = dlg.getBoundingClientRect();
        drag = {
            id: event.pointerId,
            pointerType: event.pointerType,
            startX: event.clientX,
            startY: event.clientY,
            startW: rect.width,
            startH: rect.height,
            moved: false,
        };
        dlg.classList.add('wbw-resizing');
        try { handle.setPointerCapture?.(event.pointerId); } catch {}
    };

    const onPointerMove = event => {
        if (!drag || event.pointerId !== drag.id) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) drag.moved = true;
        if (!drag.moved) return;
        applySize({ width: drag.startW + dx * 2, height: drag.startH + dy * 2 });
    };

    const endDrag = event => {
        if (!drag || event.pointerId !== drag.id) return;
        const finished = drag;
        drag = null;
        dlg.classList.remove('wbw-resizing');
        try {
            if (handle.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
        } catch {}
        if (finished.moved && currentSize) {
            onSizeChange?.(currentSize);
        } else if (event.type === 'pointerup' && finished.pointerType !== 'mouse') {
            lastTapAt = Date.now();
        }
    };

    const onDblClick = event => {
        event.preventDefault();
        lastTapAt = 0;
        resetSize();
    };

    const onKeyDown = event => {
        const deltas = { ArrowRight: [24, 0], ArrowLeft: [-24, 0], ArrowDown: [0, 24], ArrowUp: [0, -24] };
        if (event.key === 'Home' || event.key === '0') {
            event.preventDefault();
            resetSize();
            return;
        }
        const step = deltas[event.key];
        if (!step) return;
        event.preventDefault();
        const rect = dlg.getBoundingClientRect();
        const applied = applySize({ width: rect.width + step[0], height: rect.height + step[1] });
        if (applied) onSizeChange?.(applied);
    };

    const onViewportResize = () => {
        if (!currentSize) return;
        const applied = applySize(currentSize);
        if (applied) onSizeChange?.(applied);
    };

    handle.addEventListener('pointerdown', onPointerDown);
    handle.addEventListener('pointermove', onPointerMove);
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
    handle.addEventListener('dblclick', onDblClick);
    handle.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportResize);

    return {
        reset: resetSize,
        destroy() {
            drag = null;
            handle.removeEventListener('pointerdown', onPointerDown);
            handle.removeEventListener('pointermove', onPointerMove);
            handle.removeEventListener('pointerup', endDrag);
            handle.removeEventListener('pointercancel', endDrag);
            handle.removeEventListener('dblclick', onDblClick);
            handle.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onViewportResize);
            handle.remove();
            dlg.classList.remove('wbw-resizing', 'wbw-dialog');
            dlg.style.width = '';
            dlg.style.height = '';
            dlg.style.position = prevPos;
        },
    };
}

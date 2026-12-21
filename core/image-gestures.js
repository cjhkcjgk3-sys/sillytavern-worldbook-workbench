const DEFAULT_MAX_ZOOM = 5;
const DEFAULT_SWIPE_DISTANCE = 48;

const point = (event) => ({ x: event.clientX, y: event.clientY });
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/**
 * Shared touch/mouse zoom + pan + swipe gesture handler for fullscreen image viewers.
 * Supports pinch zoom (2 pointers), mouse wheel zoom, drag pan when zoomed,
 * horizontal touch swipe navigation when at 1x, and programmatic zoom/reset controls.
 */
export function bindRoleImageGestures(
    viewport,
    image,
    navigate,
    { maxZoom = DEFAULT_MAX_ZOOM, swipeDistance = DEFAULT_SWIPE_DISTANCE, onZoomChange = null } = {},
) {
    const listeners = new AbortController();
    const { signal } = listeners;
    const pointers = new Map();
    let swipeStart = null;
    let scale = 1;
    let offsetX = 0;
    let offsetY = 0;

    function notify() {
        try { onZoomChange?.(scale); } catch {}
    }

    function transform(nextScale, x, y) {
        scale = Math.max(1, Math.min(maxZoom, nextScale));
        const width = viewport.clientWidth || 0;
        const height = viewport.clientHeight || 0;
        const fit = image.naturalWidth && image.naturalHeight
            ? Math.min(width / image.naturalWidth, height / image.naturalHeight)
            : 0;
        const boundsX = Math.max(0, (image.naturalWidth * fit * scale - width) / 2);
        const boundsY = Math.max(0, (image.naturalHeight * fit * scale - height) / 2);
        offsetX = Math.max(-boundsX, Math.min(boundsX, x));
        offsetY = Math.max(-boundsY, Math.min(boundsY, y));
        image.style.transform = scale === 1 ? '' : `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
        viewport.classList.toggle('is-zoomed', scale > 1);
        notify();
    }

    function zoom(nextScale, from, to = from) {
        const rect = viewport.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const clamped = Math.max(1, Math.min(maxZoom, nextScale));
        const ratio = clamped / scale;
        transform(
            clamped,
            to.x - centerX - (from.x - centerX - offsetX) * ratio,
            to.y - centerY - (from.y - centerY - offsetY) * ratio,
        );
    }

    function setScale(nextScale) {
        const rect = viewport.getBoundingClientRect();
        const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        if (nextScale <= 1) {
            transform(1, 0, 0);
            return;
        }
        zoom(nextScale, center, center);
    }

    function reset() {
        for (const id of pointers.keys()) {
            if (viewport.hasPointerCapture?.(id)) viewport.releasePointerCapture(id);
        }
        pointers.clear();
        swipeStart = null;
        transform(1, 0, 0);
    }

    viewport.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || pointers.size >= 2) return;
        const position = point(event);
        swipeStart = pointers.size === 0 && scale === 1 && event.pointerType === 'touch' ? position : null;
        pointers.set(event.pointerId, position);
        // Touch pointers are implicitly captured by the browser.
        if (event.pointerType !== 'touch') viewport.setPointerCapture?.(event.pointerId);
    }, { signal });

    viewport.addEventListener('pointermove', (event) => {
        const previous = pointers.get(event.pointerId);
        if (!previous) return;
        const position = point(event);
        pointers.set(event.pointerId, position);
        if (pointers.size === 2) {
            const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)[1];
            const before = distance(previous, other);
            if (before > 0) {
                zoom(scale * distance(position, other) / before, midpoint(previous, other), midpoint(position, other));
            }
        } else if (scale > 1) {
            transform(scale, offsetX + position.x - previous.x, offsetY + position.y - previous.y);
        }
    }, { signal });

    function finish(event) {
        if (!pointers.delete(event.pointerId)) return;
        const start = swipeStart;
        swipeStart = null;
        if (!start || event.type !== 'pointerup') return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (Math.abs(dx) >= swipeDistance && Math.abs(dx) > Math.abs(dy) * 1.4) {
            navigate?.(dx < 0 ? 1 : -1);
        }
    }

    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        viewport.addEventListener(type, finish, { signal });
    }

    viewport.addEventListener('wheel', (event) => {
        if (event.deltaY === 0) return;
        event.preventDefault();
        zoom(scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2), point(event));
    }, { signal, passive: false });

    viewport.addEventListener('dblclick', (event) => {
        if (scale > 1.05) transform(1, 0, 0);
        else zoom(2, point(event));
    }, { signal });

    if (typeof window !== 'undefined') {
        window.addEventListener('resize', () => {
            if (scale > 1) transform(scale, offsetX, offsetY);
        }, { signal });
    }

    return {
        getScale: () => scale,
        setScale,
        zoomIn: () => setScale(scale * 1.35),
        zoomOut: () => setScale(scale / 1.35),
        reset,
        dispose() {
            reset();
            listeners.abort();
        },
    };
}

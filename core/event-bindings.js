// SillyTavern makeLast moves a listener once. A module enabled later can
// append another listener, so restore our tail order on each registration.
// Optional `tailOrder` (default 0, higher runs later) keeps dependent tail hooks
// deterministic regardless of which order modules were enabled (e.g. switch before shard-fast).
export function createEventBindings(source) {
    const tails = new Map();
    function reorderTails(event) {
        const list = [...(tails.get(event) ?? [])].sort((a, b) => a.order - b.order || a.seq - b.seq);
        for (const item of list) {
            if (typeof source.makeLast === 'function') {
                source.makeLast(event, item.handler);
            } else {
                source.removeListener(event, item.handler);
                source.on(event, item.handler);
            }
        }
    }
    let nextSeq = 0;
    return {
        onEvent(event, handler, options) {
            source.on(event, handler);
            if (options?.last) {
                if (!tails.has(event)) tails.set(event, []);
                const list = tails.get(event);
                const existing = list.find(x => x.handler === handler);
                if (existing) {
                    existing.order = Number(options.tailOrder) || 0;
                } else {
                    list.push({ handler, order: Number(options.tailOrder) || 0, seq: ++nextSeq });
                }
                reorderTails(event);
                return;
            }
            if (tails.has(event)) reorderTails(event);
        },
        offEvent(event, handler) {
            const list = tails.get(event);
            if (list) {
                const idx = list.findIndex(x => x.handler === handler);
                if (idx >= 0) list.splice(idx, 1);
                if (!list.length) tails.delete(event);
            }
            source.removeListener(event, handler);
        },
    };
}

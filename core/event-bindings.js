// SillyTavern makeLast moves a listener once. A module enabled later can
// append another listener, so restore our tail order on each registration.
export function createEventBindings(source) {
    const tails = new Map();
    return {
        onEvent(event, handler, options) {
            source.on(event, handler);
            if (options?.last) {
                if (!tails.has(event)) tails.set(event, new Set());
                tails.get(event).add(handler);
                return;
            }
            for (const tail of tails.get(event) ?? []) {
                if (typeof source.makeLast === 'function') source.makeLast(event, tail);
                else {
                    source.removeListener(event, tail);
                    source.on(event, tail);
                }
            }
        },
        offEvent(event, handler) {
            const listeners = tails.get(event);
            if (listeners?.delete(handler) && !listeners.size) tails.delete(event);
            source.removeListener(event, handler);
        },
    };
}

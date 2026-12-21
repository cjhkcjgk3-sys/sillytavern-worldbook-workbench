/**
 * Lightweight cross-module bridge between `character_portraits` (passive portrait store)
 * and `role_card_batch` (active batch card generator).
 * Avoids cross-module imports and avoids duplicating portrait files on disk.
 */
export function createPortraitsBridge() {
    let provider = null;
    let enqueuer = null;
    const changeListeners = new Set();
    const pendingRoles = [];

    function emitChange() {
        for (const fn of [...changeListeners]) {
            try { fn(); } catch {}
        }
    }

    function registerProvider(nextProvider, signal) {
        provider = nextProvider || null;
        emitChange();
        const unregister = () => {
            if (provider === nextProvider) {
                provider = null;
                emitChange();
            }
        };
        signal?.addEventListener?.('abort', unregister, { once: true });
        return unregister;
    }

    function registerBatchEnqueuer(nextEnqueuer, signal) {
        enqueuer = typeof nextEnqueuer === 'function' ? nextEnqueuer : null;
        if (enqueuer && pendingRoles.length) {
            const items = pendingRoles.splice(0, pendingRoles.length);
            for (const item of items) {
                try { enqueuer(item); } catch {}
            }
        }
        const unregister = () => {
            if (enqueuer === nextEnqueuer) enqueuer = null;
        };
        signal?.addEventListener?.('abort', unregister, { once: true });
        return unregister;
    }

    function enqueueBatchRole(payload) {
        const name = String(payload?.name ?? '').trim();
        if (!name) return { status: 'invalid' };
        const entry = {
            name,
            charId: payload?.charId || '',
            skinId: payload?.skinId || '',
            skinLabel: payload?.skinLabel || '',
            work: payload?.work || '',
        };
        if (enqueuer) {
            return enqueuer(entry) || { status: 'enqueued', name };
        }
        const exists = pendingRoles.findIndex(item => item.name === name);
        if (exists >= 0) pendingRoles[exists] = entry;
        else pendingRoles.push(entry);
        return { status: 'queued_pending_module', name };
    }

    function drainPendingRoles() {
        return pendingRoles.splice(0, pendingRoles.length);
    }

    function notifyChange() {
        emitChange();
    }

    return {
        registerProvider,
        registerBatchEnqueuer,
        notifyChange,
        onChange(listener) {
            if (typeof listener !== 'function') return () => {};
            changeListeners.add(listener);
            return () => changeListeners.delete(listener);
        },
        isAvailable: () => Boolean(provider),
        hasBatchTarget: () => Boolean(enqueuer),
        getSummary: () => provider?.getSummary?.() ?? { charCount: 0, skinCount: 0, backend: '' },
        getManifest: () => provider?.getManifest?.() ?? null,
        matchByName: (rawName, opts) => provider?.matchByName?.(rawName, opts) ?? { status: 'none', item: null, reason: '角色立绘图库未启用' },
        resolveRequestImage: (rawName, opts) => provider?.resolveRequestImage?.(rawName, opts) ?? Promise.resolve(null),
        enqueueBatchRole,
        drainPendingRoles,
        destroy() {
            provider = null;
            enqueuer = null;
            pendingRoles.length = 0;
            changeListeners.clear();
        },
    };
}

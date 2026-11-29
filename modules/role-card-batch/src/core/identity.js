// @ts-check
/** Independent identifiers for this plugin. Legacy names exist only for one-way migration and reads. */

export const SETTINGS_KEY = 'st-role-card-batch';
export const LEGACY_SETTINGS_KEY = 'novel-auto-generator';

export const ROLE_RESULT_INTERCEPTOR = 'RoleBatch_isolateRoleResult';
export const LEGACY_ROLE_RESULT_INTERCEPTOR = 'NovelGen_isolateRoleResult';

export const ROLE_BATCH_REQUEST = Symbol.for('st-role-card-batch.role-batch-request');
export const LEGACY_ROLE_BATCH_REQUEST = Symbol.for('novel-auto-generator.role-batch-request');

export const RECOVERY_KEY = 'st-role-card-batch:role-batch:v1';
export const LEGACY_RECOVERY_KEY = 'novel-auto-generator:role-batch:v1';

export const ROLE_IMAGE_FOLDER = 'st-role-card-batch-role-images';
export const LEGACY_ROLE_IMAGE_FOLDER = 'novel-auto-generator-role-images';

export const ROLE_RECEIPT_FIELD = 'rcb_role_batch';
export const LEGACY_ROLE_RECEIPT_FIELD = 'nag_role_batch';

/** @param {unknown} record */
export function settingsRecordHasContent(record) {
    return !!record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).length > 0;
}

/** Clone JSON-compatible settings so later writes cannot mutate the legacy object. */
/** @param {any} record */
export function cloneSettingsRecord(record) {
    if (record == null) return {};
    try {
        return structuredClone(record);
    } catch {
        return JSON.parse(JSON.stringify(record));
    }
}

/**
 * Use the new settings key when it already has content. Otherwise shallow-copy (via structured
 * clone of the record) from the legacy key. Never mutates or deletes the legacy record.
 * @param {Record<string, any>} store
 */
export function resolveExtensionSettings(store) {
    const current = store?.[SETTINGS_KEY];
    if (settingsRecordHasContent(current)) return { settings: current, migrated: false, source: 'current' };
    const legacy = store?.[LEGACY_SETTINGS_KEY];
    if (settingsRecordHasContent(legacy))
        return { settings: cloneSettingsRecord(legacy), migrated: true, source: 'legacy' };
    return { settings: current && typeof current === 'object' ? current : {}, migrated: false, source: 'empty' };
}

/** @param {string} folder */
export function imageFolderPrefix(folder) {
    return `user/images/${folder}/`;
}

/** @param {unknown} path */
export function normalizeImagePath(path) {
    return String(path || '').replace(/^\/+/, '');
}

/** @param {unknown} path @param {string} folder */
export function pathIsInImageFolder(path, folder) {
    return normalizeImagePath(path).startsWith(imageFolderPrefix(folder));
}

/** @param {unknown} path @param {string} fromFolder @param {string} toFolder */
export function rewriteImagePath(path, fromFolder, toFolder) {
    const normalized = normalizeImagePath(path);
    const from = imageFolderPrefix(fromFolder);
    if (!normalized.startsWith(from)) return path;
    const suffix = normalized.slice(from.length);
    const rewritten = `${imageFolderPrefix(toFolder)}${suffix}`;
    return String(path || '').startsWith('/') ? `/${rewritten}` : rewritten;
}

/** @param {unknown} path */
export function fileNameFromImagePath(path) {
    const normalized = normalizeImagePath(path);
    const parts = normalized.split('/');
    return parts.at(-1) || '';
}

/**
 * Decide how to move a library index from the legacy folder to the new one.
 * Copy failures are handled by the caller: keep the original index and read the old folder.
 * @param {{ library?: { items?: any[] } | null, oldFiles?: string[], newFiles?: string[] }} input
 */
export function planRoleImageMigration({ library, oldFiles = [], newFiles = [] } = {}) {
    const items = Array.isArray(library?.items) ? library.items : [];
    /** @type {string[]} */
    const referenced = [];
    for (const item of items) {
        for (const field of ['path', 'thumbPath']) {
            if (pathIsInImageFolder(item?.[field], LEGACY_ROLE_IMAGE_FOLDER)) {
                const name = fileNameFromImagePath(item[field]);
                if (name && !referenced.includes(name)) referenced.push(name);
            }
        }
    }
    const hasLegacyPaths = referenced.length > 0;
    if (!hasLegacyPaths) return { action: 'none', filesToCopy: [], rewriteIndex: false };
    const newSet = new Set(newFiles);
    const oldSet = new Set(oldFiles);
    const filesToCopy = referenced.filter((name) => oldSet.has(name) && !newSet.has(name));
    const missing = referenced.filter((name) => !newSet.has(name) && !oldSet.has(name));
    return { action: 'copy-and-rewrite', filesToCopy, rewriteIndex: true, missing };
}

/** @param {any} library @param {string} fromFolder @param {string} toFolder */
export function rewriteRoleImageLibrary(library, fromFolder, toFolder) {
    if (!library || typeof library !== 'object') return library;
    const next = cloneSettingsRecord(library);
    if (Array.isArray(next.items)) {
        next.items = next.items.map(
            /** @param {any} item */ (item) => {
                if (!item || typeof item !== 'object') return item;
                const updated = { ...item };
                if (updated.path) updated.path = rewriteImagePath(updated.path, fromFolder, toFolder);
                if (updated.thumbPath) updated.thumbPath = rewriteImagePath(updated.thumbPath, fromFolder, toFolder);
                return updated;
            },
        );
    }
    return next;
}

/** Prefer the new receipt field; fall back to the pre-migration field. */
/** @param {any} extra */
export function getRoleReceipt(extra) {
    if (!extra || typeof extra !== 'object') return undefined;
    if (Object.hasOwn(extra, ROLE_RECEIPT_FIELD) && extra[ROLE_RECEIPT_FIELD] != null) return extra[ROLE_RECEIPT_FIELD];
    return extra[LEGACY_ROLE_RECEIPT_FIELD];
}

/**
 * Receipt on one swipe page. Does not fall back to message.extra, so a page without
 * its own receipt is not treated as identified by a sibling page's extra.
 * @param {any} message @param {number} [index]
 */
export function getRoleReceiptAt(message, index) {
    if (index == null || !Number.isInteger(index)) return getRoleReceipt(message?.extra);
    return getRoleReceipt(message?.swipe_info?.[index]?.extra);
}

/** Write only the new field. Drop a stale legacy field on the same object so the two cannot diverge. */
/** @param {any} extra @param {any} receipt */
export function writeRoleReceipt(extra, receipt) {
    if (!extra || typeof extra !== 'object') return extra;
    extra[ROLE_RECEIPT_FIELD] = receipt;
    if (Object.hasOwn(extra, LEGACY_ROLE_RECEIPT_FIELD)) delete extra[LEGACY_ROLE_RECEIPT_FIELD];
    return extra;
}

/** @param {any} owner @param {any} receipt */
export function writeRoleReceiptOn(owner, receipt) {
    if (!owner || typeof owner !== 'object') return owner;
    if (!owner.extra || typeof owner.extra !== 'object') owner.extra = {};
    writeRoleReceipt(owner.extra, receipt);
    return owner;
}

/** @param {any} receipt @param {unknown} taskId */
export function receiptMatchesTask(receipt, taskId) {
    return !!receipt && receipt.taskId === taskId;
}

/**
 * Copy legacy localStorage keys to the new prefix when the destination is empty. Never changes old keys.
 * @param {{ length: number, key: (index: number) => string | null, getItem: (key: string) => string | null, setItem: (key: string, value: string) => void }} storage
 */
export function migrateRecoveryStorage(storage, newKey = RECOVERY_KEY, oldKey = LEGACY_RECOVERY_KEY) {
    if (!storage) return { copied: [] };
    const keys = [];
    const length = Number(storage.length);
    if (Number.isFinite(length) && typeof storage.key === 'function') {
        for (let index = 0; index < length; index++) {
            const name = storage.key(index);
            if (typeof name === 'string') keys.push(name);
        }
    }
    const copied = [];
    const targets = [oldKey, ...keys.filter((name) => name.startsWith(`${oldKey}:chat:`) && name !== oldKey)];
    for (const from of [...new Set(targets)]) {
        const suffix = from.slice(oldKey.length);
        const to = `${newKey}${suffix}`;
        if (storage.getItem(to) != null) continue;
        const value = storage.getItem(from);
        if (value == null) continue;
        storage.setItem(to, value);
        copied.push({ from, to });
    }
    return { copied };
}

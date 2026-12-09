import { parseRoleNames, resolveRoleStatus } from './roleBatchState.js';
import { createRoleNameMatcher, parseWithWorkKeys, workKeysOf } from './roleName.js';
import { createRoleImageIndex, matchRoleImage } from './roleImageLibrary.js';

// Hydration adds defaults to new queue items after reload. Compare durable meaning,
// not those transient defaults, when deciding whether a backup can be restored.
export function libraryUpdateFingerprint({ identity, roster, batch, batches = {}, archive, parked, library }) {
    const item = value => ({ id: value.id || '', name: value.name || '', swipe: value.swipe ?? null,
        processed: !!value.processed, failed: !!value.failed, parked: !!value.parked,
        manualStatus: value.manualStatus || null, error: value.error || null });
    const stableBatch = value => value ? { id: value.id, identity: value.identity, revision: value.revision || 0,
        names: value.names, index: value.index, inputNames: value.inputNames, inputLimit: value.inputLimit,
        resultFloor: value.resultFloor ?? null, pending: !!value.pending, preview: value.preview || null,
        dispatch: value.dispatch || null, items: (value.items || []).map(item), history: (value.history || []).map(item) } : null;
    const allBatches = Object.fromEntries(Object.entries(batches).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, stableBatch(value)]));
    return JSON.stringify({ identity, roster, batch: stableBatch(batch), batches: allBatches, archive, parked, library });
}

// A new package is a complete desired roster. Exact completed items remain in the batch
// even when removed from the package, so their receipts and result pages stay identifiable.
export function planLibraryUpdate({ roster, batch, archive, oldLibrary, newLibrary, desiredRoster }) {
    const incoming = newLibrary?.checklist?.roles;
    if (!Array.isArray(incoming) || !incoming.length) throw new Error('新图片包没有可用的角色清单');
    if (!oldLibrary?.items?.length) throw new Error('请先确认当前作品图片库');
    const workNames = Array.isArray(oldLibrary.workNames) ? oldLibrary.workNames : [];
    const newWorkNames = Array.isArray(newLibrary.workNames) ? newLibrary.workNames : [];
    if (JSON.stringify(workNames) !== JSON.stringify(newWorkNames) ||
        JSON.stringify(oldLibrary.workGroups || []) !== JSON.stringify(newLibrary.workGroups || [])) {
        throw new Error('作品名称或别名发生变化，无法安全核对已完成角色，请先保持作品名称和别名一致');
    }
    const current = parseRoleNames(roster);
    const desired = parseRoleNames(desiredRoster == null ? incoming.join('\n') : desiredRoster);
    if (!desired.length) throw new Error('更新名单为空，请填写至少一个角色');
    const desiredSet = new Set(desired);
    const currentSet = new Set(current);
    const archived = createRoleNameMatcher(Array.isArray(archive) ? archive : [], workNames);
    const byName = new Map((batch?.items || []).map(item => [item.name, item]));
    const completed = current.filter(name => resolveRoleStatus(byName.get(name), archived.has(name)).complete);
    const completedSet = new Set(completed);
    const protectedNames = completed.filter(name => !desiredSet.has(name));
    const next = [...desired, ...protectedNames];
    const completedMatcher = createRoleNameMatcher(completed, workNames);
    const exactArchive = new Set(Array.isArray(archive) ? archive : []);
    const suspicious = desired.filter(name => !currentSet.has(name) &&
        (completedMatcher.has(name) || (archived.has(name) && !exactArchive.has(name))));
    const groups = new Map();
    const duplicateNames = [];
    const workKeys = workKeysOf(workNames);
    for (const name of desired) {
        const parsed = parseWithWorkKeys(name, workKeys);
        if (!parsed.key) continue;
        const matches = groups.get(parsed.key) || [];
        for (const other of matches) {
            if (!parsed.work || !other.work || parsed.work === other.work) duplicateNames.push([other.name, name]);
        }
        matches.push({ name, work: parsed.work });
        groups.set(parsed.key, matches);
    }
    const index = createRoleImageIndex(newLibrary);
    const images = desired.map(name => ({ name, ...matchRoleImage(name, newLibrary, index) }));
    return {
        next,
        desired,
        added: desired.filter(name => !currentSet.has(name)),
        removed: current.filter(name => !desiredSet.has(name) && !completedSet.has(name)),
        protectedNames,
        suspicious,
        duplicateNames,
        ambiguousImages: images.filter(image => image.status === 'ambiguous'),
        missingImages: images.filter(image => image.status === 'none').map(image => image.name),
        images,
    };
}

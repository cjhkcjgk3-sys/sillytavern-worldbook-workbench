import { getRoleReceiptAt } from '../core/identity.js';
import { newIdentity } from '../core/chunkIdentity.js';
import { createRoleNameMatcher, parseWithWorkKeys, workKeysOf } from './roleName.js';
import { extractRoleCardNames } from './tagFilters.js';

/** One precedence rule for task state, archive display and queue skipping. */
export function resolveRoleStatus(item, archiveMatch = false) {
    if (item?.manualStatus === 'complete')
        return { status: 'complete', complete: true, failed: false, manual: true, archived: false, source: 'manual' };
    if (item?.manualStatus === 'failed')
        return { status: 'failed', complete: false, failed: true, manual: true, archived: false, source: 'manual' };
    if (item?.processing)
        return {
            status: 'processing',
            complete: false,
            failed: false,
            manual: false,
            archived: false,
            source: 'batch',
        };
    if (item?.processed)
        return {
            status: item.failed ? 'failed' : 'complete',
            complete: !item.failed,
            failed: !!item.failed,
            manual: false,
            archived: !!archiveMatch && !item.failed,
            source: 'batch',
        };
    if (item?.failed)
        return { status: 'failed', complete: false, failed: true, manual: false, archived: false, source: 'batch' };
    if (archiveMatch)
        return { status: 'complete', complete: true, failed: false, manual: false, archived: true, source: 'archive' };
    return { status: 'queued', complete: false, failed: false, manual: false, archived: false, source: 'queue' };
}

export const roleComplete = (item) => resolveRoleStatus(item).complete;
export const parseRoleNames = (text) => [
    ...new Set(
        String(text || '')
            .split(/\r?\n/)
            .map((name) => name.trim())
            .filter(Boolean),
    ),
];

/** Report repeated full names without changing spelling or combining different works/forms. */
export function duplicateRoleNames(text) {
    const seen = new Set(),
        duplicates = new Set();
    for (const line of String(text || '').split(/\r?\n/)) {
        const name = line.trim();
        if (!name) continue;
        if (seen.has(name)) duplicates.add(name);
        else seen.add(name);
    }
    return [...duplicates];
}

const PAGE_FINGERPRINT_OFFSET = 0x811c9dc5;

/** Small non-cryptographic digest: the signature only needs to notice changed page contents. */
function pageFingerprint(text) {
    let hash = PAGE_FINGERPRINT_OFFSET;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16);
}

/**
 * Pages whose role identity is not backed by the current batch's existing records.
 * A receipt naming a current item is sufficient: failed retries leave extra attempt pages that
 * no item points at, yet those pages already carry the retried role's identity.
 */
export function unidentifiedRolePages(batch, message) {
    if (!message) return [];
    const swipes = Array.isArray(message.swipes) && message.swipes.length ? message.swipes : [message.mes];
    const candidates = [...(batch?.items || []), ...(batch?.history || [])];
    const identities = new Set(candidates.map((item) => item.id));
    const legacyPages = new Set(candidates.filter((item) => item.legacy).map((item) => item.swipe));
    const pages = [];
    swipes.forEach((text, index) => {
        if (typeof text !== 'string' || !text.trim() || text.trim() === '...') return;
        const receipt = getRoleReceiptAt(message, index);
        if (receipt?.previewId) return;
        const known = receipt
            ? receipt.taskId === batch?.id && !!receipt.itemId && identities.has(receipt.itemId)
            : legacyPages.has(index);
        if (!known) pages.push({ index, text });
    });
    return pages;
}

export const countUnidentifiedRolePages = (batch, message) => unidentifiedRolePages(batch, message).length;

/**
 * Fingerprint of the unresolved pages' contents. Indices are excluded so deleting unrelated pages
 * does not re-open the confirmation for pages the user already reviewed.
 */
export function unidentifiedRolePageSignature(batch, message) {
    return unidentifiedRolePages(batch, message)
        .map((page) => `${pageFingerprint(page.text)}:${page.text.length}`)
        .sort()
        .join(',');
}
export const nextRoleIndex = (batch) => {
    const index = batch.items.findIndex((item) => !item.parked && !roleComplete(item));
    return index < 0 ? batch.names.length : index;
};

/** Normalize the finished-role archive: trimmed, de-duplicated, original order kept. */
export function normalizeRoleArchive(archive) {
    const names = [];
    const seen = new Set();
    for (const entry of Array.isArray(archive) ? archive : []) {
        const name = String((typeof entry === 'string' ? entry : entry?.name) || '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    return names;
}

export function mergeRoleArchive(archive, names, workNames = []) {
    const merged = normalizeRoleArchive(archive);
    const known = new Set(merged);
    // 收录时也要按「同一个角色」去重：名录里有「南达科他」，再完成一次
    // 「碧蓝航线·南达科他」不该多出一条。以前这里只比字符串。
    const matcher = createRoleNameMatcher(merged, workNames);
    for (const value of names || []) {
        const name = String(value || '').trim();
        if (!name || known.has(name)) continue;
        if (merged.length && matcher.has(name)) continue;
        known.add(name);
        merged.push(name);
    }
    return merged;
}

/**
 * 把名录里已经重复的不同写法合并成一个（例如「碧蓝航线·南达科他」与「南达科他」）。
 *
 * 只在「同一个解析键下、恰好有一个带作品名的写法 + 一个不带作品名的写法」时合并，
 * 保留带作品名的那条（信息更全）。同一角色名对应多个作品时不动，避免把
 * 「最终幻想7蒂法」和「最终幻想8蒂法」误并。
 */
export function dedupeRoleArchive(archive, workNames = []) {
    const names = normalizeRoleArchive(archive);
    const workKeys = workKeysOf(workNames);
    const groups = new Map();
    names.forEach((name, index) => {
        const parsed = parseWithWorkKeys(name, workKeys);
        if (!parsed.key) return;
        if (!groups.has(parsed.key)) groups.set(parsed.key, []);
        groups.get(parsed.key).push({ index, work: parsed.work });
    });
    const drop = new Set();
    for (const entries of groups.values()) {
        if (entries.length < 2) continue;
        // 同一作品（含都没写作品名）下的重复写法：只留第一条，
        // 例如 `长门·META` 与 `长门 META` 只差标点
        const seenWorks = new Set();
        const kept = [];
        for (const entry of entries) {
            if (seenWorks.has(entry.work)) {
                drop.add(entry.index);
                continue;
            }
            seenWorks.add(entry.work);
            kept.push(entry);
        }
        // 再处理「一个带作品名 + 一个不带」：保留带作品名的那条（信息更全）
        const bare = kept.filter((entry) => !entry.work);
        const works = new Set(kept.filter((entry) => entry.work).map((entry) => entry.work));
        if (bare.length === 1 && works.size === 1) drop.add(bare[0].index);
    }
    return drop.size ? names.filter((_, index) => !drop.has(index)) : names;
}

export function removeRoleArchiveName(archive, name) {
    const target = String(name || '').trim();
    return normalizeRoleArchive(archive).filter((entry) => entry !== target);
}

/** Remove the archive spelling for a role without deleting another work's same-name character. */
export function removeRoleArchiveMatches(archive, name, workNames = []) {
    const names = normalizeRoleArchive(archive);
    const target = String(name || '').trim();
    if (!target) return names;
    if (names.includes(target)) return names.filter((entry) => entry !== target);
    const matcher = createRoleNameMatcher([target], workNames);
    const matches = names.filter((entry) => matcher.has(entry));
    if (!matches.length) return names;

    const workKeys = workKeysOf(workNames);
    const targetRole = parseWithWorkKeys(target, workKeys);
    const parsedMatches = matches.map((entry) => [entry, parseWithWorkKeys(entry, workKeys)]);
    const parsedByName = new Map(parsedMatches);
    if (targetRole.work) {
        const hasOtherWork = parsedMatches.some(([, role]) => role.work && role.work !== targetRole.work);
        return names.filter((entry) => {
            const role = parsedByName.get(entry);
            if (!role) return true;
            return (role.work && role.work !== targetRole.work) || (!role.work && hasOtherWork);
        });
    }
    const works = new Set(parsedMatches.map(([, role]) => role.work).filter(Boolean));
    if (works.size > 1) return names;
    return names.filter((entry) => !matches.includes(entry));
}

/** Apply a user archive edit to the matching roles in the current and retained task records. */
export function applyRoleArchiveChanges(batch, previousArchive, nextArchive, workNames = []) {
    if (!batch) return { added: [], removed: [] };
    const previousNames = normalizeRoleArchive(previousArchive);
    const nextNames = normalizeRoleArchive(nextArchive);
    const previousSet = new Set(previousNames);
    const nextSet = new Set(nextNames);
    const addedNames = nextNames.filter((name) => !previousSet.has(name));
    const removedNames = previousNames.filter((name) => !nextSet.has(name));
    const candidates = [...(batch.items || []), ...(batch.history || [])];
    if (addedNames.length + removedNames.length === 1) {
        const isAdded = addedNames.length === 1;
        const changedName = isAdded ? addedNames[0] : removedNames[0];
        const exactItems = candidates.filter((item) => String(item.name || '').trim() === changedName);
        // Generated roles normally use the same full name in both stores. Resolve that common
        // case directly; the matcher path below remains for qualified/bare-name aliases.
        if (exactItems.length) {
            const previousIndex = batch.index;
            const changedItems = [];
            for (const item of exactItems) {
                const status = resolveRoleStatus(item);
                if (isAdded && status.source !== 'queue') continue;
                changedItems.push([item, { ...item }]);
                Object.assign(
                    item,
                    isAdded
                        ? {
                              archived: true,
                              processed: true,
                              failed: false,
                              parked: false,
                              processing: false,
                              manualStatus: null,
                              error: null,
                          }
                        : {
                              archived: false,
                              processed: false,
                              failed: false,
                              processing: false,
                              manualStatus: null,
                              error: null,
                              swipe: null,
                          },
                );
            }
            batch.index = nextRoleIndex(batch);
            return {
                added: isAdded ? exactItems.map((item) => item.name) : [],
                removed: isAdded ? [] : exactItems.map((item) => item.name),
                rollback() {
                    for (const [item, previous] of changedItems) {
                        for (const key of Object.keys(item)) if (!Object.hasOwn(previous, key)) delete item[key];
                        Object.assign(item, previous);
                    }
                    batch.index = previousIndex;
                },
            };
        }
    }
    const addedMatcher = addedNames.length ? createRoleNameMatcher(addedNames, workNames) : null;
    const removedMatcher = removedNames.length ? createRoleNameMatcher(removedNames, workNames) : null;
    const added = [];
    const removed = [];
    const previousIndex = batch.index;
    const changedItems = [];
    for (const item of candidates) {
        const name = String(item.name || '').trim();
        const addedMatch = addedMatcher?.has(name) ?? false;
        const removedMatch = removedMatcher?.has(name) ?? false;
        if (!item.archived && !addedMatch && !removedMatch) continue;
        if (addedMatch) {
            if (resolveRoleStatus(item).source !== 'queue') continue;
            changedItems.push([item, { ...item }]);
            Object.assign(item, {
                archived: true,
                processed: true,
                failed: false,
                parked: false,
                processing: false,
                manualStatus: null,
                error: null,
            });
            added.push(name);
        } else if (removedMatch) {
            changedItems.push([item, { ...item }]);
            Object.assign(item, {
                archived: false,
                processed: false,
                failed: false,
                processing: false,
                manualStatus: null,
                error: null,
                swipe: null,
            });
            removed.push(name);
        }
    }
    batch.index = nextRoleIndex(batch);
    return {
        added,
        removed,
        rollback() {
            for (const [item, previous] of changedItems) {
                for (const key of Object.keys(item)) if (!Object.hasOwn(previous, key)) delete item[key];
                Object.assign(item, previous);
            }
            batch.index = previousIndex;
        },
    };
}

/**
 * Mark list entries the persisted archive already holds as finished without generating them again.
 * Releasing a name from the archive lets the next run regenerate that role.
 */
export function applyArchiveSkips(batch, archive, workNames = []) {
    // 名录里可能记着全名（碧蓝航线·约克城II），名单却只写角色名（约克城II），
    // 所以走和图片匹配同一套规则，而不是精确比较。
    const archived = createRoleNameMatcher(normalizeRoleArchive(archive), workNames);
    const skipped = [];
    for (const item of batch?.items || []) {
        const name = String(item.name || '').trim();
        const archiveMatch = archived.has(name);
        const status = resolveRoleStatus(item, archiveMatch);
        // Older checkpoints may retain an archive bit after its name was removed. Clear the
        // stale bit without replacing a real failure or manual correction. An archive-only item
        // has no generated swipe, so it returns to the queue once the archive match is gone.
        if (item.archived && !archiveMatch) {
            item.archived = false;
            if (!status.manual && !status.failed && item.swipe == null) {
                Object.assign(item, { processed: false, failed: false, processing: false, error: null });
            }
            continue;
        }
        if (status.source === 'archive') {
            Object.assign(item, {
                archived: true,
                processed: true,
                failed: false,
                processing: false,
                manualStatus: null,
                swipe: null,
                error: null,
            });
            skipped.push(name);
        }
    }
    if (batch?.names) batch.index = nextRoleIndex(batch);
    return skipped;
}

export function hydrateRoleBatch(batch) {
    if (!batch) return null;
    const legacy = !batch.id;
    batch.id ??= newIdentity('role-batch');
    batch.schemaVersion = 1;
    batch.revision ??= 0;
    batch.history ??= [];
    batch.items = batch.names.map((name, index) => ({
        ...batch.items?.[index],
        name,
        id: batch.items?.[index]?.id || newIdentity('role'),
        legacy: batch.items?.[index]?.legacy ?? legacy,
        processing: false,
    }));
    updateRoleNames(batch, batch.names);
    return batch;
}

/** One task per full name; prefer an existing successful result and retain all other records. */
export function updateRoleNames(batch, names) {
    names = parseRoleNames(names.join('\n'));
    const pools = new Map();
    for (const item of [...batch.items, ...batch.history]) {
        item.name = item.name.trim();
        if (!pools.has(item.name)) pools.set(item.name, []);
        pools.get(item.name).push(item);
    }
    batch.items = names.map((name) => {
        const pool = pools.get(name);
        if (!pool?.length) return { id: newIdentity('role'), name };
        const manual = pool.findIndex((item) => item.manualStatus === 'complete' || item.manualStatus === 'failed');
        const completed = pool.findIndex(roleComplete);
        return pool.splice(manual >= 0 ? manual : completed < 0 ? 0 : completed, 1)[0];
    });
    batch.history = [...pools.values()].flat();
    batch.names = names;
    batch.index = nextRoleIndex(batch);
    batch.attempt = 0;
}

/**
 * 核对备选回复正文里提取到的角色名/别名是否与名单目标一致。
 * 正文未包含可识别的 YAML name 字段时返回 null（不误报）；不一致时返回提示文案。
 */
export function detectRoleCardNameMismatch(expectedName, text, workNames = []) {
    const target = String(expectedName || '').trim();
    if (!target || typeof text !== 'string' || !text.trim()) return null;
    const { primaryNames, allNames } = extractRoleCardNames(text);
    if (!allNames.length) return null;
    const cardMatcher = createRoleNameMatcher(allNames, workNames);
    if (cardMatcher.has(target)) return null;
    const expectedMatcher = createRoleNameMatcher([target], workNames);
    if (allNames.some((candidate) => expectedMatcher.has(candidate))) return null;
    const found = primaryNames[0] || allNames[0];
    return `备选页角色名为「${found}」，与名单「${target}」不符，请核对`;
}

/**
 * 从候选角色项中按正文 YAML name/nicknames 匹配对应的角色项列表。
 * 使用与名录/图片相同的名称匹配规则；正文无有效 name 字段时返回空数组。
 */
export function matchRoleCardToCandidates(candidates, text, workNames = []) {
    if (!Array.isArray(candidates) || !candidates.length || typeof text !== 'string' || !text.trim()) return [];
    const { allNames } = extractRoleCardNames(text);
    if (!allNames.length) return [];
    const cardMatcher = createRoleNameMatcher(allNames, workNames);
    return candidates.filter((item) => {
        const name = String(item?.name || '').trim();
        if (!name) return false;
        if (cardMatcher.has(name)) return true;
        const itemMatcher = createRoleNameMatcher([name], workNames);
        return allNames.some((candidate) => itemMatcher.has(candidate));
    });
}

/** 规范化全局跨对话「暂移角色」列表：按去首尾空格的精确角色名去重，保留失败标记与原因。 */
export function normalizeRoleParked(list) {
    const entries = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
        const isObject = raw && typeof raw === 'object';
        const name = String((isObject ? raw.name : raw) || '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const failed = Boolean(isObject && raw.failed);
        const error = isObject && raw.error ? String(raw.error) : null;
        entries.push({ name, failed, error });
    }
    return entries;
}

export function findRoleParked(list, name) {
    const target = String(name || '').trim();
    if (!target) return null;
    return normalizeRoleParked(list).find((entry) => entry.name === target) || null;
}

export function upsertRoleParked(list, entry) {
    const normalized = normalizeRoleParked(list);
    const isObject = entry && typeof entry === 'object';
    const name = String((isObject ? entry.name : entry) || '').trim();
    if (!name) return normalized;
    const failed = Boolean(isObject && entry.failed);
    const error = isObject && entry.error ? String(entry.error) : null;
    const existingIndex = normalized.findIndex((item) => item.name === name);
    if (existingIndex >= 0) {
        normalized[existingIndex] = { name, failed, error };
        return normalized;
    }
    return [...normalized, { name, failed, error }];
}

export function removeRoleParked(list, names) {
    const normalized = normalizeRoleParked(list);
    const targets = new Set(
        (Array.isArray(names) ? names : [names]).map((value) => String(value || '').trim()).filter(Boolean),
    );
    if (!targets.size) return normalized;
    return normalized.filter((entry) => !targets.has(entry.name));
}

/** 将全局暂移列表同步到批次条目（不覆盖已完成项，不抹除已有手动/失败暂移信息）。 */
export function applyParkedRoles(batch, roleParked) {
    if (!batch?.items) return;
    const parkedMap = new Map(normalizeRoleParked(roleParked).map((entry) => [entry.name, entry]));
    if (!parkedMap.size) return;
    for (const item of batch.items) {
        const name = String(item?.name || '').trim();
        const entry = parkedMap.get(name);
        if (!entry || roleComplete(item)) continue;
        item.parked = true;
        if (entry.failed) {
            item.failed = true;
            if (entry.error && !item.error) item.error = entry.error;
        }
    }
    if (batch.names) batch.index = nextRoleIndex(batch);
}

/**
 * 仅用于列表展示排序（绝不改动原始名单顺序与实际生成顺序）。
 * mode === 'pending-first' 时，将未完成（排队/生成中/失败）置顶，已完成（含名录跳过）排到下方；
 * 两组内部均严格保持原有相对顺序与原始编号。
 */
export function orderVisibleRoleIndices(visibleIndices, isCompleteAt, mode = 'original') {
    if (!Array.isArray(visibleIndices)) return [];
    if (mode !== 'pending-first') return [...visibleIndices];
    const pending = [];
    const complete = [];
    for (const index of visibleIndices) {
        if (isCompleteAt(index)) complete.push(index);
        else pending.push(index);
    }
    return [...pending, ...complete];
}

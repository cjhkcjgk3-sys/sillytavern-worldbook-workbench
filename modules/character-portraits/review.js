export const REVIEW_STORAGE_KEY = 'wbw_cp_portrait_review_v1';

export function reviewEntryKey(charIdOrEntry, maybeSkinId = '') {
    if (charIdOrEntry && typeof charIdOrEntry === 'object') {
        const cid = String(charIdOrEntry.charId ?? '').trim();
        const sid = String(charIdOrEntry.skinId ?? '').trim();
        return cid && sid ? `${cid}/${sid}` : '';
    }
    const cid = String(charIdOrEntry ?? '').trim();
    const sid = String(maybeSkinId ?? '').trim();
    return cid && sid ? `${cid}/${sid}` : '';
}

export function createEmptyReviewState() {
    return {
        marks: {},
        lastIndex: 0,
        lastKey: '',
        updatedAt: 0,
    };
}

export function normalizeReviewState(raw) {
    const out = createEmptyReviewState();
    if (!raw || typeof raw !== 'object') return out;
    if (raw.marks && typeof raw.marks === 'object' && !Array.isArray(raw.marks)) {
        for (const [k, v] of Object.entries(raw.marks)) {
            if (!v || typeof v !== 'object') continue;
            if (v.status !== 'ok' && v.status !== 'bad') continue;
            const charId = String(v.charId ?? '').trim();
            const skinId = String(v.skinId ?? '').trim();
            if (!charId || !skinId) continue;
            const key = reviewEntryKey(charId, skinId) || k;
            out.marks[key] = {
                status: v.status,
                charId,
                skinId,
                charName: String(v.charName ?? ''),
                skinLabel: String(v.skinLabel ?? ''),
                work: String(v.work ?? ''),
                width: Math.max(0, Math.trunc(Number(v.width) || 0)),
                height: Math.max(0, Math.trunc(Number(v.height) || 0)),
                index: Math.max(0, Math.trunc(Number(v.index) || 0)),
                ts: Math.max(0, Math.trunc(Number(v.ts) || 0)),
            };
        }
    }
    out.lastIndex = Math.max(0, Math.trunc(Number(raw.lastIndex) || 0));
    out.lastKey = String(raw.lastKey ?? '');
    out.updatedAt = Math.max(0, Math.trunc(Number(raw.updatedAt) || 0));
    return out;
}

export function getReviewMark(state, charIdOrEntry, maybeSkinId = '') {
    const key = reviewEntryKey(charIdOrEntry, maybeSkinId);
    if (!key) return '';
    return state?.marks?.[key]?.status || '';
}

export function setReviewMark(state, entry, status, index = 0, now = Date.now()) {
    const key = reviewEntryKey(entry);
    const base = normalizeReviewState(state);
    if (!key) return base;
    const nextMarks = { ...base.marks };
    if (status === 'ok' || status === 'bad') {
        nextMarks[key] = {
            status,
            charId: String(entry.charId),
            skinId: String(entry.skinId),
            charName: String(entry.charName ?? ''),
            skinLabel: String(entry.skinLabel ?? ''),
            work: String(entry.work ?? ''),
            width: Math.max(0, Math.trunc(Number(entry.width) || 0)),
            height: Math.max(0, Math.trunc(Number(entry.height) || 0)),
            index: Math.max(0, Math.trunc(Number(index) || 0)),
            ts: Math.max(0, Math.trunc(Number(now) || 0)),
        };
    } else {
        delete nextMarks[key];
    }
    return {
        marks: nextMarks,
        lastIndex: Math.max(0, Math.trunc(Number(index) || 0)),
        lastKey: key,
        updatedAt: Math.max(0, Math.trunc(Number(now) || 0)),
    };
}

export function getCharacterReviewSummary(state, character, effSkinId = '') {
    const skinIds = Object.keys(character?.skins || {});
    let okCount = 0;
    let badCount = 0;
    for (const sid of skinIds) {
        const m = getReviewMark(state, character.id, sid);
        if (m === 'ok') okCount += 1;
        else if (m === 'bad') badCount += 1;
    }
    const effStatus = effSkinId ? getReviewMark(state, character.id, effSkinId) : '';
    return { total: skinIds.length, okCount, badCount, effStatus };
}

export function summarizeReview(state, entries = []) {
    const marks = state?.marks || {};
    let okCount = 0;
    let badCount = 0;
    let firstUnreviewedIndex = -1;
    const flaggedItems = [];
    const scopeKeys = new Set();

    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const key = reviewEntryKey(e);
        if (!key) continue;
        scopeKeys.add(key);
        const rec = marks[key];
        if (!rec) {
            if (firstUnreviewedIndex < 0) firstUnreviewedIndex = i;
            continue;
        }
        if (rec.status === 'ok') {
            okCount += 1;
        } else if (rec.status === 'bad') {
            badCount += 1;
            flaggedItems.push({
                key,
                index: i + 1,
                charId: e.charId,
                skinId: e.skinId,
                charName: e.charName || rec.charName || e.charId,
                skinLabel: e.skinLabel || rec.skinLabel || e.skinId,
                work: e.work || rec.work || '',
                width: Number(e.width) || rec.width || 0,
                height: Number(e.height) || rec.height || 0,
            });
        }
    }

    let allOkCount = 0;
    let allBadCount = 0;
    const extraFlaggedItems = [];
    for (const [key, rec] of Object.entries(marks)) {
        if (!rec) continue;
        if (rec.status === 'ok') allOkCount += 1;
        else if (rec.status === 'bad') {
            allBadCount += 1;
            if (!scopeKeys.has(key)) {
                extraFlaggedItems.push({
                    key,
                    index: rec.index ? rec.index + 1 : 0,
                    charId: rec.charId,
                    skinId: rec.skinId,
                    charName: rec.charName || rec.charId,
                    skinLabel: rec.skinLabel || rec.skinId,
                    work: rec.work || '',
                    width: rec.width || 0,
                    height: rec.height || 0,
                });
            }
        }
    }

    const total = entries.length;
    const reviewed = okCount + badCount;
    return {
        total,
        reviewed,
        okCount,
        badCount,
        remaining: Math.max(0, total - reviewed),
        firstUnreviewedIndex,
        flaggedItems,
        extraFlaggedItems,
        allOkCount,
        allBadCount,
        allReviewedCount: allOkCount + allBadCount,
    };
}

function formatTimestamp(date) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFlagLine(it) {
    const idxPart = it.index > 0 ? `#${it.index}` : '#?';
    const workPart = it.work ? `[${it.work}] ` : '';
    const dimPart = it.width && it.height ? ` | ${it.width}×${it.height}` : '';
    return `${idxPart} | ${it.charId} | ${it.skinId} | ${workPart}${it.charName} · ${it.skinLabel}${dimPart}`;
}

export function formatReviewReport(state, entries = [], { filterLabel = '全部作品', generatedAt = new Date() } = {}) {
    const sum = summarizeReview(state, entries);
    const lines = [
        `立绘人工审核日志（${formatTimestamp(generatedAt)}）`,
        `当前范围：${filterLabel || '全部作品'} | 共 ${sum.total} 张 | 已审 ${sum.reviewed} | ✓ 正常 ${sum.okCount} | ✗ 异常 ${sum.badCount} | 未审 ${sum.remaining}`,
    ];
    if (sum.flaggedItems.length) {
        lines.push(`✗ 异常清单（${sum.flaggedItems.length} 张）：`);
        for (const it of sum.flaggedItems) lines.push(formatFlagLine(it));
    } else {
        lines.push('✗ 异常清单（当前范围 0 张）');
    }
    if (sum.extraFlaggedItems.length) {
        lines.push(`范围外另有 ✗ 异常（${sum.extraFlaggedItems.length} 张）：`);
        for (const it of sum.extraFlaggedItems) lines.push(formatFlagLine(it));
    }
    return lines.join('\n');
}

export function loadReviewState(storage) {
    try {
        const raw = storage?.getItem?.(REVIEW_STORAGE_KEY);
        if (!raw) return createEmptyReviewState();
        return normalizeReviewState(JSON.parse(raw));
    } catch {
        return createEmptyReviewState();
    }
}

export function saveReviewState(storage, state) {
    try {
        storage?.setItem?.(REVIEW_STORAGE_KEY, JSON.stringify(normalizeReviewState(state)));
        return true;
    } catch {
        return false;
    }
}

export function clearReviewState(storage) {
    try {
        storage?.removeItem?.(REVIEW_STORAGE_KEY);
    } catch {
        // ignore storage errors
    }
    return createEmptyReviewState();
}

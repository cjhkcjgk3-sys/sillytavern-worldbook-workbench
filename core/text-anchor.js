/**
 * Shared raw-text anchor, DOM-selection-to-raw mapper, cross-edit/swipe relocator,
 * and exact byte-preserving replacement engine.
 */

export function hashText(value) {
    const str = typeof value === 'string' ? value : '';
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(16).padStart(8, '0')}:${str.length}`;
}

/**
 * Normalize CRLF -> LF while keeping an exact index map back to `rawText`.
 * `normToRaw[i]` is the index in `rawText` of `norm[i]`, and `normToRaw[norm.length] = rawText.length`.
 */
export function buildNormalizedProjection(rawText, { stripInlineMarkdown = false } = {}) {
    const text = typeof rawText === 'string' ? rawText : '';
    const chars = [];
    const normToRaw = [];
    const endMap = [];
    let i = 0;
    while (i < text.length) {
        if (text[i] === '\r' && text[i + 1] === '\n') {
            normToRaw.push(i);
            chars.push('\n');
            endMap.push(i + 2);
            i += 2;
            continue;
        }
        if (stripInlineMarkdown) {
            if ((text[i] === '*' && text[i + 1] === '*') || (text[i] === '_' && text[i + 1] === '_') || (text[i] === '~' && text[i + 1] === '~')) {
                i += 2;
                continue;
            }
            if (text[i] === '*' || text[i] === '`' || text[i] === '_') {
                i += 1;
                continue;
            }
        }
        normToRaw.push(i);
        chars.push(text[i]);
        endMap.push(i + 1);
        i += 1;
    }
    normToRaw.push(text.length);
    return {
        norm: chars.join(''),
        mapRange(normStart, normEnd) {
            if (normStart < 0 || normEnd <= normStart || normEnd > chars.length) return null;
            return {
                rawStart: normToRaw[normStart],
                rawEnd: endMap[normEnd - 1],
            };
        },
    };
}

export function normalizeLineEndings(str) {
    return typeof str === 'string' ? str.replace(/\r\n/g, '\n') : '';
}

function commonSuffixLength(a, b) {
    const max = Math.min(a.length, b.length);
    let n = 0;
    while (n < max && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
}

function commonPrefixLength(a, b) {
    const max = Math.min(a.length, b.length);
    let n = 0;
    while (n < max && a[n] === b[n]) n++;
    return n;
}

function compactCompareText(str) {
    return normalizeLineEndings(str).replace(/[ \t]+/g, ' ');
}

export function findAllOccurrences(rawText, target) {
    const text = typeof rawText === 'string' ? rawText : '';
    const needle = typeof target === 'string' ? target : '';
    if (!needle) return [];
    const results = [];
    let from = 0;
    while (from <= text.length - needle.length) {
        const idx = text.indexOf(needle, from);
        if (idx < 0) break;
        results.push({ rawStart: idx, rawEnd: idx + needle.length, occurrenceOneBased: results.length + 1 });
        from = idx + needle.length;
    }
    return results;
}

/**
 * Locate the N-th (1-based) occurrence of `target` in `rawText`, supporting CRLF/LF normalization fallback.
 */
export function locateOccurrenceInRaw(rawText, target, occurrenceOneBased = 1) {
    const text = typeof rawText === 'string' ? rawText : '';
    const needle = typeof target === 'string' ? target : '';
    if (!needle || !Number.isInteger(occurrenceOneBased) || occurrenceOneBased < 1) {
        return { ok: false, reason: 'invalid_target' };
    }
    const exact = findAllOccurrences(text, needle);
    if (exact.length >= occurrenceOneBased) {
        const hit = exact[occurrenceOneBased - 1];
        return {
            ok: true,
            rawStart: hit.rawStart,
            rawEnd: hit.rawEnd,
            occurrenceOneBased,
            totalOccurrences: exact.length,
            exactQuote: text.slice(hit.rawStart, hit.rawEnd),
        };
    }
    const proj = buildNormalizedProjection(text, { stripInlineMarkdown: false });
    const normNeedle = normalizeLineEndings(needle);
    const normHits = findAllOccurrences(proj.norm, normNeedle);
    if (normHits.length >= occurrenceOneBased) {
        const hit = normHits[occurrenceOneBased - 1];
        const mapped = proj.mapRange(hit.rawStart, hit.rawEnd);
        if (mapped) {
            return {
                ok: true,
                rawStart: mapped.rawStart,
                rawEnd: mapped.rawEnd,
                occurrenceOneBased,
                totalOccurrences: normHits.length,
                exactQuote: text.slice(mapped.rawStart, mapped.rawEnd),
            };
        }
    }
    return { ok: false, reason: 'not_found', totalOccurrences: exact.length || normHits.length };
}

/**
 * Map a rendered DOM selection (`selectedText` + rendered `domPrefix` / `domSuffix` / `domOccurrenceOneBased`)
 * back to an exact `[rawStart, rawEnd)` slice in `rawText`.
 * Never guesses on ambiguous ties.
 */
export function locateSelectionInRaw({
    rawText,
    selectedText,
    domPrefix = '',
    domSuffix = '',
    domOccurrenceOneBased = null,
    bodyRanges = null,
}) {
    const text = typeof rawText === 'string' ? rawText : '';
    const needleNorm = normalizeLineEndings(selectedText);
    if (!needleNorm || !needleNorm.trim()) {
        return { ok: false, reason: 'empty_selection' };
    }

    let candidates = [];
    for (const stripMd of [false, true]) {
        const proj = buildNormalizedProjection(text, { stripInlineMarkdown: stripMd });
        const targetNeedle = stripMd ? needleNorm.replace(/(\*\*|__|~~|\*|`)/g, '') : needleNorm;
        if (!targetNeedle) continue;
        let from = 0;
        let idxSeq = 0;
        while (from <= proj.norm.length - targetNeedle.length) {
            const idx = proj.norm.indexOf(targetNeedle, from);
            if (idx < 0) break;
            idxSeq += 1;
            const mapped = proj.mapRange(idx, idx + targetNeedle.length);
            if (mapped) {
                const inBody = Array.isArray(bodyRanges)
                    ? bodyRanges.some(r => mapped.rawStart >= r.start && mapped.rawEnd <= r.end)
                    : true;
                candidates.push({
                    rawStart: mapped.rawStart,
                    rawEnd: mapped.rawEnd,
                    normStart: idx,
                    normEnd: idx + targetNeedle.length,
                    normSource: proj.norm,
                    occurrenceOneBased: idxSeq,
                    inBody,
                });
            }
            from = idx + Math.max(1, targetNeedle.length);
        }
        if (candidates.length > 0) break;
    }

    if (candidates.length === 0) {
        return { ok: false, reason: 'not_found' };
    }

    // Assign body-only 1-based occurrence counter for rendered-body correspondence.
    let bodyOcc = 0;
    for (const c of candidates) {
        if (c.inBody) {
            bodyOcc += 1;
            c.bodyOccurrenceOneBased = bodyOcc;
        } else {
            c.bodyOccurrenceOneBased = null;
        }
    }

    if (candidates.length === 1) {
        const only = candidates[0];
        return {
            ok: true,
            rawStart: only.rawStart,
            rawEnd: only.rawEnd,
            occurrenceOneBased: only.occurrenceOneBased,
            inBody: only.inBody,
            exactQuote: text.slice(only.rawStart, only.rawEnd),
        };
    }

    const prefixCmp = compactCompareText(domPrefix);
    const suffixCmp = compactCompareText(domSuffix);

    for (const c of candidates) {
        const candPrefix = compactCompareText(c.normSource.slice(Math.max(0, c.normStart - 64), c.normStart));
        const candSuffix = compactCompareText(c.normSource.slice(c.normEnd, Math.min(c.normSource.length, c.normEnd + 64)));
        const pScore = prefixCmp ? commonSuffixLength(candPrefix, prefixCmp) : 0;
        const sScore = suffixCmp ? commonPrefixLength(candSuffix, suffixCmp) : 0;
        const bodyBonus = c.inBody ? 4 : 0;
        const occBonus = Number.isInteger(domOccurrenceOneBased) && (
            c.bodyOccurrenceOneBased === domOccurrenceOneBased || c.occurrenceOneBased === domOccurrenceOneBased
        ) ? 3 : 0;
        c.contextScore = pScore * 2 + sScore * 2;
        c.totalScore = c.contextScore + bodyBonus + occBonus;
    }

    candidates.sort((a, b) => b.totalScore - a.totalScore || a.rawStart - b.rawStart);
    const best = candidates[0];
    const second = candidates[1];
    if (best.totalScore === second.totalScore) {
        return { ok: false, reason: 'ambiguous', candidatesCount: candidates.length };
    }

    return {
        ok: true,
        rawStart: best.rawStart,
        rawEnd: best.rawEnd,
        occurrenceOneBased: best.occurrenceOneBased,
        inBody: best.inBody,
        exactQuote: text.slice(best.rawStart, best.rawEnd),
    };
}

export function createAnchor({
    scope = '',
    mesId = 0,
    swipeId = 0,
    rawText = '',
    rawStart = 0,
    rawEnd = 0,
    contextRadius = 36,
}) {
    const text = typeof rawText === 'string' ? rawText : '';
    if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd) || rawStart < 0 || rawEnd <= rawStart || rawEnd > text.length) {
        throw new Error('锚点区间越界，无法创建原文定位。');
    }
    const quote = text.slice(rawStart, rawEnd);
    const prefix = text.slice(Math.max(0, rawStart - contextRadius), rawStart);
    const suffix = text.slice(rawEnd, Math.min(text.length, rawEnd + contextRadius));
    const all = findAllOccurrences(text, quote);
    const hitIdx = all.findIndex(item => item.rawStart === rawStart && item.rawEnd === rawEnd);
    return {
        scope: String(scope ?? ''),
        mesId: Number(mesId),
        swipeId: Number(swipeId ?? 0),
        rawHash: hashText(text),
        rawStart,
        rawEnd,
        quote,
        prefix,
        suffix,
        occurrenceOneBased: hitIdx >= 0 ? hitIdx + 1 : 1,
    };
}

function readMessageSwipeText(message, targetSwipeId) {
    if (!message || typeof message !== 'object') return null;
    const activeSwipe = Number(message.swipe_id ?? 0);
    if (targetSwipeId === undefined || targetSwipeId === null || Number(targetSwipeId) === activeSwipe) {
        return typeof message.mes === 'string' ? { text: message.mes, swipeId: activeSwipe, isActiveSwipe: true } : null;
    }
    if (Array.isArray(message.swipes) && typeof message.swipes[targetSwipeId] === 'string') {
        return { text: message.swipes[targetSwipeId], swipeId: Number(targetSwipeId), isActiveSwipe: false };
    }
    return null;
}

function matchAnchorInText(anchor, text) {
    if (typeof text !== 'string' || !anchor?.quote) return { status: 'not_found' };
    const currentHash = hashText(text);
    if (currentHash === anchor.rawHash && text.slice(anchor.rawStart, anchor.rawEnd) === anchor.quote) {
        return {
            status: 'exact',
            rawStart: anchor.rawStart,
            rawEnd: anchor.rawEnd,
            quote: anchor.quote,
        };
    }

    const hits = findAllOccurrences(text, anchor.quote);
    if (hits.length === 0) {
        // Also try CRLF/LF normalized search if line endings changed during edit.
        const proj = buildNormalizedProjection(text);
        const normQuote = normalizeLineEndings(anchor.quote);
        const normHits = findAllOccurrences(proj.norm, normQuote);
        if (normHits.length === 0) return { status: 'not_found' };
        if (normHits.length === 1) {
            const mapped = proj.mapRange(normHits[0].rawStart, normHits[0].rawEnd);
            return mapped
                ? { status: 'relocated', rawStart: mapped.rawStart, rawEnd: mapped.rawEnd, quote: text.slice(mapped.rawStart, mapped.rawEnd) }
                : { status: 'not_found' };
        }
        const pNorm = normalizeLineEndings(anchor.prefix || '');
        const sNorm = normalizeLineEndings(anchor.suffix || '');
        const scored = normHits.map(h => {
            const left = proj.norm.slice(Math.max(0, h.rawStart - 48), h.rawStart);
            const right = proj.norm.slice(h.rawEnd, Math.min(proj.norm.length, h.rawEnd + 48));
            return {
                h,
                score: commonSuffixLength(left, pNorm) * 2 + commonPrefixLength(right, sNorm) * 2,
            };
        }).sort((a, b) => b.score - a.score);
        if (scored[0].score > scored[1].score && scored[0].score > 0) {
            const mapped = proj.mapRange(scored[0].h.rawStart, scored[0].h.rawEnd);
            if (mapped) {
                return { status: 'relocated', rawStart: mapped.rawStart, rawEnd: mapped.rawEnd, quote: text.slice(mapped.rawStart, mapped.rawEnd) };
            }
        }
        return { status: 'ambiguous' };
    }

    if (hits.length === 1) {
        return {
            status: hits[0].rawStart === anchor.rawStart ? 'exact' : 'relocated',
            rawStart: hits[0].rawStart,
            rawEnd: hits[0].rawEnd,
            quote: anchor.quote,
        };
    }

    const prefix = anchor.prefix || '';
    const suffix = anchor.suffix || '';
    const scored = hits.map(h => {
        const left = text.slice(Math.max(0, h.rawStart - Math.max(48, prefix.length)), h.rawStart);
        const right = text.slice(h.rawEnd, Math.min(text.length, h.rawEnd + Math.max(48, suffix.length)));
        const contextScore = commonSuffixLength(left, prefix) * 2 + commonPrefixLength(right, suffix) * 2;
        return { ...h, contextScore };
    }).sort((a, b) => b.contextScore - a.contextScore || Math.abs(a.rawStart - anchor.rawStart) - Math.abs(b.rawStart - anchor.rawStart));

    if (scored[0].contextScore > scored[1].contextScore && scored[0].contextScore > 0) {
        return {
            status: 'relocated',
            rawStart: scored[0].rawStart,
            rawEnd: scored[0].rawEnd,
            quote: anchor.quote,
        };
    }
    return { status: 'ambiguous' };
}

/**
 * Relocate a stored anchor across swipe switches, text edits, or floor deletions.
 * Returns `{ ok, status: 'exact'|'relocated'|'other_swipe'|'stale', mesId, swipeId, rawStart, rawEnd, reason }`.
 */
export function relocateAnchor(anchor, { chat = [], scope = '' } = {}) {
    if (!anchor || typeof anchor !== 'object' || !anchor.quote) {
        return { ok: false, status: 'stale', reason: '锚点数据缺失。' };
    }
    if (anchor.scope && scope && anchor.scope !== scope) {
        return { ok: false, status: 'different_chat', reason: '该记录属于其他聊天或分支。' };
    }
    if (!Array.isArray(chat) || !chat.length) {
        return { ok: false, status: 'stale', reason: '当前聊天没有消息。' };
    }

    const checkAtMessage = (mesId) => {
        const msg = chat[mesId];
        if (!msg) return null;
        // 1. Check active swipe if it matches anchor.swipeId
        const targetSwipe = readMessageSwipeText(msg, anchor.swipeId);
        if (targetSwipe) {
            const m = matchAnchorInText(anchor, targetSwipe.text);
            if (m.status === 'exact' || m.status === 'relocated') {
                const shifted = mesId !== anchor.mesId;
                return {
                    ok: true,
                    status: !targetSwipe.isActiveSwipe
                        ? 'other_swipe'
                        : (shifted || m.status === 'relocated' ? 'relocated' : 'exact'),
                    mesId,
                    swipeId: targetSwipe.swipeId,
                    needsSwipeSwitch: !targetSwipe.isActiveSwipe,
                    rawStart: m.rawStart,
                    rawEnd: m.rawEnd,
                    quote: m.quote,
                };
            }
            if (m.status === 'ambiguous') {
                return { ok: false, status: 'stale', mesId, swipeId: targetSwipe.swipeId, reason: '原文已编辑且存在多处重复片段，无法唯一确认原位置。' };
            }
        }
        return null;
    };

    if (Number.isInteger(anchor.mesId) && anchor.mesId >= 0 && anchor.mesId < chat.length) {
        const direct = checkAtMessage(anchor.mesId);
        if (direct) return direct;
    }

    // Floor deletion / insertion shift search: check other messages, reject if multiple floors match ambiguously.
    const floorMatches = [];
    for (let i = 0; i < chat.length; i++) {
        if (i === anchor.mesId) continue;
        const found = checkAtMessage(i);
        if (found?.ok) floorMatches.push(found);
    }
    if (floorMatches.length === 1) {
        return { ...floorMatches[0], status: floorMatches[0].needsSwipeSwitch ? 'other_swipe' : 'relocated' };
    }
    if (floorMatches.length > 1) {
        return { ok: false, status: 'stale', reason: '楼层变动后存在多处相同段落，无法唯一确认原位置。' };
    }

    return { ok: false, status: 'stale', reason: '原段落已被修改、删除或不在当前分支。' };
}

/**
 * Apply one or more non-overlapping anchored replacements `[rawStart, rawEnd)` to `rawText`,
 * preserving all untouched characters, `\r\n` line endings, tags, and tables byte-for-byte.
 */
export function applyAnchoredReplacements(rawText, edits) {
    if (typeof rawText !== 'string') throw new Error('原文必须是字符串。');
    if (!Array.isArray(edits) || !edits.length) throw new Error('没有可应用的修改项。');

    const normalized = edits.map((item, idx) => {
        if (!item || !Number.isInteger(item.rawStart) || !Number.isInteger(item.rawEnd)) {
            throw new Error(`第 ${idx + 1} 项缺少有效的原文区间。`);
        }
        if (item.rawStart < 0 || item.rawEnd < item.rawStart || item.rawEnd > rawText.length) {
            throw new Error(`第 ${idx + 1} 项区间越界。`);
        }
        if (typeof item.replacement !== 'string') {
            throw new Error(`第 ${idx + 1} 项替换结果无效。`);
        }
        if (typeof item.expectedQuote === 'string' && rawText.slice(item.rawStart, item.rawEnd) !== item.expectedQuote) {
            throw new Error(`第 ${idx + 1} 项原文已发生变化，拒绝覆盖。`);
        }
        return {
            rawStart: item.rawStart,
            rawEnd: item.rawEnd,
            replacement: item.replacement,
        };
    }).sort((a, b) => a.rawStart - b.rawStart || a.rawEnd - b.rawEnd);

    for (let i = 1; i < normalized.length; i++) {
        if (normalized[i].rawStart < normalized[i - 1].rawEnd) {
            throw new Error('批量改写区间存在重叠，已拒绝写入。');
        }
    }

    let out = '';
    let cursor = 0;
    for (const edit of normalized) {
        out += rawText.slice(cursor, edit.rawStart) + edit.replacement;
        cursor = edit.rawEnd;
    }
    out += rawText.slice(cursor);
    return out;
}

/**
 * Extract DOM selection inside `.mes_text` with surrounding rendered prefix/suffix and 1-based occurrence.
 */
export function readRenderedSelection(mesTextEl, selection) {
    if (!mesTextEl || !selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!mesTextEl.contains(range.commonAncestorContainer)) return null;
    const selectedText = range.toString();
    if (!selectedText || !selectedText.trim()) return null;

    let domPrefix = '';
    let domSuffix = '';
    let domOccurrenceOneBased = null;
    try {
        const preRange = range.cloneRange();
        preRange.selectNodeContents(mesTextEl);
        preRange.setEnd(range.startContainer, range.startOffset);
        const beforeFull = preRange.toString();
        domPrefix = beforeFull.slice(-48);

        const postRange = range.cloneRange();
        postRange.selectNodeContents(mesTextEl);
        postRange.setStart(range.endContainer, range.endOffset);
        domSuffix = postRange.toString().slice(0, 48);

        const normBefore = normalizeLineEndings(beforeFull);
        const normSel = normalizeLineEndings(selectedText);
        if (normSel) {
            let count = 0;
            let pos = 0;
            while (pos <= normBefore.length - normSel.length) {
                const found = normBefore.indexOf(normSel, pos);
                if (found < 0) break;
                count += 1;
                pos = found + normSel.length;
            }
            domOccurrenceOneBased = count + 1;
        }
    } catch {
        // Fallback to quote-only matching if range cloning fails on exotic DOM nodes.
    }

    return {
        selectedText,
        domPrefix,
        domSuffix,
        domOccurrenceOneBased,
        rect: typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null,
    };
}

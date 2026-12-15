/**
 * Shared body-scope extractor.
 * Identifies non-body regions (HTML/XML tags, Markdown tables, trailing summaries, custom patterns)
 * in raw `message.mes` without mutating `message.mes`, returning exact `[start, end)` raw intervals
 * and a `\u0000`-separated searchable body projection that maps any match back to raw offsets.
 */

export const DEFAULT_EXCLUDE_TAGS = Object.freeze([
    'note',
    'notes',
    'table',
    'summary',
    'thinking',
    'thought',
    'thoughts',
    'analysis',
    'status',
    'stat',
    'stats',
    'details',
]);

export const SEGMENT_SEPARATOR = '\u0000';

export function normalizeBodyRules(input = {}) {
    const rawTags = Array.isArray(input.excludeTags)
        ? input.excludeTags
        : typeof input.excludeTags === 'string'
            ? input.excludeTags.split(/[\s,，、;；]+/)
            : [...DEFAULT_EXCLUDE_TAGS];
    const excludeTags = [...new Set(
        rawTags
            .map(t => String(t ?? '').trim().replace(/^<\/?|\/?>$/g, '').toLowerCase())
            .filter(t => /^[a-z][a-z0-9_:-]{0,47}$/i.test(t)),
    )];
    const excludeMarkdownTables = input.excludeMarkdownTables !== false;
    const excludeFencedMeta = Boolean(input.excludeFencedMeta);
    const customPatterns = Array.isArray(input.customPatterns)
        ? input.customPatterns
            .filter(p => p && typeof p.pattern === 'string' && p.pattern.trim())
            .map(p => ({
                id: String(p.id ?? p.label ?? p.pattern),
                label: String(p.label ?? p.pattern),
                pattern: p.pattern.trim(),
                flags: typeof p.flags === 'string' ? p.flags.replace(/[^gimsu]/g, '') : 'gim',
            }))
        : [];
    return {
        version: Number.isInteger(input.version) ? input.version : 1,
        ruleId: typeof input.ruleId === 'string' && input.ruleId ? input.ruleId : buildRuleSignature({
            excludeTags,
            excludeMarkdownTables,
            excludeFencedMeta,
            customPatterns,
        }),
        excludeTags,
        excludeMarkdownTables,
        excludeFencedMeta,
        customPatterns,
    };
}

export function buildRuleSignature(rules) {
    const tags = (rules.excludeTags ?? []).join(',');
    const md = rules.excludeMarkdownTables !== false ? 'md1' : 'md0';
    const fence = rules.excludeFencedMeta ? 'f1' : 'f0';
    const custom = (rules.customPatterns ?? []).map(p => `${p.pattern}/${p.flags ?? ''}`).join('|');
    return `v1:${tags}#${md}#${fence}#${custom}`;
}

function collectPairedTagRanges(rawText, tagName, out) {
    const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRe = new RegExp(`<(\\/)?${escaped}(?=[\\s/>])[^>]*>`, 'gi');
    let depth = 0;
    let openStart = -1;
    let match;
    while ((match = tokenRe.exec(rawText)) !== null) {
        const full = match[0];
        const isClosing = Boolean(match[1]);
        const isSelfClosing = !isClosing && /\/\s*>$/.test(full);
        if (isSelfClosing) {
            if (depth === 0) {
                out.push({ start: match.index, end: match.index + full.length, kind: 'tag', label: tagName });
            }
            continue;
        }
        if (!isClosing) {
            if (depth === 0) openStart = match.index;
            depth++;
        } else if (depth > 0) {
            depth--;
            if (depth === 0 && openStart >= 0) {
                out.push({ start: openStart, end: match.index + full.length, kind: 'tag', label: tagName });
                openStart = -1;
            }
        }
    }
}

function collectMarkdownTableRanges(rawText, out) {
    const lineRe = /^[^\r\n]*$/gm;
    const lines = [];
    let m;
    while ((m = lineRe.exec(rawText)) !== null) {
        const text = m[0];
        const start = m.index;
        const end = start + text.length;
        let lineEnd = end;
        if (rawText[lineEnd] === '\r') lineEnd++;
        if (rawText[lineEnd] === '\n') lineEnd++;
        lines.push({ text, start, end, lineEnd });
        if (m.index === lineRe.lastIndex) lineRe.lastIndex++;
    }
    const isPipeRow = s => {
        const trimmed = s.trim();
        return trimmed.startsWith('|') && trimmed.length > 2 && trimmed.slice(1).includes('|');
    };
    const isSepRow = s => /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(s);

    let i = 0;
    while (i < lines.length) {
        if (isPipeRow(lines[i].text)) {
            let j = i + 1;
            let hasSep = isSepRow(lines[i].text);
            while (j < lines.length && isPipeRow(lines[j].text)) {
                if (isSepRow(lines[j].text)) hasSep = true;
                j++;
            }
            if (j - i >= 2 && (hasSep || j - i >= 2)) {
                out.push({
                    start: lines[i].start,
                    end: lines[j - 1].end,
                    kind: 'markdown_table',
                    label: 'markdown-table',
                });
                i = j;
                continue;
            }
        }
        i++;
    }
}

function collectFencedMetaRanges(rawText, out) {
    const fenceRe = /^```(?:json|yaml|yml|csv|stat|status|summary|table)\b[\s\S]*?^```/gim;
    let m;
    while ((m = fenceRe.exec(rawText)) !== null) {
        out.push({ start: m.index, end: m.index + m[0].length, kind: 'fenced_meta', label: 'fenced-block' });
    }
}

function collectCustomPatternRanges(rawText, customPatterns, out) {
    for (const item of customPatterns) {
        try {
            const flags = item.flags.includes('g') ? item.flags : `${item.flags}g`;
            const rx = new RegExp(item.pattern, flags);
            let m;
            while ((m = rx.exec(rawText)) !== null) {
                if (!m[0].length) {
                    if (rx.lastIndex === m.index) rx.lastIndex++;
                    continue;
                }
                out.push({
                    start: m.index,
                    end: m.index + m[0].length,
                    kind: 'custom',
                    label: item.label,
                });
            }
        } catch {
            // Invalid user regex is safely skipped rather than breaking chat rendering/analysis.
        }
    }
}

export function mergeExcludedRanges(ranges, maxLen) {
    const valid = ranges
        .filter(r => Number.isInteger(r.start) && Number.isInteger(r.end) && r.end > r.start)
        .map(r => ({
            start: Math.max(0, Math.min(maxLen, r.start)),
            end: Math.max(0, Math.min(maxLen, r.end)),
            kind: r.kind || 'tag',
            label: r.label || '',
        }))
        .filter(r => r.end > r.start)
        .sort((a, b) => a.start - b.start || b.end - a.end);

    const merged = [];
    for (const r of valid) {
        const last = merged[merged.length - 1];
        if (!last || r.start > last.end) {
            merged.push({ ...r, labels: [r.label].filter(Boolean) });
        } else {
            if (r.end > last.end) last.end = r.end;
            if (r.label && !last.labels.includes(r.label)) last.labels.push(r.label);
        }
    }
    return merged;
}

export function computeBodyRanges(rawLength, excludedRanges) {
    const bodyRanges = [];
    let cursor = 0;
    for (const ex of excludedRanges) {
        if (ex.start > cursor) {
            bodyRanges.push({ start: cursor, end: ex.start });
        }
        cursor = Math.max(cursor, ex.end);
    }
    if (cursor < rawLength) {
        bodyRanges.push({ start: cursor, end: rawLength });
    }
    return bodyRanges;
}

/**
 * Extract body scope from raw message string.
 * Segments in `searchableBody` are separated by `\u0000` so phrases never match across excluded blocks,
 * while every `[projStart, projEnd)` in `searchableBody` maps cleanly back to exact raw `[rawStart, rawEnd)`.
 */
export function extractBodyScope(rawText, inputRules = {}) {
    const text = typeof rawText === 'string' ? rawText : '';
    const rules = normalizeBodyRules(inputRules);
    const rawExcluded = [];

    for (const tag of rules.excludeTags) {
        collectPairedTagRanges(text, tag, rawExcluded);
    }
    if (rules.excludeMarkdownTables) {
        collectMarkdownTableRanges(text, rawExcluded);
    }
    if (rules.excludeFencedMeta) {
        collectFencedMetaRanges(text, rawExcluded);
    }
    if (rules.customPatterns.length) {
        collectCustomPatternRanges(text, rules.customPatterns, rawExcluded);
    }

    const excludedRanges = mergeExcludedRanges(rawExcluded, text.length);
    const bodyRanges = computeBodyRanges(text.length, excludedRanges);

    const pieces = [];
    const projection = [];
    let projCursor = 0;
    for (let i = 0; i < bodyRanges.length; i++) {
        const seg = bodyRanges[i];
        const slice = text.slice(seg.start, seg.end);
        const projStart = projCursor;
        const projEnd = projStart + slice.length;
        pieces.push(slice);
        projection.push({
            projStart,
            projEnd,
            rawStart: seg.start,
            rawEnd: seg.end,
        });
        projCursor = projEnd;
        if (i < bodyRanges.length - 1) {
            pieces.push(SEGMENT_SEPARATOR);
            projCursor += 1;
        }
    }

    const searchableBody = pieces.join('');
    const plainBody = pieces.filter(p => p !== SEGMENT_SEPARATOR).join('');
    const nonWhitespaceCount = plainBody.replace(/\s+/g, '').length;

    function mapProjectedRangeToRaw(projStart, projEnd) {
        if (!Number.isInteger(projStart) || !Number.isInteger(projEnd) || projEnd <= projStart) return null;
        for (const seg of projection) {
            if (projStart >= seg.projStart && projEnd <= seg.projEnd) {
                const delta = projStart - seg.projStart;
                return {
                    rawStart: seg.rawStart + delta,
                    rawEnd: seg.rawStart + delta + (projEnd - projStart),
                };
            }
        }
        return null;
    }

    function isRawRangeInBody(rawStart, rawEnd) {
        if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd) || rawEnd <= rawStart) return false;
        return bodyRanges.some(seg => rawStart >= seg.start && rawEnd <= seg.end);
    }

    /** Find where the body ends (before any trailing non-body attachments like summary/table/note). */
    function trailingBodyEnd() {
        for (let i = bodyRanges.length - 1; i >= 0; i--) {
            const seg = bodyRanges[i];
            const slice = text.slice(seg.start, seg.end);
            if (slice.trim().length > 0) {
                const trailingTrim = slice.match(/\s*$/)?.[0]?.length ?? 0;
                return seg.end - trailingTrim;
            }
        }
        return text.length;
    }

    return {
        rules,
        rawLength: text.length,
        bodyRanges,
        excludedRanges,
        searchableBody,
        plainBody,
        bodyCharCount: nonWhitespaceCount,
        mapProjectedRangeToRaw,
        isRawRangeInBody,
        trailingBodyEnd,
    };
}

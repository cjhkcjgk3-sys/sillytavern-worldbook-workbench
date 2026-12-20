/**
 * Non-destructive text-range highlighting inside `.mes_text` using the CSS Custom Highlight API.
 * Uses `TreeWalker(container, NodeFilter.SHOW_TEXT)` and `CSS.highlights` so `.mes_text`'s DOM
 * is never mutated (preserving Markdown, third-party regex, red-pen selection, and native copy).
 */

import { normalizeLineEndings } from './text-anchor.js';

const HIGHLIGHT_NAME = 'wbw-active-hit';

function collectTextNodes(container) {
    if (!container || typeof document === 'undefined' || typeof NodeFilter === 'undefined') return [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let current = walker.nextNode();
    while (current) {
        const parent = current.parentElement;
        if (!parent || (!parent.closest('.wbw-reader-folded-placeholder') && !parent.hidden)) {
            if (current.nodeValue) nodes.push(current);
        }
        current = walker.nextNode();
    }
    return nodes;
}

function findDomRangesInContainer(container, targetQuote, targetOccurrenceOneBased = 1, prefixHint = '') {
    const quote = normalizeLineEndings(targetQuote).trim();
    if (!quote) return [];
    const nodes = collectTextNodes(container);
    if (!nodes.length) return [];

    const segments = [];
    let full = '';
    for (const node of nodes) {
        const val = normalizeLineEndings(node.nodeValue || '');
        if (!val) continue;
        segments.push({ node, start: full.length, end: full.length + val.length, rawValue: node.nodeValue || '' });
        full += val;
    }
    if (!full) return [];

    const matches = [];
    let from = 0;
    while (from <= full.length - quote.length) {
        const idx = full.indexOf(quote, from);
        if (idx < 0) break;
        matches.push({ start: idx, end: idx + quote.length });
        from = idx + quote.length;
    }
    if (!matches.length) return [];

    let chosen = null;
    if (matches.length === 1) {
        chosen = matches[0];
    } else if (prefixHint) {
        const cleanPrefix = normalizeLineEndings(prefixHint).trim().slice(-24);
        let bestScore = -1;
        for (let i = 0; i < matches.length; i++) {
            const m = matches[i];
            const left = full.slice(Math.max(0, m.start - 36), m.start);
            let score = 0;
            const max = Math.min(left.length, cleanPrefix.length);
            while (score < max && left[left.length - 1 - score] === cleanPrefix[cleanPrefix.length - 1 - score]) score++;
            if (i + 1 === targetOccurrenceOneBased) score += 1;
            if (score > bestScore) {
                bestScore = score;
                chosen = m;
            }
        }
    }
    if (!chosen) {
        const idx = Math.max(0, Math.min(matches.length - 1, (targetOccurrenceOneBased || 1) - 1));
        chosen = matches[idx];
    }

    if (typeof Range !== 'function') return [];
    const startSeg = segments.find(s => chosen.start >= s.start && chosen.start < s.end);
    const endSeg = segments.find(s => chosen.end > s.start && chosen.end <= s.end);
    if (!startSeg || !endSeg) return [];

    const range = new Range();
    range.setStart(startSeg.node, Math.min(startSeg.rawValue.length, chosen.start - startSeg.start));
    range.setEnd(endSeg.node, Math.min(endSeg.rawValue.length, chosen.end - endSeg.start));
    return [range];
}

let clearTimer = null;

export function clearTemporaryHighlights() {
    if (clearTimer !== null) {
        globalThis.clearTimeout(clearTimer);
        clearTimer = null;
    }
    if (typeof CSS !== 'undefined' && CSS.highlights) {
        CSS.highlights.delete(HIGHLIGHT_NAME);
    }
    if (typeof document !== 'undefined') {
        for (const el of document.querySelectorAll('.wbw-flash-row')) {
            el.classList.remove('wbw-flash-row');
        }
    }
}

export function highlightAndScrollToQuote(mesRow, { quote, occurrenceOneBased = 1, prefix = '', durationMs = 4500 } = {}) {
    clearTemporaryHighlights();
    if (!mesRow) return false;
    const mesText = mesRow.querySelector('.mes_text') || mesRow;
    const ranges = findDomRangesInContainer(mesText, quote, occurrenceOneBased, prefix);

    if (ranges.length > 0) {
        const firstRange = ranges[0];
        if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
            // MANDATORY per modern-web-guidance `highlight-text-ranges`: clear stale ranges before registering new ones.
            CSS.highlights.delete(HIGHLIGHT_NAME);
            const hl = new Highlight(...ranges);
            hl.priority = 2;
            CSS.highlights.set(HIGHLIGHT_NAME, hl);
        } else {
            mesRow.classList.add('wbw-flash-row');
        }
        const rect = typeof firstRange.getBoundingClientRect === 'function' ? firstRange.getBoundingClientRect() : null;
        const startParent = firstRange.startContainer?.parentElement;
        if (rect && rect.height > 0 && startParent?.scrollIntoView) {
            startParent.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
            mesRow.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        }
    } else {
        mesRow.classList.add('wbw-flash-row');
        mesRow.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }

    if (durationMs > 0) {
        clearTimer = globalThis.setTimeout(() => {
            clearTimer = null;
            clearTemporaryHighlights();
        }, durationMs);
    }
    return ranges.length > 0;
}

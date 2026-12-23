const limit = 30;

export function priority(entry, query) {
    if (!query) return 2;
    const exact = value => typeof value === 'string' && value.trim().toLocaleLowerCase() === query;
    if (exact(entry.comment)) return 0;
    if (Array.isArray(entry.key) && entry.key.some(exact)) return 1;
    return 2;
}

function excerpt(content, terms) {
    const n = content.length;
    const floor = i => content.codePointAt(i - 1) > 0xffff ? i - 1 : i;
    const prefix = () => content.slice(0, floor(Math.min(n, 180)));
    if (!terms.length || n <= 180) return prefix();

    const lower = content.toLocaleLowerCase();
    let hit = Infinity, length = 0;
    for (const term of terms) {
        const i = lower.indexOf(term);
        if (i >= 0 && i < hit) {
            hit = i;
            length = term.length;
        }
    }
    if (hit === Infinity) return prefix();

    let first = hit, last = hit + length;
    // Lowercasing can expand characters such as İ. Map the offsets only when needed.
    if (lower.length !== n) {
        let pos = 0;
        last = 0;
        for (const ch of content) {
            if (pos <= hit) first = last;
            last += ch.length;
            pos += ch.toLocaleLowerCase().length;
            if (pos >= hit + length) break;
        }
    }
    if (last <= 180) return prefix();

    // Reserve two ellipses, or just one if the window reaches the end.
    const needed = Math.min(last - 178, n - 179, first);
    let start = Math.max(first - 50, needed);
    if (floor(start) !== start) start++;
    const end = n - start <= 179 ? n : floor(start + 178);
    return (start ? '…' : '') + content.slice(start, end) + (end < n ? '…' : '');
}

export function searchEntries(entries, query) {
    const normalized = query.trim().toLocaleLowerCase();
    const terms = normalized.split(/\s+/).filter(Boolean);
    // Keep original order within each tier. Count all matches even after filling a tier.
    const tiers = [[], [], []];
    let total = 0;
    for (const entry of Object.values(entries)) {
        const keys = Array.isArray(entry.key) ? entry.key : [];
        if (terms.length) {
            const text = [entry.comment, ...keys, entry.content].join(' ').toLocaleLowerCase();
            if (!terms.every(term => text.includes(term))) continue;
        }
        total++;
        const tier = tiers[priority(entry, normalized)];
        if (tier.length < limit) tier.push({ entry, keys });
    }
    return {
        total,
        entries: tiers.flat().slice(0, limit).map(({ entry, keys }) => ({
            uid: entry.uid, title: entry.comment || '', keys,
            excerpt: excerpt(String(entry.content || ''), terms),
        })),
    };
}

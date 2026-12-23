export function scan(entries, includeDisabled = false, onShard) {
    const titles = new Map(),
        keys = new Map(),
        issues = [];
    let count = 0;

    function add(groups, kind, value, item) {
        if (!value) return;
        const name = value.toLowerCase();
        if (!groups.has(name)) groups.set(name, { kind, value, items: [] });
        const { items } = groups.get(name);
        if (items[items.length - 1] !== item) items.push(item);
    }

    for (const [id, entry] of Object.entries(entries)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        if (entry.disable && !includeDisabled) continue;
        count++;
        const title = typeof entry.comment === 'string' ? entry.comment.trim() : '';
        const item = { uid: String(entry.uid ?? id), title };
        add(titles, 'title', title, item);
        if (Array.isArray(entry.key)) {
            for (const key of entry.key) {
                if (typeof key === 'string') add(keys, 'key', key.trim(), item);
            }
        }
        // 分片的正文保存在服务端，本地空字符串不能作为判据。
        if (entry.extensions?.wbwShard) onShard?.();
        else if (typeof entry.content === 'string' && !entry.content.trim()) {
            issues.push({ kind: 'empty', value: '', items: [item] });
        }
    }

    const repeated = (groups) => [...groups.values()].filter((group) => group.items.length > 1);
    return { count, issues: repeated(titles).concat(repeated(keys), issues) };
}

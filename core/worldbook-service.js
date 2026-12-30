export function createWorldbookService({ read, save, createEntry, getNames }) {
    const bookQueues = new Map();

    async function withBookLock(bookName, fn) {
        const key = String(bookName || '');
        const prev = bookQueues.get(key) || Promise.resolve();
        let release;
        const current = new Promise(resolve => { release = resolve; });
        bookQueues.set(key, current);
        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (bookQueues.get(key) === current) bookQueues.delete(key);
        }
    }

    return {
        read,
        save,
        createEntry,
        getNames,
        withBookLock,
    };
}

// Compare only the names. Never cache book contents or reuse an edited book.
const lastOptions = new WeakMap();
export function syncBookChoices(select, names, preferred, { keepMissing = false } = {}) {
    const previous = lastOptions.get(select);
    const missing = preferred && !names.includes(preferred) ? preferred : '';
    const extra = keepMissing ? missing : '';
    if (previous?.extra !== extra || previous.names.length !== names.length
        || names.some((name, index) => name !== previous.names[index])) {
        const fragment = document.createDocumentFragment();
        fragment.append(new Option('请选择世界书', ''));
        for (const name of names) fragment.append(new Option(name, name));
        if (extra) fragment.append(new Option(`${extra}（未找到）`, extra));
        select.replaceChildren(fragment);
        lastOptions.set(select, { names: [...names], extra });
    }
    const next = missing && !keepMissing ? '' : preferred;
    if (select.value !== next) select.value = next;
}

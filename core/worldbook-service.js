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

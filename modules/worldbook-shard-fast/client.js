export const SHARD_PLUGIN_BASE = '/api/plugins/wbw-shard-store';

export function createShardStoreClient({
    fetchImpl = null,
    getHeaders = () => ({ 'Content-Type': 'application/json' }),
    baseUrl = SHARD_PLUGIN_BASE,
    onStatusChange = null,
} = {}) {
    const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);
    let status = {
        checked: false,
        ready: false,
        protocol: null,
        bootId: null,
        limits: null,
        error: '尚未检测',
    };

    function setStatus(next) {
        status = { ...status, ...next, checked: true };
        onStatusChange?.(status);
        return status;
    }

    async function requestJson(subPath, { method = 'GET', body = undefined, signal = undefined } = {}) {
        const headers = { ...getHeaders() };
        if (body !== undefined && !headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = 'application/json';
        }
        const res = await doFetch(`${baseUrl}${subPath}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            cache: 'no-store',
            signal,
        });
        let data = null;
        try {
            data = await res.json();
        } catch {
            data = null;
        }
        if (!res.ok) {
            const msg = data?.error || `HTTP ${res.status}`;
            const err = new Error(msg);
            err.status = res.status;
            throw err;
        }
        return data;
    }

    return {
        getStatus() {
            return { ...status };
        },
        async checkHealth() {
            try {
                const data = await requestJson('/health');
                if (data?.ok) {
                    return setStatus({
                        ready: true,
                        protocol: data.protocol ?? 1,
                        bootId: data.bootId ?? null,
                        limits: data.limits ?? null,
                        error: '',
                    });
                }
                return setStatus({ ready: false, error: '服务端响应异常' });
            } catch (err) {
                return setStatus({
                    ready: false,
                    protocol: null,
                    bootId: null,
                    limits: null,
                    error: err?.status === 404
                        ? '未安装 wbw-shard-store 或未开启 enableServerPlugins'
                        : (err?.message || '无法连接分片服务端'),
                });
            }
        },
        listBooks() {
            return requestJson('/books');
        },
        batchGet(bookId, uids, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/batch-get`, {
                method: 'POST',
                body: { uids },
                signal,
            });
        },
        batchPut(bookId, payload, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/batch-put`, {
                method: 'POST',
                body: payload,
                signal,
            });
        },
        getEntry(bookId, uid, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/entries/${encodeURIComponent(uid)}`, { signal });
        },
        putEntry(bookId, uid, payload, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/entries/${encodeURIComponent(uid)}`, {
                method: 'PUT',
                body: payload,
                signal,
            });
        },
        listEntrySnapshots(bookId, uid, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/entries/${encodeURIComponent(uid)}/snapshots`, { signal });
        },
        listBookSnapshots(bookId, limit = 50, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/snapshots?limit=${encodeURIComponent(String(limit))}`, { signal });
        },
        rollback(bookId, uid, snapshotId, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/entries/${encodeURIComponent(uid)}/rollback`, {
                method: 'POST',
                body: { snapshotId },
                signal,
            });
        },
        searchBody(bookId, query, limit = 300, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/search`, {
                method: 'POST',
                body: { query, limit },
                signal,
            });
        },
        exportBook(bookId, signal) {
            return requestJson(`/books/${encodeURIComponent(bookId)}/export`, { signal });
        },
    };
}

export function createExtensionsApiClient({
    fetchImpl = null,
    getHeaders = () => ({ 'Content-Type': 'application/json' }),
} = {}) {
    const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);

    async function readErrorMessage(res, fallback) {
        const text = await res.text().catch(() => '');
        const trimmed = text.trim();
        if (trimmed) return trimmed.slice(0, 180);
        return `${fallback}（HTTP ${res.status}）`;
    }

    async function postJson(url, body, fallbackError) {
        const headers = { ...getHeaders() };
        if (!headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = 'application/json';
        }
        const res = await doFetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            cache: 'no-store',
        });
        if (!res.ok) {
            const err = new Error(await readErrorMessage(res, fallbackError));
            err.status = res.status;
            throw err;
        }
        return await res.json();
    }

    return {
        async discover() {
            const res = await doFetch('/api/extensions/discover', {
                method: 'GET',
                headers: { ...getHeaders() },
                cache: 'no-store',
            });
            if (!res.ok) {
                const err = new Error(await readErrorMessage(res, '获取已安装扩展列表失败'));
                err.status = res.status;
                throw err;
            }
            const data = await res.json();
            return Array.isArray(data) ? data : [];
        },
        checkVersion(extensionName, { global = false } = {}) {
            return postJson('/api/extensions/version', { extensionName, global }, '检查扩展版本失败');
        },
        install(url, { global = false, branch = '' } = {}) {
            const payload = { url, global };
            if (branch) payload.branch = branch;
            return postJson('/api/extensions/install', payload, '克隆安装扩展失败');
        },
        update(extensionName, { global = false } = {}) {
            return postJson('/api/extensions/update', { extensionName, global }, '拉取扩展更新失败');
        },
    };
}

const ROOT = '/api/plugins/wbw-stream-buffer';
const TARGET_PATH = '/api/backends/chat-completions/generate';
const PROTOCOL_VERSION = 2;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeUuid() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
        globalThis.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function base64ToBytes(b64) {
    if (typeof globalThis.atob === 'function') {
        return Uint8Array.from(globalThis.atob(b64), (ch) => ch.charCodeAt(0));
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
}

function resolveRequestPath(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.pathname;
    if (input && typeof input.url === 'string') return input.url;
    return '';
}

export function createStreamBufferClient({
    isEnabled = () => true,
    isFallbackDirect = () => true,
    targetGlobal = globalThis,
    fetchImpl = null,
    onStatusChange = () => {},
    onEvent = () => {},
    pollIntervalMs = 350,
    retryDelayMs = 1000,
    maxRetryDurationMs = 90000,
    probeTimeoutMs = 2500,
} = {}) {
    const rawFetch = fetchImpl || targetGlobal.fetch;
    const original = fetchImpl || rawFetch.bind(targetGlobal);
    let bootId = null;
    let disposed = false;
    let status = { ready: false, bootId: null, error: '尚未检测服务端组件' };

    function setStatus(next) {
        status = next;
        try {
            onStatusChange(status);
        } catch {}
    }

    async function probe() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
        try {
            const response = await original(`${ROOT}/health`, {
                cache: 'no-store',
                signal: controller.signal,
            });
            if (!response.ok) {
                bootId = null;
                setStatus({ ready: false, bootId: null, error: `未检测到服务端组件（HTTP ${response.status}）` });
                return false;
            }
            const data = await response.json();
            if (data?.version !== PROTOCOL_VERSION || typeof data.bootId !== 'string' || !data.bootId) {
                bootId = null;
                setStatus({ ready: false, bootId: null, error: '服务端组件版本不匹配，请更新 plugins/wbw-stream-buffer' });
                return false;
            }
            bootId = data.bootId;
            setStatus({ ready: true, bootId, error: '' });
            return true;
        } catch {
            bootId = null;
            setStatus({ ready: false, bootId: null, error: '未检测到服务端流式缓冲插件' });
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    async function waitRequest(url, options, signal) {
        const startedAt = Date.now();
        for (;;) {
            if (signal?.aborted) throw new DOMException('已停止', 'AbortError');
            try {
                const result = await original(url, { ...options, signal });
                if (result.status >= 500) {
                    if (Date.now() - startedAt >= maxRetryDurationMs) return result;
                    onEvent('poll_retry', `HTTP ${result.status}`);
                    await delay(retryDelayMs);
                    continue;
                }
                return result;
            } catch (error) {
                if (signal?.aborted) throw error;
                if (Date.now() - startedAt >= maxRetryDurationMs) throw error;
                onEvent('poll_retry', error?.message || 'network');
                await delay(retryDelayMs);
            }
        }
    }

    function parseStreamingPayload(input, options) {
        const urlStr = resolveRequestPath(input);
        if (!urlStr || (urlStr !== TARGET_PATH && !urlStr.endsWith(TARGET_PATH))) return null;
        if (String(options?.method || 'GET').toUpperCase() !== 'POST') return null;
        if (typeof options?.body !== 'string') return null;
        try {
            const payload = JSON.parse(options.body);
            return payload && payload.stream === true ? payload : null;
        } catch {
            return null;
        }
    }

    async function bufferedFetch(input, options, payload) {
        if (!bootId) await probe();
        if (!bootId) {
            if (isFallbackDirect()) {
                onEvent('fallback_direct', 'no_server_plugin');
                return original(input, options);
            }
            throw new Error('未检测到服务端流式缓冲插件 wbw-stream-buffer，已按严格模式阻止发送。');
        }

        const signal = options.signal;
        const id = makeUuid();
        const headers = new Headers(options.headers);
        headers.set('Content-Type', 'application/json');

        let cancelled = false;
        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            void original(`${ROOT}/cancel/${id}`, { method: 'POST', headers, keepalive: true }).catch(() => {});
        };
        signal?.addEventListener('abort', cancel, { once: true });

        const fallbackOrThrow = (reason, err) => {
            signal?.removeEventListener('abort', cancel);
            if (!signal?.aborted && isFallbackDirect()) {
                bootId = null;
                setStatus({ ready: false, bootId: null, error: reason });
                onEvent('fallback_direct', reason);
                return original(input, options);
            }
            if (signal?.aborted) cancel();
            throw err;
        };

        try {
            const start = await waitRequest(
                `${ROOT}/start`,
                { method: 'POST', headers, body: JSON.stringify({ id, payload, bootId }) },
                signal,
            );
            if (!start.ok) {
                return await fallbackOrThrow(`缓冲启动失败 (${start.status})`, new Error(`缓冲任务启动失败 (${start.status})`));
            }
            const started = await start.json();
            if (started?.bootId !== bootId) {
                return await fallbackOrThrow('酒馆服务已重启', new Error('酒馆服务重启，请重试发送'));
            }

            let offset = 0;
            let first = null;
            async function poll() {
                const response = await waitRequest(
                    `${ROOT}/poll/${id}?offset=${offset}`,
                    { cache: 'no-store' },
                    signal,
                );
                if (!response.ok) throw new Error(`缓冲任务不可用 (${response.status})`);
                const data = await response.json();
                if (data?.bootId !== bootId) throw new Error('酒馆服务已重启，缓冲结果已丢失');
                return data;
            }

            while (!first?.status) {
                first = await poll();
                if (first.state !== 'running' && first.state !== 'done' && !first.status) {
                    throw new Error(`模型流连接中断 (${first.state})`);
                }
                if (!first.status) await delay(pollIntervalMs);
            }

            const httpStatus = first.status;
            const contentType = first.contentType || 'text/event-stream';
            let terminalError = null;
            const stream = new ReadableStream({
                async pull(controller) {
                    try {
                        if (terminalError) throw terminalError;
                        for (;;) {
                            const data = first || (await poll());
                            first = null;
                            if (data.data) {
                                const bytes = base64ToBytes(data.data);
                                if (data.offset !== offset + bytes.length) {
                                    throw new Error('缓冲数据顺序不一致');
                                }
                                offset = data.offset;
                                controller.enqueue(bytes);
                            }
                            if (data.state === 'done') {
                                signal?.removeEventListener('abort', cancel);
                                controller.close();
                                onEvent('buffered_complete');
                                void original(`${ROOT}/ack/${id}`, { method: 'POST', headers, keepalive: true }).catch(() => {});
                                return;
                            }
                            if (data.state !== 'running') {
                                terminalError = Object.assign(new Error(`模型流连接中断 (${data.state})`), { uncertain: true });
                                onEvent('stream_error', data.state);
                                if (!data.data) throw terminalError;
                                return;
                            }
                            if (data.data) return;
                            await delay(pollIntervalMs);
                        }
                    } catch (error) {
                        signal?.removeEventListener('abort', cancel);
                        if (!signal?.aborted) onEvent('stream_error', error?.message || 'stream_failed');
                        controller.error(error);
                    }
                },
                cancel() {
                    signal?.removeEventListener('abort', cancel);
                    cancel();
                },
            });

            return new Response(stream, {
                status: httpStatus,
                headers: { 'content-type': contentType },
            });
        } catch (error) {
            signal?.removeEventListener('abort', cancel);
            if (signal?.aborted) cancel();
            onEvent('stream_error', error?.message || 'start_failed');
            throw error;
        }
    }

    const wrapper = (input, options = {}) => {
        if (disposed || !isEnabled()) return original(input, options);
        const payload = parseStreamingPayload(input, options);
        if (!payload) return original(input, options);
        return bufferedFetch(input, options, payload);
    };

    if (!fetchImpl && typeof targetGlobal.fetch === 'function') {
        targetGlobal.fetch = wrapper;
    }

    return {
        probe,
        getStatus: () => ({ ...status }),
        wrapper,
        dispose() {
            disposed = true;
            if (!fetchImpl && targetGlobal.fetch === wrapper) {
                targetGlobal.fetch = rawFetch;
            }
        },
    };
}

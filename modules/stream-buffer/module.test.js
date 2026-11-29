import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createWorkbenchKernel } from '../../core/kernel.js';
import { createWorldbookService } from '../../core/worldbook-service.js';
import { runWorkTurn } from '../../work-turn.js';
import { exit as exitBufferPlugin, init as initBufferPlugin, PROTOCOL_VERSION, readChunksFromOffset } from '../../server-plugins/wbw-stream-buffer/index.mjs';
import { createStreamBufferClient } from './client.js';

function createRouterHarness() {
    const routes = [];
    const register = (method) => (pattern, handler) => {
        const paramNames = [];
        const regexStr = pattern.replace(/:([A-Za-z0-9_]+)/g, (_m, name) => {
            paramNames.push(name);
            return '([^/]+)';
        });
        routes.push({ method, regex: new RegExp(`^${regexStr}$`), paramNames, handler });
    };
    return {
        router: {
            get: register('GET'),
            post: register('POST'),
        },
        dispatch(method, subPath, req, res) {
            for (const route of routes) {
                if (route.method !== method) continue;
                const match = subPath.match(route.regex);
                if (!match) continue;
                req.params = {};
                route.paramNames.forEach((name, i) => {
                    req.params[name] = decodeURIComponent(match[i + 1]);
                });
                return route.handler(req, res);
            }
            res.statusCode = 404;
            res.end('Not Found');
        },
    };
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            try { resolve(raw ? JSON.parse(raw) : {}); }
            catch (err) { reject(err); }
        });
        req.on('error', reject);
    });
}

async function startPluginServer(backendHandler) {
    const { router, dispatch } = createRouterHarness();
    initBufferPlugin(router);

    const server = http.createServer(async (req, res) => {
        const urlObj = new URL(req.url, 'http://127.0.0.1');
        if (urlObj.pathname === '/api/backends/chat-completions/generate' && req.method === 'POST') {
            return backendHandler(req, res);
        }
        if (urlObj.pathname.startsWith('/api/plugins/wbw-stream-buffer/')) {
            const subPath = urlObj.pathname.slice('/api/plugins/wbw-stream-buffer'.length);
            req.query = Object.fromEntries(urlObj.searchParams.entries());
            req.user = { profile: { handle: 'test-user' } };
            if (req.method === 'POST') req.body = await readJsonBody(req);
            res.status = (code) => { res.statusCode = code; return res; };
            res.json = (obj) => {
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify(obj));
            };
            res.sendStatus = (code) => {
                res.statusCode = code;
                res.end();
            };
            return dispatch(req.method, subPath, req, res);
        }
        res.statusCode = 404;
        res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        async close() {
            exitBufferPlugin();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

test('readChunksFromOffset 增量切片只返回未读字节', () => {
    const chunks = [
        { start: 0, buf: Buffer.from('hello ') },
        { start: 6, buf: Buffer.from('world!') },
    ];
    assert.equal(readChunksFromOffset(chunks, 12, 0).toString(), 'hello world!');
    assert.equal(readChunksFromOffset(chunks, 12, 6).toString(), 'world!');
    assert.equal(readChunksFromOffset(chunks, 12, 8).toString(), 'rld!');
    assert.equal(readChunksFromOffset(chunks, 12, 12).length, 0);
});

test('服务端缓冲透传模型 length 截断且放行非 OpenAI 来源与并发，并从弱网 poll 波动中完整恢复', async () => {
    let backendMode = 'length_truncate';
    let concurrentActive = 0;
    let maxConcurrentSeen = 0;

    const srv = await startPluginServer(async (req, res) => {
        await readJsonBody(req);
        if (backendMode === 'socket_drop') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"half"}}]}\n\n');
            setTimeout(() => req.socket.destroy(), 20);
            return;
        }
        if (backendMode === 'concurrent') {
            concurrentActive += 1;
            maxConcurrentSeen = Math.max(maxConcurrentSeen, concurrentActive);
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n');
            setTimeout(() => {
                concurrentActive -= 1;
                res.end('data: {"choices":[{"delta":{"content":"part2"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
            }, 60);
            return;
        }
        // length_truncate: 故意以 finish_reason: length 结束且省略 [DONE]
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n');
        setTimeout(() => {
            res.end('data: {"choices":[{"delta":{"content":"被模型length截断"},"finish_reason":"length"}]}\n\n');
        }, 25);
    });

    try {
        let injectedPollFailures = 0;
        const events = [];
        const networkFlakyFetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.includes('/poll/') && injectedPollFailures < 2) {
                injectedPollFailures += 1;
                throw new TypeError('simulated network hiccup');
            }
            const target = url.startsWith('http') ? url : `${srv.baseUrl}${url}`;
            return await globalThis.fetch(target, init);
        };

        const mockGlobal = { fetch: networkFlakyFetch };
        const client = createStreamBufferClient({
            targetGlobal: mockGlobal,
            pollIntervalMs: 15,
            retryDelayMs: 10,
            onEvent: (kind) => events.push(kind),
        });

        assert.equal(await client.probe(), true);
        assert.equal(client.getStatus().ready, true);

        // 1. makersuite 来源 + finish_reason: length 截断 + poll 两次网络抖动，最终完整收到全部字节
        const res1 = await mockGlobal.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stream: true, chat_completion_source: 'makersuite', messages: [] }),
        });
        assert.equal(res1.status, 200);
        const body1 = await res1.text();
        assert.match(body1, /第一段/);
        assert.match(body1, /被模型length截断/);
        assert.ok(events.filter((e) => e === 'poll_retry').length >= 2);
        assert.ok(events.includes('buffered_complete'));

        // 2. 单用户 2 路并发请求均放行
        backendMode = 'concurrent';
        const [rA, rB] = await Promise.all([
            mockGlobal.fetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: true, chat_completion_source: 'claude', id: 'a' }),
            }).then((r) => r.text()),
            mockGlobal.fetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: true, chat_completion_source: 'openrouter', id: 'b' }),
            }).then((r) => r.text()),
        ]);
        assert.match(rA, /part2/);
        assert.match(rB, /part2/);
        assert.equal(maxConcurrentSeen, 2);

        // 3. 真实底层传输异常（socket 强行断开）应抛出中断错误
        backendMode = 'socket_drop';
        const resDrop = await mockGlobal.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stream: true, chat_completion_source: 'openai' }),
        });
        await assert.rejects(() => resDrop.text(), /模型流连接中断/);

        client.dispose();
        assert.equal(mockGlobal.fetch, networkFlakyFetch);
        assert.equal(PROTOCOL_VERSION, 2);
    } finally {
        await srv.close();
    }
});

test('kernel 生命周期、未安装服务端插件自动回退直连与严格模式、关闭后恢复 fetch', async () => {
    const extensionSettings = {
        worldbook_workbench: { enabled: false, book: '', mode: 'direct', modules: {}, moduleData: {} },
    };
    let directCalls = 0;
    const baseFetch = async (url) => {
        if (String(url).includes('/health')) return { ok: false, status: 404 };
        directCalls += 1;
        return new Response('data: {"choices":[{"delta":{"content":"direct"}}]}\n\n', { status: 200 });
    };
    const targetGlobal = { fetch: baseFetch };
    let loadCount = 0;

    const kernel = createWorkbenchKernel({
        getSettings: () => extensionSettings.worldbook_workbench,
        saveSettings: () => {},
        onStateChange: () => {},
        host: {
            onEvent: () => {},
            offEvent: () => {},
            registerFunctionTool: () => {},
            unregisterFunctionTool: () => {},
            worldbook: createWorldbookService({ read: async () => ({ entries: {} }), save: async () => {}, createEntry: () => ({}), getNames: () => [] }),
            runWorkTurn,
            hostApis: {
                streamBufferTargetGlobal: targetGlobal,
                streamBufferPollMs: 10,
                streamBufferRetryMs: 10,
            },
            getContext: () => ({ extensionSettings }),
        },
    });

    kernel.registerModule({
        id: 'stream_buffer',
        title: '流式防断流',
        defaultEnabled: false,
        load: async () => {
            loadCount += 1;
            return await import('./index.js');
        },
    });

    await kernel.start();
    assert.equal(loadCount, 0);
    assert.equal(targetGlobal.fetch, baseFetch);

    // 启用后缺少服务端插件 -> 自动回退直连
    assert.equal(await kernel.setModuleEnabled('stream_buffer', true), true);
    assert.notEqual(targetGlobal.fetch, baseFetch);
    assert.equal(globalThis.__wbwStreamBufferActive, true);

    const fallbackRes = await targetGlobal.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({ stream: true }),
    });
    assert.match(await fallbackRes.text(), /direct/);
    assert.equal(directCalls, 1);
    const inst = kernel.getActiveInstances().find((x) => x.id === 'stream_buffer')?.instance;
    assert.equal(inst.getStats().fallbackCount, 1);

    // 关闭回退直连（严格模式）-> 阻止发送并报错
    extensionSettings.worldbook_workbench.moduleData.stream_buffer.fallbackDirect = false;
    await assert.rejects(
        () => targetGlobal.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ stream: true }),
        }),
        /未检测到服务端流式缓冲插件/,
    );

    // 关闭模块 -> 恢复 fetch 与清理全局状态
    await kernel.setModuleEnabled('stream_buffer', false);
    assert.equal(targetGlobal.fetch, baseFetch);
    assert.equal(globalThis.__wbwStreamBufferActive, undefined);
});

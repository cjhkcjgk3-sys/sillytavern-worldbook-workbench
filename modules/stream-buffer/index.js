import { createStreamBufferClient } from './client.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const settings = modCtx.getModuleSettings();
    if (typeof settings.enabled !== 'boolean') settings.enabled = true;
    if (typeof settings.fallbackDirect !== 'boolean') settings.fallbackDirect = true;

    const stats = {
        protectedCount: 0,
        retryCount: 0,
        fallbackCount: 0,
        errorCount: 0,
    };

    let panelEl = null;

    function syncActiveFlag() {
        globalThis.__wbwStreamBufferActive = modCtx.isCurrent() && Boolean(settings.enabled);
    }

    let client = null;

    function renderUI(statusMsg = '') {
        if (!panelEl || !modCtx.isCurrent()) return;
        const badge = panelEl.querySelector('[data-sb-badge]');
        const enabledInput = panelEl.querySelector('[data-sb-enabled]');
        const fallbackInput = panelEl.querySelector('[data-sb-fallback]');
        const statsNode = panelEl.querySelector('[data-sb-stats]');
        const statusNode = panelEl.querySelector('[data-sb-status]');

        if (enabledInput) enabledInput.checked = Boolean(settings.enabled);
        if (fallbackInput) fallbackInput.checked = Boolean(settings.fallbackDirect);

        const health = client?.getStatus?.() || { ready: false, error: '尚未检测' };
        if (badge) {
            if (!settings.enabled) {
                badge.dataset.tone = 'muted';
                badge.textContent = '○ 已暂停保护';
            } else if (health.ready) {
                badge.dataset.tone = 'ok';
                badge.textContent = '✓ 服务端缓冲已就绪';
            } else if (settings.fallbackDirect) {
                badge.dataset.tone = 'warn';
                badge.textContent = '⚠ 未检测到服务端插件（自动直连）';
            } else {
                badge.dataset.tone = 'danger';
                badge.textContent = '✗ 未检测到服务端插件（严格模式）';
            }
        }

        if (statsNode) {
            statsNode.textContent = `本次会话：已保护完成 ${stats.protectedCount} 次 · 弱网重连 ${stats.retryCount} 次 · 回退直连 ${stats.fallbackCount} 次 · 传输异常 ${stats.errorCount} 次`;
        }
        if (statusNode && statusMsg) {
            statusNode.textContent = statusMsg;
        }
    }

    syncActiveFlag();

    client = createStreamBufferClient({
        isEnabled: () => modCtx.isCurrent() && Boolean(settings.enabled),
        isFallbackDirect: () => Boolean(settings.fallbackDirect),
        fetchImpl: modCtx.hostApis?.streamBufferFetchImpl ?? null,
        targetGlobal: modCtx.hostApis?.streamBufferTargetGlobal ?? globalThis,
        pollIntervalMs: modCtx.hostApis?.streamBufferPollMs ?? 350,
        retryDelayMs: modCtx.hostApis?.streamBufferRetryMs ?? 1000,
        maxRetryDurationMs: modCtx.hostApis?.streamBufferMaxRetryMs ?? 90000,
        onStatusChange: () => renderUI(),
        onEvent: (kind) => {
            if (kind === 'buffered_complete') {
                stats.protectedCount += 1;
                modCtx.track?.('buffered_complete');
            } else if (kind === 'poll_retry') {
                stats.retryCount += 1;
                modCtx.track?.('poll_retry');
            } else if (kind === 'fallback_direct') {
                stats.fallbackCount += 1;
                modCtx.track?.('fallback_direct');
            } else if (kind === 'stream_error') {
                stats.errorCount += 1;
            }
            renderUI();
        },
    });

    if (hasDom) {
        panelEl = el('div', 'wbw-module-panel');
        panelEl.dataset.modulePanel = modCtx.id;
        panelEl.innerHTML = `<div class="wbw-card">
                <div class="wbw-module-row-head">
                    <strong>流式防断流（全局网络波动保护）</strong>
                    <span class="wbw-badge" data-tone="muted" data-sb-badge>⏳ 检测中…</span>
                </div>
                <label class="checkbox_label"><input type="checkbox" data-sb-enabled>启用全局流式防断流（普通聊天与角色卡批量均生效）</label>
                <label class="checkbox_label"><input type="checkbox" data-sb-fallback>服务端未就绪时自动回退直连（推荐，避免中断聊天）</label>
                <small class="wbw-muted-text" data-sb-stats></small>
                <div class="wbw-actions">
                    <button type="button" class="menu_button" data-sb-probe>重新检测服务端组件</button>
                </div>
                <div class="wbw-status" data-sb-status role="status"></div>
            </div>
            <div class="wbw-card">
                <details class="wbw-record">
                    <summary>服务端组件安装与边界说明</summary>
                    <small class="wbw-muted-text">1. 本功能仅处理浏览器/手机到酒馆之间的网络波动与页面暂停断流；模型自身输出上限截断（如 length）会原样透传给酒馆，不做干预。</small>
                    <small class="wbw-muted-text">2. 若需真正启用内存续拉，请将工作台目录中的 server-plugins/wbw-stream-buffer 复制到酒馆 plugins/ 下，在 config.yaml 开启 enableServerPlugins: true 并重启酒馆。</small>
                    <small class="wbw-muted-text">3. 需配合酒馆「流式输出」使用；所有接口来源（OpenAI、自定义反代、Vertex、AI Studio 等）均可走同一通道，最多支持单用户 4 路并发。</small>
                </details>
            </div>`;

        panelEl.querySelector('[data-sb-enabled]')?.addEventListener('change', (e) => {
            settings.enabled = Boolean(e.target.checked);
            syncActiveFlag();
            modCtx.saveSettings?.();
            modCtx.track?.(settings.enabled ? 'enable_buffer' : 'pause_buffer');
            renderUI(settings.enabled ? '已开启全局流式防断流。' : '已暂停流式防断流，聊天将直连酒馆。');
        });

        panelEl.querySelector('[data-sb-fallback]')?.addEventListener('change', (e) => {
            settings.fallbackDirect = Boolean(e.target.checked);
            modCtx.saveSettings?.();
            renderUI(settings.fallbackDirect ? '服务端不可用时将自动回退直连。' : '已开启严格模式：服务端未就绪时将阻止发送。');
        });

        panelEl.querySelector('[data-sb-probe]')?.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
                const ok = await client.probe();
                renderUI(ok ? '服务端流式缓冲组件已就绪（协议 v2）。' : (client.getStatus().error || '未检测到服务端组件。'));
            } finally {
                btn.disabled = false;
            }
        });

        modCtx.mountPanel(panelEl);
        renderUI();
    }

    void client.probe();

    return {
        element: panelEl,
        client,
        getStats: () => ({ ...stats }),
        onPopupOpen: () => {
            if (!modCtx.isCurrent()) return;
            void client.probe();
            renderUI();
        },
        unmount: () => {
            client.dispose();
            delete globalThis.__wbwStreamBufferActive;
            panelEl?.remove();
            panelEl = null;
        },
    };
}

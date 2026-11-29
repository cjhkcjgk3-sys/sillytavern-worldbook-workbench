import { WorldbookService } from './host.js';
import { UpdaterWindow } from './ui.js';

const BACKUP_STORAGE_KEY = 'st-worldbook-updater.temp-backups';

function detectStandaloneUpdater() {
    if (typeof document === 'undefined') return false;
    return Boolean(document.querySelector('#st-worldbook-updater-launcher, #st-worldbook-updater-window'));
}

function countTempBackups(storage) {
    try {
        const raw = storage?.getItem?.(BACKUP_STORAGE_KEY);
        if (!raw) return 0;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return 0;
        const now = Date.now();
        return parsed.filter(item => item && (!item.expiresAt || item.expiresAt > now)).length;
    } catch {
        return 0;
    }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    if (detectStandaloneUpdater()) {
        throw new Error('检测到独立版「世界书更新器」正在运行，请先在酒馆扩展管理中禁用独立版并刷新后再启用工作台内置模块。');
    }

    let service = null;
    let windowView = null;
    let panelEl = null;

    function ensureService() {
        if (!service) {
            service = modCtx.hostApis?.worldbookUpdaterService ?? new WorldbookService();
            if (typeof service.updateDirect === 'function' && !service.__wbwTracked) {
                const origUpdateDirect = service.updateDirect.bind(service);
                service.updateDirect = async (...args) => {
                    const res = await origUpdateDirect(...args);
                    if (res?.changed !== false) modCtx.track?.('save_update');
                    return res;
                };
                service.__wbwTracked = true;
            }
        }
        return service;
    }

    modCtx.signal.addEventListener('abort', () => {
        try { service?.close?.(); } catch {}
    }, { once: true });

    function setStatus(message) {
        if (!panelEl || !modCtx.isCurrent()) return;
        const statusNode = panelEl.querySelector('[data-updater-status]');
        if (statusNode) statusNode.textContent = message;
    }

    function renderPanelStatus() {
        if (!panelEl || !modCtx.isCurrent()) return;
        const badge = panelEl.querySelector('[data-updater-badge]');
        const meta = panelEl.querySelector('[data-updater-meta]');
        const isOpen = Boolean(windowView?.dialog?.open);
        if (badge) {
            badge.dataset.tone = isOpen ? 'ok' : 'muted';
            badge.textContent = isOpen ? '✓ 对照窗口已打开' : '○ 待打开';
        }
        if (meta) {
            const bookText = windowView?.books?.length
                ? `已载入 ${windowView.books.length} 本世界书`
                : '首次打开时自动读取世界书列表';
            const backupCount = countTempBackups(modCtx.hostApis?.storage ?? globalThis.localStorage);
            meta.textContent = `${bookText} · 临时备份 ${backupCount} 份`;
        }
    }

    function ensureWindow() {
        if (!hasDom) return null;
        if (!windowView || windowView.disposed) {
            windowView = new UpdaterWindow(ensureService());
            windowView.dialog?.addEventListener('close', () => renderPanelStatus());
        }
        return windowView;
    }

    async function openWindow({ forceReload = false } = {}) {
        modCtx.assertCurrent();
        const view = ensureWindow();
        if (!view) return;
        modCtx.track?.(forceReload ? 'reload_books' : 'open_window');
        setStatus('');
        await view.open();
        if (forceReload && modCtx.isCurrent() && !view.disposed && typeof view.reload === 'function') {
            await view.run(() => view.reload());
        }
        renderPanelStatus();
    }

    if (hasDom) {
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
        panelEl = el('div', 'wbw-module-panel');
        panelEl.dataset.modulePanel = modCtx.id;
        panelEl.innerHTML = `<div class="wbw-card">
                <div class="wbw-updater-head">
                    <strong>世界书更新器</strong>
                    <span class="wbw-badge" data-tone="muted" data-updater-badge>○ 待打开</span>
                </div>
                <small class="wbw-muted-text" data-updater-meta></small>
                <ul class="wbw-updater-list">
                    <li>母本与目标书左右对照配对（支持酒馆世界书或本地 JSON 文件）</li>
                    <li>支持按名单批量更新、批量查重合并/删除与条目设置批量同步</li>
                    <li>写入前自动校验原书快照、回读核验并同步酒馆缓存</li>
                </ul>
                <div class="wbw-actions">
                    <button type="button" class="menu_button" data-updater-open>打开左右对照更新窗口</button>
                    <button type="button" class="menu_button" data-updater-reload>重新载入列表并打开</button>
                </div>
                <div class="wbw-status" data-updater-status role="status"></div>
            </div>`;

        const bindOpenButton = (selector, forceReload) => {
            const btn = panelEl.querySelector(selector);
            btn?.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    await openWindow({ forceReload });
                } catch (error) {
                    setStatus(error?.message || '对照窗口无法打开。');
                } finally {
                    btn.disabled = false;
                }
            });
        };
        bindOpenButton('[data-updater-open]', false);
        bindOpenButton('[data-updater-reload]', true);

        modCtx.mountPanel(panelEl);
        renderPanelStatus();
    }

    return {
        element: panelEl,
        openWindow,
        getService: () => ensureService(),
        getWindow: () => windowView,
        onPopupOpen: () => {
            if (modCtx.isCurrent()) renderPanelStatus();
        },
        unmount: () => {
            try { windowView?.destroy(); } catch {}
            windowView = null;
            try { service?.close?.(); } catch {}
            service = null;
            panelEl?.remove();
            panelEl = null;
        },
    };
}

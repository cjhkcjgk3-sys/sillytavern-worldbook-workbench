import { supportedVersion, isCompatibleVersion } from './core.js';
import { Manager } from './controller.js';
import { createAdapter } from './host-adapter.js';
import { isReply } from './timeline.js';
import { openPreSendConfirmDialog } from './confirm-dialog.js';
import { mountUI, renderFloorInspectionView } from './ui.js';

function detectStandaloneSwitchManager() {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('#worldbook_switch_manager_wand_container, #worldbook_switch_manager_storage')) {
        return true;
    }
    return [...document.querySelectorAll('#worldbook-switch-manager')].some(
        el => !el.closest('#worldbook-workbench'),
    );
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    if (detectStandaloneSwitchManager()) {
        throw new Error('检测到独立版「世界书自动开关管理器」正在运行，请先在酒馆扩展管理中禁用独立版并刷新后再启用工作台内置模块。');
    }

    let adapter = modCtx.hostApis?.worldbookSwitchAdapter ?? null;
    let hostVersion = modCtx.hostApis?.worldbookSwitchHostVersion ?? '';

    if (!adapter) {
        if (typeof fetch === 'function') {
            try {
                const response = await fetch('/version');
                if (!modCtx.isCurrent()) return {};
                if (response.ok) {
                    const version = await response.json();
                    if (!modCtx.isCurrent()) return {};
                    hostVersion = version?.pkgVersion ?? '';
                    if (hostVersion && !supportedVersion(hostVersion)) {
                        if (!isCompatibleVersion(hostVersion)) {
                            throw new Error(`当前版本 ${hostVersion} 过低；世界书自动开关模块需要 SillyTavern 1.18.0 或更高版本。`);
                        }
                        console.warn(`世界书自动开关模块：当前酒馆版本 (${hostVersion}) 未在 1.18/1.19 正式版核对列表中，将尝试通过能力契约检查进行兼容运行。`);
                    }
                }
            } catch (err) {
                if (err?.message?.includes('需要 SillyTavern 1.18.0')) throw err;
            }
        }

        const [wi, regex, openai] = await Promise.all([
            import('/scripts/world-info.js'),
            import('/scripts/extensions/regex/engine.js'),
            import('/scripts/openai.js'),
        ]);
        if (!modCtx.isCurrent()) return {};

        if (!Array.isArray(wi.selected_world_info)
            || typeof wi.world_info !== 'object'
            || !wi.world_info_position
            || typeof regex.getRegexedString !== 'function'
            || typeof regex.getRegexScripts !== 'function') {
            throw new Error('原生世界书模块与支持版本不一致。');
        }
        adapter = createAdapter(wi, regex, openai);
    }

    let ui = null;
    let panelEl = null;
    const floorBar = modCtx.hostApis?.floorBar ?? null;

    const manager = new Manager(
        () => modCtx.getHostContext(),
        adapter,
        () => {
            if (!modCtx.isCurrent()) return;
            ui?.render();
            floorBar?.scheduleRender?.(20);
        },
        {
            onEvent: modCtx.onEvent,
            isCurrent: modCtx.isCurrent,
            track: modCtx.track,
            storage: modCtx.hostApis?.storage ?? globalThis.localStorage,
            confirmBeforeSend: modCtx.hostApis?.confirmBeforeSend ?? (hasDom ? openPreSendConfirmDialog : null),
        },
    );
    manager.hostVersion = hostVersion;
    manager.start();

    floorBar?.registerProvider?.(
        modCtx.id,
        ({ mesId, message }) => {
            if (manager.settings.showFloorDetail === false || !isReply(message)) return null;
            const info = manager.inspectFloor(mesId);
            if (!info || !info.hasRecord) return null;
            if (info.legacy) {
                return {
                    label: `世界书 注入${info.confirmed.length} (旧记录)`,
                    tone: 'muted',
                    title: '点击查看该楼层的世界书注入记录（旧版记录无跳过名单）',
                    renderDrawer: container => container.append(renderFloorInspectionView(info, { manager })),
                };
            }
            const skipped = info.capSkipped.length + info.aiBelowMin.length;
            const parts = [`注入${info.confirmed.length}`];
            const segments = [{ text: '世界书' }, { text: `注入${info.confirmed.length}`, kind: 'inject' }];
            if (skipped > 0 || info.capOn) { parts.push(`跳过${skipped}`); segments.push({ text: `跳过${skipped}`, kind: 'quota' }); }
            if (info.unconfirmed.length > 0) { parts.push(`待确认${info.unconfirmed.length}`); segments.push({ text: `待确认${info.unconfirmed.length}`, kind: 'pending' }); }
            if (info.preFiltered.length > 0) { parts.push(`冷却/冻结${info.preFiltered.length}`); segments.push({ text: `冷却/冻结${info.preFiltered.length}`, kind: 'cool' }); }
            if (info.keptAlive?.length > 0) { parts.push(`留场${info.keptAlive.length}`); segments.push({ text: `留场${info.keptAlive.length}`, kind: 'inject' }); }
            if (info.confirmCancelled?.length > 0) { parts.push(`取消${info.confirmCancelled.length}`); segments.push({ text: `取消${info.confirmCancelled.length}`, kind: 'pending' }); }
            if (info.status !== 'ok') { parts.push('部分未知'); segments.push({ text: '部分未知', kind: 'unknown' }); }
            return {
                label: `世界书 ${parts.join(' · ')}`,
                segments,
                tone: info.status !== 'ok' || info.unconfirmed.length > 0 ? 'warn' : (info.confirmed.length > 0 ? 'ok' : 'muted'),
                title: '点击展开本楼世界书注入、跳过与冷却/冻结明细',
                renderDrawer: container => container.append(renderFloorInspectionView(info, { manager })),
            };
        },
        modCtx.signal,
    );

    if (hasDom) {
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
        panelEl = document.createElement('div');
        panelEl.className = 'wbw-module-panel';
        panelEl.dataset.modulePanel = modCtx.id;
        modCtx.mountPanel(panelEl);
        ui = mountUI(manager, panelEl, { open: true, inPopup: true, embedded: true });
    }

    return {
        element: panelEl,
        manager,
        ui,
        onPopupOpen: () => {
            if (!modCtx.isCurrent()) return;
            void manager.refresh();
            ui?.render();
        },
        unmount: () => {
            manager.stop();
            ui?.destroy();
            ui = null;
            panelEl?.remove();
            panelEl = null;
        },
    };
}

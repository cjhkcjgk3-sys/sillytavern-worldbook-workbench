import { supportedVersion, isCompatibleVersion } from './core.js';
import { Manager } from './controller.js';
import { createAdapter } from './host-adapter.js';
import { mountUI } from './ui.js';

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

    const manager = new Manager(
        () => modCtx.getHostContext(),
        adapter,
        () => { if (modCtx.isCurrent()) ui?.render(); },
        {
            onEvent: modCtx.onEvent,
            isCurrent: modCtx.isCurrent,
            track: modCtx.track,
        },
    );
    manager.hostVersion = hostVersion;
    manager.start();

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

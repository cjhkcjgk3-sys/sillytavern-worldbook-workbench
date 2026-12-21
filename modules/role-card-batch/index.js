import { createRoleBatchHost } from './src/host/runtime.js';
import { initNovelUI } from './src/novel/runtime.js';

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    if (hasDom && document.querySelector('#rcb-container')) {
        throw new Error('检测到独立版「角色卡批量生成器」已启用，请先在扩展管理中停用独立版并刷新后再开启此模块。');
    }

    let panelEl = null;
    if (hasDom) {
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
        panelEl = document.createElement('div');
        panelEl.className = 'wbw-module-panel wbw-embedded-rcb';
        panelEl.dataset.modulePanel = modCtx.id;
        modCtx.mountPanel(panelEl);
    }

    const host = modCtx.hostApis?.roleBatchHost ?? (await createRoleBatchHost());
    const novelUI = initNovelUI(host, {
        mountTarget: panelEl,
        registerInterceptor: handler => modCtx.registerInterceptor(handler, { priority: 200 }),
        portraitsBridge: modCtx.hostApis?.portraitsBridge ?? null,
    });

    await novelUI.ready;

    if (!modCtx.isCurrent()) {
        novelUI.dispose();
        panelEl?.remove();
        return {};
    }

    if (hasDom && panelEl) {
        const drawerContent = panelEl.querySelector('#rcb-container > .inline-drawer > .inline-drawer-content');
        if (drawerContent) drawerContent.style.display = 'block';
    }

    return {
        element: panelEl,
        novelUI,
        unmount: () => {
            novelUI.dispose();
            panelEl?.remove();
            panelEl = null;
        },
    };
}

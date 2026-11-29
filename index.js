import { chat_completion_sources, createGenerationParameters, getChatCompletionModel, oai_settings } from '/scripts/openai.js';
import { ToolManager } from '/scripts/tool-calling.js';
import { createWorldInfoEntry } from '/scripts/world-info.js'; // SillyTavern 1.19.0 host API
import { createWorkbenchKernel } from './core/kernel.js';
import { attachPopupResize } from './core/popup-shell.js';
import { createWorldbookService } from './core/worldbook-service.js';
import { runWorkTurn } from './work-turn.js';

const ID = 'worldbook_workbench';
const INTERCEPTOR = 'worldbookWorkbench_interceptGeneration';
const MODULES_TAB_ID = '__modules__';

let root;
let hostStage;
let menuEntry;
let openPopup;
let kernel;
let activeTab = null;
let savedPopupSize = null;

const ctx = () => SillyTavern.getContext();

const settings = () => {
    const all = ctx().extensionSettings;
    all[ID] ??= { enabled: false, book: '', mode: 'direct' };
    return all[ID];
};

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

async function readBook(name) {
    const response = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ name }),
        cache: 'no-store',
    });
    if (!response.ok) throw new Error(`读取世界书失败（${response.status}）。`);
    return await response.json();
}

async function saveBook(name, book) {
    await ctx().saveWorldInfo(name, book, true);
}

async function fetchChatCompletions(generate_data, signal) {
    const response = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify(generate_data),
        signal,
    }).catch(error => {
        signal.throwIfAborted();
        throw new Error('连接模型接口时发生网络错误。', { cause: error });
    });
    if (!response.ok) throw new Error(`模型接口请求失败（HTTP ${response.status}）。`);
    const data = await response.json().catch(error => {
        signal.throwIfAborted();
        throw new Error('模型接口未返回有效的 JSON。', { cause: error });
    });
    if (data.error || !data.choices?.[0]?.message) throw new Error('模型接口没有返回可用结果。');
    return data.choices[0].message;
}

function createKernelInstance() {
    const c = ctx();
    const worldbook = createWorldbookService({
        read: readBook,
        save: saveBook,
        createEntry: createWorldInfoEntry,
        getNames: () => ctx().getWorldInfoNames(),
    });
    const hostApis = {
        createWorldInfoEntry,
        getOpenAIApi: () => structuredClone({ ...oai_settings, stream_openai: false, n: 1 }),
        getChatCompletionModel,
        isChatCompletionSourceSupported: source => [chat_completion_sources.OPENAI, chat_completion_sources.CUSTOM].includes(source),
        isToolCallingSupported: (api, model) => ToolManager.isToolCallingSupported(api, model),
        createGenerationParameters,
        invokeFunctionTool: (name, args) => ToolManager.invokeFunctionTool(name, args),
        fetchChatCompletions,
        storage: globalThis.localStorage,
    };

    const instance = createWorkbenchKernel({
        host: {
            onEvent: (event, handler) => c.eventSource.on(event, handler),
            offEvent: (event, handler) => c.eventSource.removeListener(event, handler),
            registerFunctionTool: tool => ctx().registerFunctionTool(tool),
            unregisterFunctionTool: name => ctx().unregisterFunctionTool(name),
            mountPanel: (_id, elNode) => {
                const slots = root?.querySelector('[data-module-slots]');
                if (slots && elNode && elNode.parentElement !== slots) slots.append(elNode);
            },
            unmountPanel: (_id, elNode) => {
                elNode?.remove();
            },
            loadStyle: (id, href) => {
                if (typeof document === 'undefined') return;
                const existing = [...document.head.querySelectorAll(`link[data-wbw-module-css="${id}"]`)].some(
                    link => link.getAttribute('href') === href || link.href === href,
                );
                if (existing) return;
                const link = document.createElement('link');
                link.rel = 'stylesheet';
                link.href = href;
                link.dataset.wbwModuleCss = id;
                document.head.appendChild(link);
            },
            unloadStyle: (id, href) => {
                if (typeof document === 'undefined') return;
                for (const link of document.head.querySelectorAll(`link[data-wbw-module-css="${id}"]`)) {
                    if (!href || link.getAttribute('href') === href || link.href === href) link.remove();
                }
            },
            worldbook,
            runWorkTurn,
            hostApis,
            getContext: ctx,
        },
        getSettings: settings,
        saveSettings: () => ctx().saveSettingsDebounced(),
        onStateChange: () => renderKernelUI(),
    });

    instance.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        tabLabel: '世界书编辑',
        description: '搜索、读取、修改或新建世界书条目，支持两楼工作模式、审批确认与撤销。',
        defaultEnabled: true,
        load: () => import('./modules/worldbook-editor/index.js'),
    });

    instance.registerModule({
        id: 'role_card_batch',
        title: '角色卡批量生成',
        tabLabel: '角色卡批量',
        description: '按名单同楼层逐条写卡、已完成名录去重、暂移队列与作品图片库匹配。',
        defaultEnabled: false,
        load: () => import('./modules/role-card-batch/index.js'),
    });

    return instance;
}

function moduleBadgeMeta(state) {
    if (state.status === 'active') return { tone: 'ok', text: '✓ 已启用' };
    if (state.status === 'loading') return { tone: 'info', text: '⏳ 加载中…' };
    if (state.status === 'error') return { tone: 'danger', text: `✗ 异常已隔离：${state.lastError || '未知错误'}` };
    return { tone: 'muted', text: '○ 已停用' };
}

function resolveActiveTab(states) {
    const activeIds = states.filter(s => s.status === 'active').map(s => s.id);
    if (activeTab === MODULES_TAB_ID) return MODULES_TAB_ID;
    if (activeTab && activeIds.includes(activeTab)) return activeTab;
    return activeIds[0] ?? MODULES_TAB_ID;
}

function switchTab(nextTab) {
    activeTab = nextTab;
    renderKernelUI();
    if (openPopup && nextTab !== MODULES_TAB_ID) {
        const matched = kernel?.getActiveInstances().find(item => item.id === nextTab);
        try { matched?.instance?.onPopupOpen?.(); } catch (err) { console.error('[工作台]', err); }
    }
}

function renderKernelUI() {
    if (!root || !kernel) return;
    const states = kernel.getModuleStates();
    const activeStates = states.filter(s => s.status === 'active');
    const currentTab = resolveActiveTab(states);
    if (activeTab && activeTab !== MODULES_TAB_ID && !activeStates.some(s => s.id === activeTab)) {
        activeTab = null;
    }

    const summary = root.querySelector('[data-module-summary]');
    if (summary) summary.textContent = `${activeStates.length}/${states.length} 已启用`;

    const tabsNode = root.querySelector('[data-workbench-tabs]');
    if (tabsNode) {
        tabsNode.replaceChildren();
        const tabs = [
            ...activeStates.map(s => ({ id: s.id, label: s.tabLabel || s.title })),
            { id: MODULES_TAB_ID, label: '模块管理' },
        ];
        for (const tab of tabs) {
            const btn = el('button', tab.label, 'wbw-tab');
            btn.type = 'button';
            btn.setAttribute('role', 'tab');
            btn.dataset.tabId = tab.id;
            const isActive = currentTab === tab.id;
            btn.dataset.active = String(isActive);
            btn.setAttribute('aria-selected', String(isActive));
            btn.addEventListener('click', () => switchTab(tab.id));
            tabsNode.append(btn);
        }
    }

    const managerSection = root.querySelector('[data-module-manager]');
    if (managerSection) managerSection.hidden = currentTab !== MODULES_TAB_ID;

    const listNode = root.querySelector('[data-module-list]');
    if (listNode) {
        listNode.replaceChildren();
        for (const mod of states) {
            const row = el('div', undefined, 'wbw-card wbw-module-row');
            const head = el('div', undefined, 'wbw-module-row-head');
            const label = el('label', undefined, 'checkbox_label');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.dataset.moduleToggle = mod.id;
            checkbox.checked = mod.enabled;
            checkbox.disabled = mod.status === 'loading';
            checkbox.addEventListener('change', async () => {
                checkbox.disabled = true;
                try {
                    await kernel.setModuleEnabled(mod.id, checkbox.checked);
                } finally {
                    checkbox.disabled = false;
                }
            });
            label.append(checkbox, el('span', mod.title));

            const badgeInfo = moduleBadgeMeta(mod);
            const badge = el('span', badgeInfo.text, 'wbw-badge');
            badge.dataset.tone = badgeInfo.tone;
            head.append(label, badge);
            row.append(head);

            if (mod.description) {
                row.append(el('small', mod.description, 'wbw-muted-text'));
            }
            if (mod.status === 'active') {
                const actions = el('div', undefined, 'wbw-module-row-actions');
                const openBtn = el('button', '进入工作区', 'menu_button');
                openBtn.type = 'button';
                openBtn.dataset.openModule = mod.id;
                openBtn.addEventListener('click', () => switchTab(mod.id));
                actions.append(openBtn);
                row.append(actions);
            }
            listNode.append(row);
        }
    }

    const slotsNode = root.querySelector('[data-module-slots]');
    if (slotsNode) {
        const activeItems = kernel.getActiveInstances().filter(item => item.instance?.element);
        const activeElements = activeItems.map(item => item.instance.element);
        for (const child of [...slotsNode.children]) {
            if (!activeElements.includes(child)) child.remove();
        }
        for (const item of activeItems) {
            const elNode = item.instance.element;
            if (elNode.parentElement !== slotsNode) {
                slotsNode.append(elNode);
                if (openPopup) {
                    try { item.instance.onPopupOpen?.(); } catch (err) { console.error('[工作台]', err); }
                }
            }
            elNode.hidden = currentTab !== item.id;
        }
    }
}

async function showWorkbench() {
    if (!root || openPopup || !kernel) return;
    document.querySelector('#options_button')?.click();
    const { Popup, POPUP_TYPE } = ctx();
    const popup = openPopup = new Popup(root, POPUP_TYPE.TEXT, '', { okButton: '完成', allowVerticalScrolling: false });
    const resizeHandle = attachPopupResize(popup.dlg, {
        initialSize: savedPopupSize,
        onSizeChange: size => { savedPopupSize = size; },
    });
    renderKernelUI();
    for (const { instance } of kernel.getActiveInstances()) {
        try { instance.onPopupOpen?.(); } catch (err) { console.error('[工作台]', err); }
    }
    try { await popup.show(); }
    finally {
        resizeHandle?.destroy();
        if (openPopup === popup) openPopup = undefined;
        if (hostStage && root && root.parentElement !== hostStage) {
            hostStage.appendChild(root);
        }
        for (const { instance } of kernel.getActiveInstances()) {
            try { instance.onPopupClose?.(); } catch {}
        }
    }
}

function mount() {
    if (!kernel || root) return;
    const menu = document.querySelector('#options .options-content');
    if (!menu) { console.error('[工作台] 找不到聊天操作菜单'); return; }
    menuEntry = el('a');
    menuEntry.dataset.worldbookWorkbench = '';
    menuEntry.tabIndex = 0;
    menuEntry.setAttribute('role', 'button');
    menuEntry.append(el('i', undefined, 'fa-lg fa-solid fa-book'), el('span', '世界书协作工作台'));
    menuEntry.addEventListener('click', event => {
        event.stopPropagation();
        void showWorkbench();
    });
    menuEntry.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            menuEntry.click();
        }
    });
    menu.prepend(menuEntry);

    hostStage = el('div');
    hostStage.id = 'wbw-host-stage';
    hostStage.hidden = true;
    document.body.appendChild(hostStage);

    root = el('div');
    root.id = 'worldbook-workbench';
    root.innerHTML = `<div class="wbw-header">
            <div class="wbw-title-row">
                <h3 class="wbw-title">工作台</h3>
                <span class="wbw-badge" data-tone="info" data-module-summary></span>
            </div>
            <div class="wbw-tabs" role="tablist" aria-label="功能模块切换" data-workbench-tabs></div>
        </div>
        <div class="wbw-body" data-workbench-body>
            <section class="wbw-module-manager" data-module-manager hidden>
                <div data-module-list class="wbw-module-list"></div>
            </section>
            <div data-module-slots class="wbw-module-slots"></div>
        </div>`;
    hostStage.appendChild(root);
    renderKernelUI();
}

export async function activate() {
    if (kernel) return;
    const c = ctx();
    const required = ['registerFunctionTool', 'unregisterFunctionTool', 'getWorldInfoNames', 'saveWorldInfo', 'getRequestHeaders'];
    const missing = required.filter(name => typeof c[name] !== 'function');
    if (missing.length) {
        console.error(`[工作台] 宿主缺少能力：${missing.join(', ')}`);
        return;
    }
    kernel = createKernelInstance();
    globalThis[INTERCEPTOR] = (chat, contextSize, abort, type) => kernel.dispatchInterceptor(chat, contextSize, abort, type);
    const boot = async () => {
        if (!kernel) return;
        mount();
        await kernel.start();
        renderKernelUI();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { void boot(); }, { once: true });
    else await boot();
}

export async function disable() {
    const activeKernel = kernel;
    kernel = undefined;
    activeTab = null;
    if (globalThis[INTERCEPTOR]) delete globalThis[INTERCEPTOR];
    if (activeKernel) await activeKernel.stop();
    if (openPopup) void openPopup.completeCancelled();
    menuEntry?.remove();
    menuEntry = undefined;
    root?.remove();
    root = null;
    hostStage?.remove();
    hostStage = undefined;
    for (const link of document.head.querySelectorAll('link[data-wbw-module-css]')) link.remove();
}

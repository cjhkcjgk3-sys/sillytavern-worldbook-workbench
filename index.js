import { chat_completion_sources, createGenerationParameters, getChatCompletionModel, oai_settings } from '/scripts/openai.js';
import { ToolManager } from '/scripts/tool-calling.js';
import { createWorldInfoEntry } from '/scripts/world-info.js'; // SillyTavern 1.19.0 host API
import { createDiagnostics } from './core/diagnostics.js';
import { bindFeedback } from './core/feedback-ui.js';
import { createEventBindings } from './core/event-bindings.js';
import { createFloorBarService } from './core/floor-bar.js';
import { createWorkbenchKernel } from './core/kernel.js';
import { attachPopupResize } from './core/popup-shell.js';
import { createPortraitsBridge } from './core/portraits-bridge.js';
import { createSelectionMenuService } from './core/selection-menu.js';
import { createWorldbookService } from './core/worldbook-service.js';
import { runWorkTurn } from './work-turn.js';

const ID = 'worldbook_workbench';
const PLUGIN_VERSION = '0.17.0';
// 0.9.5 UI：模块入口副标题，仅用于展示，不参与模块逻辑。
const TAB_HINTS = {
    worldbook_editor: '聊天改书',
    role_card_batch: '名单与图库',
    worldbook_switch: '冷却 · 注入明细',
    worldbook_updater: '对照更新',
    worldbook_audit: '只读查重',
    prose_review: '用词与收藏',
    local_rewrite: '选区改写',
    longform_reader: '目录与书签',
    content_replace: '回填预设 · 世界书',
    plugin_repos: '仓库安装 · 自更新',
    __modules__: '启停 · 诊断',
};
const INTERCEPTOR = 'worldbookWorkbench_interceptGeneration';
const MODULES_TAB_ID = '__modules__';

let root;
let hostStage;
let menuEntry;
let quickEntry;
let feedback;
let layoutDirty = true;
let returnTab;
let openPopup;
let kernel;
let diagnostics;
let selectionMenu;
let floorBar;
let portraitsBridge;
let activeTab = null;
let savedPopupSize = null;
const openPassiveDrawers = new Set();
const tabScrollPositions = new Map();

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

async function trackRequest(action, request) {
    const log = diagnostics;
    const elapsed = log?.startTimer();
    try {
        return await request();
    } catch (error) {
        log?.recordError('kernel', action, '世界书请求失败');
        throw error;
    } finally {
        log?.recordTiming('kernel', action, elapsed(), { trace: true });
    }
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
    return await trackRequest('save', () => ctx().saveWorldInfo(name, book, true));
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
        read: name => trackRequest('read', () => readBook(name)),
        save: saveBook,
        createEntry: createWorldInfoEntry,
        getNames: () => ctx().getWorldInfoNames(),
    });
    selectionMenu = createSelectionMenuService({ getContext: ctx });
    const openModuleTab = (moduleId) => {
        const states = kernel?.getModuleStates() || [];
        if (states.some(s => s.id === moduleId && s.status === 'active')) {
            if (openPopup) switchTab(moduleId);
            else {
                activeTab = moduleId;
                void showWorkbench();
            }
            return true;
        }
        return false;
    };
    floorBar = createFloorBarService({
        getContext: ctx,
        openModuleTab,
    });
    portraitsBridge = createPortraitsBridge();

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
        selectionMenu,
        floorBar,
        portraitsBridge,
        openModuleTab,
    };

    diagnostics = createDiagnostics({ storage: globalThis.localStorage });

    const instance = createWorkbenchKernel({
        host: {
            ...createEventBindings(c.eventSource),
            registerFunctionTool: tool => ctx().registerFunctionTool(tool),
            unregisterFunctionTool: name => ctx().unregisterFunctionTool(name),
            mountPanel: (id, elNode) => {
                const modState = kernel?.getModuleStates?.().find(s => s.id === id);
                if (modState?.kind === 'passive') {
                    // Passive modules render inside their collapsible drawer in 模块管理.
                    return;
                }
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
        onStateChange: () => {
            layoutDirty = true;
            if (openPopup) renderKernelUI();
        },
        diagnostics,
    });

    instance.registerModule({
        id: 'worldbook_editor',
        title: '世界书协作编辑',
        tabLabel: '世界书编辑',
        kind: 'active',
        description: '搜索、读取、修改或新建世界书条目，支持两楼工作模式、审批确认与撤销。',
        defaultEnabled: true,
        load: () => import('./modules/worldbook-editor/index.js'),
    });

    instance.registerModule({
        id: 'role_card_batch',
        title: '角色卡批量生成',
        tabLabel: '角色卡批量',
        kind: 'active',
        description: '按名单同楼层逐条写卡、已完成名录去重、暂移队列与作品图片库匹配。',
        defaultEnabled: false,
        load: () => import('./modules/role-card-batch/index.js'),
    });

    instance.registerModule({
        id: 'worldbook_switch',
        title: '世界书自动开关',
        tabLabel: '自动开关',
        kind: 'active',
        description: '按回合管理冷却、冻结和绿灯名额。查看每楼注入与跳过的条目和原因，预演下一轮并临时调整。',
        defaultEnabled: false,
        load: () => import('./modules/worldbook-switch/index.js'),
    });

    instance.registerModule({
        id: 'worldbook_updater',
        title: '世界书更新器',
        tabLabel: '世界书更新',
        kind: 'active',
        description: '母本与目标书左右对照配对、按名单更新、批量查重合并/删除与条目设置同步。',
        defaultEnabled: false,
        load: () => import('./modules/worldbook-updater/index.js'),
    });

    instance.registerModule({
        id: 'worldbook_audit',
        title: '世界书体检',
        tabLabel: '世界书体检',
        kind: 'active',
        description: '只读检查重复标题、共用关键词与空正文，可按标题、关键词或 UID 筛选。',
        defaultEnabled: false,
        load: () => import('./modules/worldbook-audit/index.js'),
    });

    instance.registerModule({
        id: 'worldbook_match_guard',
        title: '中文全词与同名防撞',
        tabLabel: '全词防撞',
        kind: 'passive',
        description: '后台被动守护：中文关键词全词边界校验（防「女仆」误触「女仆长」/「米娅」误触「阿米娅」）与合集 [作品名] 跨作品主名自动消歧。',
        defaultEnabled: false,
        load: () => import('./modules/worldbook-match-guard/index.js'),
    });

    instance.registerModule({
        id: 'worldbook_shard_fast',
        title: '大书分片与极速检索',
        tabLabel: '分片快搜',
        kind: 'passive',
        description: '直接加速酒馆原生搜索框（对全世界书生效），并配合服务端分片插件实现超大合集按需读正文、单条约 25 KB 极速修改与滚动时间戳快照回滚。',
        defaultEnabled: false,
        load: () => import('./modules/worldbook-shard-fast/index.js'),
    });

    instance.registerModule({
        id: 'stream_buffer',
        title: '流式防断流',
        tabLabel: '防断流',
        kind: 'passive',
        description: '通过酒馆服务端内存缓冲流式回复，防止弱网波动或页面暂停断流，普通聊天与角色卡批量通用。',
        defaultEnabled: false,
        load: () => import('./modules/stream-buffer/index.js'),
    });

    instance.registerModule({
        id: 'character_portraits',
        title: '角色立绘临时挂载',
        tabLabel: '立绘挂载',
        kind: 'passive',
        description: '根据出场角色临时附带一次多皮肤立绘（支持全形象视觉参考、ZIP/多选批量导入、零聊天污染与双存储后端），兼容 OpenAI 兼容、AI Studio 与 Vertex AI。',
        defaultEnabled: false,
        load: () => import('./modules/character-portraits/index.js'),
    });

    instance.registerModule({
        id: 'cot_cleaner',
        title: '思维链批量清理',
        tabLabel: '思维链清理',
        kind: 'passive',
        description: '仅扫描并批量清理当前聊天中 AI 回复最开头的成对 XML 思维链标签（默认只读预览、5 条防误删红线、导出备份与一键撤销，绝不扫正文中间或末尾）。',
        defaultEnabled: false,
        load: () => import('./modules/cot-cleaner/index.js'),
    });

    instance.registerModule({
        id: 'message_stats',
        title: '消息统计增强',
        tabLabel: '消息统计',
        kind: 'passive',
        description: '正文与思维链独立计数，流式生成及编辑时实时更新，直接增强楼层原有统计区域。',
        defaultEnabled: false,
        load: () => import('./modules/message-stats/index.js'),
    });

    instance.registerModule({
        id: 'prose_review',
        title: '正文审校与收藏',
        tabLabel: '正文审校',
        description: '拖选或长按标记个人阅读偏好、高频词提醒、疑似错字病句与佳句收藏；日常扫描完全本地运行，只计正文、不自动改字。',
        defaultEnabled: false,
        load: () => import('./modules/prose-review/index.js'),
    });

    instance.registerModule({
        id: 'local_rewrite',
        title: '局部改写与重抽',
        tabLabel: '局部改写',
        description: '从选区或审校列表发起局部重写、润色、扩写、重写到正文末尾及带要求重生成，支持编号校验、原文备份与刷新后撤销；另含可独立启停的「选区快删快改」原地删改/插入与自定义字数删除确认。',
        defaultEnabled: false,
        load: () => import('./modules/local-rewrite/index.js'),
    });

    instance.registerModule({
        id: 'longform_reader',
        title: '长文阅读与书签',
        tabLabel: '长文阅读',
        description: '跨预设独立非正文折叠（纯显示层不改原文）、楼内目录、跨备选书签与阅读进度记忆，以及可取消的跨楼多维用词统计。',
        defaultEnabled: false,
        load: () => import('./modules/longform-reader/index.js'),
    });

    instance.registerModule({
        id: 'content_replace',
        title: '聊天内容替换进设定',
        tabLabel: '替换设定',
        kind: 'passive',
        description: '在楼层一键提取反引号代码块/正文/多段标签块，按引用编号、XML 标签和去噪文本重合度列候选，经预览确认后安全回填至世界书（含分片书）或 Chat Completion 预设，支持独立启停单条/批量模式与一键撤销。',
        defaultEnabled: false,
        load: () => import('./modules/content-replace/index.js'),
    });

    instance.registerModule({
        id: 'plugin_repos',
        title: '我的插件仓库',
        tabLabel: '插件仓库',
        kind: 'passive',
        description: '预置你的 6 个个人插件仓库并支持自行增删书签，直接在酒馆内检查更新、一键拉取安装或更新（含工作台自我更新），精准识别缺 .git 与远端不匹配目录，绝不静默删旧目录。',
        defaultEnabled: false,
        load: () => import('./modules/plugin-repos/index.js'),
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
    const activeTabIds = states.filter(s => s.status === 'active' && s.kind !== 'passive').map(s => s.id);
    if (activeTab === MODULES_TAB_ID) return MODULES_TAB_ID;
    if (activeTab && activeTabIds.includes(activeTab)) return activeTab;
    return activeTabIds[0] ?? MODULES_TAB_ID;
}

async function refreshPanel(id, instance) {
    if (!instance?.onPopupOpen) return;
    const log = diagnostics;
    const elapsed = log?.startTimer();
    try {
        // A synchronous render ends here, even when other UI work is queued.
        const work = instance.onPopupOpen();
        if (typeof work?.then === 'function') await work;
    } catch {
        log?.recordError(id, 'render', '模块刷新失败');
    } finally {
        log?.recordTiming(id, 'render', elapsed(), { trace: true });
    }
}

function refreshVisible(tab) {
    if (!openPopup) return;
    for (const { id, instance } of kernel.getActiveInstances()) {
        if (id === tab || (tab === MODULES_TAB_ID && openPassiveDrawers.has(id))) {
            refreshPanel(id, instance);
        }
    }
}

function switchTab(nextTab, refresh = true) {
    const previous = resolveActiveTab(kernel.getModuleStates());
    if (previous === nextTab) return;
    const body = root.querySelector('[data-workbench-body]');
    // The passive scroll listener already remembers each tab. Reading scrollTop
    // around a visibility change forces style and layout even at the origin.
    const target = tabScrollPositions.get(nextTab) ?? 0;
    const scrolled = tabScrollPositions.get(previous) ?? 0;
    returnTab = nextTab === MODULES_TAB_ID ? previous : null;
    activeTab = nextTab;
    diagnostics?.recordTabView(nextTab);
    renderKernelUI();
    if (refresh) refreshVisible(nextTab);
    if (scrolled || target) body.scrollTop = target;
}

function handleBack(event) {
    if (event.target !== openPopup?.dlg) return;
    const active = document.activeElement;
    if (root.contains(active) && active.matches('input:not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable=true]')) {
        active.blur();
    } else if (feedback?.back()) {
        // The feedback panel restored the previous workspace.
    } else if (returnTab && activeTab === MODULES_TAB_ID && kernel.getActiveInstances().some(i => i.id === returnTab)) {
        switchTab(returnTab);
    } else return;
    event.preventDefault();
    event.stopImmediatePropagation();
}

function renderDiagnosticsUI() {
    if (!root) return;
    const diagPanel = root.querySelector('[data-diagnostics-panel]');
    const badge = root.querySelector('[data-diagnostics-badge]');
    const modulesNode = root.querySelector('[data-diagnostics-modules]');
    const issuesNode = root.querySelector('[data-diagnostics-issues]');
    if (!diagPanel) return;

    const summary = diagnostics?.getSummary();
    const states = kernel?.getModuleStates() || [];
    const statsList = Object.values(summary?.modules || {});
    const totalErrors = statsList.reduce((sum, item) => sum + (item.errorCount || 0), 0);
    const totalSlow = statsList.reduce((sum, item) => sum + (item.slowCount || 0), 0);

    if (badge) {
        if (totalErrors > 0) {
            badge.dataset.tone = 'danger';
            badge.textContent = totalSlow > 0 ? `✗ ${totalErrors} 异常 · ${totalSlow} 慢` : `✗ ${totalErrors} 异常`;
        } else if (totalSlow > 0) {
            badge.dataset.tone = 'warn';
            badge.textContent = `⚠ ${totalSlow} 慢操作`;
        } else {
            badge.dataset.tone = 'ok';
            badge.textContent = '✓ 正常';
        }
    }

    if (!diagPanel.open) return;

    if (modulesNode) {
        modulesNode.replaceChildren();
        for (const mod of states) {
            const s = summary?.modules?.[mod.id] || {
                enableCount: 0,
                disableCount: 0,
                tabViews: 0,
                actionCounts: {},
                errorCount: 0,
                slowCount: 0,
                lastUsedAt: 0,
                lastLoadMs: 0,
                maxLoadMs: 0,
                maxHookMs: 0,
            };
            const actionCount = Object.values(s.actionCounts || {}).reduce((acc, n) => acc + n, 0);
            const row = el('div', undefined, 'wbw-diag-row');
            const head = el('div', undefined, 'wbw-diag-row-head');
            head.append(el('strong', mod.title));
            if (s.errorCount > 0 || s.slowCount > 0) {
                const modBadge = el('span', undefined, 'wbw-badge');
                if (s.errorCount > 0) {
                    modBadge.dataset.tone = 'danger';
                    modBadge.textContent = `✗ ${s.errorCount} 异常`;
                } else {
                    modBadge.dataset.tone = 'warn';
                    modBadge.textContent = `⚠ ${s.slowCount} 慢`;
                }
                head.append(modBadge);
            }
            const lastUsedText = s.lastUsedAt ? new Date(s.lastUsedAt).toLocaleTimeString() : '尚未使用';
            row.append(
                head,
                el('small', `启用 ${s.enableCount} 次 · 停用 ${s.disableCount} 次 · 切页 ${s.tabViews} 次 · 动作 ${actionCount} 次`, 'wbw-diag-meta'),
                el('small', `加载 ${s.lastLoadMs}ms（峰值 ${s.maxLoadMs}ms）· 最慢回调 ${s.maxHookMs}ms · 最近：${lastUsedText}`, 'wbw-diag-meta'),
            );
            modulesNode.append(row);
        }
    }

    if (issuesNode) {
        issuesNode.replaceChildren();
        const issues = summary?.recentIssues || [];
        if (!issues.length) {
            issuesNode.append(el('small', '暂无异常或慢操作记录', 'wbw-muted-text'));
        } else {
            for (const issue of issues.slice(0, 8)) {
                const item = el('div', undefined, 'wbw-diag-issue');
                const head = el('div', undefined, 'wbw-diag-row-head');
                const issueBadge = el('span', undefined, 'wbw-badge');
                if (issue.level === 'error') {
                    issueBadge.dataset.tone = 'danger';
                    issueBadge.textContent = '✗ 异常';
                } else {
                    issueBadge.dataset.tone = 'warn';
                    issueBadge.textContent = '⚠ 慢操作';
                }
                const durationText = Number.isFinite(issue.durationMs) ? ` (${issue.durationMs}ms)` : '';
                head.append(issueBadge, el('span', `${issue.moduleId} · ${issue.type}${durationText}`, 'wbw-diag-meta'));
                item.append(head);
                if (issue.detail) item.append(el('small', issue.detail, 'wbw-diag-meta'));
                issuesNode.append(item);
            }
        }
    }
}

function renderKernelUI() {
    if (!root || !kernel) return;
    const states = kernel.getModuleStates();
    const activeStates = states.filter(s => s.status === 'active');
    const activeTabStates = activeStates.filter(s => s.kind !== 'passive');
    const passiveActiveCount = activeStates.filter(s => s.kind === 'passive').length;
    const currentTab = resolveActiveTab(states);
    if (activeTab && activeTab !== MODULES_TAB_ID && !activeTabStates.some(s => s.id === activeTab)) {
        activeTab = null;
    }

    const summary = root.querySelector('[data-module-summary]');
    if (summary && layoutDirty) {
        summary.textContent = `${activeStates.length}/${states.length}`;
        summary.title = `已启用 ${activeTabStates.length} 个主动工具、${passiveActiveCount} 个被动增强`;
    }

    const manageHead = root.querySelector('[data-manage-head]');
    if (manageHead) {
        const isManage = currentTab === MODULES_TAB_ID;
        if (manageHead.dataset.active !== String(isManage)) {
            manageHead.dataset.active = String(isManage);
            manageHead.setAttribute('aria-selected', String(isManage));
        }
    }

    const tabsNode = root.querySelector('[data-workbench-tabs]');
    if (tabsNode && !layoutDirty) {
        for (const btn of tabsNode.children) {
            const selected = btn.dataset.tabId === currentTab;
            if (btn.dataset.active === String(selected)) continue;
            btn.dataset.active = String(selected);
            btn.setAttribute('aria-selected', String(selected));
            if (selected && openPopup?.dlg?.dataset.wbwShort === 'true') {
                btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            }
        }
    } else if (tabsNode) {
        tabsNode.replaceChildren();
        const tabs = [
            ...activeTabStates.map(s => ({ id: s.id, label: s.tabLabel || s.title })),
            { id: MODULES_TAB_ID, label: '模块管理' },
        ];
        tabsNode.dataset.moduleCount = String(activeTabStates.length);
        let activeBtn = null;
        for (const tab of tabs) {
            const btn = el('button', undefined, 'wbw-tab');
            btn.append(el('b', tab.label, 'wbw-tab-label'));
            if (TAB_HINTS[tab.id]) btn.append(el('small', TAB_HINTS[tab.id], 'wbw-tab-hint'));
            btn.type = 'button';
            btn.setAttribute('role', 'tab');
            btn.dataset.tabId = tab.id;
            const isActive = currentTab === tab.id;
            btn.dataset.active = String(isActive);
            btn.setAttribute('aria-selected', String(isActive));
            if (isActive) activeBtn = btn;
            btn.addEventListener('click', () => switchTab(tab.id));
            tabsNode.append(btn);
        }
        if (activeBtn && openPopup?.dlg?.dataset?.wbwShort === 'true') {
            activeBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
    }

    const managerSection = root.querySelector('[data-module-manager]');
    if (managerSection && managerSection.hidden !== (currentTab !== MODULES_TAB_ID)) {
        managerSection.hidden = currentTab !== MODULES_TAB_ID;
    }

    const activeInstanceMap = new Map(kernel.getActiveInstances().map(item => [item.id, item.instance]));

    const buildModuleRow = (mod) => {
        const isPassive = mod.kind === 'passive';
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
        if (isPassive) label.append(el('span', '被动', 'wbw-passive-tag'));

        const badgeInfo = moduleBadgeMeta(mod);
        const badge = el('span', badgeInfo.text, 'wbw-badge');
        badge.dataset.tone = badgeInfo.tone;
        head.append(label, badge);
        row.append(head);

        if (mod.description) {
            row.append(el('small', mod.description, 'wbw-muted-text'));
        }

        if (mod.status === 'active') {
            if (isPassive) {
                const inst = activeInstanceMap.get(mod.id);
                if (inst?.element) {
                    const drawer = el('details', undefined, 'wbw-passive-drawer');
                    drawer.dataset.passiveDrawer = mod.id;
                    drawer.open = openPassiveDrawers.has(mod.id);
                    const sum = el('summary', '展开设置与状态');
                    const body = el('div', undefined, 'wbw-passive-drawer-body');
                    inst.element.hidden = false;
                    body.append(inst.element);
                    drawer.append(sum, body);
                    drawer.addEventListener('toggle', () => {
                        if (!drawer.isConnected) return;
                        if (drawer.open) {
                            if (openPassiveDrawers.has(mod.id)) return;
                            openPassiveDrawers.add(mod.id);
                            if (openPopup && !managerSection.hidden) refreshPanel(mod.id, inst);
                        } else {
                            openPassiveDrawers.delete(mod.id);
                        }
                    });
                    row.append(drawer);
                }
            } else {
                const actions = el('div', undefined, 'wbw-module-row-actions');
                const openBtn = el('button', '进入工作区', 'menu_button');
                openBtn.type = 'button';
                openBtn.dataset.openModule = mod.id;
                openBtn.addEventListener('click', () => switchTab(mod.id));
                actions.append(openBtn);
                row.append(actions);
            }
        }
        return row;
    };

    const listNode = root.querySelector('[data-module-list]');
    if (listNode && layoutDirty) {
        for (const id of openPassiveDrawers) {
            if (!activeInstanceMap.has(id)) openPassiveDrawers.delete(id);
        }
        // Detach live passive module elements before clearing so their listeners/state survive.
        for (const s of states) {
            if (s.kind !== 'passive') continue;
            const instEl = activeInstanceMap.get(s.id)?.element;
            if (instEl && listNode.contains(instEl)) instEl.remove();
        }
        listNode.replaceChildren();

        const activeGroup = states.filter(s => s.kind !== 'passive');
        const passiveGroup = states.filter(s => s.kind === 'passive');

        if (activeGroup.length) {
            listNode.append(el('div', '主动工具（启用后在顶部显示工作页签）', 'wbw-module-group-title'));
            for (const mod of activeGroup) listNode.append(buildModuleRow(mod));
        }
        if (passiveGroup.length) {
            listNode.append(el('div', '被动增强（后台静默护航，不占顶部页签）', 'wbw-module-group-title'));
            for (const mod of passiveGroup) listNode.append(buildModuleRow(mod));
        }
    }

    const slotsNode = root.querySelector('[data-module-slots]');
    if (slotsNode) {
        const activeTabItems = activeTabStates
            .map(s => ({ id: s.id, instance: activeInstanceMap.get(s.id) }))
            .filter(item => item.instance?.element);
        const activeElements = activeTabItems.map(item => item.instance.element);
        for (const child of [...slotsNode.children]) {
            if (!activeElements.includes(child)) child.remove();
        }
        for (const item of activeTabItems) {
            const elNode = item.instance.element;
            if (elNode.parentElement !== slotsNode) {
                slotsNode.append(elNode);
            }
            if (elNode.hidden !== (currentTab !== item.id)) elNode.hidden = currentTab !== item.id;
        }
    }

    layoutDirty = false;
    if (currentTab === MODULES_TAB_ID) renderDiagnosticsUI();
}

async function showWorkbench() {
    if (!root || openPopup || !kernel) return;
    const elapsed = diagnostics?.startTimer();
    const { Popup, POPUP_TYPE } = ctx();
    const popup = openPopup = new Popup(root, POPUP_TYPE.TEXT, '', { okButton: '完成', allowVerticalScrolling: false });
    const resizeHandle = attachPopupResize(popup.dlg, {
        initialSize: savedPopupSize,
        onSizeChange: size => { savedPopupSize = size; },
    });
    const body = root.querySelector('[data-workbench-body]');
    popup.dlg.addEventListener('cancel', handleBack, true);
    const rememberScroll = () => {
        if (kernel) tabScrollPositions.set(resolveActiveTab(kernel.getModuleStates()), body.scrollTop);
    };
    try {
        renderKernelUI();
        const tab = resolveActiveTab(kernel.getModuleStates());
        const done = popup.show();
        body.scrollTop = tabScrollPositions.get(tab) ?? 0;
        body.addEventListener('scroll', rememberScroll, { passive: true });
        refreshVisible(tab);
        diagnostics?.recordTiming(tab, 'open', elapsed(), { trace: true });
        await done;
    } finally {
        body.removeEventListener('scroll', rememberScroll);
        popup.dlg.removeEventListener('cancel', handleBack, true);
        resizeHandle?.destroy();
        if (openPopup === popup) openPopup = undefined;
        if (hostStage && root && root.parentElement !== hostStage) {
            hostStage.appendChild(root);
        }
        for (const { id, instance } of kernel?.getActiveInstances() ?? []) {
            try { instance.onPopupClose?.(); }
            catch { diagnostics?.recordError(id, 'render', '模块关闭失败'); }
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
    menuEntry.append(el('i', undefined, 'fa-lg fa-solid fa-book'), el('span', '酒馆工作台'));
    menuEntry.addEventListener('click', event => {
        event.stopPropagation();
        document.querySelector('#options_button')?.click();
        void showWorkbench();
    });
    menuEntry.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            menuEntry.click();
        }
    });
    menu.prepend(menuEntry);
    const leftSendForm = document.querySelector('#leftSendForm');
    if (leftSendForm) {
        quickEntry = el('button');
        quickEntry.type = 'button';
        quickEntry.id = 'wbw-quick-open';
        quickEntry.setAttribute('aria-label', '打开酒馆工作台');
        quickEntry.title = '打开酒馆工作台';
        quickEntry.append(el('span', undefined, 'fa-solid fa-book'));
        quickEntry.addEventListener('click', () => { void showWorkbench(); });
        leftSendForm.append(quickEntry);
    }

    hostStage = el('div');
    hostStage.id = 'wbw-host-stage';
    hostStage.hidden = true;
    document.body.appendChild(hostStage);

    root = el('div');
    root.id = 'worldbook-workbench';
    root.innerHTML = `<div class="wbw-header">
            <div class="wbw-title-row">
                <h3 class="wbw-title">酒馆工作台</h3>
                <div class="wbw-header-actions">
                    <button type="button" class="menu_button wbw-feedback" data-feedback-open>反馈</button>
                    <button type="button" class="wbw-tab wbw-manage-head" role="tab" data-tab-id="__modules__" data-manage-head>
                        <b class="wbw-tab-label">模块管理</b>
                        <span class="wbw-badge" data-tone="info" data-module-summary></span>
                    </button>
                    <button type="button" class="menu_button wbw-top-close" data-workbench-close>完成</button>
                </div>
            </div>
        </div>
        <div class="wbw-shell">
        <div class="wbw-tabs" role="tablist" aria-label="功能模块切换" data-workbench-tabs></div>
        <div class="wbw-body" data-workbench-body>
            <section class="wbw-module-manager" data-module-manager hidden>
                <details class="wbw-card wbw-diag-panel" data-diagnostics-panel>
                    <summary class="wbw-diag-summary">
                        <span>运行诊断与使用统计</span>
                        <span class="wbw-badge" data-tone="ok" data-diagnostics-badge>✓ 正常</span>
                    </summary>
                    <div class="wbw-diag-body" data-diagnostics-body>
                        <small class="wbw-muted-text">日志默认留在本机。诊断含版本、模块编号、操作和错误类别、耗时及时间。通过 App 分享时还附上近期慢请求和错误的接口类别与状态码。均不含聊天内容、地址或异常原文。</small>
                        <div class="wbw-actions">
                            <button type="button" class="menu_button" data-feedback-send>分享诊断</button>
                            <button type="button" class="menu_button" data-feedback-file>下载诊断</button>
                            <button type="button" class="menu_button" data-maintenance hidden>维护中心</button>
                        </div>
                        <div class="wbw-status" data-feedback-status role="status"></div>
                        <div class="wbw-diag-list" data-diagnostics-modules></div>
                        <div class="wbw-diag-issues-wrap">
                            <strong class="wbw-diag-subtitle">最近异常与慢操作</strong>
                            <div class="wbw-diag-issues" data-diagnostics-issues></div>
                        </div>
                        <div class="wbw-actions">
                            <button type="button" class="menu_button" data-diagnostics-copy>复制脱敏诊断</button>
                            <button type="button" class="menu_button" data-diagnostics-clear>清空统计与日志</button>
                        </div>
                        <div class="wbw-status" data-diagnostics-status role="status"></div>
                        <pre class="wbw-content" data-diagnostics-preview hidden></pre>
                    </div>
                </details>
                <div data-module-list class="wbw-module-list"></div>
            </section>
            <div data-module-slots class="wbw-module-slots"></div>
        </div>
        </div>`;
    hostStage.appendChild(root);

    const diagPanel = root.querySelector('[data-diagnostics-panel]');
    root.querySelector('[data-manage-head]')?.addEventListener('click', () => switchTab(MODULES_TAB_ID));
    root.querySelector('[data-workbench-close]')?.addEventListener('click', () => {
        const okBtn = openPopup?.dlg?.querySelector('.popup-button-ok');
        if (okBtn) okBtn.click();
        else openPopup?.completeAffirmative?.();
    });
    feedback = bindFeedback({
        root, diagnostics, version: PLUGIN_VERSION,
        getTab: () => resolveActiveTab(kernel.getModuleStates()),
        openManager: () => switchTab(MODULES_TAB_ID, false),
        switchTab, getHeaders: () => ctx().getRequestHeaders(),
    });
    const diagStatus = root.querySelector('[data-diagnostics-status]');
    const diagPreview = root.querySelector('[data-diagnostics-preview]');
    diagPanel?.addEventListener('toggle', () => renderDiagnosticsUI());
    root.querySelector('[data-diagnostics-copy]')?.addEventListener('click', async () => {
        if (!diagnostics) return;
        const viewport = typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : '';
        const report = diagnostics.formatSanitizedReport({
            pluginVersion: PLUGIN_VERSION,
            viewport,
            moduleStates: kernel?.getModuleStates() || [],
        });
        let copied = false;
        if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(report);
                copied = true;
            } catch {}
        }
        if (copied) {
            if (diagPreview) {
                diagPreview.hidden = true;
                diagPreview.textContent = '';
            }
            if (diagStatus) diagStatus.textContent = '已复制脱敏诊断摘要。';
        } else {
            if (diagPreview) {
                diagPreview.textContent = report;
                diagPreview.hidden = false;
            }
            if (diagStatus) diagStatus.textContent = '当前环境无法直接写入剪贴板，已在下方展示脱敏摘要供手动复制。';
        }
    });
    root.querySelector('[data-diagnostics-clear]')?.addEventListener('click', () => {
        diagnostics?.clear();
        if (diagPreview) {
            diagPreview.hidden = true;
            diagPreview.textContent = '';
        }
        if (diagStatus) diagStatus.textContent = '已清空本地统计与诊断记录。';
        renderDiagnosticsUI();
    });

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
    diagnostics = undefined;
    activeTab = null;
    layoutDirty = true;
    returnTab = null;
    quickEntry?.remove();
    quickEntry = undefined;
    feedback?.destroy();
    feedback = undefined;
    openPassiveDrawers.clear();
    tabScrollPositions.clear();
    if (globalThis[INTERCEPTOR]) delete globalThis[INTERCEPTOR];
    if (activeKernel) await activeKernel.stop();
    selectionMenu?.destroy();
    selectionMenu = undefined;
    floorBar?.destroy();
    floorBar = undefined;
    portraitsBridge?.destroy();
    portraitsBridge = undefined;
    if (openPopup) void openPopup.completeCancelled();
    menuEntry?.remove();
    menuEntry = undefined;
    root?.remove();
    root = null;
    hostStage?.remove();
    hostStage = undefined;
    for (const link of document.head.querySelectorAll('link[data-wbw-module-css]')) link.remove();
}

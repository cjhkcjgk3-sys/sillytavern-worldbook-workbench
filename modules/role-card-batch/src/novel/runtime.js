import { createRoleSelectionUI } from '../host/roleSelection.js';
import { buildRoleMergePlan, mergeRolePlan, renderRoleComparison, validateRoleMerge } from './roleComparison.js';
import { createBufferedStream } from '../host/bufferedStream.js';
import { createRoleBatchRecoveryStore } from './recoveryStore.js';
import {
    applyArchiveSkips,
    applyParkedRoles,
    countUnidentifiedRolePages,
    duplicateRoleNames,
    dedupeRoleArchive,
    findRoleParked,
    mergeRoleArchive,
    normalizeRoleArchive,
    normalizeRoleParked,
    orderVisibleRoleIndices,
    removeRoleArchiveName,
    roleComplete,
    resolveRoleStatus,
    updateRoleNames,
} from './roleBatchState.js';
import { createRoleBatchRunner, parseRoleNames } from './roleBatch.js';
import { bindRoleImageGestures } from './roleImageGestures.js';
import { libraryUpdateFingerprint, planLibraryUpdate } from './libraryUpdate.js';
import { createRoleNameMatcher } from './roleName.js';
import { createErrorRecord } from '../core/logger.js';
import { parseTagInput, extractTagContents, removeTagContents, applyTagFilters } from './tagFilters.js';
import {
    addNamesToRoster,
    clearRoleImageLibrary,
    getRoleImageForRequest,
    hasChecklistRoles,
    importRoleImageZip,
    isRoleImageDisabled,
    listChecklistRoles,
    matchRoleImage,
    setRoleImageDisabled,
} from './roleImageLibrary.js';
import { LEGACY_SETTINGS_KEY, SETTINGS_KEY, RECOVERY_KEY, resolveExtensionSettings } from '../core/identity.js';

export const PLUGIN_DISPLAY_NAME = '角色卡批量生成器';

let instance = null;
export function initNovelUI(host, options = {}) {
    if (instance) return instance;
    const { mountTarget = null, registerInterceptor = null, portraitsBridge = null } = options;
    let disposePortraitsBridge = null;
    let disposeBatchEnqueuer = null;
    let refreshTimer;
    let disposed = false;
    let cleanupHelp = null;
    let fileOperation = false;
    let pendingLibraryUpdate = null;
    let roleCorrection = false;
    const extensionName = SETTINGS_KEY;

    const defaultSettings = {
        totalChapters: 1000,
        currentChapter: 0,
        prompt: '继续推进剧情，保证剧情流畅自然，注意人物性格一致性',
        generationMode: 'novel',
        roleNames: '',
        roleBatch: null,
        // 按聊天 identity 分开保存的批量任务，换新对话无缝接续、切回旧对话互不覆盖。
        roleBatches: {},
        roleImageLibrary: null,
        usePortraitsFallback: true,
        portraitSkinPrefs: {},
        // 已完成角色名录（全局共用）：生成名单里出现这个名字时自动跳过，避免重复生成。
        roleArchive: [],
        // 暂移角色列表（全局跨对话持久化）：手动暂移与失败/截断暂移均跨对话保留，直到放回队列或生成完成。
        roleParked: [],
        // 生成状态列表显示排序（仅展示排序，不改变实际名单与生成顺序）：'original' | 'pending-first'
        roleListSort: 'original',
        errorLog: [],
        isRunning: false,
        isPaused: false,

        // 发送检测设置
        enableSendToastDetection: true,
        sendToastWaitTimeout: 60000,
        sendPostToastWaitTime: 1000,

        // 回复等待设置
        replyWaitTime: 5000,
        stabilityCheckInterval: 1000,
        stabilityRequiredCount: 3,
        enableReplyToastDetection: true,
        replyToastWaitTimeout: 300000,
        replyPostToastWaitTime: 2000,

        // 生成设置
        autoSaveInterval: 50,
        maxRetries: 3,
        minChapterLength: 100,
        // 角色卡最小 Token 下限（0 表示不启用；例如写卡助手可设为 5000，低于此值直接判截断失败）
        minRoleTokens: 0,

        // 仅隔离当前批次的结果楼层，保留原生备选数据及纯文本查看。
        isolateRoleResult: false,
        // 单角色重生成先在末尾生成候选版本，由用户确认后才替换原页；关闭则生成完成后自动替换。
        rerollConfirm: true,
        // 手动模式：关闭连跑，按需单步生成下一个或点击任意角色行单独生成，与自动批量随心切换。
        manualMode: false,
        bufferModelStream: false,

        // 导出设置
        exportAll: true,
        exportStartFloor: 0,
        exportEndFloor: 99999,
        exportIncludeUser: false,
        exportIncludeAI: true,
        useRawContent: true,
        extractTags: '',
        excludeTags: '',
        extractMode: 'all',
        tagSeparator: '\n\n',

        panelCollapsed: {
            generate: false,
            archive: true,
            export: false,
            extract: true,
            advanced: true,
        },
    };

    let settings = {};
    let resultIsolation = null;
    let roleSelection = null;
    let generationStats = { startTime: null, chaptersGenerated: 0, totalCharacters: 0, errors: [] };
    let roleSuccessNotices = [];
    let archiveRevision = 0;
    let archiveMatcherCache = null;
    let renderedArchiveKey = null;
    let renderedParkedKey = null;
    let progressCountCache = null;
    let duplicateNamesCache = null;
    let unknownPagesCache = null;
    let lastUiIdentity = null;
    const pluginVersion = '2.4.0';
    function invalidateRoleArchive() {
        archiveRevision++;
        archiveMatcherCache = null;
        renderedArchiveKey = null;
        progressCountCache = null;
    }
    function recordError(error, details = {}) {
        if (['ABORTED', 'USER_STOPPED'].includes(error?.code)) return;
        const entries = Array.isArray(settings.errorLog) ? settings.errorLog : [];
        settings.errorLog = [...entries, createErrorRecord(error, { mode: settings.generationMode, ...details })].slice(
            -100,
        );
        try {
            saveSettings();
        } catch {
            /* Logging must not interrupt generation. */
        }
    }

    // ============================================
    // 工具函数
    // ============================================

    function log(msg, type = 'info') {
        const p = { info: '📘', success: '✅', warning: '⚠️', error: '❌', debug: '🔍' }[type] || 'ℹ️';
        console.log(`[NovelGen] ${p} ${msg}`);
    }

    function formatDuration(ms) {
        if (!ms || ms < 0) return '--:--:--';
        const s = Math.floor(ms / 1000) % 60,
            m = Math.floor(ms / 60000) % 60,
            h = Math.floor(ms / 3600000);
        return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }

    function escapeHtml(text) {
        return String(text ?? '')
            .replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character])
            .replace(/\n/g, '<br>');
    }

    function escapeAttribute(value) {
        return String(value ?? '').replace(/[&<>"']/g, (character) => {
            const escaped = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
            return escaped[character];
        });
    }

    // ============================================
    // SillyTavern 数据访问
    // ============================================

    const getSTChat = () => host.getChat();

    function getTotalFloors() {
        const c = getSTChat();
        return c ? c.length : document.querySelectorAll('#chat .mes').length;
    }

    function getMaxFloorIndex() {
        const total = getTotalFloors();
        return total > 0 ? total - 1 : 0;
    }

    function getRawMessages(startFloor, endFloor, opts = {}) {
        const { includeUser = false, includeAI = true } = opts;
        const stChat = getSTChat();
        if (!stChat) return null;

        const messages = [];
        const start = Math.max(0, startFloor);
        const end = Math.min(stChat.length - 1, endFloor);

        for (let i = start; i <= end; i++) {
            const msg = stChat[i];
            if (!msg) continue;
            const isUser = msg.is_user || msg.is_human || false;
            if (isUser && !includeUser) continue;
            if (!isUser && !includeAI) continue;
            const rawContent = msg.mes || '';
            if (rawContent) {
                messages.push({ floor: i, isUser, name: msg.name || (isUser ? 'User' : 'AI'), content: rawContent });
            }
        }
        return messages;
    }

    // ============================================
    // 标签提取
    // ============================================

    // ============================================
    // 章节获取
    // ============================================

    function getAllChapters() {
        const extractTags = parseTagInput(settings.extractTags);
        const excludeTags = parseTagInput(settings.excludeTags);
        const useTagExtract = settings.extractMode === 'tags' && extractTags.length > 0;
        const useTagFilters = useTagExtract || excludeTags.length > 0;
        const chapters = [];

        const startFloor = settings.exportAll ? 0 : settings.exportStartFloor;
        const endFloor = settings.exportAll ? getMaxFloorIndex() : settings.exportEndFloor;

        if (settings.useRawContent) {
            const rawMessages = getRawMessages(startFloor, endFloor, {
                includeUser: settings.exportIncludeUser,
                includeAI: settings.exportIncludeAI,
            });

            if (rawMessages?.length) {
                for (const msg of rawMessages) {
                    const content = useTagFilters
                        ? applyTagFilters(msg.content, {
                              extractTags,
                              excludeTags,
                              extractMode: settings.extractMode,
                              separator: settings.tagSeparator,
                          })
                        : msg.content;
                    if (!content && useTagFilters) continue;
                    if (content?.length > 10) {
                        chapters.push({
                            floor: msg.floor,
                            index: chapters.length + 1,
                            isUser: msg.isUser,
                            name: msg.name,
                            content,
                        });
                    }
                }
                return chapters;
            }
        }

        document.querySelectorAll('#chat .mes').forEach((msg, idx) => {
            if (idx < startFloor || idx > endFloor) return;
            const isUser = msg.getAttribute('is_user') === 'true';
            if (isUser && !settings.exportIncludeUser) return;
            if (!isUser && !settings.exportIncludeAI) return;
            const text = (
                msg.querySelector('.mes_text')?.innerText || msg.querySelector('.mes_text')?.textContent
            )?.trim();
            if (!text) return;
            const content = useTagFilters
                ? applyTagFilters(text, {
                      extractTags,
                      excludeTags,
                      extractMode: settings.extractMode,
                      separator: settings.tagSeparator,
                  })
                : text;
            if (content?.length > 10) {
                chapters.push({ floor: idx, index: chapters.length + 1, isUser, content });
            }
        });
        return chapters;
    }

    // ============================================
    // 帮助弹窗
    // ============================================

    function showHelp(topic) {
        const helps = {
            generate: {
                title: '📝 生成设置说明',
                content: `
<h4>📌 目标章节</h4>
<p>设置要自动生成的章节总数（同楼层批量生成模式下为目标角色总数）。</p>
<h4>📌 提示词</h4>
<p>每次自动发送给 AI 的消息内容（批量生成模式下为角色列表）。</p>
<h4>📌 隔离写卡结果</h4>
<p>仅针对当前批次的结果楼层：当前页及前后各一页豁免显示隔离，沿用酒馆原生预览与渲染；未选中候选保留为原生数据，不额外挂载页面。三页豁免不改变模型上下文，旧角色卡仍被排除，预设、命令及上方消息照常使用。原文校验继续有效，主动编辑前请关闭开关，重新开启时建立新的校验基线。</p>
            `,
            },
            export: {
                title: '📤 导出设置说明',
                content: `
<h4>📌 楼层范围</h4>
<p>楼层从 <b>0</b> 开始计数。</p>
<h4>📌 原始 (chat.mes)</h4>
<ul>
    <li><b>✅ 勾选</b>：读取原始内容</li>
    <li><b>❌ 不勾选</b>：读取显示内容（经过正则处理）</li>
</ul>
            `,
            },
            extract: {
                title: '🏷️ 标签提取说明',
                content: `
<h4>📌 什么是标签提取？</h4>
<p>从 AI 回复的原始内容中，只提取指定 XML 标签内的文字。</p>
<h4>📌 使用场景</h4>
<p>当你使用正则美化输出时，原始回复可能包含：</p>
<pre>&lt;思考&gt;AI的思考过程...&lt;/思考&gt;
&lt;content&gt;这是正文内容...&lt;/content&gt;</pre>
<p>使用标签提取可以只导出 &lt;content&gt; 内的正文。</p>
<h4>📌 如何使用</h4>
<ol>
    <li>✅ 勾选「原始 (chat.mes)」</li>
    <li>若要白名单提取，模式选择「标签」并填写要提取的标签名</li>
    <li>若只想移除杂项，可保持「全部内容」并填写要移除的标签名</li>
    <li>白名单提取与黑名单移除可以同时使用</li>
</ol>
<h4>📌 多标签</h4>
<p>用空格、逗号分隔：<code>content detail 正文</code></p>
<h4>📌 黑名单移除</h4>
<p>移除标签会删除对应标签及其内部内容，建议同样勾选「原始 (chat.mes)」，并可与白名单提取同时使用。</p>
<pre>&lt;thinking&gt;思考...&lt;/thinking&gt;
&lt;content&gt;正文&lt;/content&gt;</pre>
<p>若移除 <code>thinking</code>，预览和导出将只保留其他内容。</p>
<h4>📌 调试</h4>
<p>控制台输入 <code>rcbDebug()</code></p>
            `,
            },
            advanced: {
                title: '⚙️ 高级设置说明',
                content: `
<h4>📤 发送阶段</h4>
<p>消息发送后，可能有其他插件（如剧情推进插件）需要处理消息。</p>
<ul>
    <li><b>弹窗检测</b>：检测到弹窗时等待其消失，确保其他插件处理完成</li>
    <li><b>等待超时</b>：最长等待弹窗消失的时间</li>
    <li><b>额外等待</b>：弹窗消失后再等待的时间</li>
</ul>

<h4>📥 回复阶段</h4>
<p>AI回复完成后，可能有总结插件需要处理内容。</p>
<ul>
    <li><b>回复后等待</b>：AI回复稳定后等待的时间，让总结插件有时间启动</li>
    <li><b>稳定检查间隔</b>：检查内容是否稳定的间隔</li>
    <li><b>稳定次数</b>：内容需要连续多少次不变才算稳定</li>
    <li><b>弹窗检测</b>：检测总结插件的弹窗，等待其完成</li>
</ul>

<h4>🔧 生成控制</h4>
<ul>
    <li><b>自动保存间隔</b>：每生成多少章自动导出一次</li>
    <li><b>最大重试</b>：单章生成失败的最大重试次数</li>
    <li><b>最小长度</b>：AI回复少于此字数视为失败</li>
</ul>
            `,
            },
        };

        const helpData = helps[topic] || { title: '帮助', content: '<p>暂无帮助内容</p>' };

        cleanupHelp?.();
        // 移除已存在的弹窗
        const existingModal = document.getElementById('rcb-help-modal');
        if (existingModal) {
            existingModal.remove();
        }

        // 创建弹窗容器
        const modalContainer = document.createElement('div');
        modalContainer.className = 'rcb-modal-container';
        modalContainer.id = 'rcb-help-modal';
        modalContainer.innerHTML = `
        <div class="rcb-modal">
            <div class="rcb-modal-header">
                <span class="rcb-modal-title">${helpData.title}</span>
                <button class="rcb-modal-close" type="button">✕</button>
            </div>
            <div class="rcb-modal-body">${helpData.content}</div>
        </div>
    `;

        // 关闭弹窗函数
        const closeModal = (e) => {
            if (e) {
                e.stopPropagation();
                e.preventDefault();
            }
            modalContainer.remove();
            document.removeEventListener('keydown', escHandler, true);
        };

        // ESC 关闭 - 使用捕获阶段，优先处理
        const escHandler = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                e.preventDefault();
                e.stopImmediatePropagation();
                closeModal();
            }
        };
        cleanupHelp = () => closeModal();
        document.addEventListener('keydown', escHandler, true);

        // 关闭按钮点击
        modalContainer.querySelector('.rcb-modal-close').addEventListener(
            'click',
            (e) => {
                closeModal(e);
            },
            false,
        );

        // 阻止弹窗内部点击冒泡
        modalContainer.querySelector('.rcb-modal').addEventListener(
            'click',
            (e) => {
                e.stopPropagation();
            },
            false,
        );

        modalContainer.querySelector('.rcb-modal').addEventListener(
            'mousedown',
            (e) => {
                e.stopPropagation();
            },
            false,
        );

        modalContainer.querySelector('.rcb-modal').addEventListener(
            'touchstart',
            (e) => {
                e.stopPropagation();
            },
            { passive: true },
        );

        // 点击容器背景关闭
        modalContainer.addEventListener(
            'click',
            (e) => {
                if (e.target === modalContainer) {
                    closeModal(e);
                }
            },
            false,
        );

        modalContainer.addEventListener(
            'mousedown',
            (e) => {
                if (e.target === modalContainer) {
                    e.stopPropagation();
                }
            },
            false,
        );

        modalContainer.addEventListener(
            'touchstart',
            (e) => {
                e.stopPropagation();
            },
            { passive: true },
        );

        // 添加到 body 最后，确保在最顶层
        document.body.appendChild(modalContainer);

        // 强制重新计算位置（修复某些浏览器的渲染问题）
        requestAnimationFrame(() => {
            modalContainer.style.opacity = '1';
        });
    }

    // ============================================
    // 预览
    // ============================================

    function refreshPreview() {
        const stChat = getSTChat();
        const extractTags = parseTagInput(settings.extractTags);
        const excludeTags = parseTagInput(settings.excludeTags);
        const useTagExtract = settings.extractMode === 'tags' && extractTags.length > 0;
        const useTagExclude = excludeTags.length > 0;

        if (!stChat || stChat.length === 0) {
            $('#rcb-preview-content').html(`<div class="rcb-preview-warning"><b>⚠️ 无法获取聊天数据</b></div>`);
            return;
        }

        let rawContent = '',
            floor = -1;
        for (let i = stChat.length - 1; i >= 0; i--) {
            const msg = stChat[i];
            if (msg && !msg.is_user && !msg.is_human && msg.mes) {
                rawContent = msg.mes;
                floor = i;
                break;
            }
        }

        if (!rawContent) {
            $('#rcb-preview-content').html('<i style="opacity:0.6">没有 AI 消息</i>');
            return;
        }

        const rawPreview = rawContent.substring(0, 200).replace(/</g, '&lt;').replace(/>/g, '&gt;');
        let html = `
        <div class="rcb-preview-source">楼层 ${floor} | 长度 ${rawContent.length} 字</div>
        <div class="rcb-preview-raw">${rawPreview}${rawContent.length > 200 ? '...' : ''}</div>
    `;

        if (useTagExtract || useTagExclude) {
            let previewText = rawContent;
            if (useTagExtract) {
                previewText = extractTagContents(rawContent, extractTags, settings.tagSeparator);
                if (!previewText) {
                    html += `<div class="rcb-preview-warning"><b>⚠️ 未找到标签</b> [${escapeHtml(extractTags.join(', '))}]</div>`;
                    $('#rcb-preview-content').html(html);
                    return;
                }
            }

            if (useTagExclude) {
                previewText = removeTagContents(previewText, excludeTags);
            } else {
                previewText = previewText.trim();
            }

            if (previewText) {
                const actions = [];
                if (useTagExtract) actions.push(`提取标签 [${escapeHtml(extractTags.join(', '))}]`);
                if (useTagExclude) actions.push(`移除标签 [${escapeHtml(excludeTags.join(', '))}]`);
                html += `<div class="rcb-preview-success"><b>✅ ${actions.join(' + ')}</b> (${previewText.length} 字)<div class="rcb-preview-text">${escapeHtml(previewText.slice(0, 400))}</div></div>`;
            } else {
                html += `<div class="rcb-preview-warning"><b>⚠️ 移除标签后没有可预览内容</b></div>`;
            }
        } else {
            html += `<div class="rcb-preview-info"><b>📄 全部内容模式</b></div>`;
        }

        $('#rcb-preview-content').html(html);
    }

    function debugRawContent(floorIndex) {
        const stChat = getSTChat();
        if (!stChat) {
            console.log('❌ 无法获取 chat');
            return;
        }

        console.log(`✅ chat 获取成功，共 ${stChat.length} 条`);

        if (floorIndex === undefined) {
            for (let i = stChat.length - 1; i >= 0; i--) {
                if (stChat[i] && !stChat[i].is_user) {
                    floorIndex = i;
                    break;
                }
            }
        }

        const msg = stChat[floorIndex];
        if (!msg) {
            console.log(`楼层 ${floorIndex} 不存在`);
            return;
        }

        console.log(`\n----- 楼层 ${floorIndex} -----`);
        console.log('mes:', msg.mes?.substring(0, 500));

        const extractTags = parseTagInput(settings.extractTags);
        const excludeTags = parseTagInput(settings.excludeTags);
        if (extractTags.length > 0 || excludeTags.length > 0) {
            console.log(`\n----- 标签处理 -----`);
            if (extractTags.length > 0) {
                console.log(`提取标签: [${extractTags.join(', ')}]`);
                console.log('提取结果:', extractTagContents(msg.mes, extractTags, '\n---\n') || '(无匹配)');
            }
            if (excludeTags.length > 0) {
                console.log(`移除标签: [${excludeTags.join(', ')}]`);
                console.log('移除结果:', removeTagContents(msg.mes, excludeTags) || '(移除后为空)');
            }
            console.log(
                '最终结果:',
                applyTagFilters(msg.mes, {
                    extractTags,
                    excludeTags,
                    extractMode: settings.extractMode,
                    separator: settings.tagSeparator,
                }) || '(无结果)',
            );
        }
    }

    window.rcbDebug = debugRawContent;

    // ============================================
    // 弹窗检测
    // ============================================

    const bufferedStream = createBufferedStream({
        enabled: () => settings.isRunning && settings.bufferModelStream && !globalThis.__wbwStreamBufferActive,
        onError: (error) => recordError(error, { phase: 'buffered-stream' }),
    });
    const roleRunner = createRoleBatchRunner({
        recovery: createRoleBatchRecoveryStore(() => localStorage),
        getSettings: () => settings,
        host,
        onError: recordError,
        onChange: () => {
            saveSettings();
            updateUI();
        },
        notify: (type, message, options) => {
            const notice = toastr[type](message, undefined, options);
            if (type === 'success' && notice) roleSuccessNotices = [...roleSuccessNotices, notice].slice(-5);
            return notice;
        },
        onStats: (stats) => {
            generationStats = stats;
        },
        onRoleArchiveChange: invalidateRoleArchive,
        onRoleComplete: (name) => {
            // onChange/saveSettings follows every checkpoint, so this is persisted with the batch.
            // Keep the canonical array and matcher in sync; copying/normalizing the full list
            // for every successful role made a long batch quadratic.
            const archive = Array.isArray(settings.roleArchive) ? settings.roleArchive : (settings.roleArchive = []);
            const matcher = getArchiveMatcher(archive, settings.roleImageLibrary?.workNames);
            if (matcher.has(name)) return;
            archive.push(name);
            rememberArchiveName(name);
        },
    });
    /** 严格读取当前活跃聊天对应的批次（切到新对话时返回 null，避免串显旧对话进度）。 */
    function currentChatBatch() {
        return roleRunner?.activeBatch?.() ?? null;
    }

    let imageSkipNoticeBatch = null;
    resultIsolation = host.createRoleResultIsolation({
        registerInterceptor,
        getBatch: () =>
            settings.generationMode === 'role-batch' && settings.isolateRoleResult ? currentChatBatch() : null,
        getRoleImage: async (request) => {
            const batch = currentChatBatch();
            if (
                settings.generationMode !== 'role-batch' ||
                !batch ||
                host.snapshot().identity !== batch.identity ||
                batch.id !== request?.taskId ||
                batch.dispatch?.itemId !== request.itemId ||
                batch.dispatch?.attemptId !== request.attemptId
            )
                return null;
            const item = [...(batch.items || []), ...(batch.history || [])].find(
                (candidate) => candidate.id === request.itemId,
            );
            if (!item) return null;
            const primary = getRoleImageForRequest(item.name, settings.roleImageLibrary);
            if (primary) return primary;
            if (
                !isRoleImageDisabled(item.name, settings.roleImageLibrary) &&
                settings.usePortraitsFallback !== false &&
                portraitsBridge?.isAvailable?.()
            ) {
                return await portraitsBridge.resolveRequestImage(item.name, {
                    preferredSkinId: settings.portraitSkinPrefs?.[item.name] || '',
                });
            }
            return null;
        },
        onImageSkipped: ({ taskId, image, reason }) => {
            // One non-blocking notice per batch; generation continues without the image.
            if (imageSkipNoticeBatch === taskId) return;
            imageSkipNoticeBatch = taskId;
            toastr.warning(
                `已匹配到「${image.name || image.fileName}」的图片，但没有发送给模型：${reason}。生成照常进行，本批次不再重复提示。`,
            );
        },
        restoreLegacyVisibility: () => host.restoreLegacyVisibility(),
        onError: (error, details) => {
            recordError(error, details);
            toastr.warning(error.message);
        },
    });
    /** 名单行的状态图标：进行中 / 失败 / 已完成 / 排队。 */
    function roleStatusIcon(status) {
        return { processing: '⏳', failed: '❌', complete: '✅', queued: '⏳' }[status] || '⏳';
    }

    async function startGeneration(singleTarget = null) {
        if (fileOperation || pendingLibraryUpdate) return;
        const target = singleTarget && (singleTarget.id || singleTarget.name) ? singleTarget : null;
        commitRosterInput();
        try {
            if (settings.bufferModelStream) await bufferedStream.probe();
            await resultIsolation.prepare();
        } catch (error) {
            recordError(error, { phase: 'result-integrity' });
            toastr.warning(error.message);
            return;
        }
        const currentPrompt = $('#rcb-set-prompt').val();
        if (typeof currentPrompt === 'string') settings.roleNames = currentPrompt;
        roleRunner.saveInput();
        if (target) return roleRunner.generateOne(target);
        if (settings.manualMode) return roleRunner.generateOne();
        return roleRunner.start();
    }
    async function rerollCurrentRole() {
        if (settings.isRunning || fileOperation) return;
        fileOperation = true;
        updateUI();
        try {
            if (settings.bufferModelStream) await bufferedStream.probe();
            await roleRunner.rerollSelected();
        } catch (error) {
            recordError(error, { phase: 'reroll-prepare' });
            toastr.warning(error.message);
        } finally {
            fileOperation = false;
            updateUI();
        }
    }
    async function runRoleAction(action, phase) {
        if (settings.isRunning || fileOperation) return;
        fileOperation = true;
        updateUI();
        try {
            await action();
        } catch (error) {
            recordError(error, { phase });
            toastr.warning(error.message);
        } finally {
            fileOperation = false;
            updateUI();
        }
    }
    function pauseGeneration() {
        roleRunner.pause();
        toastr.info('当前角色结束后暂停');
    }
    function resumeGeneration() {
        roleRunner.resume();
        toastr.info('已恢复');
    }
    function stopGeneration() {
        roleRunner.stop();
        toastr.warning('已停止；酒馆正在生成的回复可能仍会完成');
    }

    async function resetProgress({ restart = false } = {}) {
        if (settings.isRunning || fileOperation) {
            toastr.warning('请先停止');
            return;
        }
        if (settings.generationMode === 'role-batch') {
            $(
                '#rcb-btn-start, #rcb-btn-reset, #rcb-btn-restart-role, #rcb-set-mode, #rcb-set-prompt, #rcb-set-total',
            ).prop('disabled', true);
            try {
                await roleRunner.resetPending({ restart });
            } catch (error) {
                recordError(error, { phase: 'reset-task' });
                toastr.warning(error.message);
                return;
            } finally {
                updateUI();
            }
        }
        generationStats = { startTime: null, chaptersGenerated: 0, totalCharacters: 0, errors: [] };
        saveSettings();
        updateUI();
        toastr.info(
            restart ? '已清除完成进度，点击开始从头生成；已有回复保留' : '已重置运行状态，完成记录已保留；点击开始继续',
        );
    }

    // ============================================
    // 导出
    // ============================================

    function downloadFile(content, filename, type = 'text/plain') {
        const blob = new Blob([content], { type: `${type};charset=utf-8` });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    async function verifyExportResults() {
        try {
            await resultIsolation?.verify();
            return true;
        } catch (error) {
            recordError(error, { phase: 'result-integrity' });
            toastr.warning(error.message);
            return false;
        }
    }

    async function exportNovel(silent = false) {
        if (!(await verifyExportResults())) return;
        const chapters = getAllChapters();
        if (!chapters.length) {
            if (!silent) toastr.warning('没有内容');
            return;
        }

        const totalChars = chapters.reduce((s, c) => s + c.content.length, 0);
        let text = `导出时间: ${new Date().toLocaleString()}\n总章节: ${chapters.length}\n总字数: ${totalChars}\n${'═'.repeat(40)}\n\n`;
        chapters.forEach((ch) => {
            text += `══ [${ch.floor}楼] ${ch.isUser ? '用户' : 'AI'} ══\n\n${ch.content}\n\n`;
        });

        downloadFile(text, `novel_${chapters.length}ch_${Date.now()}.txt`);
        if (!silent) toastr.success(`已导出 ${chapters.length} 条`);
    }

    async function exportAsJSON(silent = false) {
        if (!(await verifyExportResults())) return;
        const chapters = getAllChapters();
        if (!chapters.length) {
            if (!silent) toastr.warning('没有内容');
            return;
        }
        downloadFile(
            JSON.stringify({ time: new Date().toISOString(), chapters }, null, 2),
            `novel_${Date.now()}.json`,
            'application/json',
        );
        if (!silent) toastr.success('已导出 JSON');
    }

    async function importRoleImageFile(file) {
        if (!file || settings.isRunning || fileOperation) return;
        if (settings.roleImageLibrary?.items?.length) {
            $('#rcb-role-image-file').val('');
            return toastr.info('请先清空当前作品图片库，再导入下一个作品');
        }
        fileOperation = true;
        updateUI();
        const summary = $('#rcb-role-image-library-summary');
        try {
            summary.text('正在读取 ZIP 目录…');
            const result = await importRoleImageZip(file, host, {
                onProgress: ({ done, total }) => summary.text(`正在逐张导入图片 ${done}/${total}…`),
            });
            settings.roleImageLibrary = result.library;
            resetChecklistPicker();
            saveSettings();
            const listed = result.library.checklist;
            toastr.success(
                `已导入「${result.library.workName}」${result.imported} 张角色图片${result.skipped ? `，跳过 ${result.skipped} 项` : ''}；清单共 ${listed.roles.length} 个角色${listed.skins.length ? `、${listed.skins.length} 个皮肤` : ''}，可点「从清单添加到名单」`,
            );
        } catch (error) {
            toastr.warning(error.message);
        } finally {
            fileOperation = false;
            $('#rcb-role-image-file').val('');
            updateUI();
        }
    }

    async function clearRoleImages() {
        if (settings.isRunning || fileOperation) return;
        if (!settings.roleImageLibrary?.items?.length) return toastr.info('图片库已经为空');
        fileOperation = true;
        updateUI();
        try {
            const confirm = host.getContext()?.Popup?.show?.confirm;
            if (typeof confirm !== 'function') throw new Error('无法显示确认窗口，未清空图片库');
            if (!(await confirm('清空图片库', '这会删除当前图片库中的图片文件。若只是更新名单或图片，请使用“预览更新名单和图片”。确定清空？'))) return;
            const result = await clearRoleImageLibrary(settings.roleImageLibrary, host);
            settings.roleImageLibrary = result.library;
            resetChecklistPicker();
            saveSettings();
            toastr.info(
                result.failed
                    ? `已删除 ${result.deleted} 张，${result.failed} 张未能删除并保留在图片库中`
                    : `已清空图片库，共删除 ${result.deleted} 张`,
            );
        } catch (error) {
            toastr.warning(error.message);
        } finally {
            fileOperation = false;
            updateUI();
        }
    }

    const LIBRARY_BACKUP_KEY = 'st-role-card-batch:library-update-backup:v1';
    const LIBRARY_STAGE_KEY = 'st-role-card-batch:library-update-staged:v1';
    const LIBRARY_OLD_CLEANUP_KEY = 'st-role-card-batch:library-update-old-cleanup:v1';

    async function cleanupOldImages() {
        const pending = JSON.parse(localStorage.getItem(LIBRARY_OLD_CLEANUP_KEY) || '[]');
        if (!Array.isArray(pending)) throw new Error('旧图片清理记录无效');
        if (pending.length) {
            const backup = JSON.parse(localStorage.getItem(LIBRARY_BACKUP_KEY) || 'null');
            if (backup) { backup.oldImagesRemoved = true; localStorage.setItem(LIBRARY_BACKUP_KEY, JSON.stringify(backup)); }
        }
        const live = new Set((settings.roleImageLibrary?.items || []).flatMap(item => [item.path, item.thumbPath]).filter(Boolean).map(path => path.replace(/^\/+/, '')));
        const failed = [];
        for (let i = 0; i < pending.length; i++) {
            const path = pending[i];
            const normalized = typeof path === 'string' ? path.replace(/^\/+/, '') : '';
            if (!/^user\/images\/(?:st-role-card-batch-role-images|novel-auto-generator-role-images)\/[a-zA-Z0-9_-]+(?:-thumb)?\.(?:png|jpe?g|webp)$/i.test(normalized) || live.has(normalized)) { failed.push(path); continue; }
            try { await host.deleteRoleImage(path); } catch { failed.push(path); }
            if (i % 20 === 19) localStorage.setItem(LIBRARY_OLD_CLEANUP_KEY, JSON.stringify([...failed, ...pending.slice(i + 1)]));
        }
        if (failed.length) localStorage.setItem(LIBRARY_OLD_CLEANUP_KEY, JSON.stringify(failed));
        else localStorage.removeItem(LIBRARY_OLD_CLEANUP_KEY);
        return { deleted: pending.length - failed.length, failed: failed.length };
    }

    function stagedPaths() {
        const data = JSON.parse(localStorage.getItem(LIBRARY_STAGE_KEY) || '[]');
        if (!Array.isArray(data) || data.some(path => typeof path !== 'string')) throw new Error('暂存图片记录无效');
        return data;
    }

    async function cleanupStagedImages() {
        if (fileOperation || settings.isRunning) return;
        fileOperation = true;
        updateUI();
        try {
            const backup = JSON.parse(localStorage.getItem(LIBRARY_BACKUP_KEY) || 'null');
            const kept = new Set();
            for (const library of [settings.roleImageLibrary, backup?.settings?.roleImageLibrary]) {
                for (const item of library?.items || []) for (const path of [item.path, item.thumbPath]) if (path) kept.add(path);
            }
            const candidates = stagedPaths().filter(path => !kept.has(path));
            const result = await clearRoleImageLibrary({ items: candidates.map(path => ({ path })) }, host);
            if (result.failed) localStorage.setItem(LIBRARY_STAGE_KEY, JSON.stringify(result.library.items.map(item => item.path)));
            else localStorage.removeItem(LIBRARY_STAGE_KEY);
            const old = await cleanupOldImages();
            toastr.info(`已清理 ${result.deleted} 张暂存图片、${old.deleted} 张旧图片；${result.failed + old.failed} 张未能清理`);
        } catch (error) { toastr.warning(`暂存图片未清理：${error.message}`); }
        finally { fileOperation = false; updateUI(); }
    }

    function updateFingerprint() {
        return libraryUpdateFingerprint({ identity: host.snapshot().identity, roster: settings.roleNames,
            batch: currentChatBatch(), batches: settings.roleBatches, archive: settings.roleArchive,
            parked: settings.roleParked, library: settings.roleImageLibrary });
    }

    function recoverySnapshot() {
        const entries = {};
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key === RECOVERY_KEY || key?.startsWith(`${RECOVERY_KEY}:chat:`)) entries[key] = localStorage.getItem(key);
        }
        return entries;
    }

    function restoreRecoverySnapshot(entries) {
        for (const key of Object.keys(recoverySnapshot())) localStorage.removeItem(key);
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
    }

    function showLibraryUpdate(plan) {
        const names = (values) => values.length ? values.map(escapeHtml).join('、') : '无';
        const images = plan.images.map(({ name, item, reason }) => {
            const old = matchRoleImage(name, settings.roleImageLibrary).item;
            const thumb = image => image ? `<img src="${escapeAttribute(image.thumbPath || image.path)}" alt="" loading="lazy" style="width:52px;height:52px;object-fit:contain">` : '无图';
            return `<div class="rcb-role-status-row"><span>${escapeHtml(name)} ${reason ? escapeHtml(reason) : ''}</span><span>旧 ${thumb(old)} → 新 ${thumb(item)}</span></div>`;
        }).join('');
        $('#rcb-library-update-preview').html(`
            <p>默认使用图片包的完整角色清单；可以修改名单后重新核对。确认更新并保存后清理旧图库图片；已完成名录、暂移角色和已有回复保留。</p>
            <label for="rcb-library-update-roster">更新后的待核对名单（每行一个）</label>
            <textarea id="rcb-library-update-roster" rows="5" style="width:100%">${escapeHtml(plan.desired.join('\n'))}</textarea>
            <button type="button" id="rcb-library-update-recheck" class="menu_button">重新核对名单</button>
            <small id="rcb-library-update-dirty" class="rcb-hint" style="display:none">名单已修改，请重新核对后才能应用。</small>
            <details><summary>新增 ${plan.added.length}</summary>${names(plan.added)}</details>
            <details><summary>移除待生成 ${plan.removed.length}</summary>${names(plan.removed)}</details>
            <details><summary>新名单不含、保留至已完成名录 ${plan.protectedNames.length}</summary>${names(plan.protectedNames)}</details>
            <details><summary>已完成或别名匹配，将跳过 ${plan.completedAliases.length}</summary>${names(plan.completedAliases)}</details>
            <details><summary>无图片 ${plan.missingImages.length}</summary>${names(plan.missingImages)}</details>
            <details><summary>图片重名冲突 ${plan.ambiguousImages.length}</summary>${names(plan.ambiguousImages.map(x => x.name))}</details>
            <details><summary>疑似重复角色 ${plan.duplicateNames.length}</summary>${names(plan.duplicateNames.map(pair => pair.join(' / ')))}</details>
            <details><summary>疑似已完成角色的另一种写法 ${plan.suspicious.length}</summary>${names(plan.suspicious)}</details>
            <details><summary>查看所有角色的新旧图片 ${plan.images.length}</summary>${images}</details>`).show();
        $('#rcb-library-update-apply').prop('disabled', !!(plan.suspicious.length || plan.ambiguousImages.length || plan.duplicateNames.length));
        $('#rcb-library-update-cancel').prop('disabled', false);
        $('#rcb-library-update-actions').show();
    }

    async function discardLibraryUpdate() {
        if (!pendingLibraryUpdate) return;
        const candidate = pendingLibraryUpdate;
        pendingLibraryUpdate = null;
        try {
            const result = await clearRoleImageLibrary(candidate.library, host);
            if (result.failed) toastr.warning(`新图片中 ${result.failed} 张未能清理；原图片库未改变`);
            else localStorage.removeItem(LIBRARY_STAGE_KEY);
        } catch (error) { toastr.warning(`未能清理新图片：${error.message}；原图片库未改变`); }
        $('#rcb-library-update-preview, #rcb-library-update-actions').hide();
        fileOperation = false;
        updateUI();
    }

    function recheckLibraryUpdate() {
        if (!pendingLibraryUpdate) return;
        try {
            const plan = planLibraryUpdate({ roster: settings.roleNames, batch: currentChatBatch(), batches: settings.roleBatches, archive: settings.roleArchive,
                oldLibrary: settings.roleImageLibrary, newLibrary: pendingLibraryUpdate.library,
                desiredRoster: $('#rcb-library-update-roster').val() });
            pendingLibraryUpdate.plan = plan;
            showLibraryUpdate(plan);
        } catch (error) { toastr.warning(error.message); }
    }

    async function previewLibraryUpdate(file) {
        if (!file || fileOperation || settings.isRunning) return;
        if (localStorage.getItem(LIBRARY_STAGE_KEY)) return toastr.warning('检测到上次更新的暂存图片，请先点“重试清理图片”');
        if (localStorage.getItem(LIBRARY_OLD_CLEANUP_KEY)) return toastr.warning('旧图片尚未清理完毕，请先点“重试清理图片”');
        commitRosterInput();
        const batch = currentChatBatch();
        if (!batch || batch.identity !== host.snapshot().identity || batch.pending || batch.preview || host.snapshot().generating) {
            toastr.warning('请打开原批次聊天，停止生成并处理未确认的回复后再更新');
            return;
        }
        const before = updateFingerprint();
        fileOperation = true;
        updateUI();
        let library = null;
        try {
            const uploaded = [];
            localStorage.setItem(LIBRARY_STAGE_KEY, '[]');
            const result = await importRoleImageZip(file, host, {
                onProgress: ({ done, total }) => $('#rcb-role-image-library-summary').text(`准备新图片 ${done}/${total}…`),
                onUploaded: path => { uploaded.push(path); localStorage.setItem(LIBRARY_STAGE_KEY, JSON.stringify(uploaded)); },
            });
            library = result.library;
            if (disposed) throw new Error('模块已关闭，更新预览已取消');
            if (result.skipped) throw new Error(`新图片包有 ${result.skipped} 项读取或保存失败，请修正后重试`);
            if (updateFingerprint() !== before) throw new Error('聊天或原始数据发生变化，请重新预览');
            const plan = planLibraryUpdate({ roster: settings.roleNames, batch: currentChatBatch(), batches: settings.roleBatches, archive: settings.roleArchive,
                oldLibrary: settings.roleImageLibrary, newLibrary: library });
            library.noImageNames = [...(settings.roleImageLibrary.noImageNames || [])];
            pendingLibraryUpdate = { library, plan, before };
            showLibraryUpdate(plan);
        } catch (error) {
            if (library) {
                try { const result = await clearRoleImageLibrary(library, host); if (result.failed) toastr.warning(`有 ${result.failed} 张新图片未能清理`); else localStorage.removeItem(LIBRARY_STAGE_KEY); }
                catch { toastr.warning('新图片清理未完成，原图片库未改变'); }
            }
            toastr.warning(error.message);
            fileOperation = false;
            updateUI();
        } finally { $('#rcb-library-update-file').val(''); }
    }

    async function applyLibraryUpdate() {
        const update = pendingLibraryUpdate;
        if (!update || settings.isRunning || update.plan.suspicious.length || update.plan.ambiguousImages.length || update.plan.duplicateNames.length) return;
        if (updateFingerprint() !== update.before || host.snapshot().generating) {
            toastr.warning('聊天或原始数据发生变化，请取消并重新预览'); return;
        }
        $('#rcb-library-update-apply, #rcb-library-update-cancel').prop('disabled', true);
        let backup;
        try {
            backup = { version: 1, time: Date.now(), settings: JSON.parse(JSON.stringify(settings)), recovery: recoverySnapshot() };
            localStorage.setItem(LIBRARY_BACKUP_KEY, JSON.stringify(backup));
            if (!localStorage.getItem(LIBRARY_BACKUP_KEY)) throw new Error('无法读取更新前备份');
        } catch (error) {
            $('#rcb-library-update-apply, #rcb-library-update-cancel').prop('disabled', false);
            toastr.warning(`无法保存更新前备份，未应用更新：${error.message}`); return;
        }
        try {
            settings.roleArchive = [...new Set([...normalizeRoleArchive(settings.roleArchive), ...update.plan.protectedNames, ...update.plan.completedAliases])];
            settings.roleImageLibrary = update.library;
            settings.roleNames = update.plan.next.join('\n');
            roleRunner.saveInput({ strict: true });
            backup.after = updateFingerprint();
            backup.afterRecovery = recoverySnapshot();
            localStorage.setItem(LIBRARY_BACKUP_KEY, JSON.stringify(backup));
            if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
            settingsSaveTimer = null;
            await host.writeSettingsVerified(extensionName, settings);
            localStorage.removeItem(LIBRARY_STAGE_KEY);
            pendingLibraryUpdate = null;
            $('#rcb-set-prompt').val(settings.roleNames);
            $('#rcb-library-update-preview, #rcb-library-update-actions').hide();
            resetChecklistPicker();
            updateUI();
            toastr.success('更新已保存并回读核对；请刷新核对完成状态后再继续生成');
        } catch (error) {
            try {
                settings = backup.settings;
                restoreRecoverySnapshot(backup.recovery);
                if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
                settingsSaveTimer = null;
                await host.writeSettingsVerified(extensionName, settings);
                $('#rcb-library-update-cancel').prop('disabled', false);
                toastr.warning(`未能完成更新，原设置已回读核对：${error.message}。请取消预览并核对旧数据`);
            } catch (rollbackError) {
                toastr.error(`保存状态未确认，已锁定操作，请保留备份并停止：${rollbackError.message}`);
            }
            return;
        }
        try {
            const live = new Set((settings.roleImageLibrary?.items || []).flatMap(item => [item.path, item.thumbPath]).filter(Boolean).map(path => path.replace(/^\/+/, '')));
            const oldPaths = [...new Set((backup.settings.roleImageLibrary?.items || []).flatMap(item => [item.path, item.thumbPath]).filter(Boolean))].filter(path => !live.has(path.replace(/^\/+/, '')));
            localStorage.setItem(LIBRARY_OLD_CLEANUP_KEY, JSON.stringify(oldPaths));
            const result = await cleanupOldImages();
            toastr.info(`已清理 ${result.deleted} 张旧图片${result.failed ? `，${result.failed} 张未清理，可重试` : ''}`);
        } catch (error) { toastr.warning(`更新已保存，但旧图片清理未完成：${error.message}`); }
        finally { fileOperation = false; updateUI(); }
    }

    async function restoreLibraryUpdate() {
        if (fileOperation || settings.isRunning || host.snapshot().generating) return;
        let before;
        let recoveryBefore;
        try {
            const backup = JSON.parse(localStorage.getItem(LIBRARY_BACKUP_KEY) || 'null');
            if (backup?.oldImagesRemoved) throw new Error('旧图片已开始清理，无法恢复旧图库；请使用操作前的完整备份');
            if (!backup?.settings || !backup?.recovery || !backup.after || !backup.afterRecovery) throw new Error('没有可自动恢复的更新备份');
            if (updateFingerprint() !== backup.after) throw new Error('更新后名单、进度或图片库已变化，不能自动回退以免覆盖新进度');
            if (JSON.stringify(recoverySnapshot()) !== JSON.stringify(backup.afterRecovery)) throw new Error('更新后的恢复记录已变化，不能自动回退');
            before = JSON.parse(JSON.stringify(settings));
            recoveryBefore = recoverySnapshot();
            fileOperation = true;
            updateUI();
            const identity = host.snapshot().identity;
            settings.roleImageLibrary = backup.settings.roleImageLibrary;
            settings.roleArchive = backup.settings.roleArchive;
            settings.roleNames = backup.settings.roleNames;
            settings.totalChapters = backup.settings.totalChapters;
            settings.roleBatches ??= {};
            if (backup.settings.roleBatches?.[identity]) settings.roleBatches[identity] = backup.settings.roleBatches[identity];
            else delete settings.roleBatches[identity];
            settings.roleBatch = settings.roleBatches[identity] ?? null;
            restoreRecoverySnapshot(backup.recovery);
            await host.writeSettingsVerified(extensionName, settings);
            $('#rcb-set-prompt').val(settings.roleNames);
            resetChecklistPicker();
            updateUI();
            localStorage.removeItem(LIBRARY_BACKUP_KEY);
            toastr.success('已提交恢复更新前的数据；请刷新后核对。新旧图片文件仍然保留');
            fileOperation = false;
            updateUI();
        } catch (error) {
            if (!before) { toastr.warning(error.message); return; }
            try {
                settings = before;
                restoreRecoverySnapshot(recoveryBefore);
                await host.writeSettingsVerified(extensionName, settings);
                fileOperation = false;
                updateUI();
                toastr.warning(`恢复失败，更新后的数据已保留：${error.message}`);
            } catch (rollbackError) { toastr.error(`恢复状态未确认，已锁定操作：${rollbackError.message}`); }
        }
    }

    // ============================================
    // 从清单添加到角色名单
    // ============================================

    const checklistSelection = new Set();
    let checklistOpen = false;
    let checklistRenderKey = null;

    function resetChecklistPicker() {
        checklistSelection.clear();
        checklistRenderKey = null;
    }

    function checklistRowsHtml(rows) {
        return rows
            .map((row) => {
                const state = row.inRoster ? '已在名单' : row.hasImage ? '有图' : '无图';
                const cls = row.inRoster ? 'is-in-roster' : row.hasImage ? 'has-image' : 'no-image';
                const checked = !row.inRoster && checklistSelection.has(row.name) ? ' checked' : '';
                return `<label class="rcb-role-checklist-row ${cls}"><input type="checkbox" class="rcb-role-checklist-check" value="${escapeAttribute(row.name)}"${row.inRoster ? ' disabled' : ''}${checked}><span class="rcb-role-checklist-name">${escapeHtml(row.name)}</span><span class="rcb-role-checklist-tag">${state}</span></label>`;
            })
            .join('');
    }

    function updateChecklistCount() {
        const count = checklistSelection.size;
        $('#rcb-btn-role-checklist-add')
            .text(`➕ 加入名单（${count}）`)
            .prop('disabled', !count || fileOperation);
    }

    /** Re-render only when the roster, library, search or open state changed (not on the 1 s refresh). */
    function renderChecklistPicker(force = false) {
        const library = settings.roleImageLibrary;
        const hasLibrary = !!library?.items?.length;
        const available = hasLibrary && hasChecklistRoles(library);
        $('#rcb-btn-role-checklist-toggle')
            .toggle(available)
            .text(checklistOpen ? '📋 收起清单' : '📋 从清单添加到名单');
        $('#rcb-role-checklist-legacy').toggle(hasLibrary && !available);
        const panel = $('#rcb-role-checklist');
        panel.prop('hidden', !(available && checklistOpen));
        if (!available || !checklistOpen) return;
        const query = String($('#rcb-role-checklist-search').val() || '');
        const key = [library.workName, library.items.length, query, settings.roleNames].join('\u0000');
        if (!force && key === checklistRenderKey) return updateChecklistCount();
        checklistRenderKey = key;
        const view = listChecklistRoles(library, settings.roleNames, query);
        const roster = new Set(parseRoleNames(settings.roleNames));
        for (const name of [...checklistSelection]) if (roster.has(name)) checklistSelection.delete(name);
        const all = view.roles;
        const inRoster = library.checklist.roles.filter((name) => roster.has(name));
        $('#rcb-role-checklist-summary').text(
            `「${library.workName}」角色清单 ${library.checklist.roles.length} 个名字，已在名单 ${inRoster.length} 个${query.trim() ? `；搜索到 ${all.length} 个` : ''}`,
        );
        $('#rcb-role-checklist-roles').html(
            view.roles.length
                ? checklistRowsHtml(view.roles)
                : `<small class="rcb-hint">${query.trim() ? '没有搜索到角色' : '清单里没有角色'}</small>`,
        );
        updateChecklistCount();
    }

    /** Select or clear the visible, not-yet-added rows of one section. */
    function setChecklistSection(section, selected) {
        $(section)
            .find('.rcb-role-checklist-check:not(:disabled)')
            .each(function () {
                this.checked = selected;
                if (selected) checklistSelection.add(this.value);
                else checklistSelection.delete(this.value);
            });
        updateChecklistCount();
    }

    function addChecklistSelection() {
        if (fileOperation) return;
        if (settings.generationMode !== 'role-batch') return;
        const library = settings.roleImageLibrary;
        if (!hasChecklistRoles(library)) return;
        const order = library.checklist.roles;
        const names = order.filter((name) => checklistSelection.has(name));
        if (!names.length) return toastr.info('请先勾选要加入的角色');
        if (settings.isRunning) {
            try {
                roleRunner.addQueueNames(names);
                $('#rcb-set-prompt').val(settings.roleNames);
                saveSettings();
                checklistSelection.clear();
                updateUI();
                toastr.success('已加入队列');
            } catch (error) {
                toastr.warning(error.message);
            }
            return;
        }
        const result = addNamesToRoster(settings.roleNames, names);
        settings.roleNames = result.text;
        $('#rcb-set-prompt').val(settings.roleNames);
        roleRunner.saveInput();
        saveSettings();
        checklistSelection.clear();
        updateUI();
        toastr.success(
            `已加入 ${result.added.length} 个名字${result.skipped ? `，${result.skipped} 个已在名单中跳过` : ''}`,
        );
    }

    let previewEntries = [];
    let previewPosition = -1;
    let previewGestures;

    // 看图打开时压一条历史记录，让手机返回键先关掉看图，而不是把扩展面板一起退回正文。
    let previewHistoryGuard = false;

    /** 手机上返回键在 WebView 里走 history.back()，所以要先占一条历史记录。 */
    function pushPreviewHistoryGuard() {
        if (previewHistoryGuard) return;
        try {
            history.pushState({ nagRoleImagePreview: true }, '');
            previewHistoryGuard = true;
        } catch {
            // 没有 history 权限时忽略，返回键行为保持原样
        }
    }

    function releasePreviewHistoryGuard() {
        if (!previewHistoryGuard) return;
        previewHistoryGuard = false;
        try {
            history.back();
        } catch {
            // 忽略
        }
    }

    /** 返回键已经消费掉那条历史记录时才调用，不再回退一次，避免连环跳。 */
    function onPreviewPopState() {
        if (!previewHistoryGuard) return;
        previewHistoryGuard = false;
        closeRoleImagePreview({ fromPopstate: true });
    }

    /** 看图时在捕获阶段处理按键，避免酒馆同时响应。 */
    function onPreviewKeydown(event) {
        if (!['Escape', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        const preview = document.getElementById('rcb-role-image-preview');
        if (!preview || preview.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Escape') closeRoleImagePreview();
        else moveRoleImagePreview(event.key === 'ArrowRight' ? 1 : -1);
    }

    /**
     * 全屏看图用原生 <dialog> 提进浏览器顶层（top layer）。
     *
     * 酒馆在 html 上设了 `-webkit-transform: translateZ(0)` 和 `-webkit-perspective: 1000`，
     * 这两个属性都会让 html 成为 `position: fixed` 的包含块，固定定位就不再贴住视口，
     * 弹层会跟着文档盒子跑、跑到屏幕外。top layer 不受任何祖先的 transform / overflow /
     * z-index 影响，是这里唯一稳定的做法。老 WebView 没有 showModal() 时退回普通固定层。
     */
    function openRoleImagePreviewLayer(preview) {
        // 面板重绘可能把弹层放回 #extensions_settings，每次打开都重新挂到 body 上。
        if (preview.parentElement !== document.body) document.body.appendChild(preview);
        preview.hidden = false;
        pushPreviewHistoryGuard();
        if (typeof preview.showModal === 'function' && !preview.open) {
            try {
                preview.showModal();
                return;
            } catch {
                // 退回到下面的非模态渲染
            }
        }
        preview.setAttribute('open', '');
    }

    function closeRoleImagePreview({ fromPopstate = false } = {}) {
        const preview = document.getElementById('rcb-role-image-preview');
        if (!preview) return;
        if (typeof preview.close === 'function' && preview.open) preview.close();
        preview.removeAttribute('open');
        preview.hidden = true;
        previewEntries = [];
        previewPosition = -1;
        previewGestures?.reset();
        // Drop the decoded original so only thumbnails stay in memory.
        preview.querySelector('img')?.removeAttribute('src');
        // 返回键自己已经把历史记录退掉了，这里不能再退，否则会多跳一页。
        if (!fromPopstate) releasePreviewHistoryGuard();
    }

    function syncRoleImagePreviewToggle() {
        const preview = document.getElementById('rcb-role-image-preview');
        const toggle = preview?.querySelector('.rcb-role-image-preview-toggle');
        const entry = previewEntries[previewPosition];
        if (!toggle || !entry) return;
        const disabled = isRoleImageDisabled(entry.name, settings.roleImageLibrary);
        toggle.textContent = disabled ? '恢复使用这张图' : '这个角色不用图';
        toggle.disabled = settings.isRunning || fileOperation;
        preview.classList.toggle('is-disabled', disabled);
    }

    function matchCombinedRoleImage(name, library) {
        const primary = matchRoleImage(name, library);
        if (primary.item) return primary;
        if (settings.usePortraitsFallback !== false && portraitsBridge?.isAvailable?.()) {
            const fallback = portraitsBridge.matchByName(name, {
                preferredSkinId: settings.portraitSkinPrefs?.[name] || '',
            });
            if (fallback?.item) return fallback;
        }
        return primary;
    }

    function renderRoleImagePreview(preview, position) {
        const { name, image } = previewEntries[position];
        const imageElement = preview.querySelector('img');
        previewPosition = position;
        previewGestures?.reset();
        if (image.path) {
            imageElement.src = image.path;
        } else if (image.source === 'wbw-portraits' && portraitsBridge?.isAvailable?.()) {
            imageElement.removeAttribute('src');
            const myPos = position;
            void portraitsBridge.resolveRequestImage(name, { preferredSkinId: image.skinId || '' }).then((resolved) => {
                if (resolved?.path && previewPosition === myPos) imageElement.src = resolved.path;
            });
        }
        imageElement.alt = name;
        const caption = image.source === 'wbw-portraits'
            ? `${image.work ? `[${image.work}] ` : ''}${image.charName} · ${image.skinLabel}（立绘图库）`
            : (image.name === name ? name : `${name} → ${image.name}`);
        preview.querySelector('.rcb-role-image-preview-caption').textContent = caption;
        preview.querySelector('[data-preview-step="-1"]').disabled = position === 0;
        preview.querySelector('[data-preview-step="1"]').disabled = position === previewEntries.length - 1;
        syncRoleImagePreviewToggle();
    }

    function moveRoleImagePreview(step) {
        const position = previewPosition + step;
        if (!previewEntries[position]) return;
        renderRoleImagePreview(document.getElementById('rcb-role-image-preview'), position);
    }

    /** Snapshot the displayed order across pages. Only the current original is loaded. */
    function showRoleImagePreview(index) {
        const preview = document.getElementById('rcb-role-image-preview');
        if (!preview) return;
        const batch = currentChatBatch();
        const names = batch?.names || parseRoleNames(settings.roleNames);
        const library = settings.roleImageLibrary;
        const archive = getArchiveMatcher(settings.roleArchive, library?.workNames);
        const { displayIndices } = computeRoleDisplayOrder(batch, names, archive, buildParkedNameSet(batch));
        const entries = displayIndices.flatMap((rowIndex) => {
            const name = names[rowIndex];
            const image = matchCombinedRoleImage(name, library).item;
            return image ? [{ rowIndex, name, image }] : [];
        });
        const position = entries.findIndex((entry) => entry.rowIndex === index);
        if (position < 0) return;
        previewEntries = entries;
        renderRoleImagePreview(preview, position);
        openRoleImagePreviewLayer(preview);
    }

    function roleImageSlot(name, index, imageLibrary) {
        const canUseFallback = settings.usePortraitsFallback !== false && portraitsBridge?.isAvailable?.();
        if (!imageLibrary?.items?.length && !canUseFallback) return { sig: '', html: '' };
        const match = matchCombinedRoleImage(name, imageLibrary);
        if (!match.item) {
            const label = match.status === 'ambiguous' ? '?' : '';
            return {
                sig: `none|${match.reason}`,
                html: `<span class="rcb-role-thumb is-empty${match.status === 'ambiguous' ? ' is-ambiguous' : ''}" title="无图：${escapeAttribute(match.reason)}" aria-label="无图：${escapeAttribute(match.reason)}">${label}</span>`,
            };
        }
        const disabled = isRoleImageDisabled(name, imageLibrary);
        const src = match.item.thumbPath || match.item.path || '';
        const displayTitle = match.item.source === 'wbw-portraits'
            ? `${match.item.charName} · ${match.item.skinLabel}（立绘图库）`
            : match.item.name;
        const title = `${disabled ? '已设为不用图。' : ''}点击查看原图：${displayTitle}`;
        return {
            sig: `img|${index}|${src}|${disabled}|${displayTitle}`,
            html: `<button type="button" class="rcb-role-thumb${disabled ? ' is-disabled' : ''}" data-index="${index}" title="${escapeAttribute(title)}" aria-label="${escapeAttribute(`${name}：${title}`)}"><img${src ? ` src="${escapeAttribute(src)}"` : ''} alt="" loading="lazy" decoding="async" draggable="false"></button>`,
        };
    }

    /** Update rows in place so thumbnails are not rebuilt by the 1-second refresh while running. */
    function renderRoleRows(container, rows) {
        if (!container) return;
        const current = container.children;
        const sameRows =
            current.length === rows.length && rows.every((row, index) => current[index].dataset.rowKey === row.key);
        if (!sameRows) {
            container.innerHTML = rows
                .map(
                    (row) =>
                        `<div class="ttw-memory-item rcb-role-status-row" data-row-key="${escapeAttribute(row.key)}"><span class="rcb-role-status-name">${row.main}</span><span class="rcb-role-row-controls">${row.controls}</span><span class="rcb-role-image-slot" data-sig="${escapeAttribute(row.slot.sig)}">${row.slot.html}</span></div>`,
                )
                .join('');
            [...container.children].forEach((element, index) => {
                element.nagMain = rows[index].main;
                element.nagControls = rows[index].controls;
            });
            return;
        }
        rows.forEach((row, index) => {
            const element = current[index];
            const [main, controls, slot] = element.children;
            if (element.nagMain !== row.main) {
                main.innerHTML = row.main;
                element.nagMain = row.main;
            }
            if (element.nagControls !== row.controls) {
                controls.innerHTML = row.controls;
                element.nagControls = row.controls;
            }
            if (slot.dataset.sig !== row.slot.sig) {
                slot.innerHTML = row.slot.html;
                slot.dataset.sig = row.slot.sig;
            }
        });
    }

    // ============================================
    // 设置 & UI
    // ============================================

    function loadSettings() {
        const resolved = resolveExtensionSettings({
            [SETTINGS_KEY]: host.readSettings(SETTINGS_KEY),
            [LEGACY_SETTINGS_KEY]: host.readSettings(LEGACY_SETTINGS_KEY),
        });
        const savedSettings = resolved.settings;
        settings = Object.assign({}, defaultSettings, savedSettings);
        settings.rerollConfirm = settings.rerollConfirm !== false;
        settings.usePortraitsFallback = settings.usePortraitsFallback !== false;
        settings.portraitSkinPrefs = settings.portraitSkinPrefs && typeof settings.portraitSkinPrefs === 'object' ? settings.portraitSkinPrefs : {};
        // 本插件只做角色卡批量生成：忽略历史设置里的小说模式
        settings.generationMode = 'role-batch';
        const hadRoleParked = Object.hasOwn(savedSettings, 'roleParked');
        if (!Object.hasOwn(savedSettings, 'isolateRoleResult'))
            settings.isolateRoleResult = !!savedSettings.hideHistoryFromModel;
        delete settings.hideHistoryFromModel;
        settings.roleListSort = settings.roleListSort === 'pending-first' ? 'pending-first' : 'original';
        void host
            .restoreLegacyVisibility()
            .catch((error) => recordError(error, { phase: 'restore-legacy-visibility' }));
        settings.panelCollapsed = Object.assign({}, defaultSettings.panelCollapsed, settings.panelCollapsed || {});
        settings.roleArchive = dedupeRoleArchive(settings.roleArchive, settings.roleImageLibrary?.workNames);
        invalidateRoleArchive();
        settings.isRunning = false;
        settings.isPaused = false;
        try {
            roleRunner.restore();
            if (!hadRoleParked) roleRunner.migrateParkedFromBatches();
            else settings.roleParked = normalizeRoleParked(settings.roleParked);
            saveSettings();
        } catch (error) {
            recordError(error, { phase: 'load-recovery' });
            toastr.warning(error.message);
        }
        resultIsolation?.refresh();
        if (typeof host.migrateRoleImageLibrary === 'function') {
            void host
                .migrateRoleImageLibrary(settings.roleImageLibrary, {
                    onNotice: (message) =>
                        toastr.warning(`图片库未能从旧目录复制，已改为继续使用旧目录（只读）：${message}`),
                })
                .then((result) => {
                    if (disposed || !result?.migrated || !result.library) return;
                    settings.roleImageLibrary = result.library;
                    saveSettings();
                    updateUI();
                })
                .catch((error) => recordError(error, { phase: 'migrate-role-images' }));
        }
    }

    // 设置里带着整份图片库，序列化一次不便宜；酒馆的 saveSettings 又是同步序列化 + 立刻发请求。
    // UI 上连续的小改动（打字、勾选、纠错）先合并，几百毫秒内只写一次。
    const SETTINGS_SAVE_DELAY = 400;
    let settingsSaveTimer = null;

    function saveSettings() {
        if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
        settingsSaveTimer = setTimeout(() => {
            settingsSaveTimer = null;
            host.writeSettings(extensionName, settings);
        }, SETTINGS_SAVE_DELAY);
    }

    /** 立刻落盘：开始任务、卸载、页面离开时用，别丢掉最后的改动。 */
    function flushSettings() {
        if (settingsSaveTimer === null) return;
        clearTimeout(settingsSaveTimer);
        settingsSaveTimer = null;
        host.writeSettings(extensionName, settings);
    }

    // 名单输入：打字时只更新内存，停下来一会儿或失焦时再统一保存 + 重绘。
    // 上百个角色时，逐键重绘整份名单会把输入框拖到几秒后才回显。
    const ROSTER_COMMIT_DELAY = 300;
    let rosterCommitTimer = null;
    let rosterDirty = false;

    function scheduleRosterCommit() {
        rosterDirty = true;
        if (rosterCommitTimer !== null) clearTimeout(rosterCommitTimer);
        rosterCommitTimer = setTimeout(commitRosterInput, ROSTER_COMMIT_DELAY);
    }

    function commitRosterInput() {
        if (rosterCommitTimer !== null) {
            clearTimeout(rosterCommitTimer);
            rosterCommitTimer = null;
        }
        if (!rosterDirty) return;
        rosterDirty = false;
        if (settings.generationMode !== 'role-batch') return;
        const input = document.getElementById('rcb-set-prompt');
        if (input) settings.roleNames = String(input.value ?? '');
        roleRunner.saveInput();
        saveSettings();
        updateUI();
    }

    // 名录匹配器只在名录或作品名清单变化时重建。生成时每秒都会 updateUI，
    // 上万条名录重建一次要 160ms 以上，不能每次都现算。
    function getArchiveMatcher(names, workNames) {
        const workKey = Array.isArray(workNames) ? workNames.join('\u0000') : '';
        const cached = archiveMatcherCache;
        if (cached && cached.revision === archiveRevision && cached.workKey === workKey) return cached.matcher;
        const matcher = createRoleNameMatcher(names, workNames);
        archiveMatcherCache = { revision: archiveRevision, workKey, matcher };
        return matcher;
    }

    /** 收录成功后增量更新缓存，避免每完成一个角色就重建整个匹配器。 */
    function rememberArchiveName(name) {
        archiveRevision++;
        progressCountCache = null;
        renderedArchiveKey = null;
        const cached = archiveMatcherCache;
        const workKey = Array.isArray(settings.roleImageLibrary?.workNames)
            ? settings.roleImageLibrary.workNames.join('\u0000')
            : '';
        if (!cached || cached.workKey !== workKey) {
            archiveMatcherCache = null;
            return;
        }
        cached.matcher.add(name);
        cached.revision = archiveRevision;
    }

    // 列表分页：只保留当前页的行，翻页后不累积 DOM。
    const ROLE_ROWS_PAGE = 100;
    let roleRowsPage = 0;
    let archiveRowsPage = 0;

    function renderPager(prefix, total, page) {
        const pages = Math.max(1, Math.ceil(total / ROLE_ROWS_PAGE));
        $(`#${prefix}-pager`).toggle(total > ROLE_ROWS_PAGE);
        $(`#${prefix}-prev`).prop('disabled', page === 0);
        $(`#${prefix}-more`)
            .prop('disabled', page >= pages - 1)
            .text('下一页');
        $(`#${prefix}-page`).text(`${page + 1} / ${pages} 页（共 ${total} 个）`);
    }

    function renderRoleArchive(names) {
        archiveRowsPage = Math.min(archiveRowsPage, Math.max(0, Math.ceil(names.length / ROLE_ROWS_PAGE) - 1));
        const start = archiveRowsPage * ROLE_ROWS_PAGE;
        const shown = names.slice(start, start + ROLE_ROWS_PAGE);
        const key = `${archiveRevision}:${archiveRowsPage}`;
        if (key === renderedArchiveKey) return;
        renderedArchiveKey = key;
        $('#rcb-archive-count').text(names.length ? `（${names.length}）` : '');
        const rows = shown.map(
            (name, index) =>
                `<div class="rcb-archive-row"><span class="rcb-archive-name">${escapeHtml(name)}</span><button type="button" class="menu_button rcb-archive-remove" data-index="${start + index}">删除</button></div>`,
        );
        $('#rcb-archive-list').html(
            rows.length
                ? rows.join('')
                : '<small class="rcb-hint">还没有收录任何角色。生成成功会自动收录，也可以在下面批量添加。</small>',
        );
        renderPager('rcb-archive', names.length, archiveRowsPage);
    }

    async function saveRoleArchive(transform, message) {
        if (settings.isRunning || fileOperation) return;
        fileOperation = true;
        updateUI();
        try {
            const previous = normalizeRoleArchive(settings.roleArchive);
            const next = normalizeRoleArchive(transform(previous));
            const unchanged = previous.length === next.length && previous.every((name, index) => name === next[index]);
            const result = unchanged ? { added: [], removed: [] } : await roleRunner.setRoleArchive(next);
            if (!unchanged) saveSettings();
            if (message) toastr.info(typeof message === 'function' ? message({ result, previous, next }) : message);
        } catch (error) {
            recordError(error, { phase: 'change-role-archive' });
            toastr.warning(error.message);
        } finally {
            fileOperation = false;
            updateUI();
        }
    }

    /** 合并当前批次与全局 settings.roleParked 的暂移列表，保证切到新对话未开跑前也能看到并操作全部暂移角色。 */
    function getVisibleParkedEntries(batch = currentChatBatch()) {
        const entries = [];
        const seen = new Set();
        const batchByName = new Map();
        for (const item of batch?.items || []) {
            if (item?.name) batchByName.set(item.name, item);
            if (!item?.parked || !item.name || seen.has(item.name)) continue;
            seen.add(item.name);
            entries.push({
                id: item.id || '',
                name: item.name,
                failed: Boolean(item.failed),
                error: item.error || null,
            });
        }
        for (const entry of normalizeRoleParked(settings.roleParked)) {
            if (seen.has(entry.name)) continue;
            const batchItem = batchByName.get(entry.name);
            if (batchItem && (batchItem.parked === false || roleComplete(batchItem))) continue;
            seen.add(entry.name);
            entries.push({
                id: batchItem?.id || '',
                name: entry.name,
                failed: Boolean(batchItem?.failed || entry.failed),
                error: batchItem?.error || entry.error || null,
            });
        }
        return entries;
    }

    function buildParkedNameSet(batch = currentChatBatch()) {
        const set = new Set(normalizeRoleParked(settings.roleParked).map((entry) => entry.name));
        for (const item of batch?.items || []) {
            if (item?.parked && item.name) set.add(item.name);
        }
        return set;
    }

    function isRoleIndexParked(batch, parkedNames, index, name) {
        const item = batch?.items?.[index];
        if (item && typeof item.parked === 'boolean') return item.parked;
        return parkedNames.has(name);
    }

    function roleSortMode() {
        return settings.roleListSort === 'pending-first' ? 'pending-first' : 'original';
    }

    function computeRoleDisplayOrder(batch, roleNames, archiveNameMatcher, parkedNames) {
        const visibleIndices = roleNames
            .map((_, index) => index)
            .filter((index) => !isRoleIndexParked(batch, parkedNames, index, roleNames[index]));
        const displayIndices = orderVisibleRoleIndices(
            visibleIndices,
            (index) => resolveRoleStatus(batch?.items?.[index], archiveNameMatcher.has(roleNames[index])).complete,
            roleSortMode(),
        );
        return { visibleIndices, displayIndices };
    }

    function currentDisplayPosition(visibleIndices, displayIndices, batchIndex) {
        if (!displayIndices.length) return { position: 0, targetIndex: 0 };
        const fallbackIndex = visibleIndices.find((index) => index >= batchIndex) ?? visibleIndices[0];
        const position = Math.max(0, displayIndices.indexOf(fallbackIndex));
        return { position, targetIndex: fallbackIndex };
    }

    /** 查找下一个在手动模式下将要生成的角色名（跳过已完成、名录与全局/当前批次暂移项）。 */
    function nextManualRoleName() {
        const batch = currentChatBatch();
        const names = batch?.names || parseRoleNames(settings.roleNames);
        if (!names.length) return null;
        const parkedNames = buildParkedNameSet(batch);
        const archiveNames = Array.isArray(settings.roleArchive) ? settings.roleArchive : [];
        const matcher = getArchiveMatcher(archiveNames, settings.roleImageLibrary?.workNames);
        for (let index = 0; index < names.length; index++) {
            const name = names[index];
            const item = batch?.items?.[index];
            if (isRoleIndexParked(batch, parkedNames, index, name)) continue;
            if (!resolveRoleStatus(item, matcher.has(name)).complete) return name;
        }
        return null;
    }

    /** 检查当前聊天是否应显示聊天底栏的手动「生成下一个」按钮。 */
    function isWriteCardChat() {
        const identity = host.snapshot().identity;
        if (identity == null) return false;
        const batch = currentChatBatch();
        if (batch && batch.identity === identity) return true;
        const names = parseRoleNames(settings.roleNames);
        if (!names.length) return false;
        const chat = host.getChat();
        if (!Array.isArray(chat) || !chat.length) return false;
        for (let index = chat.length - 1; index >= 0; index--) {
            const message = chat[index];
            if (message?.is_user) return typeof message.mes === 'string' && message.mes.includes('[[角色名]]');
        }
        return false;
    }

    function ensureChatManualBar() {
        const sendForm = document.getElementById('send_form');
        if (!sendForm) return null;
        let bar = document.getElementById('rcb-chat-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'rcb-chat-bar';
            bar.className = 'flex-container flexGap5';
            bar.hidden = true;
            bar.innerHTML =
                '<button type="button" id="rcb-chat-next" class="menu_button">▶️ 生成下一个</button>' +
                '<button type="button" id="rcb-chat-park" class="menu_button" hidden>⏸ 暂移</button>' +
                '<button type="button" id="rcb-chat-stop" class="menu_button" hidden>⏹️ 停止</button>';
            const nextBtn = bar.querySelector('#rcb-chat-next');
            const parkBtn = bar.querySelector('#rcb-chat-park');
            const stopBtn = bar.querySelector('#rcb-chat-stop');
            nextBtn?.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                void startGeneration();
            });
            parkBtn?.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (settings.isRunning || fileOperation) return;
                const targetName = nextManualRoleName();
                if (!targetName) return;
                try {
                    roleRunner.parkRole(targetName);
                    $('#rcb-set-prompt').val(settings.roleNames);
                    saveSettings();
                    updateUI();
                    toastr.info(`已将「${targetName}」移至暂移区`);
                } catch (error) {
                    toastr.warning(error.message);
                }
            });
            stopBtn?.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                stopGeneration();
            });
        }
        if (bar.parentElement !== sendForm) {
            const nonQr = sendForm.querySelector('#nonQRFormItems');
            if (nonQr) sendForm.insertBefore(bar, nonQr);
            else sendForm.appendChild(bar);
        }
        return bar;
    }

    function syncChatManualBar() {
        if (disposed) return;
        const bar = ensureChatManualBar();
        if (!bar) return;
        const show = Boolean(settings.manualMode) && settings.generationMode === 'role-batch' && isWriteCardChat();
        bar.hidden = !show;
        if (!show) return;
        const busy = settings.isRunning || fileOperation;
        const nextName = nextManualRoleName();
        const nextBtn = bar.querySelector('#rcb-chat-next');
        const parkBtn = bar.querySelector('#rcb-chat-park');
        const stopBtn = bar.querySelector('#rcb-chat-stop');
        if (nextBtn) {
            if (settings.isRunning) {
                nextBtn.textContent = '⏳ 生成中…';
                nextBtn.disabled = true;
            } else if (nextName) {
                nextBtn.textContent = `▶️ 生成下一个：${nextName}`;
                nextBtn.title = `手动生成下一个角色：${nextName}`;
                nextBtn.disabled = busy;
            } else {
                nextBtn.textContent = '▶️ 生成下一个（已全部完成）';
                nextBtn.title = '当前名单没有待生成角色';
                nextBtn.disabled = true;
            }
        }
        if (parkBtn) {
            const showPark = !settings.isRunning && Boolean(nextName);
            parkBtn.hidden = !showPark;
            parkBtn.disabled = !showPark || busy;
            parkBtn.title = nextName ? `将「${nextName}」移至暂移区并跳到下一个` : '';
        }
        if (stopBtn) {
            stopBtn.hidden = !settings.isRunning;
            stopBtn.disabled = !settings.isRunning;
        }
    }

    function updateUI() {
        lastUiIdentity = host.snapshot().identity ?? null;
        resultIsolation?.refresh();
        roleSelection?.refresh();
        const batchMode = settings.generationMode === 'role-batch';
        const batch = batchMode ? currentChatBatch() : null;
        if (batchMode && batch && !settings.isRunning && !fileOperation && settings.roleNames !== batch.inputNames) {
            const parsed = parseRoleNames(settings.roleNames);
            const namesChanged =
                !Array.isArray(batch.names) ||
                batch.names.length !== parsed.length ||
                batch.names.some((name, index) => name !== parsed[index]);
            if (namesChanged) {
                updateRoleNames(batch, parsed);
                applyParkedRoles(batch, settings.roleParked);
                applyArchiveSkips(batch, settings.roleArchive, settings.roleImageLibrary?.workNames);
                batch.inputNames = settings.roleNames;
                batch.inputLimit = settings.totalChapters;
            }
        }
        const roleNames = batch?.names || parseRoleNames(settings.roleNames);
        const busy = settings.isRunning || fileOperation;
        $('#rcb-set-mode, #rcb-set-prompt, #rcb-set-total').prop('disabled', busy);
        $('#rcb-set-total').prop('readOnly', batchMode);
        if (batchMode) $('#rcb-set-total').val(roleNames.length);
        $('#rcb-role-name-hint').toggle(batchMode);
        const imageLibrary = settings.roleImageLibrary;
        const imageCount = Array.isArray(imageLibrary?.items) ? imageLibrary.items.length : 0;
        $('#rcb-role-image-library-controls').toggle(batchMode);
        $('#rcb-role-image-library-summary').text(
            imageCount ? `${imageLibrary.workName}：${imageCount} 张图片` : '尚未导入作品 ZIP 图片',
        );
        const portraitsReady = Boolean(portraitsBridge?.isAvailable?.());
        const portraitsInfo = portraitsReady ? portraitsBridge.getSummary() : { charCount: 0, skinCount: 0 };
        $('#rcb-set-portraits-fallback').prop('checked', settings.usePortraitsFallback !== false);
        $('#rcb-portraits-bridge-status').text(
            portraitsReady
                ? `已连通立绘图库：${portraitsInfo.charCount} 角色 / ${portraitsInfo.skinCount} 皮肤（ZIP 未命中时自动复用，零重复存储）`
                : '立绘图库模块未启用；可在「模块管理 → 被动增强」开启「角色立绘临时挂载」',
        );
        $('#rcb-btn-role-image-import, #rcb-btn-role-image-clear, #rcb-role-image-file, #rcb-library-update-open, #rcb-library-update-restore, #rcb-library-update-cleanup').prop('disabled', busy);
        if (batchMode) renderChecklistPicker();
        const archiveNames = Array.isArray(settings.roleArchive) ? settings.roleArchive : [];
        const archiveNameMatcher = getArchiveMatcher(archiveNames, imageLibrary?.workNames);
        const parkedNames = batchMode ? buildParkedNameSet(batch) : new Set();
        const parkedInRosterCount = batchMode
            ? roleNames.filter((name, index) => isRoleIndexParked(batch, parkedNames, index, name)).length
            : 0;
        const total = batchMode ? Math.max(0, roleNames.length - parkedInRosterCount) : settings.totalChapters;
        let completed = batchMode ? 0 : settings.currentChapter;
        if (batchMode) {
            const cached = progressCountCache;
            if (
                cached &&
                cached.batch === batch &&
                cached.revision === batch?.revision &&
                cached.items === batch?.items &&
                cached.names === roleNames &&
                cached.archiveRevision === archiveRevision &&
                cached.parkedInRosterCount === parkedInRosterCount
            ) {
                completed = cached.completed;
            } else {
                completed = 0;
                for (let index = 0; index < roleNames.length; index++) {
                    const name = roleNames[index];
                    if (isRoleIndexParked(batch, parkedNames, index, name)) continue;
                    const item = batch?.items?.[index];
                    if (resolveRoleStatus(item, archiveNameMatcher.has(name)).complete) completed++;
                }
                progressCountCache = {
                    batch,
                    revision: batch?.revision,
                    items: batch?.items,
                    names: roleNames,
                    archiveRevision,
                    parkedInRosterCount,
                    completed,
                };
            }
        }
        const pct = total > 0 ? ((completed / total) * 100).toFixed(1) : 0;
        $('#rcb-progress-fill').css('width', `${pct}%`);
        $('#rcb-progress-text').text(`${completed} / ${total} (${pct}%)`);
        renderRoleArchive(archiveNames);
        $(
            '#rcb-archive-input, #rcb-btn-archive-add, #rcb-btn-archive-collect, #rcb-btn-archive-clear, .rcb-archive-remove',
        ).prop('disabled', busy);
        let repeatedNames = [];
        if (batchMode) {
            const rawNames = String(settings.roleNames || '');
            if (duplicateNamesCache?.raw === rawNames) {
                repeatedNames = duplicateNamesCache.result;
            } else {
                repeatedNames = duplicateRoleNames(rawNames);
                duplicateNamesCache = { raw: rawNames, result: repeatedNames };
            }
        }
        $('#rcb-role-duplicate-hint')
            .toggle(repeatedNames.length > 0)
            .text(
                repeatedNames.length
                    ? `名单中有 ${repeatedNames.length} 个重复全名，保存后自动去重：${repeatedNames.slice(0, 5).join('、')}${repeatedNames.length > 5 ? '…' : ''}`
                    : '',
            );
        const currentBatch = batch?.identity === host.snapshot().identity ? batch : null;
        const chat = batchMode ? host.getChat() : null;
        const result = currentBatch?.resultFloor != null ? chat?.[currentBatch.resultFloor] : chat?.at(-1);
        let unknownPages = 0;
        if (batchMode && result && !result.is_user && !result.is_system) {
            const swipesLen = Array.isArray(result.swipes) ? result.swipes.length : 1;
            const swipeId = result.swipe_id ?? 0;
            const rev = currentBatch?.revision ?? -1;
            if (
                unknownPagesCache &&
                unknownPagesCache.batch === currentBatch &&
                unknownPagesCache.rev === rev &&
                unknownPagesCache.result === result &&
                unknownPagesCache.swipesLen === swipesLen &&
                unknownPagesCache.swipeId === swipeId
            ) {
                unknownPages = unknownPagesCache.count;
            } else {
                unknownPages = countUnidentifiedRolePages(currentBatch, result);
                unknownPagesCache = { batch: currentBatch, rev, result, swipesLen, swipeId, count: unknownPages };
            }
        }
        $('#rcb-role-unidentified-hint')
            .toggle(unknownPages > 0)
            .text(
                unknownPages
                    ? `有 ${unknownPages} 条备选回复缺少可核对的当前批次角色记录，无法自动判断是否同名；请先人工核对。`
                    : '',
            );
        const sortMode = roleSortMode();
        $('#rcb-role-sort-toggle')
            .toggle(batchMode && roleNames.length > 0)
            .toggleClass('is-active', sortMode === 'pending-first')
            .text(sortMode === 'pending-first' ? '排序：待生成置顶' : '排序：原顺序')
            .attr(
                'title',
                sortMode === 'pending-first'
                    ? '当前将待生成/失败角色显示在上方，已完成排在下方（仅显示排序，点击切回原顺序）'
                    : '当前按原名单顺序显示（仅显示排序，点击切换为待生成置顶）',
            );
        $('#rcb-role-correction-toggle')
            .toggle(batchMode && !!batch)
            .prop('disabled', busy);
        $('#rcb-btn-audit-replies')
            .toggle(batchMode && !!batch)
            .prop('disabled', busy);
        $('#rcb-btn-restore-prompt')
            .toggle(batchMode && !!batch)
            .prop('disabled', busy);
        $('#rcb-panel-archive').toggle(batchMode);
        $('#rcb-role-correction-toggle').text(roleCorrection ? '完成纠错' : '手动纠错');
        $('#rcb-role-correction-hint').toggle(batchMode && roleCorrection && !!batch);
        $('#rcb-btn-export-json').prop('disabled', busy);
        $('#rcb-btn-export-json').text('📦 JSON');
        $('#rcb-btn-export-json').attr('title', '按下方楼层范围与标签设置导出 JSON');
        $('#rcb-set-autosave, #rcb-set-retries').prop('disabled', batchMode);
        $(
            '#rcb-set-minlen, #rcb-set-min-tokens, #rcb-set-isolate-result, #rcb-set-reroll-confirm, #rcb-set-buffer-stream',
        ).prop('disabled', busy);
        $('.rcb-result-isolation-setting').toggle(batchMode);
        $('#rcb-minlen-label').text(batchMode ? '最小字数（防截断）' : '最小章节长度');
        $('#rcb-total-label').text(batchMode ? '角色总数（自动）' : '目标章节');
        $('#rcb-prompt-label').text(batchMode ? '角色名单（每行一个）' : '提示词');
        $('#rcb-role-results').toggle(batchMode);
        const { visibleIndices, displayIndices } = batchMode
            ? computeRoleDisplayOrder(batch, roleNames, archiveNameMatcher, parkedNames)
            : { visibleIndices: [], displayIndices: [] };
        const parked = batchMode ? getVisibleParkedEntries(batch) : [];
        const manualMode = Boolean(settings.manualMode);
        $('#rcb-parked-count').text(`（${parked.length}）`);
        $('#rcb-parked-restore-all').prop('disabled', !parked.length || fileOperation);
        $('#rcb-parked-copy').prop('disabled', !parked.length);
        const parkedKey = `${manualMode ? 1 : 0}:${busy ? 1 : 0}|${parked
            .map((item) => `${item.id}:${item.name}:${item.failed ? 1 : 0}:${item.error || ''}`)
            .join('\u0000')}`;
        if (parkedKey !== renderedParkedKey) {
            renderedParkedKey = parkedKey;
            $('#rcb-parked-list').html(
                parked
                    .map((item) => {
                        const icon = item.failed ? '❌' : '⏸';
                        const reason = item.error
                            ? ` <span class="rcb-role-failure" data-id="${escapeAttribute(item.id)}" data-name="${escapeAttribute(item.name)}" title="${escapeAttribute(item.error)}">⚠</span>`
                            : '';
                        const manualBtn = manualMode
                            ? `<button type="button" class="menu_button rcb-manual-gen" data-id="${escapeAttribute(item.id)}" data-name="${escapeAttribute(item.name)}" title="手动单独生成 ${escapeAttribute(item.name)}"${busy ? ' disabled' : ''}>生成</button>`
                            : '';
                        return `<div class="rcb-role-status-row"><span class="rcb-role-status-name">${icon} ${escapeHtml(item.name)}${reason}</span><span class="rcb-role-row-controls">${manualBtn}<button type="button" class="menu_button rcb-queue-action" data-id="${escapeAttribute(item.id)}" data-name="${escapeAttribute(item.name)}" data-action="restore-origin" title="放回原来的名单位置">原处</button><button type="button" class="menu_button rcb-queue-action" data-id="${escapeAttribute(item.id)}" data-name="${escapeAttribute(item.name)}" data-action="restore" title="放回队尾集中生成">队尾</button></span></div>`;
                    })
                    .join('') || '<small class="rcb-hint">没有暂移角色</small>',
            );
        }
        roleRowsPage = Math.min(roleRowsPage, Math.max(0, Math.ceil(displayIndices.length / ROLE_ROWS_PAGE) - 1));
        const rowStart = roleRowsPage * ROLE_ROWS_PAGE;
        const shownRows = batchMode
            ? displayIndices.slice(rowStart, rowStart + ROLE_ROWS_PAGE).map((index) => {
                  const name = roleNames[index];
                  const item = batch?.items[index] || {};
                  const suffix = item.processing ? ' 生成中' : '';
                  const roleState = resolveRoleStatus(item, archiveNameMatcher.has(name));
                  const manual = roleState.manual ? '（手动）' : '';
                  const archivedMark = roleState.archived ? '（名录）' : '';
                  // 失败原因或名称不符警告以前只存在数据里、界面上看不到
                  const issueText = item.error || item.nameWarning;
                  const failureMark = issueText
                      ? ` <span class="rcb-role-failure" data-index="${index}" title="${escapeAttribute(issueText)}">⚠</span>`
                      : '';
                  const queueEligible =
                      item.id &&
                      !item.processing &&
                      !item.failed &&
                      !roleState.complete &&
                      (item.parked || !settings.isRunning || index >= batch.index);
                  const parkOnlyEligible =
                      !queueEligible &&
                      !item.processing &&
                      !item.parked &&
                      !roleState.complete &&
                      ((item.id && item.failed && !busy) || (!item.id && !busy));
                  const queueControls = queueEligible
                      ? `<details class="rcb-queue-menu"><summary>操作</summary><button type="button" class="menu_button rcb-queue-action" data-id="${escapeAttribute(item.id)}" data-name="${escapeAttribute(name)}" data-action="top">置顶</button><button type="button" class="menu_button rcb-queue-action" data-id="${escapeAttribute(item.id)}" data-name="${escapeAttribute(name)}" data-action="park">暂移</button></details><button type="button" class="menu_button rcb-queue-drag" data-id="${escapeAttribute(item.id)}" aria-label="长按拖动排序">☰</button>`
                      : parkOnlyEligible
                        ? `<button type="button" class="menu_button rcb-queue-action" data-id="${escapeAttribute(item.id || '')}" data-name="${escapeAttribute(name)}" data-action="park" title="移至暂移区">暂移</button>`
                        : '';
                  const manualBtn =
                      manualMode && !item.processing
                          ? `<button type="button" class="menu_button rcb-manual-gen" data-id="${escapeAttribute(item.id || '')}" data-name="${escapeAttribute(name)}" title="手动单独生成 ${escapeAttribute(name)}"${busy ? ' disabled' : ''}>生成</button>`
                          : '';
                  const controls =
                      manualBtn +
                      queueControls +
                      (roleCorrection && item.id
                          ? `<span class="rcb-role-correction-actions"><button type="button" class="menu_button rcb-role-status-set" data-index="${index}" data-status="complete">✓ 完成</button><button type="button" class="menu_button rcb-role-status-set" data-index="${index}" data-status="failed">✗ 失败</button><button type="button" class="menu_button rcb-role-status-set" data-index="${index}" data-status="auto">自动</button></span>`
                          : '');
                  return {
                      key: `${index}:${name}`,
                      main: `${item.parked ? '⏸ 暂移' : roleStatusIcon(roleState.status)} ${index + 1}. ${escapeHtml(name)}${suffix}${manual}${archivedMark}${failureMark}`,
                      controls,
                      slot: roleImageSlot(name, index, imageLibrary),
                  };
              })
            : [];
        // 只计算当前页，避免隐藏行仍重复进行名称、图片匹配和 HTML 构造。
        renderRoleRows($('#rcb-role-results')[0], shownRows);
        renderPager('rcb-role-rows', batchMode ? displayIndices.length : 0, roleRowsPage);
        {
            // 「跳到当前」只在名单跨页时出现；已经在那一页就禁用
            const totalVisible = batchMode ? displayIndices.length : 0;
            const { position } = currentDisplayPosition(visibleIndices, displayIndices, batch?.index ?? 0);
            $('#rcb-role-rows-jump')
                .prop('disabled', roleRowsPage === Math.floor(position / ROLE_ROWS_PAGE))
                .attr('title', totalVisible ? `跳到正在生成的第 ${position + 1} 行（共 ${totalVisible} 个）` : '');
        }
        $('#rcb-role-results .rcb-role-status-set').prop('disabled', busy);
        syncRoleImagePreviewToggle();

        const [txt, cls] = settings.isRunning
            ? settings.isPaused
                ? ['⏸️ 已暂停', 'paused']
                : ['▶️ 运行中', 'running']
            : ['⏹️ 已停止', 'stopped'];
        $('#rcb-status').text(txt).removeClass('stopped paused running').addClass(cls);

        $('#rcb-mode-auto').toggleClass('is-active', !manualMode).prop('disabled', busy);
        $('#rcb-mode-manual').toggleClass('is-active', manualMode).prop('disabled', busy);
        $('#rcb-btn-start').toggle(!manualMode).prop('disabled', busy);
        $('#rcb-manual-bar-hint').toggle(manualMode);
        $('#rcb-btn-pause')
            .toggle(!manualMode)
            .prop('disabled', !settings.isRunning || settings.isPaused);
        $('#rcb-btn-resume').toggle(!manualMode).prop('disabled', !settings.isPaused);
        $('#rcb-btn-stop').prop('disabled', !settings.isRunning);
        $('#rcb-btn-reset').prop('disabled', busy);
        $('#rcb-btn-start').text(batchMode ? '▶️ 开始／继续' : '▶️ 开始');
        $('#rcb-btn-reset').text(batchMode ? '🔄 重置（保留已完成）' : '🔄 重置');
        $('#rcb-btn-restart-role').toggle(batchMode).prop('disabled', busy);
        syncChatManualBar();

        if (settings.isRunning && generationStats.startTime && generationStats.chaptersGenerated > 0) {
            const elapsed = Date.now() - generationStats.startTime;
            const avg = elapsed / generationStats.chaptersGenerated;
            $('#rcb-time-elapsed').text(formatDuration(elapsed));
            $('#rcb-time-remaining').text(formatDuration(avg * (total - completed)));
        }
        $('#rcb-stat-errors').text(generationStats.errors.length);

        $('#rcb-set-start-floor, #rcb-set-end-floor').prop('disabled', settings.exportAll);
        $('#rcb-floor-inputs').toggleClass('disabled', settings.exportAll);

        // 发送阶段弹窗设置
        $('#rcb-send-toast-settings').toggleClass('disabled', !settings.enableSendToastDetection);
        $('#rcb-set-send-toast-timeout, #rcb-set-send-post-toast-wait').prop(
            'disabled',
            !settings.enableSendToastDetection,
        );

        // 回复阶段弹窗设置
        $('#rcb-reply-toast-settings').toggleClass('disabled', !settings.enableReplyToastDetection);
        $('#rcb-set-reply-toast-timeout, #rcb-set-reply-post-toast-wait').prop(
            'disabled',
            !settings.enableReplyToastDetection,
        );
    }

    function toggleTagSettings() {
        $('#rcb-tags-container, #rcb-separator-container').toggle(settings.extractMode === 'tags');
    }

    function togglePanel(panelId) {
        const panel = $(`#rcb-panel-${panelId}`);
        const isCollapsed = panel.hasClass('collapsed');

        if (isCollapsed) {
            panel.removeClass('collapsed');
            settings.panelCollapsed[panelId] = false;
        } else {
            panel.addClass('collapsed');
            settings.panelCollapsed[panelId] = true;
        }

        saveSettings();
    }

    function createUI() {
        const html = `
    <div id="rcb-container">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>${PLUGIN_DISPLAY_NAME}</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                
                <div class="rcb-section rcb-status-panel">
                    <span id="rcb-status" class="rcb-status-badge stopped">⏹️ 已停止</span>
                    <div class="rcb-progress-container">
                        <div class="rcb-progress-bar"><div id="rcb-progress-fill" class="rcb-progress-fill"></div></div>
                        <div id="rcb-progress-text">0 / 1000 (0%)</div>
                    </div>
                    <div class="rcb-stats-row">
                        <span>⏱️ <span id="rcb-time-elapsed">--:--:--</span></span>
                        <span>⏳ <span id="rcb-time-remaining">--:--:--</span></span>
                        <span>❌ <span id="rcb-stat-errors">0</span></span>
                    </div>
                </div>
                
                <div class="rcb-section rcb-controls">
                    <div class="rcb-btn-row rcb-mode-switch" role="group" aria-label="生成模式切换">
                        <button type="button" id="rcb-mode-auto" class="menu_button is-active">🤖 自动批量</button>
                        <button type="button" id="rcb-mode-manual" class="menu_button">✋ 手动生成</button>
                    </div>
                    <div class="rcb-btn-row">
                        <button id="rcb-btn-start" class="menu_button">▶️ 开始</button>
                        <button id="rcb-btn-pause" class="menu_button" disabled>⏸️ 暂停</button>
                        <button id="rcb-btn-resume" class="menu_button" disabled>⏯️ 恢复</button>
                        <button id="rcb-btn-stop" class="menu_button" disabled>⏹️ 停止</button>
                    </div>
                    <small id="rcb-manual-bar-hint" class="rcb-hint" style="display:none">手动模式：「▶️ 生成下一个」与「⏸ 暂移」位于聊天楼层底部（快速回复区域），也可在下方名单行直接点「生成」。</small>
                    <div class="rcb-btn-row"><button id="rcb-btn-reset" class="menu_button">🔄 重置</button><button id="rcb-btn-restart-role" class="menu_button" style="display:none">从头生成</button></div>
                    <div class="rcb-checkbox-group"><label class="rcb-checkbox-label"><input type="checkbox" id="rcb-set-buffer-stream"><span>任务流式回复由服务端暂存</span></label></div>
                    <small class="rcb-hint">需要安装服务器缓冲组件。页面恢复后继续接收；服务或模型断开仍可能中断。</small>
                    <div class="rcb-btn-row"><button id="rcb-btn-error-log" class="menu_button">下载错误日志</button><button id="rcb-btn-clear-errors" class="menu_button">清空错误日志</button></div>
                </div>

                <!-- 📝 生成设置模块 -->
                <div id="rcb-panel-generate" class="rcb-section rcb-settings rcb-collapsible">
                    <div class="rcb-panel-header" data-panel="generate">
                        <span class="rcb-panel-title">📝 生成设置</span>
                        <div class="rcb-panel-actions">
                            <span class="rcb-help-btn" data-help="generate" title="帮助">❓</span>
                            <span class="rcb-collapse-icon">▼</span>
                        </div>
                    </div>
                    <div class="rcb-panel-content">
                        <!-- 本插件只做角色卡批量生成，不再提供小说模式切换 -->
                        <div class="rcb-setting-item" style="display:none"><label>生成方式</label><select id="rcb-set-mode"><option value="novel">原有自动续写</option><option value="role-batch">同楼层批量生成</option></select></div>
                        <div class="rcb-setting-item"><label id="rcb-total-label">目标章节</label><input type="number" id="rcb-set-total" min="1"></div>
                        <div class="rcb-setting-item"><label id="rcb-prompt-label">提示词</label><textarea id="rcb-set-prompt" rows="4"></textarea></div>
                        <small id="rcb-role-name-hint" class="rcb-hint" style="display:none">每行一个完整角色名。同名只处理一次，已有成功结果自动跳过。修改写卡提示词：先停止任务，在聊天中编辑并保存原提示词楼层，保留 [[角色名]]；继续或重生成时自动使用新提示词。</small>
                        <div id="rcb-role-image-library-controls" class="rcb-role-image-library-controls" style="display:none">
                            <div class="rcb-btn-row">
                                <button type="button" id="rcb-btn-role-image-import" class="menu_button">📥 导入作品 ZIP</button>
                                <button type="button" id="rcb-btn-role-image-clear" class="menu_button">🗑️ 清空图片库</button>
                                <input id="rcb-role-image-file" type="file" accept=".zip,application/zip" hidden>
                            </div>
                            <div class="rcb-btn-row">
                                <button type="button" id="rcb-library-update-open" class="menu_button">🔄 预览更新名单和图片</button>
                                <button type="button" id="rcb-library-update-restore" class="menu_button">↩️ 恢复更新前</button>
                                <button type="button" id="rcb-library-update-cleanup" class="menu_button">🧹 重试清理图片</button>
                                <input id="rcb-library-update-file" type="file" accept=".zip,application/zip" hidden>
                            </div>
                            <small class="rcb-hint">先预览并备份；保存新图库后会清理旧图。已完成名录和暂移角色保留，旧图清理后需用完整备份恢复。</small>
                            <div id="rcb-library-update-preview" class="rcb-hint" style="display:none"></div>
                            <div id="rcb-library-update-actions" class="rcb-btn-row" style="display:none">
                                <button type="button" id="rcb-library-update-apply" class="menu_button">确认应用更新</button>
                                <button type="button" id="rcb-library-update-cancel" class="menu_button">取消更新</button>
                            </div>
                            <small id="rcb-role-image-library-summary" class="rcb-hint">尚未导入作品图片</small>
                            <label class="rcb-checkbox-label"><input type="checkbox" id="rcb-set-portraits-fallback"><span>ZIP 未命中时自动复用「角色立绘图库」（wbw-portraits）</span></label>
                            <small id="rcb-portraits-bridge-status" class="rcb-hint"></small>
                            <div class="rcb-btn-row">
                                <button type="button" id="rcb-btn-role-checklist-toggle" class="menu_button" style="display:none">📋 从清单添加到名单</button>
                            </div>
                            <small id="rcb-role-checklist-legacy" class="rcb-hint" style="display:none">这个图片库是旧版本导入的，没有保存清单里的角色名。清空图片库后重新导入同一个 ZIP，即可从清单把角色加入名单。</small>
                            <div id="rcb-role-checklist" class="rcb-role-checklist" hidden>
                                <input type="search" id="rcb-role-checklist-search" class="text_pole" placeholder="搜索角色名" autocomplete="off" enterkeyhint="search">
                                <small id="rcb-role-checklist-summary" class="rcb-hint"></small>
                                <div class="rcb-btn-row rcb-role-checklist-actions">
                                    <button type="button" class="menu_button rcb-role-checklist-all" data-target="#rcb-role-checklist-roles">全选</button>
                                    <button type="button" class="menu_button rcb-role-checklist-none" data-target="#rcb-role-checklist-roles">全不选</button>
                                    <button type="button" id="rcb-btn-role-checklist-add" class="menu_button" disabled>➕ 加入名单（0）</button>
                                </div>
                                <div id="rcb-role-checklist-roles" class="rcb-role-checklist-list"></div>
                                <small class="rcb-hint">名字和清单完全一致，加入后与图片同名；只展示角色清单，皮肤不加入名单。已在名单里的灰色不可选。全选只选当前搜索结果。</small>
                            </div>
                            <small class="rcb-hint">名单里角色名右边有缩略图＝有图，点缩略图看原图；空框＝无图，照常按文字生成。匹配顺序：先完整名称，再去掉作品名后按「角色名+备注」（如 安比（绝区零）改 → 安比（改））；写了备注但没有对应形态图时不使用本体图，不做模糊匹配。</small>
                        </div>
                        <small id="rcb-role-duplicate-hint" class="rcb-hint" style="display:none"></small>
                        <small id="rcb-role-unidentified-hint" class="rcb-hint" style="display:none"></small>
                        <div class="rcb-checkbox-group rcb-result-isolation-setting">
                            <label class="rcb-checkbox-label" title="当前页及前后各一页正常预览，旧角色卡不进入下一次请求；预设、命令和上方消息照常使用"><input type="checkbox" id="rcb-set-isolate-result"><span>隔离写卡结果（三页预览豁免）</span></label><small id="rcb-result-preview-window" class="rcb-hint" hidden></small>
                            <label class="rcb-checkbox-label" title="开启：重生成此角色时新内容先作为候选版本放在末尾，确认“用这版替换”后才替换原页，可“再生成一版”比较或“放弃”。关闭：生成完成并校验通过后自动替换"><input type="checkbox" id="rcb-set-reroll-confirm"><span>重生成后手动确认</span></label>
                        </div>
                        <div class="rcb-setting-item rcb-result-isolation-setting">
                            <label for="rcb-set-min-tokens">最小 Token 数（防截断，0 关闭）</label>
                            <input type="number" id="rcb-set-min-tokens" min="0" step="500" placeholder="如 5000" style="width: 110px;">
                        </div>
                        <small class="rcb-hint rcb-result-isolation-setting">按酒馆 Token 计数检查每张角色卡；低于此值直接判截断失败并移入暂移区、不收录名录（修改后点「核对备选页」可复查已有回复）。</small>
                        <div class="rcb-btn-row">
                            <button type="button" id="rcb-role-sort-toggle" class="menu_button" style="display:none">排序：原顺序</button>
                            <button type="button" id="rcb-role-correction-toggle" class="menu_button" style="display:none">手动纠错</button>
                            <button type="button" id="rcb-btn-audit-replies" class="menu_button" style="display:none">核对备选页</button>
                            <button type="button" id="rcb-btn-restore-prompt" class="menu_button" style="display:none">恢复原始提示词</button>
                        </div>
                        <small id="rcb-role-correction-hint" class="rcb-hint" style="display:none">只修改名单状态，不删除回复。标记失败后可继续生成；标记完成不会创建正文，没有正文时无法导出该角色。</small>
                        <div id="rcb-role-results" class="ttw-memory-queue" style="display:none"></div>
                        <div class="rcb-btn-row"><input id="rcb-queue-add-name" class="text_pole" placeholder="输入角色名"><button type="button" id="rcb-queue-add" class="menu_button">加入队尾</button></div>
                        <details id="rcb-parked"><summary>暂移角色<span id="rcb-parked-count"></span></summary><div class="rcb-btn-row"><button type="button" id="rcb-parked-restore-all" class="menu_button">全部放回队列</button><button type="button" id="rcb-parked-copy" class="menu_button">复制名单</button></div><div id="rcb-parked-list" class="ttw-memory-queue"></div></details>
                        <div id="rcb-role-rows-pager" class="rcb-btn-row" style="display:none"><button type="button" id="rcb-role-rows-prev" class="menu_button">上一页</button><small id="rcb-role-rows-page" class="rcb-hint" aria-live="polite"></small><button type="button" id="rcb-role-rows-jump" class="menu_button">跳到当前</button><button type="button" id="rcb-role-rows-more" class="menu_button">下一页</button></div>
                    </div>
                </div>

                <!-- 🗂️ 已完成角色名录模块 -->
                <div id="rcb-panel-archive" class="rcb-section rcb-settings rcb-collapsible">
                    <div class="rcb-panel-header" data-panel="archive">
                        <span class="rcb-panel-title">🗂️ 已完成角色名录<span id="rcb-archive-count"></span></span>
                        <div class="rcb-panel-actions">
                            <span class="rcb-collapse-icon">▼</span>
                        </div>
                    </div>
                    <div class="rcb-panel-content">
                        <small class="rcb-hint">生成成功会自动收录名字；生成名单里出现名录中的名字时自动跳过并标记“（名录）”，不会重复生成。想重新生成某个角色，先在这里删除它的名字。名录在所有聊天中共用，不写入角色卡或世界书。</small>
                        <div id="rcb-archive-list" class="rcb-archive-list"></div>
                        <div id="rcb-archive-pager" class="rcb-btn-row" style="display:none"><button type="button" id="rcb-archive-prev" class="menu_button">上一页</button><small id="rcb-archive-page" class="rcb-hint" aria-live="polite"></small><button type="button" id="rcb-archive-more" class="menu_button">下一页</button></div>
                        <div class="rcb-btn-row">
                            <button type="button" id="rcb-btn-archive-collect" class="menu_button">收录当前已完成</button>
                            <button type="button" id="rcb-btn-archive-clear" class="menu_button">清空名录</button>
                        </div>
                        <div class="rcb-setting-item"><label>批量添加</label><textarea id="rcb-archive-input" rows="2" placeholder="每行一个完整角色名"></textarea></div>
                        <button type="button" id="rcb-btn-archive-add" class="menu_button">添加</button>
                    </div>
                </div>

                <!-- 📤 导出设置模块 -->
                <div id="rcb-panel-export" class="rcb-section rcb-settings rcb-collapsible">
                    <div class="rcb-panel-header" data-panel="export">
                        <span class="rcb-panel-title">📤 导出设置</span>
                        <div class="rcb-panel-actions">
                            <span class="rcb-help-btn" data-help="export" title="帮助">❓</span>
                            <span class="rcb-collapse-icon">▼</span>
                        </div>
                    </div>
                    <div class="rcb-panel-content">
                        <div class="rcb-floor-info">共 <span id="rcb-total-floors">${getTotalFloors()}</span> 条 <button id="rcb-btn-refresh-floors" class="menu_button_icon">🔄</button></div>
                        <div class="rcb-checkbox-group"><label class="rcb-checkbox-label"><input type="checkbox" id="rcb-set-export-all"><span>📑 导出全部</span></label></div>
                        <div id="rcb-floor-inputs" class="rcb-setting-row">
                            <div class="rcb-setting-item"><label>起始楼层</label><input type="number" id="rcb-set-start-floor" min="0"></div>
                            <div class="rcb-setting-item"><label>结束楼层</label><input type="number" id="rcb-set-end-floor" min="0"></div>
                        </div>
                        <div class="rcb-checkbox-group">
                            <label class="rcb-checkbox-label"><input type="checkbox" id="rcb-set-include-user"><span>👤 用户消息</span></label>
                            <label class="rcb-checkbox-label"><input type="checkbox" id="rcb-set-include-ai"><span>🤖 AI 回复</span></label>
                            <label class="rcb-checkbox-label"><input type="checkbox" id="rcb-set-use-raw"><span>📄 原始 (chat.mes)</span></label>
                        </div>
                        <div class="rcb-btn-row">
                            <!-- 导入世界书已停用：改用独立的世界书合并插件 -->
                            <button id="rcb-btn-export-txt" class="menu_button">📄 TXT</button>
                            <button id="rcb-btn-export-json" class="menu_button">📦 JSON</button>
                        </div>
                    </div>
                </div>

                <!-- 🏷️ 标签提取模块 -->
                <div id="rcb-panel-extract" class="rcb-section rcb-settings rcb-collapsible">
                    <div class="rcb-panel-header" data-panel="extract">
                        <span class="rcb-panel-title">🏷️ 标签提取</span>
                        <div class="rcb-panel-actions">
                            <span class="rcb-help-btn" data-help="extract" title="帮助">❓</span>
                            <span class="rcb-collapse-icon">▼</span>
                        </div>
                    </div>
                    <div class="rcb-panel-content">
                        <div class="rcb-setting-item">
                            <label>提取模式</label>
                            <select id="rcb-set-extract-mode">
                                <option value="all">全部内容</option>
                                <option value="tags">只提取指定标签</option>
                            </select>
                        </div>
                        <div class="rcb-setting-item" id="rcb-tags-container">
                            <label>标签名称 <span class="rcb-hint">(空格/逗号分隔)</span></label>
                            <textarea id="rcb-set-tags" rows="1" placeholder="content detail 正文"></textarea>
                        </div>
                        <div class="rcb-setting-item" id="rcb-separator-container">
                            <label>分隔符</label>
                            <select id="rcb-set-separator">
                                <option value="\\n\\n">空行</option>
                                <option value="\\n">换行</option>
                                <option value="">无</option>
                            </select>
                        </div>
                        <div class="rcb-setting-item">
                            <label>移除标签 <span class="rcb-hint">(可选，空格/逗号分隔)</span></label>
                            <textarea id="rcb-set-exclude-tags" rows="1" placeholder="thinking summary note"></textarea>
                        </div>
                        <div class="rcb-extract-preview">
                            <div class="rcb-preview-header">
                                <span>📋 预览</span>
                                <button id="rcb-btn-refresh-preview" class="menu_button_icon">🔄</button>
                            </div>
                            <div id="rcb-preview-content" class="rcb-preview-box"><i>点击刷新</i></div>
                        </div>
                    </div>
                </div>

                <!-- ⚙️ 高级设置模块 -->
                <div id="rcb-panel-advanced" class="rcb-section rcb-settings rcb-collapsible">
                    <div class="rcb-panel-header" data-panel="advanced">
                        <span class="rcb-panel-title">⚙️ 高级设置</span>
                        <div class="rcb-panel-actions">
                            <span class="rcb-help-btn" data-help="advanced" title="帮助">❓</span>
                            <span class="rcb-collapse-icon">▼</span>
                        </div>
                    </div>
                    <div class="rcb-panel-content">
                        
                        <!-- 发送阶段模块 -->
                        <div class="rcb-module rcb-module-send">
                            <div class="rcb-module-header">
                                <span class="rcb-module-icon">📤</span>
                                <span class="rcb-module-title">发送阶段</span>
                            </div>
                            <div class="rcb-module-body">
                                <div class="rcb-module-desc">消息发送后，等待剧情推进等插件处理完成</div>
                                <div class="rcb-checkbox-group">
                                    <label class="rcb-checkbox-label">
                                        <input type="checkbox" id="rcb-set-send-toast-detection">
                                        <span>💬 启用弹窗检测</span>
                                    </label>
                                </div>
                                <div id="rcb-send-toast-settings">
                                    <div class="rcb-setting-row">
                                        <div class="rcb-setting-item">
                                            <label>等待超时 (ms)</label>
                                            <input type="number" id="rcb-set-send-toast-timeout" min="5000" step="5000">
                                        </div>
                                        <div class="rcb-setting-item">
                                            <label>额外等待 (ms)</label>
                                            <input type="number" id="rcb-set-send-post-toast-wait" min="0" step="500">
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                        
                        <!-- 回复阶段模块 -->
                        <div class="rcb-module rcb-module-reply">
                            <div class="rcb-module-header">
                                <span class="rcb-module-icon">📥</span>
                                <span class="rcb-module-title">回复阶段</span>
                            </div>
                            <div class="rcb-module-body">
                                <div class="rcb-module-desc">AI回复完成后，等待总结等插件处理完成</div>
                                <small class="rcb-hint">角色之间随机等待 5～20 秒；若回复后等待设置更长，则按较长时间等待。网络中断自动继续前等待 20～30 秒，累计中断 3 次后停止。</small>
                                <div class="rcb-setting-row">
                                    <div class="rcb-setting-item">
                                        <label>回复后等待 (ms)</label>
                                        <input type="number" id="rcb-set-reply-wait" min="0" step="1000">
                                    </div>
                                    <div class="rcb-setting-item">
                                        <label>稳定检查间隔 (ms)</label>
                                        <input type="number" id="rcb-set-stability-interval" min="500" step="500">
                                    </div>
                                </div>
                                <div class="rcb-setting-item">
                                    <label>稳定次数</label>
                                    <input type="number" id="rcb-set-stability-count" min="1" style="width: 100px;">
                                </div>
                                <div class="rcb-checkbox-group">
                                    <label class="rcb-checkbox-label">
                                        <input type="checkbox" id="rcb-set-reply-toast-detection">
                                        <span>💬 启用弹窗检测</span>
                                    </label>
                                </div>
                                <div id="rcb-reply-toast-settings">
                                    <div class="rcb-setting-row">
                                        <div class="rcb-setting-item">
                                            <label>等待超时 (ms)</label>
                                            <input type="number" id="rcb-set-reply-toast-timeout" min="10000" step="10000">
                                        </div>
                                        <div class="rcb-setting-item">
                                            <label>额外等待 (ms)</label>
                                            <input type="number" id="rcb-set-reply-post-toast-wait" min="0" step="500">
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                        
                        <!-- 生成控制模块 -->
                        <div class="rcb-module rcb-module-control">
                            <div class="rcb-module-header">
                                <span class="rcb-module-icon">🔧</span>
                                <span class="rcb-module-title">生成控制</span>
                            </div>
                            <div class="rcb-module-body">
                                <div class="rcb-module-desc">控制自动生成的行为参数</div>
                                <!-- 小说模式专用，已隐藏 -->
                                <div class="rcb-setting-row" style="display:none">
                                    <div class="rcb-setting-item">
                                        <label>自动保存间隔</label>
                                        <input type="number" id="rcb-set-autosave" min="1">
                                    </div>
                                    <div class="rcb-setting-item">
                                        <label>最大重试</label>
                                        <input type="number" id="rcb-set-retries" min="1">
                                    </div>
                                </div>
                                <div class="rcb-setting-item">
                                    <label id="rcb-minlen-label">最小字数（防截断）</label>
                                    <input type="number" id="rcb-set-minlen" min="0" style="width: 100px;">
                                </div>
                            </div>
                        </div>
                        
                        <div class="rcb-debug-hint">控制台调试: <code>rcbDebug()</code></div>
                    </div>
                </div>

                <!-- 📚 TXT转世界书入口已停用 -->

            </div>
        </div>
        <dialog id="rcb-role-image-preview" class="rcb-role-image-preview-layer" aria-label="角色原图" hidden>
            <div class="rcb-role-image-preview-dialog">
                <button type="button" class="rcb-role-image-preview-close" aria-label="关闭">✕</button>
                <div class="rcb-role-image-preview-viewport">
                    <img alt="" decoding="async" draggable="false">
                </div>
                <div class="rcb-role-image-preview-bar">
                    <div class="rcb-role-image-preview-nav">
                        <button type="button" class="menu_button" data-preview-step="-1" aria-label="上一张">‹</button>
                        <span class="rcb-role-image-preview-caption" aria-live="polite"></span>
                        <button type="button" class="menu_button" data-preview-step="1" aria-label="下一张">›</button>
                    </div>
                    <button type="button" class="menu_button rcb-role-image-preview-toggle"></button>
                </div>
            </div>
        </dialog>
    </div>`;

        const $mountRoot = mountTarget ? $(mountTarget) : $('#extensions_settings');
        $mountRoot.append(html);
        // Full-screen viewer lives on <body> so panel transforms/overflow cannot confine it.
        const preview = $('#rcb-role-image-preview').appendTo(document.body)[0];
        previewGestures = bindRoleImageGestures(
            preview.querySelector('.rcb-role-image-preview-viewport'),
            preview.querySelector('img'),
            moveRoleImagePreview,
        );
        bindEvents();
        syncUI();
        applyPanelStates();
    }

    function applyPanelStates() {
        Object.entries(settings.panelCollapsed).forEach(([panelId, isCollapsed]) => {
            if (isCollapsed) {
                $(`#rcb-panel-${panelId}`).addClass('collapsed');
            }
        });
    }

    function bindEvents() {
        $('#rcb-role-sort-toggle').on('click', () => {
            settings.roleListSort = roleSortMode() === 'pending-first' ? 'original' : 'pending-first';
            roleRowsPage = 0;
            saveSettings();
            updateUI();
            $('#rcb-role-results').scrollTop(0);
        });
        $('#rcb-role-correction-toggle').on('click', () => {
            roleCorrection = !roleCorrection;
            updateUI();
        });
        $('#rcb-role-rows-more, #rcb-role-rows-prev').on('click', function () {
            roleRowsPage = Math.max(0, roleRowsPage + (this.id.endsWith('-prev') ? -1 : 1));
            updateUI();
            $('#rcb-role-results').scrollTop(0);
        });
        $('#rcb-role-rows-jump').on('click', () => {
            const batch = currentChatBatch();
            const names = batch?.names || parseRoleNames(settings.roleNames);
            if (!names.length) return;
            const archiveNames = Array.isArray(settings.roleArchive) ? settings.roleArchive : [];
            const archiveMatcher = getArchiveMatcher(archiveNames, settings.roleImageLibrary?.workNames);
            const parkedNames = buildParkedNameSet(batch);
            const { visibleIndices, displayIndices } = computeRoleDisplayOrder(
                batch,
                names,
                archiveMatcher,
                parkedNames,
            );
            const { position, targetIndex } = currentDisplayPosition(visibleIndices, displayIndices, batch?.index ?? 0);
            roleRowsPage = Math.floor(position / ROLE_ROWS_PAGE);
            updateUI();
            // 翻到那一页后把正在生成的行滚到视野中间，省得自己找
            const row = $(`#rcb-role-results .rcb-role-status-row[data-row-key^="${targetIndex}:"]`)[0];
            row?.scrollIntoView({ block: 'center' });
        });
        $('#rcb-queue-add').on('click', () => {
            const input = $('#rcb-queue-add-name');
            const name = String(input.val() || '').trim();
            if (!name) return;
            try {
                roleRunner.addQueueNames([name]);
                input.val('');
                $('#rcb-set-prompt').val(settings.roleNames);
                saveSettings();
                updateUI();
            } catch (error) {
                toastr.warning(error.message);
            }
        });
        $('#rcb-archive-more, #rcb-archive-prev').on('click', function () {
            archiveRowsPage = Math.max(0, archiveRowsPage + (this.id.endsWith('-prev') ? -1 : 1));
            updateUI();
            $('#rcb-archive-list').scrollTop(0);
        });
        $('#rcb-role-results, #rcb-parked-list').on('click', '.rcb-role-failure', function () {
            const items = currentChatBatch()?.items || [];
            const item = this.dataset.id
                ? items.find((entry) => entry.id === this.dataset.id)
                : this.dataset.index != null
                  ? items[Number(this.dataset.index)]
                  : null;
            const parkedEntry = this.dataset.name ? findRoleParked(settings.roleParked, this.dataset.name) : null;
            toastr.warning(
                item?.error || item?.nameWarning || parkedEntry?.error || '这一项没有记录失败原因',
                undefined,
                { timeOut: 8000 },
            );
        });
        $('#rcb-parked-restore-all').on('click', () => {
            if (fileOperation) return;
            try {
                const count = roleRunner.restoreAllParked();
                if (!count) return toastr.info('暂移区为空');
                $('#rcb-set-prompt').val(settings.roleNames);
                saveSettings();
                updateUI();
                toastr.success(
                    settings.isRunning
                        ? `已将 ${count} 个角色放回队尾`
                        : `已将 ${count} 个角色放回队列，点击「开始／继续」即可集中生成`,
                );
            } catch (error) {
                toastr.warning(error.message);
            }
        });
        $('#rcb-parked-copy').on('click', async () => {
            const names = getVisibleParkedEntries().map((item) => item.name);
            if (!names.length) return toastr.info('暂移区为空');
            const text = names.join('\n');
            try {
                if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
                else {
                    const area = document.createElement('textarea');
                    area.value = text;
                    area.style.position = 'fixed';
                    area.style.opacity = '0';
                    document.body.appendChild(area);
                    area.select();
                    document.execCommand('copy');
                    area.remove();
                }
                toastr.success(`已复制 ${names.length} 个暂移角色名`);
            } catch {
                toastr.warning('复制失败，请检查浏览器剪贴板权限');
            }
        });
        $('#rcb-btn-audit-replies').on('click', async () => {
            if (settings.isRunning || fileOperation) return;
            try {
                await roleRunner.auditReplies();
                saveSettings();
                updateUI();
            } catch (error) {
                toastr.warning(error.message);
            }
        });
        $('#rcb-mode-auto').on('click', () => {
            if (settings.isRunning || fileOperation || !settings.manualMode) return;
            settings.manualMode = false;
            saveSettings();
            updateUI();
        });
        $('#rcb-mode-manual').on('click', () => {
            if (settings.isRunning || fileOperation || settings.manualMode) return;
            settings.manualMode = true;
            saveSettings();
            updateUI();
        });
        $('#rcb-role-results, #rcb-parked-list').on('click', '.rcb-manual-gen', function () {
            if (settings.isRunning || fileOperation) return;
            const id = this.dataset.id || null;
            const name = this.dataset.name || null;
            if (!id && !name) return;
            void startGeneration({ id, name });
        });
        $('#rcb-role-results, #rcb-parked-list').on('click', '.rcb-queue-action', function () {
            try {
                const action = this.dataset.action;
                const id = this.dataset.id || '';
                const name = this.dataset.name || '';
                if (action === 'park' && (!id || !currentChatBatch()) && name) roleRunner.parkRole(name);
                else if ((action === 'restore' || action === 'restore-origin') && (!id || !currentChatBatch()) && name)
                    roleRunner.unparkRole(name, action);
                else roleRunner.editQueue(action, id);
                $('#rcb-set-prompt').val(settings.roleNames);
                saveSettings();
                updateUI();
            } catch (error) {
                toastr.warning(error.message);
            }
        });
        let queueDrag = null;
        $('#rcb-role-results').on('pointerdown', '.rcb-queue-drag', function (event) {
            const original = event.originalEvent;
            const handle = this;
            const startX = original.clientX;
            const startY = original.clientY;
            queueDrag = { id: this.dataset.id, pointer: original.pointerId, active: false, target: null };
            const drag = queueDrag;
            drag.timer = setTimeout(() => {
                if (queueDrag !== drag) return;
                drag.active = true;
                handle.setPointerCapture(drag.pointer);
                handle.classList.add('rcb-drag-active');
            }, 400);
            const move = (e) => {
                if (queueDrag !== drag || e.pointerId !== drag.pointer) return;
                if (!drag.active) {
                    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) clearTimeout(drag.timer);
                    return;
                }
                e.preventDefault();
                const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.rcb-role-status-row');
                drag.target = target?.querySelector('.rcb-queue-drag')?.dataset.id || null;
                const list = document.getElementById('rcb-role-results');
                const rect = list.getBoundingClientRect();
                if (e.clientY < rect.top + 40) list.scrollTop -= 15;
                if (e.clientY > rect.bottom - 40) list.scrollTop += 15;
            };
            const finish = (e) => {
                if (e.pointerId !== drag.pointer) return;
                clearTimeout(drag.timer);
                document.removeEventListener('pointermove', move);
                document.removeEventListener('pointerup', finish);
                document.removeEventListener('pointercancel', finish);
                handle.classList.remove('rcb-drag-active');
                queueDrag = null;
                if (!drag.active || !drag.target || drag.target === drag.id || e.type === 'pointercancel') return;
                try {
                    roleRunner.editQueue('move', drag.id, drag.target);
                    $('#rcb-set-prompt').val(settings.roleNames);
                    saveSettings();
                    updateUI();
                } catch (error) {
                    toastr.warning(error.message);
                }
            };
            document.addEventListener('pointermove', move, { passive: false });
            document.addEventListener('pointerup', finish);
            document.addEventListener('pointercancel', finish);
        });
        $('#rcb-role-results').on('click', '.rcb-role-status-set', async function () {
            if (settings.isRunning || fileOperation) return;
            const index = Number(this.dataset.index),
                status = this.dataset.status;
            fileOperation = true;
            updateUI();
            try {
                await roleRunner.setRoleStatus(index, status);
                toastr.success(
                    status === 'failed'
                        ? '已标为失败，继续任务时会重新生成'
                        : status === 'complete'
                          ? '已手动标为完成'
                          : '已恢复自动判断',
                );
            } catch (error) {
                recordError(error, { phase: 'correct-role-status' });
                toastr.warning(error.message);
            } finally {
                fileOperation = false;
                updateUI();
            }
        });
        $('#rcb-set-reroll-confirm').on('change', function () {
            settings.rerollConfirm = Boolean(this.checked);
            saveSettings();
            if (!settings.rerollConfirm && roleRunner.previewPending())
                toastr.info('已关闭手动确认；当前待确认的候选版本仍需“用这版替换”或“放弃”');
        });
        $('#rcb-set-buffer-stream').on('change', function () {
            settings.bufferModelStream = Boolean(this.checked);
            saveSettings();
        });
        $('#rcb-btn-start').on('click', () => {
            void startGeneration();
        });
        $('#rcb-btn-pause').on('click', pauseGeneration);
        $('#rcb-btn-resume').on('click', resumeGeneration);
        $('#rcb-btn-stop').on('click', stopGeneration);
        $('#rcb-btn-reset').on('click', resetProgress);
        $('#rcb-btn-restart-role').on('click', async () => {
            if (settings.isRunning) return;
            try {
                if (await host.confirmRoleRestart()) await resetProgress({ restart: true });
            } catch (error) {
                recordError(error, { phase: 'restart-task' });
                toastr.warning(error.message);
            }
        });
        $('#rcb-btn-error-log').on('click', () => {
            const errors = settings.errorLog || [];
            if (!errors.length) return toastr.info('暂无错误日志');
            downloadFile(
                JSON.stringify({ pluginVersion, errors }, null, 2),
                `generation-errors-${Date.now()}.json`,
                'application/json',
            );
        });
        $('#rcb-btn-clear-errors').on('click', () => {
            settings.errorLog = [];
            saveSettings();
            toastr.info('错误日志已清空');
        });
        $('#rcb-btn-restore-prompt').on('click', async () => {
            if (settings.isRunning || fileOperation) return;
            const batch = currentChatBatch();
            if (!batch || batch.identity !== host.snapshot().identity)
                return toastr.warning('请回到原批次聊天后再恢复提示词');
            if (!String(batch.template || '').includes('[[角色名]]'))
                return toastr.warning('批次记录里没有可用的提示词模板，请手动编辑聊天中的提示词并保留 [[角色名]]');
            const popup = host.getContext()?.Popup?.show;
            if (
                typeof popup?.confirm === 'function' &&
                !(await popup.confirm(
                    '恢复原始提示词',
                    '将把聊天中该用户楼层改回批次保存的原始模板（含 [[角色名]]），当前编辑内容会被覆盖。确定恢复？',
                ))
            )
                return;
            try {
                await host.restoreRoleTemplate(batch, { force: true });
                toastr.success('已恢复原始提示词模板，可以继续生成或重生成该角色');
            } catch (error) {
                recordError(error, { phase: 'restore-template' });
                toastr.warning(error.message);
            }
            updateUI();
        });
        $('#rcb-btn-archive-add').on('click', () => {
            const names = parseRoleNames(String($('#rcb-archive-input').val() || ''));
            if (!names.length) return toastr.info('请先输入角色名，每行一个');
            void saveRoleArchive(
                (archive) => mergeRoleArchive(archive, names, settings.roleImageLibrary?.workNames),
                ({ previous, next }) => {
                    const added = next.length - previous.length;
                    if (added) $('#rcb-archive-input').val('');
                    return added ? `已收录 ${added} 个名字` : '这些名字都已在名录中';
                },
            );
        });
        $('#rcb-btn-archive-collect').on('click', () => {
            const batch = currentChatBatch();
            if (!batch) return toastr.info('当前聊天没有批量任务记录');
            const names = [...(batch.items || []), ...(batch.history || [])]
                .filter((item) => roleComplete(item) && item.name)
                .map((item) => item.name);
            if (!names.length) return toastr.info('当前没有已完成的角色可收录');
            void saveRoleArchive(
                (archive) => mergeRoleArchive(archive, names, settings.roleImageLibrary?.workNames),
                ({ previous, next }) => {
                    const added = next.length - previous.length;
                    return added ? `已收录 ${added} 个已完成角色` : '已完成角色都已在名录中';
                },
            );
        });
        $('#rcb-archive-list').on('click', '.rcb-archive-remove', function () {
            const name = normalizeRoleArchive(settings.roleArchive)[Number($(this).attr('data-index'))];
            if (!name) return;
            void saveRoleArchive(
                (archive) => removeRoleArchiveName(archive, name),
                ({ previous, next }) =>
                    previous.length === next.length
                        ? `「${name}」不在名录中`
                        : `已从名录删除「${name}」，对应角色已重新排队`,
            );
        });
        $('#rcb-btn-archive-clear').on('click', async () => {
            if (!normalizeRoleArchive(settings.roleArchive).length) return toastr.info('名录已经为空');
            const popup = host.getContext()?.Popup?.show;
            if (
                typeof popup?.confirm === 'function' &&
                !(await popup.confirm(
                    '清空已完成角色名录',
                    '已生成的角色会改为待生成，不会删除角色卡或回复。确定清空？',
                ))
            )
                return;
            void saveRoleArchive(() => [], '已完成角色名录已清空');
        });
        $('#rcb-btn-export-txt').on('click', () => exportNovel(false));
        $('#rcb-btn-export-json').on('click', () => exportAsJSON(false));
        $('#rcb-btn-role-image-import').on('click', () => {
            if (!settings.isRunning && !fileOperation) $('#rcb-role-image-file').trigger('click');
        });
        $('#rcb-role-image-file').on('change', function () {
            void importRoleImageFile(this.files?.[0]);
        });
        $('#rcb-btn-role-image-clear').on('click', clearRoleImages);
        $('#rcb-set-portraits-fallback').on('change', function () {
            settings.usePortraitsFallback = Boolean(this.checked);
            saveSettings();
            updateUI();
        });
        $('#rcb-library-update-open').on('click', () => {
            if (!settings.isRunning && !fileOperation) $('#rcb-library-update-file').trigger('click');
        });
        $('#rcb-library-update-file').on('change', function () { void previewLibraryUpdate(this.files?.[0]); });
        $('#rcb-library-update-preview').on('input', '#rcb-library-update-roster', () => {
            $('#rcb-library-update-apply').prop('disabled', true);
            $('#rcb-library-update-dirty').show();
        }).on('click', '#rcb-library-update-recheck', recheckLibraryUpdate);
        $('#rcb-library-update-apply').on('click', () => { void applyLibraryUpdate(); });
        $('#rcb-library-update-cancel').on('click', () => { void discardLibraryUpdate(); });
        $('#rcb-library-update-restore').on('click', () => { void restoreLibraryUpdate(); });
        $('#rcb-library-update-cleanup').on('click', () => { void cleanupStagedImages(); });
        $('#rcb-btn-role-checklist-toggle').on('click', () => {
            checklistOpen = !checklistOpen;
            renderChecklistPicker(true);
        });
        $('#rcb-role-checklist-search').on('input', () => renderChecklistPicker());
        $('#rcb-role-checklist').on('change', '.rcb-role-checklist-check', function () {
            if (this.checked) checklistSelection.add(this.value);
            else checklistSelection.delete(this.value);
            updateChecklistCount();
        });
        $('#rcb-role-checklist').on('click', '.rcb-role-checklist-all, .rcb-role-checklist-none', function () {
            setChecklistSection(this.dataset.target, this.classList.contains('rcb-role-checklist-all'));
        });
        $('#rcb-btn-role-checklist-add').on('click', addChecklistSelection);
        $('#rcb-role-image-preview').on('click', '.rcb-role-image-preview-toggle', function () {
            const entry = previewEntries[previewPosition];
            if (settings.isRunning || fileOperation || !entry) return;
            const baseLib = settings.roleImageLibrary || { workName: '', workNames: [], items: [], noImageNames: [] };
            const disabled = !isRoleImageDisabled(entry.name, baseLib);
            settings.roleImageLibrary = setRoleImageDisabled(entry.name, disabled, baseLib);
            saveSettings();
            updateUI();
        });
        $('#rcb-role-image-preview').on('click', '[data-preview-step]', function () {
            moveRoleImagePreview(Number(this.dataset.previewStep));
        });
        $('#rcb-role-results').on('click', '.rcb-role-thumb[data-index]', function () {
            showRoleImagePreview(Number(this.dataset.index));
        });
        $('#rcb-role-image-preview').on('click', function (event) {
            const target = event.target;
            const onBackdrop = target === this || target.classList?.contains('rcb-role-image-preview-dialog');
            if (onBackdrop || target.closest('.rcb-role-image-preview-close')) closeRoleImagePreview();
        });
        // 看图里的一切操作都不要冒泡给酒馆：酒馆会当成"点了面板外面"，顺手把扩展页面收起来。
        $('#rcb-role-image-preview').on('pointerdown mousedown touchstart click', function (event) {
            event.stopPropagation();
        });
        // Esc 在 window 捕获阶段拦下，避免同一个按键既关看图、又触发酒馆自己的处理。
        window.addEventListener('keydown', onPreviewKeydown, true);
        // 设置保存是合并写的，页面被切走前补一次，别丢掉最后的改动。
        $(window).on('pagehide.rcbSettings', flushSettings);
        window.addEventListener('popstate', onPreviewPopState);
        $('#rcb-btn-refresh-floors').on('click', () => $('#rcb-total-floors').text(getTotalFloors()));
        $('#rcb-btn-refresh-preview').on('click', refreshPreview);
        // TXT转世界书入口

        // 面板折叠 - 排除帮助按钮
        $('.rcb-panel-header').on('click', function (e) {
            // 如果点击的是帮助按钮区域，不处理折叠
            if ($(e.target).closest('.rcb-help-btn').length > 0) {
                return;
            }
            const panelId = $(this).data('panel');
            togglePanel(panelId);
        });

        // 帮助按钮 - 使用原生事件绑定
        document.querySelectorAll('.rcb-help-btn').forEach((btn) => {
            const topic = btn.getAttribute('data-help');

            // 阻止事件冒泡（不使用 preventDefault，否则会阻止 click）
            btn.addEventListener(
                'mousedown',
                (e) => {
                    e.stopPropagation();
                },
                false,
            );

            btn.addEventListener(
                'touchstart',
                (e) => {
                    e.stopPropagation();
                },
                { passive: true },
            ); // passive: true 表示不会调用 preventDefault

            btn.addEventListener(
                'touchend',
                (e) => {
                    e.stopPropagation();
                },
                { passive: true },
            );

            // 点击打开帮助
            btn.addEventListener(
                'click',
                (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    showHelp(topic);
                },
                false,
            );
        });

        // 导出设置
        $('#rcb-set-export-all').on('change', function () {
            settings.exportAll = $(this).prop('checked');
            updateUI();
            saveSettings();
        });
        $('#rcb-set-start-floor').on('change', function () {
            settings.exportStartFloor = +$(this).val() || 0;
            saveSettings();
        });
        $('#rcb-set-end-floor').on('change', function () {
            settings.exportEndFloor = +$(this).val() || 99999;
            saveSettings();
        });
        $('#rcb-set-include-user').on('change', function () {
            settings.exportIncludeUser = $(this).prop('checked');
            saveSettings();
        });
        $('#rcb-set-include-ai').on('change', function () {
            settings.exportIncludeAI = $(this).prop('checked');
            saveSettings();
        });
        $('#rcb-set-use-raw').on('change', function () {
            settings.useRawContent = $(this).prop('checked');
            saveSettings();
            refreshPreview();
        });

        // 标签提取
        $('#rcb-set-extract-mode').on('change', function () {
            settings.extractMode = $(this).val();
            toggleTagSettings();
            saveSettings();
            refreshPreview();
        });
        $('#rcb-set-tags').on('change', function () {
            settings.extractTags = $(this).val();
            saveSettings();
            refreshPreview();
        });
        $('#rcb-set-exclude-tags').on('change', function () {
            settings.excludeTags = $(this).val();
            saveSettings();
            refreshPreview();
        });
        $('#rcb-set-separator').on('change', function () {
            settings.tagSeparator = $(this).val().replace(/\\n/g, '\n');
            saveSettings();
            refreshPreview();
        });

        // 发送阶段弹窗检测
        $('#rcb-set-send-toast-detection').on('change', function () {
            settings.enableSendToastDetection = $(this).prop('checked');
            updateUI();
            saveSettings();
        });
        $('#rcb-set-send-toast-timeout').on('change', function () {
            settings.sendToastWaitTimeout = +$(this).val() || 60000;
            saveSettings();
        });
        $('#rcb-set-send-post-toast-wait').on('change', function () {
            settings.sendPostToastWaitTime = +$(this).val() || 1000;
            saveSettings();
        });

        // 回复阶段设置
        $('#rcb-set-reply-wait').on('change', function () {
            settings.replyWaitTime = +$(this).val() || 5000;
            saveSettings();
        });
        $('#rcb-set-stability-interval').on('change', function () {
            settings.stabilityCheckInterval = +$(this).val() || 1000;
            saveSettings();
        });
        $('#rcb-set-stability-count').on('change', function () {
            settings.stabilityRequiredCount = +$(this).val() || 3;
            saveSettings();
        });
        $('#rcb-set-reply-toast-detection').on('change', function () {
            settings.enableReplyToastDetection = $(this).prop('checked');
            updateUI();
            saveSettings();
        });
        $('#rcb-set-reply-toast-timeout').on('change', function () {
            settings.replyToastWaitTimeout = +$(this).val() || 300000;
            saveSettings();
        });
        $('#rcb-set-reply-post-toast-wait').on('change', function () {
            settings.replyPostToastWaitTime = +$(this).val() || 2000;
            saveSettings();
        });

        // 生成控制
        $('#rcb-set-mode').on('change', function () {
            if (settings.isRunning) return;
            settings.generationMode = $(this).val() === 'role-batch' ? 'role-batch' : 'novel';
            if (settings.generationMode === 'role-batch') roleRunner.saveInput();
            if (settings.generationMode === 'role-batch' && settings.roleBatch?.inputLimit) {
                settings.totalChapters = settings.roleBatch.inputLimit;
                $('#rcb-set-total').val(settings.totalChapters);
            }
            $('#rcb-set-prompt').val(settings.roleNames);
            saveSettings();
            updateUI();
        });
        $('#rcb-set-total').on('input change', function () {
            settings.totalChapters = +$(this).val() || 1000;
            if (settings.generationMode === 'role-batch') roleRunner.saveInput();
            saveSettings();
            updateUI();
        });
        $('#rcb-set-prompt').on('input', function () {
            if (settings.generationMode === 'role-batch') {
                settings.roleNames = $(this).val();
                // 打字时不要逐键落盘和重建列表：一次按键就要序列化整份设置、
                // 重建上百行，输入框会被拖到几秒后才回显。
                scheduleRosterCommit();
                return;
            }
            settings.prompt = $(this).val();
            saveSettings();
            updateUI();
        });
        $('#rcb-set-prompt').on('change blur', () => commitRosterInput());
        $('#rcb-set-prompt').on('change', function () {
            if (settings.generationMode !== 'role-batch') return;
            const duplicates = duplicateRoleNames(settings.roleNames);
            settings.roleNames = parseRoleNames(settings.roleNames).join('\n');
            $(this).val(settings.roleNames);
            roleRunner.saveInput();
            if (duplicates.length) toastr.info(`已去除 ${duplicates.length} 个重复全名；不同作品或版本不会合并`);
        });
        $('#rcb-set-autosave').on('change', function () {
            settings.autoSaveInterval = +$(this).val() || 50;
            saveSettings();
        });
        $('#rcb-set-retries').on('change', function () {
            settings.maxRetries = +$(this).val() || 3;
            saveSettings();
        });
        $('#rcb-set-minlen').on('change', function () {
            settings.minChapterLength = +$(this).val() || 100;
            saveSettings();
        });
        $('#rcb-set-min-tokens').on('change', function () {
            settings.minRoleTokens = Math.max(0, Math.floor(Number($(this).val()) || 0));
            $(this).val(settings.minRoleTokens);
            saveSettings();
        });
        $('#rcb-set-isolate-result').on('change', async function () {
            const wanted = $(this).prop('checked');
            const previous = settings.isolateRoleResult;
            if (settings.isRunning || host.snapshot().generating) {
                $(this).prop('checked', previous);
                return toastr.warning('请等待当前生成停止后切换结果隔离');
            }
            $(this).add('#rcb-btn-start, #rcb-btn-reset, #rcb-btn-restart-role').prop('disabled', true);
            try {
                if (!wanted) await resultIsolation.resetProtection();
                settings.isolateRoleResult = wanted;
                resultIsolation.refresh();
                if (wanted) await resultIsolation.prepare();
                saveSettings();
            } catch (error) {
                settings.isolateRoleResult = previous;
                resultIsolation.refresh();
                recordError(error, { phase: 'result-isolation' });
                toastr.warning(error.message);
            } finally {
                $(this).prop('checked', settings.isolateRoleResult);
                updateUI();
            }
        });
    }

    function syncUI() {
        // 生成设置
        $('#rcb-set-total').val(settings.totalChapters);
        $('#rcb-set-mode').val(settings.generationMode);
        $('#rcb-set-prompt').val(settings.generationMode === 'role-batch' ? settings.roleNames : settings.prompt);

        // 导出设置
        $('#rcb-set-export-all').prop('checked', settings.exportAll);
        $('#rcb-set-start-floor').val(settings.exportStartFloor);
        $('#rcb-set-end-floor').val(settings.exportEndFloor);
        $('#rcb-set-include-user').prop('checked', settings.exportIncludeUser);
        $('#rcb-set-include-ai').prop('checked', settings.exportIncludeAI);
        $('#rcb-set-use-raw').prop('checked', settings.useRawContent);

        // 标签提取
        $('#rcb-set-extract-mode').val(settings.extractMode);
        $('#rcb-set-tags').val(settings.extractTags);
        $('#rcb-set-exclude-tags').val(settings.excludeTags);
        $('#rcb-set-separator').val(settings.tagSeparator.replace(/\n/g, '\\n'));

        // 发送阶段弹窗检测
        $('#rcb-set-send-toast-detection').prop('checked', settings.enableSendToastDetection);
        $('#rcb-set-send-toast-timeout').val(settings.sendToastWaitTimeout);
        $('#rcb-set-send-post-toast-wait').val(settings.sendPostToastWaitTime);

        // 回复阶段设置
        $('#rcb-set-reply-wait').val(settings.replyWaitTime);
        $('#rcb-set-stability-interval').val(settings.stabilityCheckInterval);
        $('#rcb-set-stability-count').val(settings.stabilityRequiredCount);
        $('#rcb-set-reply-toast-detection').prop('checked', settings.enableReplyToastDetection);
        $('#rcb-set-reply-toast-timeout').val(settings.replyToastWaitTimeout);
        $('#rcb-set-reply-post-toast-wait').val(settings.replyPostToastWaitTime);

        // 生成控制
        $('#rcb-set-autosave').val(settings.autoSaveInterval);
        $('#rcb-set-retries').val(settings.maxRetries);
        $('#rcb-set-minlen').val(settings.minChapterLength);
        $('#rcb-set-min-tokens').val(Math.max(0, Number(settings.minRoleTokens) || 0));
        $('#rcb-set-isolate-result').prop('checked', Boolean(settings.isolateRoleResult));
        $('#rcb-set-reroll-confirm').prop('checked', settings.rerollConfirm);
        $('#rcb-set-buffer-stream').prop('checked', Boolean(settings.bufferModelStream));
        resultIsolation?.refresh();

        toggleTagSettings();
        updateUI();
    }

    // ============================================
    // 初始化
    // ============================================

    const ready = (async () => {
        if (typeof jQuery === 'function' && typeof document !== 'undefined' && document.readyState === 'loading') {
            await new Promise((resolve) => jQuery(resolve));
        }
        if (disposed) return;
        loadSettings();
        createUI();
        roleSelection = createRoleSelectionUI({
            host,
            getBatch: () => (settings.generationMode === 'role-batch' ? currentChatBatch() : null),
            getRosterNames: () => parseRoleNames(settings.roleNames),
            getWorkNames: () => settings.roleImageLibrary?.workNames || [],
            isBusy: () => settings.isRunning || fileOperation,
            onReroll: rerollCurrentRole,
            onRefresh: () => {
                const nowIdentity = host.snapshot().identity ?? null;
                if (nowIdentity !== lastUiIdentity) updateUI();
                else syncChatManualBar();
            },
            onPreview: {
                compare: () =>
                    runRoleAction(async () => {
                        for (const notice of roleSuccessNotices) toastr.clear(notice);
                        roleSuccessNotices = [];
                        const batch = currentChatBatch();
                        const comparison = await host.getRoleComparison(batch);
                        const show = host.getContext()?.Popup?.show?.text;
                        if (typeof show !== 'function') throw new Error('当前酒馆无法打开对比窗口');
                        const plan = buildRoleMergePlan(comparison.original, comparison.candidate);
                        await show('角色版本对比', renderRoleComparison(comparison), {
                            wide: true,
                            allowVerticalScrolling: true,
                            onOpen(popup) {
                                popup.dlg.classList.add('rcb-compare-dialog');
                                if (!plan) return;
                                const area = popup.content.querySelector('.rcb-merge-panel');
                                if (!area) return;
                                const output = area.querySelector('.rcb-merge-output');
                                const status = area.querySelector('.rcb-merge-status');
                                const save = area.querySelector('.rcb-merge-save');
                                const preview = area.querySelector('.rcb-merge-preview');
                                const back = area.querySelector('.rcb-merge-back');
                                const blocks = area.querySelector('.rcb-merge-blocks');
                                let draft = null,
                                    saving = false;
                                area.addEventListener('change', () => {
                                    draft = null;
                                    save.disabled = true;
                                    status.textContent = '选择已变化，请重新预览。';
                                });
                                preview.addEventListener('click', () => {
                                    const count = plan.filter((group) => group.type === 'choice').length;
                                    const selected = Array.from({ length: count }, (_, i) =>
                                        Array.from(
                                            area.querySelectorAll(`input[name="rcb-merge-${i}"]:checked`),
                                            (input) => input.value,
                                        ),
                                    );
                                    try {
                                        const text = mergeRolePlan(plan, selected);
                                        const result = validateRoleMerge(
                                            comparison.original,
                                            comparison.candidate,
                                            text,
                                            host.parseYaml,
                                        );
                                        output.textContent = text;
                                        draft = result.ok ? text : null;
                                        save.disabled = !result.ok;
                                        status.textContent = result.message;
                                        output.hidden = false;
                                        blocks.hidden = true;
                                        preview.hidden = true;
                                        back.hidden = false;
                                        popup.content.scrollTop = 0;
                                    } catch (error) {
                                        draft = null;
                                        save.disabled = true;
                                        status.textContent = error.message;
                                    }
                                });
                                back.addEventListener('click', () => {
                                    output.hidden = true;
                                    blocks.hidden = false;
                                    preview.hidden = false;
                                    back.hidden = true;
                                    draft = null;
                                    save.disabled = true;
                                    status.textContent = '选择完成后请重新预览。';
                                    popup.content.scrollTop = 0;
                                });
                                save.addEventListener('click', async () => {
                                    if (saving || draft == null) return;
                                    saving = true;
                                    save.disabled = true;
                                    preview.disabled = true;
                                    const inputs = area.querySelectorAll('input');
                                    inputs.forEach((input) => {
                                        input.disabled = true;
                                    });
                                    let saved = false;
                                    try {
                                        const result = await host.saveMergedRolePreview(batch, comparison, draft, {
                                            minLength: settings.minChapterLength,
                                            minTokens: Math.max(0, Number(settings.minRoleTokens) || 0),
                                            expectedClosingTags: settings.expectedClosingTags,
                                        });
                                        saved = true;
                                        await popup.completeAffirmative();
                                        if (result.refreshFailed)
                                            toastr.warning('合并候选已保存，但页面刷新失败，请重新打开聊天查看');
                                        else toastr.success('合并内容已保存为新的候选页，请核对后决定是否替换原版');
                                    } catch (error) {
                                        recordError(error, { phase: 'merge-preview' });
                                        status.textContent = saved
                                            ? '合并候选已保存，但窗口关闭失败，请关闭窗口并核对聊天。'
                                            : error.uncertain
                                              ? `保存结果未确认，请关闭窗口并核对聊天：${error.message}`
                                              : error.message;
                                        save.disabled = saved || !!error.uncertain;
                                        preview.disabled = saved || !!error.uncertain;
                                    } finally {
                                        inputs.forEach((input) => {
                                            input.disabled = saved;
                                        });
                                        saving = false;
                                    }
                                });
                            },
                        });
                    }, 'preview-compare'),
                accept: () => runRoleAction(() => roleRunner.acceptPreview(), 'preview-accept'),
                again: () =>
                    runRoleAction(async () => {
                        if (settings.bufferModelStream) await bufferedStream.probe();
                        await roleRunner.rerollPreviewAgain();
                    }, 'preview-reroll'),
                discard: () => runRoleAction(() => roleRunner.discardPreview(), 'preview-discard'),
            },
            notify: (type, message) => toastr[type](message),
        });
        roleSelection.refresh();
        // 运行期间每秒只更新已用/剩余时间，避免整页重算和 DOM 重排；状态变化已由 onChange 驱动完整 updateUI。
        refreshTimer = setInterval(() => {
            if (!settings.isRunning || document.hidden) return;
            if (!generationStats.startTime || generationStats.chaptersGenerated <= 0) return;
            const elapsed = Date.now() - generationStats.startTime;
            const avg = elapsed / generationStats.chaptersGenerated;
            const batch = currentChatBatch();
            const roleNames = batch?.names || parseRoleNames(settings.roleNames);
            const parkedNames = buildParkedNameSet(batch);
            const parkedInRoster = roleNames.filter((name, index) =>
                isRoleIndexParked(batch, parkedNames, index, name),
            ).length;
            const total = batch ? Math.max(0, batch.names.length - parkedInRoster) : settings.totalChapters;
            const completed = progressCountCache?.completed ?? settings.currentChapter;
            $('#rcb-time-elapsed').text(formatDuration(elapsed));
            $('#rcb-time-remaining').text(formatDuration(avg * Math.max(0, total - completed)));
        }, 1000);
        if (portraitsBridge) {
            disposePortraitsBridge = portraitsBridge.onChange(() => {
                if (!disposed) updateUI();
            });
            const handleEnqueueFromPortraits = (payload) => {
                if (disposed || !payload?.name) return { status: 'disposed' };
                const name = String(payload.name).trim();
                if (payload.skinId) {
                    settings.portraitSkinPrefs = { ...(settings.portraitSkinPrefs || {}), [name]: payload.skinId };
                }
                if (settings.isRunning) {
                    try {
                        roleRunner.addQueueNames([name]);
                        $('#rcb-set-prompt').val(settings.roleNames);
                        saveSettings();
                        updateUI();
                        toastr.success(`已从立绘图库加入队列：${name}`);
                        return { status: 'queued', name };
                    } catch (err) {
                        toastr.warning(err?.message || '加入队列失败');
                        return { status: 'error' };
                    }
                }
                const added = addNamesToRoster(settings.roleNames, [name]);
                settings.roleNames = added.text;
                $('#rcb-set-prompt').val(settings.roleNames);
                roleRunner.saveInput();
                saveSettings();
                updateUI();
                toastr.success(added.added.length ? `已从立绘图库加入名单：${name}` : `名单中已有「${name}」，已同步皮肤偏好`);
                return { status: 'enqueued', name };
            };
            disposeBatchEnqueuer = portraitsBridge.registerBatchEnqueuer(handleEnqueueFromPortraits);
        }
        log('扩展已加载', 'success');
    })();

    instance = {
        ready,
        stop: () => {
            roleRunner.stop();
        },
        dispose() {
            roleRunner.stop();
            clearInterval(refreshTimer);
            disposed = true;
            cleanupHelp?.();
            // 卸载时不要触发 history.back()，否则会平白退掉一页。
            previewHistoryGuard = false;
            if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
            if (rosterCommitTimer !== null) clearTimeout(rosterCommitTimer);
            settingsSaveTimer = null;
            rosterCommitTimer = null;
            flushSettings();
            closeRoleImagePreview();
            disposePortraitsBridge?.();
            disposePortraitsBridge = null;
            disposeBatchEnqueuer?.();
            disposeBatchEnqueuer = null;
            previewGestures?.dispose();
            $('#rcb-role-image-preview').remove();
            window.removeEventListener('keydown', onPreviewKeydown, true);
            window.removeEventListener('popstate', onPreviewPopState);
            $(window).off('pagehide.rcbSettings');
            resultIsolation?.dispose();
            roleSelection?.dispose();
            bufferedStream.dispose();
            $('#rcb-chat-bar').remove();
            $('#rcb-container').remove();
            if (window.rcbDebug === debugRawContent) delete window.rcbDebug;
            instance = null;
        },
    };
    return instance;
}

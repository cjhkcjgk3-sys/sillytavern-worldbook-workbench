import { highlightAndScrollToQuote } from '../../core/highlight.js';
import { createAnchor, hashText, locateSelectionInRaw } from '../../core/text-anchor.js';
import {
    buildFilteredDisplaySegments,
    buildFloorToc,
    createLongformReaderStore,
    runCrossFloorBatchScan,
} from './core.js';

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function scopeOf(c) {
    if (!c) return '';
    return JSON.stringify([
        c.groupId ?? null,
        c.groupId ? null : c.characters?.[c.characterId]?.avatar ?? null,
        c.getCurrentChatId?.() ?? c.chatId ?? null,
    ]);
}

function readCurrentPresetName(c) {
    try {
        const pm = c?.getPresetManager?.();
        const selected = pm?.getSelectedPresetName?.();
        if (selected) return String(selected);
    } catch {}
    return String(c?.chatCompletionSettings?.preset_settings_openai ?? '');
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const storage = modCtx.hostApis?.storage ?? globalThis.localStorage;
    const selectionMenu = modCtx.hostApis?.selectionMenu ?? null;
    const floorBar = modCtx.hostApis?.floorBar ?? null;
    const ctx = () => modCtx.getHostContext();

    let activeSubTab = 'reading'; // 'reading' | 'bookmarks' | 'analytics'
    let statusMessage = '';
    let bookmarkQuery = '';
    const selectedBookmarkIds = new Set();
    let batchController = null;
    let lastAnalyticsResult = null;
    let analyticsDimension = 'preset';
    let analyticsUseTokenizer = false;

    // Pure display-layer cache of original untouched `.mes_text.innerHTML` per DOM element
    const originalDomSnapshot = new WeakMap(); // mesTextEl -> { rawHash, swipeId, html }
    const filteredElements = new Set();

    const store = createLongformReaderStore({
        storage,
        onChange: () => {
            applyReadingTypography();
            syncAllVisibleFloorDisplays();
            renderPanel();
            floorBar?.scheduleRender?.(15);
        },
    });

    function setNotice(msg) {
        statusMessage = msg;
        const node = panel?.querySelector('[data-rd-status]');
        if (node) node.textContent = msg;
    }

    function isStreamingOnFloor(mesId) {
        const c = ctx();
        const sp = c?.streamingProcessor;
        return Boolean(sp && !sp.isFinished && !sp.isStopped && mesId === (c?.chat?.length ?? 0) - 1);
    }

    function applyReadingTypography() {
        if (!hasDom) return;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        const prefs = store.state.preferences;
        if (!prefs.readingMode) {
            chatEl.classList.remove('wbw-reading-active');
            chatEl.style.removeProperty('--wbw-rd-font');
            chatEl.style.removeProperty('--wbw-rd-scale');
            chatEl.style.removeProperty('--wbw-rd-lh');
            return;
        }
        chatEl.classList.add('wbw-reading-active');
        const fontMap = {
            default: 'inherit',
            serif: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", serif',
            sans: '"Inter", "PingFang SC", "Microsoft YaHei", sans-serif',
        };
        chatEl.style.setProperty('--wbw-rd-font', fontMap[prefs.fontFamily] || 'inherit');
        chatEl.style.setProperty('--wbw-rd-scale', String(prefs.fontScale || 1));
        chatEl.style.setProperty('--wbw-rd-lh', String(prefs.lineHeight || 1.8));
    }

    /**
     * Pure display-layer non-body folding on `.mes_text`:
     * NEVER mutates `chat[mesId].mes`, `chat[mesId].swipes`, or `chat[mesId].extra`!
     * Restores exact native `.mes_text.innerHTML` whenever `displayScope === 'full_message'` or on unmount.
     */
    function restoreFloorDisplay(mesTextEl, mesId = null) {
        if (!mesTextEl) return;
        const snap = originalDomSnapshot.get(mesTextEl);
        if (snap && mesTextEl.dataset.wbwFiltered === 'true') {
            mesTextEl.innerHTML = snap.html;
            delete mesTextEl.dataset.wbwFiltered;
        } else if (mesTextEl.dataset.wbwFiltered === 'true' && Number.isInteger(mesId)) {
            const c = ctx();
            const msg = c?.chat?.[mesId];
            if (msg && typeof c?.updateMessageBlock === 'function') {
                delete mesTextEl.dataset.wbwFiltered;
                c.updateMessageBlock(mesId, msg, { rerenderMessage: true });
            }
        }
        filteredElements.delete(mesTextEl);
    }

    function restoreAllFloorDisplays() {
        for (const mesTextEl of [...filteredElements]) {
            const row = mesTextEl.closest?.('.mes[mesid]');
            const id = row ? Number(row.getAttribute('mesid')) : null;
            restoreFloorDisplay(mesTextEl, Number.isInteger(id) ? id : null);
        }
        filteredElements.clear();
    }

    function applyFloorDisplayFilter(row) {
        if (!hasDom || !row) return;
        const rawId = row.getAttribute('mesid');
        if (rawId === null || !/^\d+$/.test(rawId)) return;
        const mesId = Number(rawId);
        if (isStreamingOnFloor(mesId)) return;

        const mesTextEl = row.querySelector('.mes_text');
        if (!mesTextEl || row.querySelector('textarea.edit_textarea')) return;

        const c = ctx();
        const message = c?.chat?.[mesId];
        if (!message || typeof message.mes !== 'string' || message.is_system) {
            restoreFloorDisplay(mesTextEl, mesId);
            return;
        }

        if (store.state.preferences.displayScope !== 'body_only') {
            restoreFloorDisplay(mesTextEl, mesId);
            return;
        }

        const sc = scopeOf(c);
        const swipeId = Number(message.swipe_id ?? 0);
        const curHash = hashText(message.mes);
        const resolved = store.resolveFloorRule({ scope: sc, mesId, swipeId });
        const segResult = buildFilteredDisplaySegments(message.mes, resolved.rules);

        if (segResult.foldedCount === 0) {
            restoreFloorDisplay(mesTextEl, mesId);
            return;
        }

        const filterSig = `${curHash}:${swipeId}:${resolved.rules.ruleId}`;
        if (mesTextEl.dataset.wbwFiltered === 'true' && mesTextEl.dataset.wbwFilterSig === filterSig) {
            return;
        }

        // Capture clean native HTML before replacing display
        if (mesTextEl.dataset.wbwFiltered !== 'true') {
            originalDomSnapshot.set(mesTextEl, {
                rawHash: curHash,
                swipeId,
                html: mesTextEl.innerHTML,
            });
        } else {
            const oldSnap = originalDomSnapshot.get(mesTextEl);
            if (!oldSnap || oldSnap.rawHash !== curHash || oldSnap.swipeId !== swipeId) {
                if (typeof c.messageFormatting === 'function') {
                    const freshNativeHtml = c.messageFormatting(
                        message.extra?.display_text ?? message.mes,
                        message.name,
                        message.is_system,
                        message.is_user,
                        mesId,
                        {},
                        false,
                    );
                    originalDomSnapshot.set(mesTextEl, { rawHash: curHash, swipeId, html: freshNativeHtml });
                }
            }
        }

        const container = document.createDocumentFragment();
        for (const seg of segResult.segments) {
            if (seg.kind === 'body') {
                if (!seg.text.trim()) continue;
                const part = document.createElement('div');
                part.className = 'wbw-rd-body-segment';
                if (typeof c?.messageFormatting === 'function') {
                    part.innerHTML = c.messageFormatting(seg.text, message.name, message.is_system, message.is_user, mesId, {}, false);
                } else {
                    part.textContent = seg.text;
                }
                container.append(part);
            } else {
                const fold = document.createElement('details');
                fold.className = 'wbw-reader-folded-placeholder';
                const sum = document.createElement('summary');
                sum.textContent = `已按「${resolved.profileName}」折叠非正文（${seg.label} · ${seg.charCount} 字）`;
                const pre = document.createElement('pre');
                pre.className = 'wbw-rd-folded-raw';
                pre.textContent = seg.text;
                fold.append(sum, pre);
                container.append(fold);
            }
        }

        mesTextEl.replaceChildren(container);
        mesTextEl.dataset.wbwFiltered = 'true';
        mesTextEl.dataset.wbwFilterSig = filterSig;
        filteredElements.add(mesTextEl);
    }

    function syncAllVisibleFloorDisplays() {
        if (!hasDom) return;
        const rows = document.querySelectorAll('#chat > .mes[mesid]');
        for (const row of rows) {
            applyFloorDisplayFilter(row);
        }
    }

    async function switchToSwipeIfNeeded(mesId, targetSwipeId) {
        const c = ctx();
        const msg = c?.chat?.[mesId];
        if (!msg || Number(msg.swipe_id ?? 0) === targetSwipeId) return true;
        if (!Array.isArray(msg.swipes) || typeof msg.swipes[targetSwipeId] !== 'string') return false;
        msg.swipe_id = targetSwipeId;
        msg.mes = msg.swipes[targetSwipeId];
        if (Array.isArray(msg.swipe_info) && msg.swipe_info[targetSwipeId]?.extra) {
            msg.extra = structuredClone(msg.swipe_info[targetSwipeId].extra);
        }
        c.updateMessageBlock?.(mesId, msg, { rerenderMessage: true });
        if (typeof c.saveChat === 'function') await c.saveChat();
        if (c.eventSource?.emit && c.eventTypes?.MESSAGE_SWIPED) {
            await c.eventSource.emit(c.eventTypes.MESSAGE_SWIPED, mesId);
        }
        syncAllVisibleFloorDisplays();
        floorBar?.renderFloor?.(mesId);
        return true;
    }

    async function jumpToBookmark(bookmarkId) {
        const c = ctx();
        const res = store.locateBookmark(bookmarkId, { chat: c?.chat ?? [], scope: scopeOf(c) });
        if (!res.relocation?.ok) {
            setNotice(`书签定位失败：${res.relocation?.reason || res.reason}`);
            return false;
        }
        const { mesId, swipeId, needsSwipeSwitch, quote } = res.relocation;
        if (needsSwipeSwitch) {
            await switchToSwipeIfNeeded(mesId, swipeId);
        }
        if (hasDom) {
            const row = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
            if (row) {
                highlightAndScrollToQuote(row, {
                    quote,
                    occurrenceOneBased: res.bookmark.anchor?.occurrenceOneBased ?? 1,
                    prefix: res.bookmark.anchor?.prefix ?? '',
                });
            }
        }
        setNotice(`已跳至书签「${res.bookmark.label}」（#${mesId} 楼 · 备选 ${swipeId + 1}）。`);
        return true;
    }

    function renderFloorReaderDrawer(container, { mesId, message, row, rerender }) {
        const c = ctx();
        const sc = scopeOf(c);
        const swipeId = Number(message.swipe_id ?? 0);
        const resolvedRule = store.resolveFloorRule({ scope: sc, mesId, swipeId });
        const toc = buildFloorToc(message.mes, resolvedRule.rules);
        const progress = store.getReadingProgress({ scope: sc, mesId, swipeId });

        const box = el('div', undefined, 'wbw-rd-floor-drawer');

        // 1. Filter Rule Status & Historical Rule Selector
        const ruleRow = el('div', undefined, 'wbw-module-row-head');
        const sourceTag = resolvedRule.hasPinnedRecord
            ? `已锁定生成时规则：${resolvedRule.profileName}${resolvedRule.presetName ? `（预设 ${resolvedRule.presetName}）` : ''}`
            : `历史无记录（当前使用默认：${resolvedRule.profileName}）`;
        ruleRow.append(el('small', sourceTag, 'wbw-muted-text'));

        const ruleActions = el('div', undefined, 'wbw-rd-inline-btns');
        const profSel = document.createElement('select');
        profSel.className = 'text_pole wbw-rd-mini-select';
        for (const p of store.state.filterProfiles) {
            profSel.add(new Option(p.name, p.id, p.id === resolvedRule.profileId, p.id === resolvedRule.profileId));
        }
        profSel.addEventListener('change', () => {
            store.bindFloorRuleSnapshot({
                scope: sc,
                mesId,
                swipeId,
                profileId: profSel.value,
                source: 'manual',
            });
            applyFloorDisplayFilter(row);
            rerender();
        });

        const toggleDispBtn = el(
            'button',
            store.state.preferences.displayScope === 'body_only' ? '恢复原显示' : '仅看正文（折叠非正文）',
            'menu_button',
        );
        toggleDispBtn.type = 'button';
        toggleDispBtn.addEventListener('click', () => {
            const next = store.state.preferences.displayScope === 'body_only' ? 'full_message' : 'body_only';
            store.updatePreferences({ displayScope: next });
            rerender();
        });
        ruleActions.append(profSel, toggleDispBtn);
        ruleRow.append(ruleActions);
        box.append(ruleRow);

        // 2. Reading Progress Memory (save / resume exact paragraph on this swipe)
        const progRow = el('div', undefined, 'wbw-rd-inline-btns');
        const saveProgBtn = el('button', '记录当前阅读位置', 'menu_button');
        saveProgBtn.type = 'button';
        saveProgBtn.addEventListener('click', () => {
            const chatEl = document.getElementById('chat');
            const rowRect = row.getBoundingClientRect();
            const chatRect = chatEl?.getBoundingClientRect();
            let ratio = 0.5;
            if (chatRect && rowRect.height > 0) {
                const offsetInRow = Math.max(0, (chatRect.top + chatRect.height * 0.35) - rowRect.top);
                ratio = Math.max(0, Math.min(1, offsetInRow / rowRect.height));
            }
            const approxStart = Math.floor(message.mes.length * ratio);
            const saved = store.saveReadingProgress({
                scope: sc,
                mesId,
                swipeId,
                rawText: message.mes,
                rawStart: approxStart,
                ratio,
            });
            setNotice(`已记录 #${mesId} 楼（备选 ${swipeId + 1}）阅读进度（${Math.round(saved.ratio * 100)}%）。`);
            rerender();
        });
        progRow.append(saveProgBtn);

        if (progress) {
            const resumeBtn = el(
                'button',
                `回到上次进度（${Math.round(progress.ratio * 100)}%${progress.quote ? ` · ${progress.quote.slice(0, 10)}…` : ''}）`,
                'menu_button',
            );
            resumeBtn.type = 'button';
            resumeBtn.addEventListener('click', () => {
                if (progress.quote) {
                    const ok = highlightAndScrollToQuote(row, { quote: progress.quote, occurrenceOneBased: 1 });
                    if (ok) return;
                }
                const chatEl = document.getElementById('chat');
                if (chatEl && row) {
                    const top = row.offsetTop + row.offsetHeight * progress.ratio - chatEl.clientHeight * 0.25;
                    chatEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
                }
            });
            progRow.append(resumeBtn);
        }
        box.append(progRow);

        // 3. Intra-floor Table of Contents
        if (toc.length > 0) {
            const tocBox = el('div', undefined, 'wbw-rd-toc-list');
            tocBox.append(el('strong', `楼内目录（共 ${toc.length} 节）`));
            for (const item of toc) {
                const btn = el('button', `${item.title} (${Math.round(item.ratio * 100)}%)`, 'menu_button wbw-rd-toc-btn');
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    store.saveReadingProgress({
                        scope: sc,
                        mesId,
                        swipeId,
                        rawText: message.mes,
                        rawStart: item.rawStart,
                        ratio: item.ratio,
                    });
                    highlightAndScrollToQuote(row, { quote: item.quote, occurrenceOneBased: 1 });
                });
                tocBox.append(btn);
            }
            box.append(tocBox);
        } else {
            box.append(el('small', '本楼篇幅较短且无章节标题或分隔线，无需生成目录。', 'wbw-muted-text'));
        }

        container.append(box);
    }

    // --- Workbench Panel ---
    const panel = hasDom ? el('div', undefined, 'wbw-module-panel') : null;
    if (panel) {
        panel.dataset.modulePanel = modCtx.id;
        modCtx.mountPanel(panel);
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
    }

    function renderPanel() {
        if (!panel || !modCtx.isCurrent()) return;
        panel.replaceChildren();

        const headCard = el('div', undefined, 'wbw-card');
        headCard.append(
            el('strong', '长文阅读、预设独立过滤与跨楼用词统计'),
            el('small', '纯显示层折叠非正文块（绝不改动 chat.mes 或发给模型的上下文），切换预设后旧楼层仍保持各自生成时的过滤规则。', 'wbw-muted-text'),
        );

        const tabs = el('div', undefined, 'wbw-tabs');
        for (const [id, label] of [
            ['reading', '阅读模式与过滤规则'],
            ['bookmarks', `书签与进度 (${store.state.bookmarks.length})`],
            ['analytics', '跨楼用词对比'],
        ]) {
            const b = el('button', label, 'wbw-tab');
            b.type = 'button';
            b.dataset.active = String(activeSubTab === id);
            b.dataset.rdTab = id;
            b.addEventListener('click', () => {
                activeSubTab = id;
                renderPanel();
            });
            tabs.append(b);
        }
        headCard.append(tabs);

        const st = el('div', statusMessage, 'wbw-status');
        st.dataset.rdStatus = '';
        headCard.append(st);
        panel.append(headCard);

        if (activeSubTab === 'reading') renderReadingSettingsTab(panel);
        else if (activeSubTab === 'bookmarks') renderBookmarksTab(panel);
        else renderAnalyticsTab(panel);
    }

    function renderReadingSettingsTab(host) {
        const prefs = store.state.preferences;
        const card = el('div', undefined, 'wbw-card');
        card.append(el('strong', '阅读排版与正文显示切换'));

        const mkCheck = (label, checked, onChangeFn) => {
            const lbl = el('label', undefined, 'checkbox_label');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = Boolean(checked);
            cb.addEventListener('change', () => onChangeFn(cb.checked));
            lbl.append(cb, el('span', label));
            return lbl;
        };

        card.append(
            mkCheck('开启舒适长文阅读排版（自定义字体、字号与行距）', prefs.readingMode, v => store.updatePreferences({ readingMode: v })),
            mkCheck('仅显示正文（按每层楼各自锁定的过滤规则折叠备注、表格与摘要）', prefs.displayScope === 'body_only', v => {
                store.updatePreferences({ displayScope: v ? 'body_only' : 'full_message' });
                setNotice(v ? '已开启正文过滤视图（底层 chat.mes 未做任何修改）。' : '已恢复全部楼层的原生完整显示。');
            }),
            mkCheck('在长文楼层显示「阅读 / 目录 / 进度」快捷栏', prefs.showFloorEntry !== false, v => store.updatePreferences({ showFloorEntry: v })),
        );

        const restoreBtn = el('button', '立即恢复全部楼层原显示', 'menu_button');
        restoreBtn.type = 'button';
        restoreBtn.dataset.rdRestoreOriginal = '';
        restoreBtn.addEventListener('click', () => {
            store.updatePreferences({ displayScope: 'full_message', readingMode: false });
            restoreAllFloorDisplays();
            setNotice('已完全恢复原生消息显示，所有消息原文与上下文零改动。');
        });

        const typoGrid = el('div', undefined, 'wbw-rd-grid-3');
        const fontSel = document.createElement('select');
        fontSel.className = 'text_pole';
        for (const [val, txt] of [['default', '跟随酒馆默认'], ['serif', '衬线小说宋体'], ['sans', '清晰无衬线黑体']]) {
            fontSel.add(new Option(txt, val, prefs.fontFamily === val, prefs.fontFamily === val));
        }
        fontSel.addEventListener('change', () => store.updatePreferences({ fontFamily: fontSel.value }));

        const scaleSel = document.createElement('select');
        scaleSel.className = 'text_pole';
        for (const [val, txt] of [['0.95', '字号 95%'], ['1', '字号 100%'], ['1.08', '字号 108%'], ['1.16', '字号 116%']]) {
            scaleSel.add(new Option(txt, val, String(prefs.fontScale) === val, String(prefs.fontScale) === val));
        }
        scaleSel.addEventListener('change', () => store.updatePreferences({ fontScale: Number(scaleSel.value) }));

        const lhSel = document.createElement('select');
        lhSel.className = 'text_pole';
        for (const [val, txt] of [['1.65', '行距 1.65'], ['1.8', '行距 1.80'], ['2', '行距 2.00']]) {
            lhSel.add(new Option(txt, val, String(prefs.lineHeight) === val, String(prefs.lineHeight) === val));
        }
        lhSel.addEventListener('change', () => store.updatePreferences({ lineHeight: Number(lhSel.value) }));

        typoGrid.append(fontSel, scaleSel, lhSel);
        card.append(typoGrid, restoreBtn);
        host.append(card);

        // Filter Profiles Manager (Preset-independent rule versions)
        const profCard = el('div', undefined, 'wbw-card');
        profCard.append(
            el('strong', '非正文过滤规则版本（新生成回复自动锁定当时的激活版本）'),
            el('small', '切换酒馆预设或切换此处激活版本后，旧楼层仍保留其生成时锁定的规则，不会把旧楼隐藏的思考或状态栏意外翻出来。', 'wbw-muted-text'),
        );

        const activeSel = document.createElement('select');
        activeSel.className = 'text_pole';
        for (const p of store.state.filterProfiles) {
            activeSel.add(new Option(`${p.name}（排除：${p.rules.excludeTags.join(', ') || '仅表格'}）`, p.id, p.id === prefs.activeProfileId, p.id === prefs.activeProfileId));
        }
        activeSel.addEventListener('change', () => {
            store.updatePreferences({ activeProfileId: activeSel.value });
            setNotice('已切换新楼层默认过滤规则版本（已有历史绑定楼层不受影响）。');
        });
        const actLbl = el('label', '当前新消息适用的过滤规则版本');
        actLbl.append(activeSel);
        profCard.append(actLbl);

        const nameInp = document.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'text_pole';
        nameInp.placeholder = '新规则版本名称（如：预设A·折叠note与表格）';
        const tagsInp = document.createElement('input');
        tagsInp.type = 'text';
        tagsInp.className = 'text_pole';
        tagsInp.placeholder = '要折叠的标签名（逗号分隔，如：note, table, summary, cot）';
        const patInp = document.createElement('input');
        patInp.type = 'text';
        patInp.className = 'text_pole';
        patInp.placeholder = '可选：自定义非正文正则（如：^【状态栏】[\\s\\S]*?^【/状态栏】）';

        const addProfBtn = el('button', '新增并设为当前激活规则版本', 'menu_button');
        addProfBtn.type = 'button';
        addProfBtn.addEventListener('click', () => {
            const customPatterns = patInp.value.trim()
                ? [{ label: '自定义块', pattern: patInp.value.trim(), flags: 'gim' }]
                : [];
            const created = store.upsertFilterProfile({
                name: nameInp.value || `规则版本 ${store.state.filterProfiles.length + 1}`,
                excludeTags: tagsInp.value || 'note, table, summary',
                excludeMarkdownTables: true,
                customPatterns,
            });
            store.updatePreferences({ activeProfileId: created.id });
            setNotice(`已创建并激活过滤规则版本「${created.name}」。`);
        });
        profCard.append(nameInp, tagsInp, patInp, addProfBtn);
        host.append(profCard);
    }

    function renderBookmarksTab(host) {
        const card = el('div', undefined, 'wbw-card');
        card.append(el('strong', '阅读书签、搜索与选择导出'));

        const searchInp = document.createElement('input');
        searchInp.type = 'search';
        searchInp.className = 'text_pole';
        searchInp.placeholder = '搜索书签原文、备注、角色或楼层号…';
        searchInp.value = bookmarkQuery;
        searchInp.addEventListener('input', () => {
            bookmarkQuery = searchInp.value;
            renderBookmarksList();
        });
        card.append(searchInp);

        const exportOut = document.createElement('textarea');
        exportOut.className = 'text_pole';
        exportOut.rows = 5;
        exportOut.hidden = true;

        const topBtns = el('div', undefined, 'wbw-actions');
        const expSelBtn = el('button', '导出已勾选书签（未勾选则导出当前筛选结果）', 'menu_button');
        expSelBtn.type = 'button';
        expSelBtn.addEventListener('click', () => {
            const matched = store.searchBookmarks(bookmarkQuery);
            const ids = selectedBookmarkIds.size
                ? selectedBookmarkIds
                : new Set(matched.map(m => m.id));
            const res = store.exportSelectedBookmarks(ids);
            exportOut.hidden = false;
            exportOut.value = res.markdown;
            setNotice(`已生成 ${res.count} 条书签导出文本。`);
        });
        topBtns.append(expSelBtn);
        card.append(topBtns, exportOut);

        const listNode = el('div', undefined, 'wbw-module-list');
        function renderBookmarksList() {
            listNode.replaceChildren();
            const list = store.searchBookmarks(bookmarkQuery);
            if (!list.length) {
                listNode.append(el('small', '没有匹配的书签。在聊天正文拖选片段后点击选区浮层「+ 书签」即可添加。', 'wbw-muted-text'));
                return;
            }
            for (const bm of list) {
                const rec = el('div', undefined, 'wbw-record');
                const head = el('div', undefined, 'wbw-module-row-head');
                const pickLbl = el('label', undefined, 'checkbox_label');
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = selectedBookmarkIds.has(bm.id);
                cb.addEventListener('change', () => {
                    if (cb.checked) selectedBookmarkIds.add(bm.id);
                    else selectedBookmarkIds.delete(bm.id);
                });
                pickLbl.append(cb, el('strong', bm.label));
                head.append(pickLbl, el('small', `#${bm.anchor?.mesId} 楼 · 备选 ${(bm.anchor?.swipeId ?? 0) + 1}`, 'wbw-muted-text'));
                rec.append(head);
                rec.append(el('blockquote', bm.anchor?.quote || '', 'wbw-pr-quote-preview'));
                if (bm.note) rec.append(el('small', `备注：${bm.note}`, 'wbw-muted-text'));

                const btns = el('div', undefined, 'wbw-actions');
                const goBtn = el('button', '跳回原备选原段', 'menu_button');
                goBtn.type = 'button';
                goBtn.addEventListener('click', () => { void jumpToBookmark(bm.id); });

                const noteBtn = el('button', '修改备注', 'menu_button');
                noteBtn.type = 'button';
                noteBtn.addEventListener('click', () => {
                    const inp = document.createElement('input');
                    inp.type = 'text';
                    inp.className = 'text_pole';
                    inp.value = bm.note || '';
                    inp.placeholder = '输入书签备注后回车或失焦保存';
                    inp.addEventListener('change', () => {
                        store.updateBookmark(bm.id, { note: inp.value });
                    });
                    rec.append(inp);
                    inp.focus();
                });

                const delBtn = el('button', '删除', 'menu_button');
                delBtn.type = 'button';
                delBtn.addEventListener('click', () => {
                    selectedBookmarkIds.delete(bm.id);
                    store.deleteBookmark(bm.id);
                });
                btns.append(goBtn, noteBtn, delBtn);
                rec.append(btns);
                listNode.append(rec);
            }
        }
        renderBookmarksList();
        card.append(listNode);
        host.append(card);
    }

    function renderAnalyticsTab(host) {
        const card = el('div', undefined, 'wbw-card');
        card.append(
            el('strong', '跨楼多维用词与句式频率对比（主动发起 · 可随时取消）'),
            el('small', '按聊天、作品、角色、预设、模型或时间段比较用词、四字短语、段首模板、句式与人物动作重复。展示样本楼数、原始次数与每万正文字频率；缺少元数据来源统一标注「未知」。', 'wbw-muted-text'),
        );

        const dimSel = document.createElement('select');
        dimSel.className = 'text_pole';
        for (const [val, txt] of [
            ['preset', '按预设分组对比'],
            ['character', '按角色分组对比'],
            ['model', '按模型分组对比'],
            ['period', '按时间段分组对比'],
            ['work', '按作品分组对比'],
            ['chat', '按当前聊天整体汇总'],
        ]) {
            dimSel.add(new Option(txt, val, analyticsDimension === val, analyticsDimension === val));
        }
        dimSel.addEventListener('change', () => { analyticsDimension = dimSel.value; });

        const tokLbl = el('label', undefined, 'checkbox_label');
        const tokCb = document.createElement('input');
        tokCb.type = 'checkbox';
        tokCb.checked = analyticsUseTokenizer;
        tokCb.addEventListener('change', () => { analyticsUseTokenizer = tokCb.checked; });
        tokLbl.append(tokCb, el('span', '同时调用酒馆当前分词器统计精确正文 Token 数（大长文耗时略增）'));

        const btns = el('div', undefined, 'wbw-actions');
        const runBtn = el('button', '开始扫描当前聊天各楼层', 'menu_button');
        runBtn.type = 'button';
        runBtn.dataset.rdRunScan = '';
        const cancelBtn = el('button', '取消批扫', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.hidden = !batchController;

        const outHost = el('div', undefined, 'wbw-module-list');

        runBtn.addEventListener('click', async () => {
            if (batchController) return;
            const c = ctx();
            const chat = c?.chat ?? [];
            const sc = scopeOf(c);
            const chatLabel = String(c?.getCurrentChatId?.() ?? c?.chatId ?? '当前聊天');
            const workName = String(c?.chatMetadata?.workName ?? c?.chatMetadata?.world_info ?? '');

            const ac = new AbortController();
            batchController = ac;
            runBtn.disabled = true;
            cancelBtn.hidden = false;
            modCtx.track?.('cross_floor_scan');

            const records = chat.map((message, mesId) => ({
                scope: sc,
                chatLabel,
                workName,
                mesId,
                message,
                bodyRules: store.resolveFloorRule({ scope: sc, mesId, swipeId: message?.swipe_id ?? 0 }).rules,
            }));

            const tokName = analyticsUseTokenizer && typeof c?.getTokenCountAsync === 'function'
                ? String(c.getTokenizerModel?.() || c.powerUserSettings?.tokenizer || c.mainApi || 'host-tokenizer')
                : '纯本地字符扫描（零分词请求）';

            try {
                const res = await runCrossFloorBatchScan({
                    records,
                    groupBy: analyticsDimension,
                    countTokensAsync: analyticsUseTokenizer && typeof c?.getTokenCountAsync === 'function'
                        ? text => c.getTokenCountAsync(text, 0)
                        : null,
                    tokenizerName: tokName,
                    signal: ac.signal,
                    onProgress: ({ currentIndex, totalRecords }) => {
                        setNotice(`正在分片扫描：${currentIndex} / ${totalRecords} 楼…`);
                    },
                });
                lastAnalyticsResult = res;
                setNotice(res.cancelled
                    ? `已取消跨楼批扫（已扫 ${res.scannedFloors} 楼，耗时 ${res.elapsedMs}ms）。`
                    : `跨楼批扫完成：样本 ${res.scannedFloors} 楼 · 分词器：${res.tokenizerName} · 耗时 ${res.elapsedMs}ms。`);
            } finally {
                if (batchController === ac) batchController = null;
                runBtn.disabled = false;
                cancelBtn.hidden = true;
                renderAnalyticsOutput(outHost);
            }
        });

        cancelBtn.addEventListener('click', () => {
            batchController?.abort();
        });

        btns.append(runBtn, cancelBtn);
        card.append(dimSel, tokLbl, btns, outHost);
        renderAnalyticsOutput(outHost);
        host.append(card);
    }

    function renderAnalyticsOutput(outHost) {
        outHost.replaceChildren();
        const res = lastAnalyticsResult;
        if (!res) {
            outHost.append(el('small', '尚未运行跨楼扫描。为避免后台占用，旧楼层统计仅在点击上方按钮后按需执行。', 'wbw-muted-text'));
            return;
        }
        if (!res.groups.length) {
            outHost.append(el('small', res.cancelled ? '批扫已取消。' : '当前没有可统计的回复正文样本。', 'wbw-muted-text'));
            return;
        }

        const metaBar = el('small', `耗时 ${res.elapsedMs}ms · 分词器：${res.tokenizerName} · 有效样本 ${res.scannedFloors} 楼`, 'wbw-muted-text');
        outHost.append(metaBar);

        const fmtItems = items => items.length
            ? items.map(x => `${x.term} ${x.rawCount}次(${x.per10k}/万字)`).join('、')
            : '无显著重复';

        for (const g of res.groups) {
            const box = el('div', undefined, 'wbw-record');
            const tokPart = g.totalTokens !== null ? ` · 正文 ${g.totalTokens} Tokens` : '';
            box.append(
                el('strong', `分组：${g.groupKey}（样本 ${g.sampleFloors} 楼 · 正文 ${g.totalBodyChars} 字${tokPart}）`),
                el('p', `高频修饰语：${fmtItems(g.words)}`, 'wbw-muted-text'),
                el('p', `重复四字短语：${fmtItems(g.fixedPhrases)}`, 'wbw-muted-text'),
                el('p', `段首开口分布：${fmtItems(g.openings)}`, 'wbw-muted-text'),
                el('p', `句式模板频率：${fmtItems(g.sentencePatterns)}`, 'wbw-muted-text'),
                el('p', `人物动作重复：${fmtItems(g.characterActions)}`, 'wbw-muted-text'),
            );
            outHost.append(box);
        }
    }

    // Wire Selection Menu (`+ 书签`)
    selectionMenu?.registerProvider?.(
        modCtx.id,
        () => [
            {
                id: 'add_bookmark',
                label: '+ 书签',
                tone: 'info',
                title: '为所选段落或连续片段添加阅读书签（记录原备选版本与进度定位）',
                onSelect: snap => {
                    const located = locateSelectionInRaw({
                        rawText: snap.rawText,
                        selectedText: snap.selectedText,
                        domPrefix: snap.domPrefix,
                        domSuffix: snap.domSuffix,
                        domOccurrenceOneBased: snap.domOccurrenceOneBased,
                    });
                    if (!located.ok) {
                        setNotice('选区在原文中存在歧义，请多选几个字再添加书签。');
                        floorBar?.openModule?.(modCtx.id);
                        return;
                    }
                    const anchor = createAnchor({
                        scope: snap.scope,
                        mesId: snap.mesId,
                        swipeId: snap.swipeId,
                        rawText: snap.rawText,
                        rawStart: located.rawStart,
                        rawEnd: located.rawEnd,
                    });
                    const bm = store.addBookmark({
                        anchor,
                        characterName: snap.characterName,
                    });
                    store.saveReadingProgress({
                        scope: snap.scope,
                        mesId: snap.mesId,
                        swipeId: snap.swipeId,
                        rawText: snap.rawText,
                        rawStart: located.rawStart,
                        ratio: snap.rawText.length ? located.rawStart / snap.rawText.length : 0,
                    });
                    modCtx.track?.('add_bookmark');
                    setNotice(`已添加书签「${bm.label}」（#${snap.mesId} 楼 · 备选 ${snap.swipeId + 1}）。`);
                },
            },
        ],
        modCtx.signal,
    );

    // Wire Floor Bar (`阅读 / 目录 / 非正文折叠`)
    floorBar?.registerProvider?.(
        modCtx.id,
        ({ mesId, message, row }) => {
            if (store.state.preferences.showFloorEntry === false || message.is_system || message.is_user) return null;
            applyFloorDisplayFilter(row);

            const sc = scopeOf(ctx());
            const swipeId = Number(message.swipe_id ?? 0);
            const resolved = store.resolveFloorRule({ scope: sc, mesId, swipeId });
            const toc = buildFloorToc(message.mes, resolved.rules);
            const segs = buildFilteredDisplaySegments(message.mes, resolved.rules);
            const progress = store.getReadingProgress({ scope: sc, mesId, swipeId });

            const parts = ['阅读'];
            if (toc.length) parts.push(`目录${toc.length}`);
            if (store.state.preferences.displayScope === 'body_only' && segs.foldedCount > 0) {
                parts.push(`已折${segs.foldedCount}`);
            }
            if (progress) parts.push(`${Math.round(progress.ratio * 100)}%`);

            return {
                label: parts.join(' · '),
                tone: store.state.preferences.displayScope === 'body_only' && segs.foldedCount > 0 ? 'info' : 'muted',
                title: '点击查看楼内目录、恢复/记录阅读进度、或切换本楼过滤规则版本',
                renderDrawer: renderFloorReaderDrawer,
            };
        },
        modCtx.signal,
    );

    // Host Events: pin generation-time rule snapshot ONLY when complete reply arrives (never on every stream chunk!)
    const events = ctx()?.eventTypes ?? ctx()?.event_types ?? {};
    if (events.MESSAGE_RECEIVED) {
        modCtx.onEvent(events.MESSAGE_RECEIVED, (id) => {
            if (isStreamingOnFloor(id)) return;
            const c = ctx();
            const msg = c?.chat?.[id];
            if (!msg || msg.is_user || msg.is_system) return;
            store.bindFloorRuleSnapshot({
                scope: scopeOf(c),
                mesId: id,
                swipeId: Number(msg.swipe_id ?? 0),
                presetName: readCurrentPresetName(c),
                source: 'generated',
            });
            syncAllVisibleFloorDisplays();
            floorBar?.renderFloor?.(id);
        }, { last: true });
    }
    if (events.GENERATION_ENDED) {
        modCtx.onEvent(events.GENERATION_ENDED, () => {
            const c = ctx();
            const lastId = (c?.chat?.length ?? 0) - 1;
            const msg = c?.chat?.[lastId];
            if (msg && !msg.is_user && !msg.is_system) {
                const sc = scopeOf(c);
                const cur = store.resolveFloorRule({ scope: sc, mesId: lastId, swipeId: msg.swipe_id ?? 0 });
                if (!cur.hasPinnedRecord) {
                    store.bindFloorRuleSnapshot({
                        scope: sc,
                        mesId: lastId,
                        swipeId: Number(msg.swipe_id ?? 0),
                        presetName: readCurrentPresetName(c),
                        source: 'generated',
                    });
                }
            }
            syncAllVisibleFloorDisplays();
            floorBar?.scheduleRender?.(20);
        }, { last: true });
    }
    for (const evName of ['MESSAGE_SWIPED', 'MESSAGE_EDITED', 'CHAT_CHANGED']) {
        if (events[evName]) {
            modCtx.onEvent(events[evName], () => {
                if (evName === 'CHAT_CHANGED') {
                    batchController?.abort();
                    filteredElements.clear();
                }
                syncAllVisibleFloorDisplays();
                renderPanel();
                floorBar?.scheduleRender?.(20);
            }, { last: true });
        }
    }

    applyReadingTypography();
    syncAllVisibleFloorDisplays();
    renderPanel();

    function unmount() {
        batchController?.abort();
        batchController = null;
        restoreAllFloorDisplays();
        if (hasDom) {
            const chatEl = document.getElementById('chat');
            if (chatEl) {
                chatEl.classList.remove('wbw-reading-active');
                chatEl.style.removeProperty('--wbw-rd-font');
                chatEl.style.removeProperty('--wbw-rd-scale');
                chatEl.style.removeProperty('--wbw-rd-lh');
            }
        }
        panel?.remove();
    }

    modCtx.signal.addEventListener('abort', unmount, { once: true });

    return {
        element: panel,
        store,
        syncAllVisibleFloorDisplays,
        restoreAllFloorDisplays,
        onPopupOpen: () => renderPanel(),
        unmount,
    };
}

import { extractBodyScope } from '../../core/body-scope.js';
import { clearTemporaryHighlights, highlightAndScrollToQuote } from '../../core/highlight.js';
import { createAnchor, hashText, locateSelectionInRaw } from '../../core/text-anchor.js';
import {
    analyzeMessageBody,
    createProseReviewStore,
    MARK_CATEGORIES,
    POSITIVE_DIMENSIONS,
    REMINDER_MODES,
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

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const storage = modCtx.hostApis?.storage ?? globalThis.localStorage;
    const selectionMenu = modCtx.hostApis?.selectionMenu ?? null;
    const floorBar = modCtx.hostApis?.floorBar ?? null;
    const ctx = () => modCtx.getHostContext();

    let analysisRevision = 0;
    const floorCache = new Map(); // `${scope}:${mesId}` -> { key, result }
    const deepReviewCache = new Map(); // `${scope}:${mesId}:${swipeId}:${rawHash}` -> string
    let activeSubTab = 'overview';
    let composerDialog = null;
    let statusMessage = '';

    const store = createProseReviewStore({
        storage,
        onChange: () => {
            analysisRevision += 1;
            floorCache.clear();
            renderPanel();
            floorBar?.scheduleRender?.(0);
        },
    });

    function setNotice(msg) {
        statusMessage = msg;
        const node = panel?.querySelector('[data-pr-status]');
        if (node) node.textContent = msg;
    }

    function isStreamingActive() {
        const sp = ctx()?.streamingProcessor;
        return Boolean(sp && !sp.isFinished && !sp.isStopped);
    }

    function analyzeFloor(mesId, message) {
        if (!message || typeof message.mes !== 'string' || message.is_system) return null;
        if (isStreamingActive() && mesId === (ctx()?.chat?.length ?? 0) - 1) return null;
        const c = ctx();
        const sc = scopeOf(c);
        const swipeId = Number(message.swipe_id ?? 0);
        const h = hashText(message.mes);
        const cacheKey = `${sc}:${mesId}`;
        const sig = `${swipeId}:${h}:${analysisRevision}`;
        const hit = floorCache.get(cacheKey);
        if (hit && hit.sig === sig) return hit.value;

        const value = analyzeMessageBody(message.mes, {
            bodyRules: store.state.settings.bodyRules,
            rules: store.state.rules,
            useExampleLexicon: store.state.settings.useExampleLexicon,
            enableHeuristics: store.state.settings.enableHeuristics,
            ignoredOccurrences: store.state.ignored,
            scope: sc,
            mesId,
            swipeId,
        });
        floorCache.set(cacheKey, { sig, value });
        return value;
    }

    function marksForFloor(mesId, swipeId) {
        const sc = scopeOf(ctx());
        const matchFn = m => (!m.anchor?.scope || !sc || m.anchor.scope === sc)
            && m.anchor?.mesId === mesId
            && Number(m.anchor?.swipeId ?? 0) === Number(swipeId ?? 0);
        return {
            negatives: store.state.negativeMarks.filter(matchFn),
            favorites: store.state.favorites.filter(matchFn),
        };
    }

    async function switchMessageSwipe(mesId, targetSwipeId) {
        const c = ctx();
        const msg = c?.chat?.[mesId];
        if (!msg || !Array.isArray(msg.swipes) || !msg.swipes[targetSwipeId]) return false;
        if (Number(msg.swipe_id ?? 0) === targetSwipeId) return true;

        msg.swipe_id = targetSwipeId;
        msg.mes = msg.swipes[targetSwipeId];
        if (Array.isArray(msg.swipe_info) && msg.swipe_info[targetSwipeId]) {
            const info = msg.swipe_info[targetSwipeId];
            if (info.extra) msg.extra = structuredClone(info.extra);
        }
        if (typeof c.updateMessageBlock === 'function') {
            c.updateMessageBlock(mesId, msg, { rerenderMessage: true });
        }
        if (typeof c.saveChat === 'function') {
            await c.saveChat();
        }
        if (c.eventSource?.emit && c.eventTypes?.MESSAGE_SWIPED) {
            await c.eventSource.emit(c.eventTypes.MESSAGE_SWIPED, mesId);
        }
        floorBar?.renderFloor?.(mesId);
        return true;
    }

    async function jumpToMark(markId) {
        const c = ctx();
        const res = store.locateStoredMark(markId, { chat: c?.chat ?? [], scope: scopeOf(c) });
        if (!res.relocation?.ok) {
            setNotice(`无法跳转到原段：${res.relocation?.reason || res.reason || '原片段已失效'}`);
            return false;
        }
        const { mesId, swipeId, needsSwipeSwitch, quote } = res.relocation;
        if (needsSwipeSwitch) {
            await switchMessageSwipe(mesId, swipeId);
        }
        if (hasDom) {
            const row = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
            if (row) {
                highlightAndScrollToQuote(row, {
                    quote,
                    occurrenceOneBased: res.mark.anchor?.occurrenceOneBased ?? 1,
                    prefix: res.mark.anchor?.prefix ?? '',
                });
                setNotice(`已定位至 #${mesId} 楼（备选 ${swipeId + 1}）对应段落。`);
                return true;
            }
        }
        setNotice(`已确认定位在 #${mesId} 楼（备选 ${swipeId + 1}）。`);
        return true;
    }

    function sendToLocalRewrite(payload) {
        if (!floorBar) return;
        floorBar.emit('rewrite:prefill', payload);
        floorBar.openModule?.('local_rewrite', payload);
    }

    async function runOptionalDeepReview(mesId, message, outputNode) {
        const apis = modCtx.hostApis;
        if (!apis?.fetchChatCompletions || !apis?.getOpenAIApi) {
            outputNode.textContent = '当前连接未就绪，无法调用模型建议审校。';
            return;
        }
        const scope = extractBodyScope(message.mes, store.state.settings.bodyRules);
        const bodyText = scope.plainBody.trim();
        if (!bodyText) {
            outputNode.textContent = '本楼没有可审校的正文内容。';
            return;
        }
        outputNode.textContent = `正在发送本楼正文（${scope.bodyCharCount} 字，已排除标签和表格）请求审校建议…`;
        modCtx.track?.('deep_review_request');
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        modCtx.signal.addEventListener('abort', onAbort, { once: true });
        try {
            const api = apis.getOpenAIApi();
            const model = apis.getChatCompletionModel?.(api);
            const promptMessages = [
                {
                    role: 'system',
                    content: '你是严谨的中文小说审校助手。只针对给定正文给出简明建议，分三栏：1) 客观错别字或明显语病；2) 人物言行或前后逻辑疑点；3) 节奏与句式观察。不要直接改写全文，不要把个人修辞偏好当成错别字。若无问题请直说未见明显异常。',
                },
                {
                    role: 'user',
                    content: `请审校以下正文片段（仅给建议，不改原文）：\n\n${bodyText.slice(0, 24000)}`,
                },
            ];
            let generate_data;
            if (typeof apis.createGenerationParameters === 'function') {
                ({ generate_data } = await apis.createGenerationParameters(api, model, 'quiet', promptMessages));
            } else {
                generate_data = { messages: promptMessages, model, stream: false };
            }
            const reply = await apis.fetchChatCompletions(generate_data, controller.signal);
            const text = String(reply?.content ?? '').trim() || '模型未返回审校建议。';
            const key = `${scopeOf(ctx())}:${mesId}:${message.swipe_id ?? 0}:${hashText(message.mes)}`;
            deepReviewCache.set(key, text);
            outputNode.textContent = text;
        } catch (err) {
            outputNode.textContent = `深入审校失败：${err.message}`;
        } finally {
            modCtx.signal.removeEventListener('abort', onAbort);
        }
    }

    function closeComposer() {
        composerDialog?.remove();
        composerDialog = null;
    }

    function openMarkComposer(selectionSnap, presetCategory = 'dislike') {
        if (!hasDom) return;
        closeComposer();
        const bodyScope = extractBodyScope(selectionSnap.rawText, store.state.settings.bodyRules);
        const located = locateSelectionInRaw({
            rawText: selectionSnap.rawText,
            selectedText: selectionSnap.selectedText,
            domPrefix: selectionSnap.domPrefix,
            domSuffix: selectionSnap.domSuffix,
            domOccurrenceOneBased: selectionSnap.domOccurrenceOneBased,
            bodyRanges: bodyScope.bodyRanges,
        });

        const overlay = el('div', undefined, 'wbw-pr-composer-backdrop');
        const box = el('div', undefined, 'wbw-pr-composer');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '添加正文审校标记或佳句收藏');

        if (!located.ok) {
            box.append(
                el('strong', '无法唯一确认原文位置'),
                el('p', located.reason === 'ambiguous'
                    ? '所选片段在本楼存在多处完全相同的上下文，为避免错标，请多框选前后几个字再标记。'
                    : '未能从渲染后的文本映射回原始正文（可能选区跨过了正则生成块或非正文容器）。', 'wbw-muted-text'),
                (() => {
                    const btn = el('button', '知道了', 'menu_button');
                    btn.type = 'button';
                    btn.addEventListener('click', closeComposer);
                    return btn;
                })(),
            );
            overlay.append(box);
            document.body.appendChild(overlay);
            composerDialog = overlay;
            return;
        }

        const anchor = createAnchor({
            scope: selectionSnap.scope,
            mesId: selectionSnap.mesId,
            swipeId: selectionSnap.swipeId,
            rawText: selectionSnap.rawText,
            rawStart: located.rawStart,
            rawEnd: located.rawEnd,
        });

        const head = el('div', undefined, 'wbw-pr-composer-head');
        head.append(
            el('strong', `标记正文片段 · #${selectionSnap.mesId} 楼（备选 ${selectionSnap.swipeId + 1}）`),
            (() => {
                const x = el('button', '×', 'menu_button');
                x.type = 'button';
                x.addEventListener('click', closeComposer);
                return x;
            })(),
        );

        const preview = el('blockquote', anchor.quote, 'wbw-pr-quote-preview');

        const catSelect = document.createElement('select');
        catSelect.className = 'text_pole';
        catSelect.dataset.prComposerCategory = '';
        for (const meta of Object.values(MARK_CATEGORIES)) {
            catSelect.add(new Option(meta.label, meta.id, meta.id === presetCategory, meta.id === presetCategory));
        }

        const catWrap = el('label', '标记类型');
        catWrap.append(catSelect);

        // Positive dimensions row (shown when favorite is selected)
        const dimWrap = el('div', undefined, 'wbw-pr-dims');
        dimWrap.append(el('small', '正向偏好维度（可多选）：', 'wbw-muted-text'));
        const dimChecks = new Map();
        for (const dim of POSITIVE_DIMENSIONS) {
            const lbl = el('label', undefined, 'wbw-pr-chip-check');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = dim;
            lbl.append(cb, el('span', dim));
            dimChecks.set(dim, cb);
            dimWrap.append(lbl);
        }

        // Scope choice: only here vs personal lexicon (shown for negative marks)
        const lexWrap = el('div', undefined, 'wbw-pr-lex-opt');
        const addLexCheck = document.createElement('input');
        addLexCheck.type = 'checkbox';
        addLexCheck.dataset.prAddToLexicon = '';
        const addLexLabel = el('label', undefined, 'checkbox_label');
        addLexLabel.append(addLexCheck, el('span', '同时收入个人词库（默认不勾 = 仅标记本处；个人审美不会变成通用禁词）'));

        const lexDetail = el('div', undefined, 'wbw-pr-lex-detail');
        lexDetail.hidden = true;
        const modeSelect = document.createElement('select');
        modeSelect.className = 'text_pole';
        for (const m of Object.values(REMINDER_MODES)) {
            modeSelect.add(new Option(m.label, m.id));
        }
        const minHitsInput = document.createElement('input');
        minHitsInput.type = 'number';
        minHitsInput.min = '1';
        minHitsInput.max = '99';
        minHitsInput.value = '1';
        minHitsInput.className = 'text_pole';
        const modeLbl = el('label', '提醒方式');
        modeLbl.append(modeSelect);
        const minLbl = el('label', '触发次数阈值');
        minLbl.append(minHitsInput);
        lexDetail.append(modeLbl, minLbl);

        addLexCheck.addEventListener('change', () => {
            lexDetail.hidden = !addLexCheck.checked;
        });
        lexWrap.append(addLexLabel, lexDetail);

        const syncVisibility = () => {
            const isFav = catSelect.value === 'favorite';
            dimWrap.hidden = !isFav;
            lexWrap.hidden = isFav;
            if (catSelect.value === 'overused') {
                modeSelect.value = 'frequency';
                if (Number(minHitsInput.value) < 2) minHitsInput.value = '3';
            }
        };
        catSelect.addEventListener('change', syncVisibility);
        syncVisibility();

        const reasonInput = document.createElement('input');
        reasonInput.type = 'text';
        reasonInput.className = 'text_pole';
        reasonInput.placeholder = '可选：补充具体原因、例外场景或喜欢的理由';
        reasonInput.dataset.prComposerReason = '';
        const reasonWrap = el('label', '备注 / 原因（可选）');
        reasonWrap.append(reasonInput);

        const actions = el('div', undefined, 'wbw-actions');
        const saveBtn = el('button', '保存标记（继续阅读）', 'menu_button');
        saveBtn.type = 'button';
        saveBtn.dataset.prComposerSave = '';
        saveBtn.addEventListener('click', () => {
            const dims = [...dimChecks.entries()].filter(([, cb]) => cb.checked).map(([d]) => d);
            const isFav = catSelect.value === 'favorite';
            store.addMark({
                category: catSelect.value,
                anchor,
                reason: reasonInput.value,
                dimensions: dims,
                addToLexicon: !isFav && addLexCheck.checked,
                lexiconOptions: {
                    word: anchor.quote.trim(),
                    mode: modeSelect.value,
                    minHits: Number(minHitsInput.value) || 1,
                },
                characterName: selectionSnap.characterName,
            });
            modCtx.track?.(isFav ? 'save_favorite' : 'save_review_mark');
            setNotice(`已保存「${MARK_CATEGORIES[catSelect.value]?.label}」记录。`);
            closeComposer();
        });

        const rewriteBtn = el('button', '直接送去局部改写', 'menu_button');
        rewriteBtn.type = 'button';
        rewriteBtn.addEventListener('click', () => {
            closeComposer();
            sendToLocalRewrite({
                anchor,
                reason: reasonInput.value || MARK_CATEGORIES[catSelect.value]?.label || '',
            });
        });

        const cancelBtn = el('button', '取消', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeComposer);

        actions.append(saveBtn, rewriteBtn, cancelBtn);
        box.append(head, preview, catWrap, dimWrap, lexWrap, reasonWrap, actions);
        overlay.append(box);
        overlay.addEventListener('click', e => {
            if (e.target === overlay) closeComposer();
        });
        document.body.appendChild(overlay);
        composerDialog = overlay;
    }

    function renderFloorDrawer(container, { mesId, message, row, rerender }) {
        const analysis = analyzeFloor(mesId, message);
        const swipeId = Number(message.swipe_id ?? 0);
        const { negatives, favorites } = marksForFloor(mesId, swipeId);
        const sc = scopeOf(ctx());

        const wrap = el('div', undefined, 'wbw-pr-floor-panel');
        const topRow = el('div', undefined, 'wbw-pr-floor-head');
        topRow.append(
            el('strong', `本楼正文审校 · 正文 ${analysis?.bodyScope.bodyCharCount ?? 0} 字（已排除标签/表格 ${analysis?.bodyScope.excludedRanges.length ?? 0} 处）`),
        );
        const topBtns = el('div', undefined, 'wbw-pr-inline-btns');
        if (store.canUndo) {
            const undoBtn = el('button', '撤销上一步', 'menu_button');
            undoBtn.type = 'button';
            undoBtn.addEventListener('click', () => {
                const label = store.undo();
                if (label) setNotice(`已撤销：${label}`);
                rerender();
            });
            topBtns.append(undoBtn);
        }
        const clearHlBtn = el('button', '清除高亮', 'menu_button');
        clearHlBtn.type = 'button';
        clearHlBtn.addEventListener('click', () => clearTemporaryHighlights());
        topBtns.append(clearHlBtn);
        topRow.append(topBtns);
        wrap.append(topRow);

        if (analysis?.groups.length) {
            for (const g of analysis.groups) {
                const card = el('details', undefined, 'wbw-pr-hit-group');
                card.open = analysis.groups.length <= 3;
                const sum = el('summary');
                const badge = el('span', `${g.modeLabel} · ${g.count} 处`, 'wbw-badge');
                badge.dataset.tone = g.lane === 'objective' ? 'danger' : (g.mode === 'strong' ? 'warn' : 'info');
                sum.append(el('strong', `「${g.word}」`), badge, el('small', g.category, 'wbw-muted-text'));
                card.append(sum);

                const list = el('div', undefined, 'wbw-pr-occ-list');
                for (let i = 0; i < g.occurrences.length; i++) {
                    const occ = g.occurrences[i];
                    const item = el('div', undefined, 'wbw-pr-occ-item');
                    const snippet = el('div', undefined, 'wbw-pr-snippet');
                    snippet.append(
                        el('span', `第 ${i + 1} 处：…${occ.before}`, 'wbw-muted-text'),
                        el('mark', occ.quote, 'wbw-pr-inline-mark'),
                        el('span', `${occ.after}…`, 'wbw-muted-text'),
                    );
                    const meta = el('small', occ.reason, 'wbw-muted-text');
                    const btns = el('div', undefined, 'wbw-pr-inline-btns');

                    const jumpBtn = el('button', `跳转第 ${i + 1} 处`, 'menu_button');
                    jumpBtn.type = 'button';
                    jumpBtn.addEventListener('click', () => {
                        highlightAndScrollToQuote(row, {
                            quote: occ.quote,
                            occurrenceOneBased: occ.occurrenceOneBased,
                            prefix: occ.before,
                        });
                    });

                    const ignoreBtn = el('button', '忽略本处', 'menu_button');
                    ignoreBtn.type = 'button';
                    ignoreBtn.addEventListener('click', () => {
                        store.ignoreOccurrence({
                            scope: sc,
                            mesId,
                            swipeId,
                            rawStart: occ.rawStart,
                            rawEnd: occ.rawEnd,
                            quote: occ.quote,
                            sentence: occ.sentence,
                            ruleKey: occ.ruleKey,
                        });
                        modCtx.track?.('ignore_occurrence');
                        rerender();
                    });

                    const rwBtn = el('button', '局部改写', 'menu_button');
                    rwBtn.type = 'button';
                    rwBtn.addEventListener('click', () => {
                        const anchor = createAnchor({
                            scope: sc,
                            mesId,
                            swipeId,
                            rawText: message.mes,
                            rawStart: occ.rawStart,
                            rawEnd: occ.rawEnd,
                        });
                        sendToLocalRewrite({ anchor, reason: occ.reason });
                    });

                    btns.append(jumpBtn, ignoreBtn, rwBtn);
                    item.append(snippet, meta, btns);
                    list.append(item);
                }
                card.append(list);
                wrap.append(card);
            }
        } else {
            wrap.append(el('small', '本楼正文未命中词库或重复模板提醒。', 'wbw-muted-text'));
        }

        if (negatives.length || favorites.length) {
            const savedSec = el('div', undefined, 'wbw-pr-saved-floor');
            savedSec.append(el('strong', `本楼手动标记（审校 ${negatives.length} · 佳句 ${favorites.length}）`));
            for (const m of [...favorites, ...negatives]) {
                const rowItem = el('div', undefined, 'wbw-pr-occ-item');
                const tag = el('span', m.categoryLabel + (m.dimensions?.length ? ` · ${m.dimensions.join('/')}` : ''), 'wbw-badge');
                tag.dataset.tone = m.side === 'positive' ? 'ok' : (m.lane === 'objective' ? 'danger' : 'warn');
                rowItem.append(
                    tag,
                    el('span', ` 「${m.anchor.quote.slice(0, 48)}${m.anchor.quote.length > 48 ? '…' : ''}」`),
                    m.reason ? el('small', `（${m.reason}）`, 'wbw-muted-text') : '',
                );
                const btns = el('div', undefined, 'wbw-pr-inline-btns');
                const jump = el('button', '高亮定位', 'menu_button');
                jump.type = 'button';
                jump.addEventListener('click', () => { void jumpToMark(m.id); });
                const del = el('button', '删除', 'menu_button');
                del.type = 'button';
                del.addEventListener('click', () => {
                    store.deleteMark(m.id);
                    rerender();
                });
                btns.append(jump, del);
                rowItem.append(btns);
                savedSec.append(rowItem);
            }
            wrap.append(savedSec);
        }

        // User-initiated optional deep review (strictly opt-in, suggestions only)
        const deepWrap = el('details', undefined, 'wbw-pr-deep-box');
        deepWrap.append(el('summary', '主动深入审校（语病 / 语义 / 人物合理性 · 仅给建议，默认不请求模型）'));
        const deepOut = el('pre', '', 'wbw-content');
        const cacheKey = `${sc}:${mesId}:${swipeId}:${hashText(message.mes)}`;
        deepOut.textContent = deepReviewCache.get(cacheKey) || '尚未发起请求。点击下方按钮将使用当前酒馆连接发送本楼纯正文（不含标签与表格），仅返回审校建议，不修改任何文本。';
        const deepBtn = el('button', '发送本楼正文获取审校建议', 'menu_button');
        deepBtn.type = 'button';
        deepBtn.addEventListener('click', async () => {
            deepBtn.disabled = true;
            try {
                await runOptionalDeepReview(mesId, message, deepOut);
            } finally {
                deepBtn.disabled = false;
            }
        });
        deepWrap.append(deepOut, deepBtn);
        wrap.append(deepWrap);

        container.append(wrap);
    }

    // Build Workbench Panel
    const panel = hasDom ? el('div', undefined, 'wbw-module-panel') : null;
    if (panel) {
        panel.dataset.modulePanel = modCtx.id;
        modCtx.mountPanel(panel);
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
    }

    let exportIncludeQuotes = false;

    function renderPanel() {
        if (!panel || !modCtx.isCurrent()) return;
        panel.replaceChildren();

        const headerCard = el('div', undefined, 'wbw-card');
        const headRow = el('div', undefined, 'wbw-module-row-head');
        headRow.append(el('strong', '正文审校、个人词库与佳句收藏'));
        if (store.canUndo) {
            const undoBtn = el('button', '↶ 撤销上一步', 'menu_button');
            undoBtn.type = 'button';
            undoBtn.dataset.prUndo = '';
            undoBtn.addEventListener('click', () => {
                const label = store.undo();
                if (label) setNotice(`已撤销：${label}`);
            });
            headRow.append(undoBtn);
        }
        headerCard.append(
            headRow,
            el('small', '拖选或长按聊天正文即可标记「不喜欢 / 使用太频繁 / 疑似错字或病句 / 人物表现不对 / 前后矛盾 / 佳句」。日常扫描完全本地运行，只计正文、不自动改字。', 'wbw-muted-text'),
        );

        const nav = el('div', undefined, 'wbw-tabs');
        for (const [id, label] of [
            ['overview', `标记与佳句 (${store.state.negativeMarks.length + store.state.favorites.length})`],
            ['lexicon', `个人词库 (${store.state.rules.length})`],
            ['export', '偏好总结与导出'],
        ]) {
            const b = el('button', label, 'wbw-tab');
            b.type = 'button';
            b.dataset.active = String(activeSubTab === id);
            b.dataset.prTab = id;
            b.addEventListener('click', () => {
                activeSubTab = id;
                renderPanel();
            });
            nav.append(b);
        }
        headerCard.append(nav);

        const statusNode = el('div', statusMessage, 'wbw-status');
        statusNode.dataset.prStatus = '';
        headerCard.append(statusNode);
        panel.append(headerCard);

        if (activeSubTab === 'overview') {
            renderOverviewSection(panel);
        } else if (activeSubTab === 'lexicon') {
            renderLexiconSection(panel);
        } else {
            renderExportSection(panel);
        }
    }

    function renderOverviewSection(host) {
        // Favorites (positive samples)
        const favCard = el('div', undefined, 'wbw-card');
        favCard.append(el('strong', `★ 佳句收藏（正向样本 · ${store.state.favorites.length} 条）`));
        if (!store.state.favorites.length) {
            favCard.append(el('small', '暂无佳句收藏。在聊天正文中选中喜欢的句子，点击选区工具栏「★ 佳句」即可收藏。', 'wbw-muted-text'));
        } else {
            for (const fav of store.state.favorites.slice(0, 50)) {
                favCard.append(renderMarkRecordNode(fav));
            }
        }
        host.append(favCard);

        // Negative marks (separated from favorites)
        const negCard = el('div', undefined, 'wbw-card');
        negCard.append(el('strong', `审校标记（负向与核查样本 · ${store.state.negativeMarks.length} 条）`));
        if (!store.state.negativeMarks.length) {
            negCard.append(el('small', '暂无审校标记。阅读长文时随手标记，读完后可在此集中跳转或送去局部改写。', 'wbw-muted-text'));
        } else {
            for (const mk of store.state.negativeMarks.slice(0, 50)) {
                negCard.append(renderMarkRecordNode(mk));
            }
        }
        host.append(negCard);
    }

    function renderMarkRecordNode(mark) {
        const rec = el('div', undefined, 'wbw-record');
        rec.dataset.markId = mark.id;
        const head = el('div', undefined, 'wbw-module-row-head');
        const badge = el('span', mark.categoryLabel, 'wbw-badge');
        badge.dataset.tone = mark.side === 'positive' ? 'ok' : (mark.lane === 'objective' ? 'danger' : 'warn');
        const locInfo = el('small', `#${mark.anchor?.mesId ?? '?'} 楼 · 备选 ${(mark.anchor?.swipeId ?? 0) + 1}${mark.onlyHere ? ' · 仅本处' : ' · 已入词库'}${mark.paused ? ' · 已暂停' : ''}`, 'wbw-muted-text');
        head.append(badge, locInfo);
        rec.append(head);

        const quoteEl = el('blockquote', mark.anchor?.quote || '', 'wbw-pr-quote-preview');
        rec.append(quoteEl);
        if (mark.dimensions?.length) {
            rec.append(el('small', `偏好维度：${mark.dimensions.join('、')}`, 'wbw-muted-text'));
        }
        if (mark.reason) {
            rec.append(el('small', `说明：${mark.reason}`, 'wbw-muted-text'));
        }

        const actions = el('div', undefined, 'wbw-actions');
        const jumpBtn = el('button', '回到原段', 'menu_button');
        jumpBtn.type = 'button';
        jumpBtn.dataset.prJumpMark = mark.id;
        jumpBtn.addEventListener('click', () => { void jumpToMark(mark.id); });

        const editBtn = el('button', '编辑备注', 'menu_button');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
            const editor = rec.querySelector('.wbw-pr-inline-edit');
            if (editor) { editor.remove(); return; }
            const box = el('div', undefined, 'wbw-pr-inline-edit');
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.className = 'text_pole';
            inp.value = mark.reason || '';
            inp.placeholder = '修改原因或备注';
            const ok = el('button', '保存', 'menu_button');
            ok.type = 'button';
            ok.addEventListener('click', () => {
                store.updateMark(mark.id, { reason: inp.value });
                setNotice('已更新标记说明。');
            });
            box.append(inp, ok);
            rec.append(box);
        });

        const pauseBtn = el('button', mark.paused ? '恢复' : '暂停', 'menu_button');
        pauseBtn.type = 'button';
        pauseBtn.addEventListener('click', () => {
            store.updateMark(mark.id, { paused: !mark.paused });
        });

        const delBtn = el('button', '删除', 'menu_button');
        delBtn.type = 'button';
        delBtn.dataset.prDeleteMark = mark.id;
        delBtn.addEventListener('click', () => {
            store.deleteMark(mark.id);
            setNotice('已删除单条标记（原文完全不变）。');
        });

        actions.append(jumpBtn, editBtn, pauseBtn, delBtn);
        if (mark.side !== 'positive') {
            const rwBtn = el('button', '送去局部改写', 'menu_button');
            rwBtn.type = 'button';
            rwBtn.addEventListener('click', () => sendToLocalRewrite({ anchor: mark.anchor, reason: mark.reason || mark.categoryLabel }));
            actions.append(rwBtn);
        }
        rec.append(actions);
        return rec;
    }

    function renderLexiconSection(host) {
        const cfgCard = el('div', undefined, 'wbw-card');
        cfgCard.append(el('strong', '扫描范围与可选示例'));

        const makeToggle = (label, checked, key) => {
            const lbl = el('label', undefined, 'checkbox_label');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = Boolean(checked);
            cb.dataset.prSetting = key;
            cb.addEventListener('change', () => {
                store.updateSettings({ [key]: cb.checked });
                modCtx.track?.(`toggle_${key}`);
            });
            lbl.append(cb, el('span', label));
            return lbl;
        };

        cfgCard.append(
            makeToggle('在消息楼层显示轻量审校入口（可展开分类、跳转与临时高亮）', store.state.settings.showFloorEntry, 'showFloorEntry'),
            makeToggle('启用可选示例词库（胯骨、脊骨、高压电流、烟火气、微微≥3次、嘴角勾起一抹）', store.state.settings.useExampleLexicon, 'useExampleLexicon'),
            makeToggle('启用本地重复短语、段首模板与高频修饰语自动发现（零模型请求）', store.state.settings.enableHeuristics, 'enableHeuristics'),
        );

        const tagInput = document.createElement('input');
        tagInput.type = 'text';
        tagInput.className = 'text_pole';
        tagInput.dataset.prExcludeTags = '';
        tagInput.value = store.state.settings.bodyRules.excludeTags.join(', ');
        tagInput.addEventListener('change', () => {
            store.updateSettings({
                bodyRules: {
                    ...store.state.settings.bodyRules,
                    excludeTags: tagInput.value,
                },
            });
            setNotice('已更新非正文排除标签。');
        });
        const tagLabel = el('label', '排除的非正文标签（逗号分隔，另默认排除 Markdown 表格）');
        tagLabel.append(tagInput);
        cfgCard.append(tagLabel);
        host.append(cfgCard);

        // Add rule form
        const addCard = el('div', undefined, 'wbw-card');
        addCard.append(el('strong', '新增 / 更新个人词条'));
        const wordInp = document.createElement('input');
        wordInp.type = 'text';
        wordInp.className = 'text_pole';
        wordInp.placeholder = '词语、短语或带 * 句式（如：脊骨 / 高压电流 / 嘴角勾起*弧度）';
        wordInp.dataset.prNewWord = '';

        const modeSel = document.createElement('select');
        modeSel.className = 'text_pole';
        modeSel.dataset.prNewMode = '';
        for (const m of Object.values(REMINDER_MODES)) modeSel.add(new Option(m.label, m.id));

        const laneSel = document.createElement('select');
        laneSel.className = 'text_pole';
        laneSel.add(new Option('个人审美 / 高频偏好（非通用禁词）', 'aesthetic'));
        laneSel.add(new Option('客观错别字 / 固定语病', 'objective'));

        const minInp = document.createElement('input');
        minInp.type = 'number';
        minInp.min = '1';
        minInp.max = '99';
        minInp.value = '1';
        minInp.className = 'text_pole';
        minInp.dataset.prNewMinHits = '';

        const exInp = document.createElement('input');
        exInp.type = 'text';
        exInp.className = 'text_pole';
        exInp.placeholder = '例外词或现实场景提示词（逗号分隔，如：电工, 电路, 配电）';

        const noteInp = document.createElement('input');
        noteInp.type = 'text';
        noteInp.className = 'text_pole';
        noteInp.placeholder = '个人说明（可选）';

        const addBtn = el('button', '保存到个人词库', 'menu_button');
        addBtn.type = 'button';
        addBtn.dataset.prAddRuleBtn = '';
        addBtn.addEventListener('click', () => {
            try {
                const saved = store.upsertRule({
                    word: wordInp.value,
                    mode: modeSel.value,
                    lane: laneSel.value,
                    minHits: Number(minInp.value) || 1,
                    sceneKeywords: modeSel.value === 'context' ? exInp.value : [],
                    exceptions: modeSel.value !== 'context' ? exInp.value : [],
                    note: noteInp.value,
                });
                wordInp.value = '';
                noteInp.value = '';
                setNotice(`已保存词条「${saved.word}」。`);
            } catch (err) {
                setNotice(err.message);
            }
        });

        addCard.append(wordInp, modeSel, laneSel, minInp, exInp, noteInp, addBtn);
        host.append(addCard);

        // Rule list + JSON import/export
        const listCard = el('div', undefined, 'wbw-card');
        const ioRow = el('div', undefined, 'wbw-module-row-head');
        ioRow.append(el('strong', `个人词库列表（${store.state.rules.length} 条）`));
        const ioBtns = el('div', undefined, 'wbw-actions');

        const exportLexBtn = el('button', '导出词库 JSON', 'menu_button');
        exportLexBtn.type = 'button';
        exportLexBtn.addEventListener('click', () => {
            const box = listCard.querySelector('[data-pr-lex-io]');
            if (box) {
                box.hidden = false;
                box.value = store.exportLexiconJson();
                setNotice('已在下方生成个人词库 JSON（不含任何聊天原文）。');
            }
        });

        const importLexBtn = el('button', '导入词库 JSON', 'menu_button');
        importLexBtn.type = 'button';
        importLexBtn.addEventListener('click', () => {
            const box = listCard.querySelector('[data-pr-lex-io]');
            if (!box) return;
            if (box.hidden || !box.value.trim()) {
                box.hidden = false;
                box.placeholder = '在此粘贴词库 JSON，再次点击「导入词库 JSON」完成合并导入';
                setNotice('请在文本框粘贴词库 JSON 后再点一次导入。');
                return;
            }
            try {
                const count = store.importLexiconJson(box.value, { merge: true });
                box.hidden = true;
                box.value = '';
                setNotice(`成功导入/合并 ${count} 条个人词条。`);
            } catch (err) {
                setNotice(`导入失败：${err.message}`);
            }
        });

        ioBtns.append(exportLexBtn, importLexBtn);
        ioRow.append(ioBtns);
        listCard.append(ioRow);

        const ioBox = document.createElement('textarea');
        ioBox.className = 'text_pole';
        ioBox.rows = 5;
        ioBox.hidden = true;
        ioBox.dataset.prLexIo = '';
        listCard.append(ioBox);

        if (!store.state.rules.length) {
            listCard.append(el('small', '个人词库为空（没有任何默认禁词）。可从上方添加或在阅读选区时勾选「收入个人词库」。', 'wbw-muted-text'));
        } else {
            for (const rule of store.state.rules) {
                const rNode = el('div', undefined, 'wbw-record');
                const rHead = el('div', undefined, 'wbw-module-row-head');
                const rBadge = el('span', `${REMINDER_MODES[rule.mode]?.label ?? rule.mode} · ≥${rule.minHits}次`, 'wbw-badge');
                rBadge.dataset.tone = rule.enabled ? (rule.lane === 'objective' ? 'danger' : 'info') : 'muted';
                rHead.append(el('strong', rule.word), rBadge);
                rNode.append(rHead);
                if (rule.note) rNode.append(el('small', rule.note, 'wbw-muted-text'));
                const rBtns = el('div', undefined, 'wbw-actions');
                const toggleBtn = el('button', rule.enabled ? '暂停' : '启用', 'menu_button');
                toggleBtn.type = 'button';
                toggleBtn.addEventListener('click', () => store.toggleRule(rule.id, !rule.enabled));
                const delBtn = el('button', '删除', 'menu_button');
                delBtn.type = 'button';
                delBtn.addEventListener('click', () => store.deleteRule(rule.id));
                rBtns.append(toggleBtn, delBtn);
                rNode.append(rBtns);
                listCard.append(rNode);
            }
        }
        host.append(listCard);
    }

    function renderExportSection(host) {
        const expCard = el('div', undefined, 'wbw-card');
        expCard.append(
            el('strong', '个人偏好总结与可预览导出'),
            el('small', '默认仅导出统计、词库规则与可执行写作建议，绝不自动外发或永久塞进酒馆提示词。客观错字与个人审美严格分栏。', 'wbw-muted-text'),
        );

        const quoteLbl = el('label', undefined, 'checkbox_label');
        const quoteCb = document.createElement('input');
        quoteCb.type = 'checkbox';
        quoteCb.checked = exportIncludeQuotes;
        quoteCb.dataset.prExportQuotes = '';
        quoteCb.addEventListener('change', () => {
            exportIncludeQuotes = quoteCb.checked;
            renderPanel();
        });
        quoteLbl.append(quoteCb, el('span', '导出中包含已标记/收藏的原文片段（不勾选则完全不带故事原文）'));
        expCard.append(quoteLbl);

        const report = store.buildExportReport({ includeQuotes: exportIncludeQuotes });
        const preview = el('pre', report.markdown, 'wbw-content');
        preview.dataset.prExportPreview = '';
        expCard.append(preview);

        const btns = el('div', undefined, 'wbw-actions');
        const copyMd = el('button', '复制 Markdown 摘要', 'menu_button');
        copyMd.type = 'button';
        copyMd.addEventListener('click', async () => {
            try {
                await navigator.clipboard?.writeText?.(report.markdown);
                setNotice('已复制审校与偏好摘要。');
            } catch {
                setNotice('剪贴板不可用，请直接从上方预览框复制。');
            }
        });
        const copyJson = el('button', '切换查看 JSON', 'menu_button');
        copyJson.type = 'button';
        copyJson.addEventListener('click', () => {
            preview.textContent = preview.textContent === report.markdown ? report.json : report.markdown;
        });
        btns.append(copyMd, copyJson);
        expCard.append(btns);
        host.append(expCard);
    }

    // Wire selection menu & floor bar
    selectionMenu?.registerProvider?.(
        modCtx.id,
        () => [
            {
                id: 'review_mark',
                label: '审校标记',
                tone: 'warn',
                title: '标记不喜欢、太频繁、错字病句、人物表现或前后矛盾',
                onSelect: snap => openMarkComposer(snap, 'dislike'),
            },
            {
                id: 'favorite_quote',
                label: '★ 佳句',
                tone: 'ok',
                title: '收藏为佳句并记录对白/动作/心理/节奏等偏好',
                onSelect: snap => openMarkComposer(snap, 'favorite'),
            },
        ],
        modCtx.signal,
    );

    floorBar?.registerProvider?.(
        modCtx.id,
        ({ mesId, message }) => {
            if (!store.state.settings.showFloorEntry || message.is_system) return null;
            const analysis = analyzeFloor(mesId, message);
            const { negatives, favorites } = marksForFloor(mesId, message.swipe_id ?? 0);
            const groupCount = analysis?.totalHitGroups ?? 0;
            const occCount = analysis?.totalOccurrences ?? 0;
            if (!groupCount && !negatives.length && !favorites.length && message.is_user) return null;
            if (!groupCount && !negatives.length && !favorites.length) {
                return {
                    label: '审校 ✓',
                    tone: 'muted',
                    title: '点击展开本楼正文审校详情或主动深入审校',
                    renderDrawer: renderFloorDrawer,
                };
            }
            const parts = [];
            if (groupCount) parts.push(`审校 ${groupCount}组(${occCount}处)`);
            if (negatives.length) parts.push(`标记 ${negatives.length}`);
            if (favorites.length) parts.push(`★佳句 ${favorites.length}`);
            return {
                label: parts.join(' · '),
                tone: groupCount || negatives.length ? 'warn' : 'ok',
                title: '点击查看命中分类、逐处跳转与临时高亮',
                renderDrawer: renderFloorDrawer,
            };
        },
        modCtx.signal,
    );

    floorBar?.on?.('floor:changed', ({ mesId } = {}) => {
        if (Number.isInteger(mesId)) {
            const sc = scopeOf(ctx());
            floorCache.delete(`${sc}:${mesId}`);
        } else {
            floorCache.clear();
        }
        renderPanel();
    }, modCtx.signal);

    // Subscribe to SillyTavern events for incremental floor refresh
    const events = ctx()?.eventTypes ?? ctx()?.event_types ?? {};
    if (events.CHAT_CHANGED) {
        modCtx.onEvent(events.CHAT_CHANGED, () => {
            floorCache.clear();
            clearTemporaryHighlights();
            renderPanel();
            floorBar?.scheduleRender?.(0);
        });
    }
    for (const key of ['MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (events[key]) {
            modCtx.onEvent(events[key], () => {
                floorCache.clear();
                floorBar?.scheduleRender?.(20);
            }, { last: true });
        }
    }

    renderPanel();

    function unmount() {
        closeComposer();
        clearTemporaryHighlights();
        floorCache.clear();
        deepReviewCache.clear();
        panel?.remove();
    }

    modCtx.signal.addEventListener('abort', unmount, { once: true });

    return {
        element: panel,
        store,
        analyzeFloor,
        jumpToMark,
        openMarkComposer,
        onPopupOpen: () => renderPanel(),
        unmount,
    };
}

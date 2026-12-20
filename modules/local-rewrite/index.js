import { createAnchor, locateSelectionInRaw } from '../../core/text-anchor.js';
import {
    buildRewritePromptPayload,
    computeDiffPreview,
    CONTEXT_SCOPES,
    createLocalRewriteController,
    QUICK_EDIT_LABELS,
    REQ_PROMPT_KEY,
    REWRITE_MODES,
    shouldConfirmQuickDelete,
} from './core.js';

function modeLabel(mode) {
    return QUICK_EDIT_LABELS[mode] ?? REWRITE_MODES[mode]?.label ?? mode;
}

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

    let statusText = '';
    let stagedItems = []; // [{ anchor, reason }]
    let currentMode = 'rewrite';
    let currentContextScope = 'neighbor';
    let customInstruction = '';
    let pendingAttachmentConfirm = false;
    let inFlightAbort = null;
    let regenMenuEntry = null;
    let regenModal = null;
    let quickModal = null;
    let quickModalKeyHandler = null;
    let undoToast = null;
    let undoToastTimer = null;

    const controller = createLocalRewriteController({
        storage,
        onChange: () => {
            renderPanel();
            floorBar?.scheduleRender?.(15);
        },
    });

    function setNotice(msg) {
        statusText = msg;
        const node = panel?.querySelector('[data-lr-status]');
        if (node) node.textContent = msg;
    }

    function notifyFloorRefreshed(mesId) {
        const c = ctx();
        floorBar?.emit?.('floor:changed', { mesId });
        if (c?.eventSource?.emit && c?.eventTypes?.MESSAGE_UPDATED) {
            void c.eventSource.emit(c.eventTypes.MESSAGE_UPDATED, mesId);
        }
    }

    function updateBlockPreservingScroll(mesId, message, opts = { rerenderMessage: true }) {
        const chatEl = hasDom ? document.querySelector('#chat') : null;
        const prevTop = chatEl ? chatEl.scrollTop : null;
        ctx()?.updateMessageBlock?.(mesId, message, opts);
        if (chatEl && prevTop !== null) {
            const restore = () => {
                const maxTop = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
                chatEl.scrollTop = Math.min(prevTop, maxTop);
            };
            restore();
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(restore);
            }
        }
    }

    function closeQuickModal() {
        if (quickModalKeyHandler && hasDom) {
            document.removeEventListener('keydown', quickModalKeyHandler, true);
            quickModalKeyHandler = null;
        }
        quickModal?.remove();
        quickModal = null;
    }

    function clearUndoToast() {
        if (undoToastTimer !== null) {
            globalThis.clearTimeout(undoToastTimer);
            undoToastTimer = null;
        }
        undoToast?.remove();
        undoToast = null;
    }

    function showQuickToast(message, { undoHistoryId = null, tone = 'info', durationMs = 8000 } = {}) {
        if (!hasDom) return;
        clearUndoToast();
        const toast = el('div', undefined, 'wbw-lr-qe-toast');
        toast.dataset.tone = tone;
        toast.setAttribute('role', 'status');
        toast.append(el('span', message));
        if (undoHistoryId) {
            const undoBtn = el('button', '↶ 撤销', 'menu_button');
            undoBtn.type = 'button';
            undoBtn.dataset.lrToastUndo = undoHistoryId;
            undoBtn.addEventListener('click', async () => {
                clearUndoToast();
                const res = await controller.undoHistory(undoHistoryId, {
                    currentScope: scopeOf(ctx()),
                    chat: ctx()?.chat ?? [],
                    saveChat: ctx()?.saveChat ? () => ctx().saveChat() : null,
                    updateMessageBlock: updateBlockPreservingScroll,
                    onAfterSuccess: ({ mesId }) => notifyFloorRefreshed(mesId),
                });
                if (res.ok) {
                    setNotice(`已撤销 #${res.historyRecord.mesId} 楼的选区修改并恢复原文。`);
                    showQuickToast(`已撤销 #${res.historyRecord.mesId} 楼修改，原文已恢复。`, { durationMs: 3600 });
                } else {
                    setNotice(res.error);
                    showQuickToast(res.error, { tone: 'warn', durationMs: 5000 });
                }
            });
            toast.append(undoBtn);
        }
        const closeBtn = el('button', '×', 'menu_button');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', '关闭提示');
        closeBtn.addEventListener('click', clearUndoToast);
        toast.append(closeBtn);

        const formRect = document.querySelector('#form_sheld')?.getBoundingClientRect?.();
        const vh = window.visualViewport?.height || window.innerHeight || 640;
        if (formRect && formRect.height > 0 && formRect.top > 80 && formRect.top < vh) {
            toast.style.bottom = `${Math.max(12, Math.round(vh - formRect.top + 10))}px`;
        }
        document.body.appendChild(toast);
        undoToast = toast;
        if (durationMs > 0) {
            undoToastTimer = globalThis.setTimeout(clearUndoToast, durationMs);
        }
    }

    function resolveQuickAnchor(snap) {
        const c = ctx();
        const msg = c?.chat?.[snap.mesId];
        if (typeof msg?.extra?.display_text === 'string' && msg.extra.display_text.length > 0) {
            const err = '该楼层存在插件缓存的 display_text 显示副本，原地修改原文可能不会同步显示，请使用原生编辑检查。';
            setNotice(err);
            showQuickToast(err, { tone: 'warn', durationMs: 5500 });
            return null;
        }
        const located = locateSelectionInRaw({
            rawText: snap.rawText,
            selectedText: snap.selectedText,
            domPrefix: snap.domPrefix,
            domSuffix: snap.domSuffix,
            domOccurrenceOneBased: snap.domOccurrenceOneBased,
        });
        if (!located.ok) {
            const err = located.reason === 'ambiguous'
                ? '所选词句在本楼存在多处相同上下文，请多选前后几个字再操作，避免误删。'
                : '无法唯一定位到原始消息（可能跨了 HTML/正则渲染或表格），请缩小选区或使用原生编辑。';
            setNotice(err);
            showQuickToast(err, { tone: 'warn', durationMs: 5000 });
            return null;
        }
        const anchor = createAnchor({
            scope: snap.scope,
            mesId: snap.mesId,
            swipeId: snap.swipeId,
            rawText: snap.rawText,
            rawStart: located.rawStart,
            rawEnd: located.rawEnd,
            contextRadius: 36,
        });
        return {
            anchor,
            rawText: snap.rawText,
            mesId: snap.mesId,
            swipeId: snap.swipeId,
            scope: snap.scope,
        };
    }

    function buildQuickContextPreview(anchor, { isDelete = false } = {}) {
        const box = el('div', undefined, 'wbw-lr-qe-context');
        const left = anchor.prefix.slice(-24);
        const right = anchor.suffix.slice(0, 24);
        if (left) box.append(el('span', `…${left}`, 'wbw-lr-qe-ctx-dim'));
        box.append(el(isDelete ? 'del' : 'mark', anchor.quote, 'wbw-lr-qe-target'));
        if (right) box.append(el('span', `${right}…`, 'wbw-lr-qe-ctx-dim'));
        return box;
    }

    async function executeQuickEdit(resolved, action, inputText = '') {
        const c = ctx();
        const res = await controller.commitQuickEdit({
            currentScope: scopeOf(c),
            chat: c?.chat ?? [],
            mesId: resolved.mesId,
            swipeId: resolved.swipeId,
            anchor: resolved.anchor,
            action,
            inputText,
            saveChat: c?.saveChat ? () => c.saveChat() : null,
            updateMessageBlock: updateBlockPreservingScroll,
            onAfterSuccess: ({ mesId }) => notifyFloorRefreshed(mesId),
        });
        if (!res.ok) {
            setNotice(res.error);
            showQuickToast(res.error, { tone: 'warn', durationMs: 5500 });
            return res;
        }
        try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
        modCtx.track?.(`quick_${action}`);
        const summary = action === 'delete'
            ? `已删除 #${resolved.mesId} 楼 ${resolved.anchor.quote.length} 字`
            : action === 'replace'
                ? `已替换 #${resolved.mesId} 楼选区`
                : action === 'insert_before'
                    ? `已在 #${resolved.mesId} 楼选区前插入 ${inputText.length} 字`
                    : `已在 #${resolved.mesId} 楼选区后插入 ${inputText.length} 字`;
        setNotice(`${summary}，原文已备份，可随时撤销。`);
        showQuickToast(summary, { undoHistoryId: res.historyRecord.id, durationMs: 8000 });
        return res;
    }

    function openQuickDeleteConfirm(resolved, check) {
        if (!hasDom) return;
        closeQuickModal();
        const overlay = el('div', undefined, 'wbw-lr-modal-backdrop');
        const box = el('div', undefined, 'wbw-lr-modal');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '确认删除选中内容');

        const head = el('div', undefined, 'wbw-module-row-head');
        const xBtn = el('button', '×', 'menu_button');
        xBtn.type = 'button';
        xBtn.addEventListener('click', closeQuickModal);
        head.append(el('strong', `确认删除（#${resolved.mesId} 楼 · 共 ${check.charCount} 字）`), xBtn);
        box.append(head);

        if (check.reasons.length) {
            box.append(el('div', check.reasons.join('；'), 'wbw-lr-qe-warn'));
        }
        box.append(
            el('small', '将精准删除下方红色划线部分，保留其余原文与备选：', 'wbw-muted-text'),
            buildQuickContextPreview(resolved.anchor, { isDelete: true }),
        );

        const actions = el('div', undefined, 'wbw-actions');
        const confirmBtn = el('button', `确认删除（${check.charCount} 字）`, 'menu_button wbw-lr-qe-danger');
        confirmBtn.type = 'button';
        confirmBtn.dataset.lrQdConfirm = '';
        confirmBtn.addEventListener('click', async () => {
            confirmBtn.disabled = true;
            closeQuickModal();
            await executeQuickEdit(resolved, 'delete', '');
        });
        const toEditBtn = el('button', '改为原地编辑…', 'menu_button');
        toEditBtn.type = 'button';
        toEditBtn.addEventListener('click', () => {
            openQuickEditModal(resolved);
        });
        const cancelBtn = el('button', '取消', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.dataset.lrQdCancel = '';
        cancelBtn.addEventListener('click', closeQuickModal);
        actions.append(confirmBtn, toEditBtn, cancelBtn);
        box.append(actions);

        overlay.append(box);
        overlay.addEventListener('click', e => { if (e.target === overlay) closeQuickModal(); });
        quickModalKeyHandler = e => { if (e.key === 'Escape') closeQuickModal(); };
        document.addEventListener('keydown', quickModalKeyHandler, true);
        document.body.appendChild(overlay);
        quickModal = overlay;
    }

    function openQuickEditModal(resolved) {
        if (!hasDom) return;
        closeQuickModal();
        const overlay = el('div', undefined, 'wbw-lr-modal-backdrop');
        const box = el('div', undefined, 'wbw-lr-modal');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '原地修改或插入');

        const head = el('div', undefined, 'wbw-module-row-head');
        const xBtn = el('button', '×', 'menu_button');
        xBtn.type = 'button';
        xBtn.addEventListener('click', closeQuickModal);
        head.append(el('strong', `原地修改 / 插入（#${resolved.mesId} 楼 · 选中 ${resolved.anchor.quote.length} 字）`), xBtn);
        box.append(head, buildQuickContextPreview(resolved.anchor, { isDelete: false }));

        let currentAction = 'replace';
        const drafts = { replace: resolved.anchor.quote, insert: '' };
        const tabs = el('div', undefined, 'wbw-lr-qe-tabs');
        const modeDefs = [
            { id: 'replace', label: '替换选区' },
            { id: 'insert_before', label: '前面插入' },
            { id: 'insert_after', label: '后面插入' },
        ];
        const ta = document.createElement('textarea');
        ta.className = 'text_pole';
        ta.rows = Math.min(7, Math.max(3, Math.ceil(resolved.anchor.quote.length / 36)));
        ta.dataset.lrQeInput = '';
        const errNode = el('small', '', 'wbw-lr-error-banner');
        errNode.hidden = true;

        function syncModeUI() {
            for (const btn of tabs.querySelectorAll('button')) {
                btn.dataset.active = String(btn.dataset.qeMode === currentAction);
            }
            if (currentAction === 'replace') {
                ta.value = drafts.replace;
                ta.placeholder = '输入替换后的内容（如需彻底删除请返回点「删」）…';
            } else {
                ta.value = drafts.insert;
                ta.placeholder = currentAction === 'insert_before'
                    ? '输入要插入到所选文字前面的内容…'
                    : '输入要插入到所选文字后面的内容…';
            }
            errNode.hidden = true;
        }

        ta.addEventListener('input', () => {
            if (currentAction === 'replace') drafts.replace = ta.value;
            else drafts.insert = ta.value;
        });

        for (const m of modeDefs) {
            const b = el('button', m.label, 'menu_button');
            b.type = 'button';
            b.dataset.qeMode = m.id;
            b.addEventListener('click', () => {
                if (currentAction === 'replace') drafts.replace = ta.value;
                else drafts.insert = ta.value;
                currentAction = m.id;
                syncModeUI();
                ta.focus();
            });
            tabs.append(b);
        }
        syncModeUI();

        const actions = el('div', undefined, 'wbw-actions');
        const saveBtn = el('button', '保存并留在原地', 'menu_button');
        saveBtn.type = 'button';
        saveBtn.dataset.lrQeSave = '';
        saveBtn.addEventListener('click', async () => {
            const value = ta.value;
            if (currentAction === 'replace' && value === resolved.anchor.quote) {
                errNode.textContent = '内容与原选区一致，未做修改。';
                errNode.hidden = false;
                return;
            }
            if (!value.length) {
                errNode.textContent = currentAction === 'replace'
                    ? '替换内容为空；如需删掉选中内容，请点选区「删」。'
                    : '请输入要插入的内容。';
                errNode.hidden = false;
                return;
            }
            saveBtn.disabled = true;
            closeQuickModal();
            await executeQuickEdit(resolved, currentAction, value);
        });
        const cancelBtn = el('button', '取消', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeQuickModal);
        actions.append(saveBtn, cancelBtn);

        box.append(tabs, ta, errNode, actions);
        overlay.append(box);
        overlay.addEventListener('click', e => { if (e.target === overlay) closeQuickModal(); });
        quickModalKeyHandler = e => { if (e.key === 'Escape') closeQuickModal(); };
        document.addEventListener('keydown', quickModalKeyHandler, true);
        document.body.appendChild(overlay);
        quickModal = overlay;
        ta.focus?.();
    }

    async function requestModelRewrite(proposal, singleItemId = null) {
        const apis = modCtx.hostApis;
        if (!apis?.fetchChatCompletions || !apis?.getOpenAIApi) {
            setNotice('当前模型连接不可用；仍可直接手动编辑下方替换文本后应用。');
            return;
        }
        const c = ctx();
        const msg = c?.chat?.[proposal.mesId];
        if (!msg || typeof msg.mes !== 'string') {
            setNotice('目标楼层不存在，已取消请求。');
            return;
        }

        const targetItems = singleItemId !== null
            ? proposal.items.filter(x => x.id === singleItemId)
            : proposal.items;

        inFlightAbort?.abort();
        const ac = new AbortController();
        inFlightAbort = ac;
        const onModAbort = () => ac.abort();
        modCtx.signal.addEventListener('abort', onModAbort, { once: true });

        try {
            const payload = buildRewritePromptPayload({
                rawText: proposal.originalSnapshot,
                items: targetItems,
                mode: proposal.mode,
                customInstruction: proposal.customInstruction,
                contextScope: proposal.contextScope,
                chat: c.chat ?? [],
                mesId: proposal.mesId,
                bodyRules: controller.state.bodyRules,
            });
            setNotice(`正在请求模型改写（共 ${targetItems.length} 处，发送 ${payload.summary.sentCharCount} 字）…`);
            modCtx.track?.('request_local_rewrite');

            const api = apis.getOpenAIApi();
            const model = apis.getChatCompletionModel?.(api);
            let generate_data;
            if (typeof apis.createGenerationParameters === 'function') {
                ({ generate_data } = await apis.createGenerationParameters(api, model, 'quiet', payload.messages));
            } else {
                generate_data = { messages: payload.messages, model, stream: false };
            }
            const reply = await apis.fetchChatCompletions(generate_data, ac.signal);
            const content = String(reply?.content ?? '');

            if (singleItemId !== null && targetItems.length === 1) {
                const singleRes = controller.applyModelResponseToProposal(
                    proposal.proposalId,
                    // Normalize single retry response if numbered as ITEM 1 into full set or direct item update
                    content.includes('<<<ITEM 1>>>') && proposal.items.length > 1
                        ? proposal.items.map(it =>
                            it.id === singleItemId
                                ? content.replace(/<<<ITEM\s+1>>>/g, `<<<ITEM ${singleItemId}>>>`).replace(/<<<END\s+1>>>/g, `<<<END ${singleItemId}>>>`)
                                : `<<<ITEM ${it.id}>>>\n${it.replacement || it.anchor.quote}\n<<<END ${it.id}>>>`,
                        ).join('\n')
                        : content,
                );
                if (!singleRes.ok) {
                    setNotice(`单条重试校验未通过：${singleRes.error}`);
                    return;
                }
            } else {
                const applied = controller.applyModelResponseToProposal(proposal.proposalId, content);
                if (!applied.ok) {
                    setNotice(`批量改写返回校验未通过：${applied.error}`);
                    return;
                }
            }
            setNotice('已收到改写建议，请核对下方前后差异后点击「确认并写入本楼」。');
        } catch (err) {
            if (!ac.signal.aborted) {
                setNotice(`改写请求失败：${err.message}`);
            }
        } finally {
            modCtx.signal.removeEventListener('abort', onModAbort);
            if (inFlightAbort === ac) inFlightAbort = null;
            renderPanel();
        }
    }

    function stageSelection(snap, modeOverride = null) {
        const located = locateSelectionInRaw({
            rawText: snap.rawText,
            selectedText: snap.selectedText,
            domPrefix: snap.domPrefix,
            domSuffix: snap.domSuffix,
            domOccurrenceOneBased: snap.domOccurrenceOneBased,
        });
        if (!located.ok) {
            setNotice(located.reason === 'ambiguous'
                ? '所选文本在本楼存在多处完全相同的重复上下文，请多选前后几个字后再发起局部改写。'
                : '无法从当前渲染选区唯一定位到原始消息文本。');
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
        if (modeOverride) currentMode = modeOverride;

        // Reset staged items if targeting a different floor/swipe or using to_body_end
        if (
            modeOverride === 'to_body_end'
            || stagedItems.some(it => it.anchor.scope !== anchor.scope || it.anchor.mesId !== anchor.mesId || it.anchor.swipeId !== anchor.swipeId)
        ) {
            stagedItems = [{ anchor, reason: '' }];
        } else {
            stagedItems.push({ anchor, reason: '' });
        }
        pendingAttachmentConfirm = false;

        try {
            controller.createProposal({
                scope: anchor.scope,
                mesId: anchor.mesId,
                swipeId: anchor.swipeId,
                rawText: snap.rawText,
                items: stagedItems,
                mode: currentMode,
                customInstruction,
                contextScope: currentContextScope,
            });
            setNotice(`已载入 #${anchor.mesId} 楼（备选 ${anchor.swipeId + 1}）共 ${stagedItems.length} 处选区。可发起模型改写或直接手动编辑替换。`);
        } catch (err) {
            stagedItems.pop();
            setNotice(err.message);
        }
        floorBar?.openModule?.(modCtx.id);
    }

    // --- Regenerate With Requirements Modal & Option Menu Entry (B3) ---
    function closeRegenModal() {
        regenModal?.remove();
        regenModal = null;
    }

    async function triggerRegeneration({ requirementText = '', rounds = 1, skipRequirement = false }) {
        const c = ctx();
        if (!c || typeof c.generate !== 'function') {
            setNotice('宿主缺少 generate 接口，无法触发重生成。');
            return;
        }
        const sc = scopeOf(c);
        if (skipRequirement || !String(requirementText).trim()) {
            controller.clearArmedRequirement();
            c.setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
        } else {
            controller.armWritingRequirement({ scope: sc, text: requirementText, rounds });
            modCtx.track?.('arm_regen_requirement');
        }

        // Preserve old swipes: if last message is an AI reply, prepare a new swipe or invoke swipe generation;
        // if last message is user message, run normal generation.
        const chat = c.chat ?? [];
        const last = chat[chat.length - 1];
        if (last && !last.is_user && !last.is_system) {
            if (typeof c.swipe?.right === 'function' && Array.isArray(last.swipes) && (last.swipe_id ?? 0) === last.swipes.length - 1) {
                c.swipe.right();
                return;
            }
            await c.generate('swipe');
        } else {
            await c.generate('normal');
        }
    }

    function openRegenModal() {
        if (!hasDom) return;
        closeRegenModal();
        // Close ST's #options popup menu if open
        const optMenu = document.querySelector('#options');
        if (optMenu && optMenu.style.display !== 'none') {
            optMenu.style.display = 'none';
        }

        const c = ctx();
        const sc = scopeOf(c);
        const armed = controller.armedRequirement?.scope === sc ? controller.armedRequirement : null;

        const overlay = el('div', undefined, 'wbw-lr-modal-backdrop');
        const box = el('div', undefined, 'wbw-lr-modal');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '带要求重生成');

        const head = el('div', undefined, 'wbw-module-row-head');
        head.append(
            el('strong', '带要求重生成（保留旧备选 · 不改预设主指令）'),
            (() => {
                const x = el('button', '×', 'menu_button');
                x.type = 'button';
                x.addEventListener('click', closeRegenModal);
                return x;
            })(),
        );

        const hint = el(
            'small',
            '仅在本次（或指定 N 轮）请求中临时附带写作要求，原主指令和已保存正文完全不改，并保留原有备选回复。注意：若附加要求与角色卡或预设强规则冲突，模型可能折中处理，本插件不会擅自提权覆盖原设定。',
            'wbw-muted-text',
        );

        const ta = document.createElement('textarea');
        ta.className = 'text_pole';
        ta.rows = 4;
        ta.placeholder = '输入本次写作要求（例如：减少心理独白，让小雨先开口试探；不要使用高压电流等夸张比喻）…';
        ta.value = armed?.text || '';
        ta.dataset.lrRegenInput = '';

        const roundsRow = el('div', undefined, 'wbw-lr-grid-2');
        const roundsInput = document.createElement('input');
        roundsInput.type = 'number';
        roundsInput.min = '1';
        roundsInput.max = '50';
        roundsInput.value = String(armed?.remainingRounds ?? 1);
        roundsInput.className = 'text_pole';
        roundsInput.dataset.lrRegenRounds = '';
        const roundsLbl = el('label', '生效轮数（1 = 仅本次，到期自动清除；失败/预览/后台请求不扣次数）');
        roundsLbl.append(roundsInput);

        const saveFavBtn = el('button', '收藏为常用要求', 'menu_button');
        saveFavBtn.type = 'button';
        saveFavBtn.addEventListener('click', () => {
            try {
                controller.saveFavoriteRequirement(ta.value);
                renderFavPills();
            } catch (err) {
                ta.placeholder = err.message;
            }
        });
        roundsRow.append(roundsLbl, saveFavBtn);

        const favHost = el('div', undefined, 'wbw-lr-fav-pills');
        function renderFavPills() {
            favHost.replaceChildren();
            if (!controller.state.savedRequirements.length) return;
            favHost.append(el('small', '常用要求：', 'wbw-muted-text'));
            for (const item of controller.state.savedRequirements) {
                const wrap = el('span', undefined, 'wbw-lr-fav-pill');
                const pick = el('button', item.label, 'menu_button');
                pick.type = 'button';
                pick.addEventListener('click', () => { ta.value = item.text; });
                const rm = el('button', '×', 'menu_button');
                rm.type = 'button';
                rm.title = '删除该常用要求';
                rm.addEventListener('click', () => {
                    controller.deleteFavoriteRequirement(item.id);
                    renderFavPills();
                });
                wrap.append(pick, rm);
                favHost.append(wrap);
            }
        }
        renderFavPills();

        const actions = el('div', undefined, 'wbw-actions');
        const runWithReq = el('button', '带要求生成新备选', 'menu_button');
        runWithReq.type = 'button';
        runWithReq.dataset.lrRegenConfirm = '';
        runWithReq.addEventListener('click', () => {
            const text = ta.value;
            const rounds = Number(roundsInput.value) || 1;
            closeRegenModal();
            void triggerRegeneration({ requirementText: text, rounds, skipRequirement: !text.trim() });
        });

        const armOnlyBtn = el('button', '仅挂起要求（下次手动发送时生效）', 'menu_button');
        armOnlyBtn.type = 'button';
        armOnlyBtn.addEventListener('click', () => {
            controller.armWritingRequirement({ scope: sc, text: ta.value, rounds: Number(roundsInput.value) || 1 });
            closeRegenModal();
            setNotice(ta.value.trim() ? '已挂起临时写作要求，将在本聊天后续正式回复时自动生效并倒计轮数。' : '已清空挂起的写作要求。');
        });

        const skipBtn = el('button', '跳过附加要求直接重抽', 'menu_button');
        skipBtn.type = 'button';
        skipBtn.addEventListener('click', () => {
            closeRegenModal();
            void triggerRegeneration({ skipRequirement: true });
        });

        actions.append(runWithReq, armOnlyBtn, skipBtn);
        box.append(head, hint, ta, favHost, roundsRow, actions);
        overlay.append(box);
        overlay.addEventListener('click', e => { if (e.target === overlay) closeRegenModal(); });
        document.body.appendChild(overlay);
        regenModal = overlay;
    }

    function mountOptionsMenuEntry() {
        if (!hasDom || regenMenuEntry) return;
        const menu = document.querySelector('#options .options-content');
        if (!menu) return;
        const entry = el('a');
        entry.dataset.wbwRegenWithReq = '';
        entry.tabIndex = 0;
        entry.setAttribute('role', 'button');
        entry.append(el('i', undefined, 'fa-lg fa-solid fa-wand-magic-sparkles'), el('span', '带要求重生成'));
        entry.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            openRegenModal();
        });
        entry.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                entry.click();
            }
        });
        const nativeRegen = menu.querySelector('#option_regenerate');
        if (nativeRegen) nativeRegen.after(entry);
        else menu.append(entry);
        regenMenuEntry = entry;
    }

    // --- Workbench Panel ---
    const panel = hasDom ? el('div', undefined, 'wbw-module-panel') : null;
    if (panel) {
        panel.dataset.modulePanel = modCtx.id;
        modCtx.mountPanel(panel);
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
        mountOptionsMenuEntry();
    }

    function renderPanel() {
        if (!panel || !modCtx.isCurrent()) return;
        panel.replaceChildren();
        const c = ctx();
        const sc = scopeOf(c);

        const topCard = el('div', undefined, 'wbw-card');
        const head = el('div', undefined, 'wbw-module-row-head');
        head.append(el('strong', '局部改写与带要求重生成'));
        const openRegenBtn = el('button', '带要求重生成…', 'menu_button');
        openRegenBtn.type = 'button';
        openRegenBtn.addEventListener('click', openRegenModal);
        head.append(openRegenBtn);
        topCard.append(
            head,
            el('small', '在聊天正文拖选或从审校列表点「局部改写」发起。支持局部重写、润色、扩写、精简、修正语气及「从此处重写到正文末尾」，自动保留其他段落、换行、表格、备注标签与未选中备选。', 'wbw-muted-text'),
        );

        const armed = controller.armedRequirement;
        if (armed && armed.scope === sc) {
            const armedBar = el('div', undefined, 'wbw-lr-armed-banner');
            armedBar.append(
                el('span', `当前已挂起写作要求（剩余 ${armed.remainingRounds}/${armed.totalRounds} 轮）：「${armed.text.slice(0, 60)}${armed.text.length > 60 ? '…' : ''}」`),
                (() => {
                    const clr = el('button', '立即取消要求', 'menu_button');
                    clr.type = 'button';
                    clr.addEventListener('click', () => {
                        controller.clearArmedRequirement();
                        c?.setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
                    });
                    return clr;
                })(),
            );
            topCard.append(armedBar);
        }

        const stNode = el('div', statusText, 'wbw-status');
        stNode.dataset.lrStatus = '';
        topCard.append(stNode);
        panel.append(topCard);

        // Independent Quick-Edit / Quick-Delete settings card
        const qe = controller.state.quickEdit;
        const qeCard = el('div', undefined, 'wbw-card wbw-lr-qe-card');
        const qeHead = el('div', undefined, 'wbw-module-row-head');
        const qeLbl = el('label', undefined, 'checkbox_label');
        const qeChk = document.createElement('input');
        qeChk.type = 'checkbox';
        qeChk.checked = qe.enabled;
        qeChk.dataset.lrQeEnabled = '';
        qeChk.addEventListener('change', () => {
            controller.updateQuickEditSettings({ enabled: qeChk.checked });
            selectionMenu?.refresh?.();
            setNotice(qeChk.checked
                ? '已启用「选区快删快改」：选中聊天正文后浮条会增加「删」与「改/插」。'
                : '已停用「选区快删快改」。');
        });
        qeLbl.append(qeChk, el('strong', '选区快删快改（原地精修，独立开关）'));
        const qeBadge = el('span', qe.enabled ? '✓ 已启用' : '○ 已停用', 'wbw-badge');
        qeBadge.dataset.tone = qe.enabled ? 'ok' : 'muted';
        qeHead.append(qeLbl, qeBadge);
        qeCard.append(
            qeHead,
            el('small', '阅读长回复时直接选中词句（最多约一屏），原地完成删除、替换或前/后插入，无需拉回消息开头点编辑；操作后会保持当前阅读位置并写入下方历史，可多步撤销。', 'wbw-muted-text'),
        );

        const qeGrid = el('div', undefined, 'wbw-lr-grid-2');
        const qeModeSel = document.createElement('select');
        qeModeSel.className = 'text_pole';
        qeModeSel.dataset.lrQeMode = '';
        qeModeSel.add(new Option('每次删除都弹确认（推荐防误删）', 'always', qe.confirmDeleteMode === 'always', qe.confirmDeleteMode === 'always'));
        qeModeSel.add(new Option('超过指定字数才弹确认（短句直删+可撤）', 'threshold', qe.confirmDeleteMode === 'threshold', qe.confirmDeleteMode === 'threshold'));
        qeModeSel.addEventListener('change', () => {
            controller.updateQuickEditSettings({ confirmDeleteMode: qeModeSel.value });
        });
        const qeModeLbl = el('label', '删除确认方式');
        qeModeLbl.append(qeModeSel);

        const qeThrInp = document.createElement('input');
        qeThrInp.type = 'number';
        qeThrInp.min = '1';
        qeThrInp.max = '5000';
        qeThrInp.step = '1';
        qeThrInp.className = 'text_pole';
        qeThrInp.dataset.lrQeThreshold = '';
        qeThrInp.value = String(qe.confirmDeleteThreshold);
        qeThrInp.addEventListener('change', () => {
            const updated = controller.updateQuickEditSettings({ confirmDeleteThreshold: qeThrInp.value });
            qeThrInp.value = String(updated.confirmDeleteThreshold);
        });
        const qeThrLbl = el('label', '超过多少字弹确认（1–5000 字）');
        qeThrLbl.append(qeThrInp);

        qeGrid.append(qeModeLbl, qeThrLbl);
        qeCard.append(
            qeGrid,
            el(
                'small',
                qe.confirmDeleteMode === 'always'
                    ? `当前生效：无论字数多少，点「删」都会先弹确认框（你预设的阈值 ${qe.confirmDeleteThreshold} 字会在切换到「超过指定字数」模式时立即生效）。`
                    : `当前生效：≤ ${qe.confirmDeleteThreshold} 字直接删除并弹 8 秒撤销浮条；> ${qe.confirmDeleteThreshold} 字或选区含 HTML/代码块标签时弹确认框。`,
                'wbw-muted-text',
            ),
        );
        panel.append(qeCard);

        // Active Proposal Section
        const prop = controller.activeProposal;
        const propCard = el('div', undefined, 'wbw-card');
        propCard.append(el('strong', prop ? `当前改写工作区 · #${prop.mesId} 楼（备选 ${prop.swipeId + 1} · 共 ${prop.items.length} 处）` : '当前改写工作区'));

        if (!prop) {
            propCard.append(el('small', '尚未选定待改写片段。请在聊天消息正文中拖选文字后点击选区浮层「局部改写」或「重写到正文末尾」，也可从「正文审校」列表中一键送入。', 'wbw-muted-text'));
        } else {
            const controlsGrid = el('div', undefined, 'wbw-lr-grid-2');
            const modeSel = document.createElement('select');
            modeSel.className = 'text_pole';
            for (const m of Object.values(REWRITE_MODES)) {
                modeSel.add(new Option(m.label, m.id, m.id === prop.mode, m.id === prop.mode));
            }
            modeSel.addEventListener('change', () => {
                currentMode = modeSel.value;
                const msg = c?.chat?.[prop.mesId];
                if (msg && typeof msg.mes === 'string') {
                    try {
                        controller.createProposal({
                            scope: prop.scope,
                            mesId: prop.mesId,
                            swipeId: prop.swipeId,
                            rawText: msg.mes,
                            items: stagedItems.length ? stagedItems : prop.items.map(it => ({ anchor: it.anchor, reason: it.reason })),
                            mode: currentMode,
                            customInstruction: prop.customInstruction,
                            contextScope: prop.contextScope,
                        });
                    } catch (err) {
                        setNotice(err.message);
                    }
                }
            });

            const ctxSel = document.createElement('select');
            ctxSel.className = 'text_pole';
            for (const cs of Object.values(CONTEXT_SCOPES)) {
                ctxSel.add(new Option(cs.label, cs.id, cs.id === prop.contextScope, cs.id === prop.contextScope));
            }
            ctxSel.addEventListener('change', () => {
                currentContextScope = ctxSel.value;
                prop.contextScope = currentContextScope;
                renderPanel();
            });

            const mLbl = el('label', '改写方式');
            mLbl.append(modeSel);
            const cLbl = el('label', '附带上下文范围');
            cLbl.append(ctxSel);
            controlsGrid.append(mLbl, cLbl);
            propCard.append(controlsGrid);

            const reqInp = document.createElement('input');
            reqInp.type = 'text';
            reqInp.className = 'text_pole';
            reqInp.placeholder = '可选：补充自由改写要求（如：把动作改得更克制、保留第一句对白）';
            reqInp.value = prop.customInstruction;
            reqInp.addEventListener('input', () => {
                customInstruction = reqInp.value;
                prop.customInstruction = reqInp.value;
            });
            propCard.append(reqInp);

            // Transparent outgoing payload preview ("告知将发送什么")
            try {
                const payloadPreview = buildRewritePromptPayload({
                    rawText: prop.originalSnapshot,
                    items: prop.items,
                    mode: prop.mode,
                    customInstruction: prop.customInstruction,
                    contextScope: prop.contextScope,
                    chat: c?.chat ?? [],
                    mesId: prop.mesId,
                    bodyRules: controller.state.bodyRules,
                });
                const sendInfo = el('details', undefined, 'wbw-record');
                sendInfo.append(
                    el('summary', `将发送内容预览：${payloadPreview.summary.contextLabel} · 共 ${payloadPreview.summary.sentCharCount} 字（已排除非正文块 ${payloadPreview.summary.excludedNonBodyCount} 处）`),
                    el('pre', payloadPreview.messages.map(m => `[${m.role}]\n${m.content}`).join('\n\n---\n\n'), 'wbw-content'),
                );
                propCard.append(sendInfo);
            } catch (err) {
                propCard.append(el('small', `预览校验提示：${err.message}`, 'wbw-muted-text'));
            }

            if (prop.error) {
                const errBanner = el('div', `校验阻断：${prop.error}`, 'wbw-lr-error-banner');
                propCard.append(errBanner);
            }

            // Per-item list: diff, accept/reject/retry/manual edit
            for (const item of prop.items) {
                const itemBox = el('div', undefined, 'wbw-record');
                const iHead = el('div', undefined, 'wbw-module-row-head');
                const badge = el('span', `#${item.id} · ${item.decision === 'accepted' ? '✓ 已接受' : item.decision === 'rejected' ? '✕ 已拒绝（保持原文）' : '待生成/编辑'}`, 'wbw-badge');
                badge.dataset.tone = item.decision === 'accepted' ? 'ok' : (item.decision === 'rejected' ? 'muted' : 'warn');
                iHead.append(badge, el('small', `原文区间 [${item.anchor.rawStart}, ${item.anchor.rawEnd})`, 'wbw-muted-text'));
                itemBox.append(iHead);

                itemBox.append(el('small', '修改前原文：', 'wbw-muted-text'), el('pre', item.anchor.quote, 'wbw-content'));

                const editTa = document.createElement('textarea');
                editTa.className = 'text_pole';
                editTa.rows = Math.min(8, Math.max(3, Math.ceil((item.replacement || item.anchor.quote).length / 42)));
                editTa.placeholder = '点击上方「调用当前连接生成改写」获取建议，或直接在此手动输入替换文本…';
                editTa.value = item.replacement;
                editTa.dataset.lrItemInput = String(item.id);
                editTa.addEventListener('change', () => {
                    controller.setItemDecision(item.id, editTa.value.trim() ? 'accepted' : 'pending', editTa.value);
                });
                itemBox.append(el('small', '修改后文本（可直接手动编辑）：', 'wbw-muted-text'), editTa);

                if (item.replacement) {
                    const diff = computeDiffPreview(item.anchor.quote, item.replacement);
                    const diffBox = el('div', undefined, 'wbw-lr-diff');
                    diffBox.append(
                        el('small', `字数变化：${diff.charDelta >= 0 ? `+${diff.charDelta}` : diff.charDelta} 字`),
                        diff.removed ? el('del', `− ${diff.removed.slice(0, 180)}${diff.removed.length > 180 ? '…' : ''}`) : '',
                        diff.added ? el('ins', `+ ${diff.added.slice(0, 180)}${diff.added.length > 180 ? '…' : ''}`) : '',
                    );
                    itemBox.append(diffBox);
                }

                const iBtns = el('div', undefined, 'wbw-actions');
                const accBtn = el('button', '接受此项', 'menu_button');
                accBtn.type = 'button';
                accBtn.addEventListener('click', () => controller.setItemDecision(item.id, 'accepted', editTa.value));

                const rejBtn = el('button', '拒绝此项（保持原样）', 'menu_button');
                rejBtn.type = 'button';
                rejBtn.addEventListener('click', () => controller.setItemDecision(item.id, 'rejected'));

                const retryBtn = el('button', '单条重试模型改写', 'menu_button');
                retryBtn.type = 'button';
                retryBtn.addEventListener('click', () => { void requestModelRewrite(prop, item.id); });

                iBtns.append(accBtn, rejBtn, retryBtn);
                itemBox.append(iBtns);
                propCard.append(itemBox);
            }

            const mainBtns = el('div', undefined, 'wbw-actions');
            const genBtn = el('button', '调用当前连接生成改写', 'menu_button');
            genBtn.type = 'button';
            genBtn.dataset.lrGenerate = '';
            genBtn.addEventListener('click', () => { void requestModelRewrite(prop, null); });

            const applyBtn = el('button', pendingAttachmentConfirm ? '确认仅改写正文（保留原表格/摘要）并保存' : '确认并写入本楼', 'menu_button');
            applyBtn.type = 'button';
            applyBtn.dataset.lrApply = '';
            applyBtn.addEventListener('click', async () => {
                const res = await controller.commitProposal({
                    currentScope: sc,
                    chat: c?.chat ?? [],
                    saveChat: c?.saveChat ? () => c.saveChat() : null,
                    updateMessageBlock: c?.updateMessageBlock ? (...args) => c.updateMessageBlock(...args) : null,
                    confirmAttachmentMismatch: pendingAttachmentConfirm,
                    onAfterSuccess: ({ mesId }) => {
                        stagedItems = [];
                        pendingAttachmentConfirm = false;
                        notifyFloorRefreshed(mesId);
                    },
                });
                if (!res.ok) {
                    if (res.needsConfirmation) {
                        pendingAttachmentConfirm = true;
                        setNotice(res.error);
                        renderPanel();
                        return;
                    }
                    setNotice(res.error);
                    return;
                }
                modCtx.track?.('commit_local_rewrite');
                setNotice(`已成功写入 #${res.historyRecord.mesId} 楼（备选 ${res.historyRecord.swipeId + 1}）并完成保存校验；原文本已备份，随时可撤销。`);
            });

            const clearBtn = el('button', '清空暂存选区', 'menu_button');
            clearBtn.type = 'button';
            clearBtn.addEventListener('click', () => {
                inFlightAbort?.abort();
                stagedItems = [];
                pendingAttachmentConfirm = false;
                controller.discardProposal();
                setNotice('已关闭当前改写草稿，原文未做任何修改。');
            });

            mainBtns.append(genBtn, applyBtn, clearBtn);
            propCard.append(mainBtns);
        }
        panel.append(propCard);

        // History & Undo Section
        const histCard = el('div', undefined, 'wbw-card');
        histCard.append(el('strong', `改写历史、原文备份与撤销（${controller.state.history.length} 条）`));
        if (!controller.state.history.length) {
            histCard.append(el('small', '暂无局部改写记录。每次改写都会在本地保留原文备份，即使刷新页面后仍可一键撤销。', 'wbw-muted-text'));
        } else {
            for (const rec of controller.state.history.slice(0, 20)) {
                const d = el('details', undefined, 'wbw-record');
                const sum = el('summary');
                const b = el('span', rec.status === 'applied' ? '✓ 已应用' : rec.status === 'undone' ? '↶ 已撤销' : '⚠ 保存失败（已回滚）', 'wbw-badge');
                b.dataset.tone = rec.status === 'applied' ? 'ok' : (rec.status === 'undone' ? 'muted' : 'danger');
                sum.append(b, el('span', `#${rec.mesId} 楼 · 备选 ${rec.swipeId + 1} · ${modeLabel(rec.mode)}（${rec.acceptedCount} 处）`));
                d.append(sum);
                d.append(
                    el('small', '修改前完整备份：', 'wbw-muted-text'),
                    el('pre', rec.beforeRaw, 'wbw-content'),
                );
                if (rec.status === 'applied') {
                    const undoBtn = el('button', '↶ 撤销此次改写（还原原文）', 'menu_button');
                    undoBtn.type = 'button';
                    undoBtn.dataset.lrUndoId = rec.id;
                    undoBtn.addEventListener('click', async () => {
                        const res = await controller.undoHistory(rec.id, {
                            currentScope: scopeOf(ctx()),
                            chat: ctx()?.chat ?? [],
                            saveChat: ctx()?.saveChat ? () => ctx().saveChat() : null,
                            updateMessageBlock: ctx()?.updateMessageBlock ? (...args) => ctx().updateMessageBlock(...args) : null,
                            onAfterSuccess: ({ mesId }) => notifyFloorRefreshed(mesId),
                        });
                        setNotice(res.ok ? `已撤销 #${rec.mesId} 楼的局部改写并恢复原文。` : `撤销失败：${res.error}`);
                    });
                    d.append(undoBtn);
                }
                histCard.append(d);
            }
        }
        panel.append(histCard);
    }

    // Wire selection menu
    selectionMenu?.registerProvider?.(
        modCtx.id,
        () => {
            const items = [];
            if (controller.state.quickEdit?.enabled) {
                items.push(
                    {
                        id: 'quick_delete',
                        label: '删',
                        tone: 'warn',
                        title: '原地精准删除所选文字（保持阅读位置，支持撤销）',
                        onSelect: async (snap) => {
                            const resolved = resolveQuickAnchor(snap);
                            if (!resolved) return;
                            const check = shouldConfirmQuickDelete({
                                quote: resolved.anchor.quote,
                                rawText: resolved.rawText,
                                rawStart: resolved.anchor.rawStart,
                                rawEnd: resolved.anchor.rawEnd,
                                settings: controller.state.quickEdit,
                            });
                            if (check.confirm) openQuickDeleteConfirm(resolved, check);
                            else await executeQuickEdit(resolved, 'delete', '');
                        },
                    },
                    {
                        id: 'quick_edit',
                        label: '改/插',
                        tone: 'ok',
                        title: '不进入整楼编辑，原地替换或在选区前后插入内容',
                        onSelect: (snap) => {
                            const resolved = resolveQuickAnchor(snap);
                            if (!resolved) return;
                            openQuickEditModal(resolved);
                        },
                    },
                );
            }
            items.push(
                {
                    id: 'local_rewrite',
                    label: '局部改写',
                    tone: 'info',
                    title: '对所选正文发起局部重写、润色、扩写、精简或手动替换（支持多处批量编号改写）',
                    onSelect: snap => stageSelection(snap, 'rewrite'),
                },
                {
                    id: 'rewrite_to_end',
                    label: '重写到正文末尾',
                    tone: 'info',
                    title: '从所选位置重写到本楼正文结尾，自动保留末尾表格、备注与摘要',
                    onSelect: snap => stageSelection(snap, 'to_body_end'),
                },
            );
            return items;
        },
        modCtx.signal,
    );

    // Wire cross-module prefill from `prose_review`
    floorBar?.on?.('rewrite:prefill', payload => {
        const anchor = payload?.anchor;
        if (!anchor) return;
        const c = ctx();
        const msg = c?.chat?.[anchor.mesId];
        const rawText = msg?.mes;
        if (typeof rawText !== 'string') {
            setNotice('目标楼层当前不在可见状态，请先切换到对应楼层/备选。');
            return;
        }
        stagedItems = [{ anchor, reason: payload.reason || '' }];
        pendingAttachmentConfirm = false;
        try {
            controller.createProposal({
                scope: anchor.scope || scopeOf(c),
                mesId: anchor.mesId,
                swipeId: anchor.swipeId,
                rawText,
                items: stagedItems,
                mode: 'rewrite',
                customInstruction: payload.reason || '',
                contextScope: currentContextScope,
            });
            setNotice(`已从审校条目载入 #${anchor.mesId} 楼待改写片段。`);
        } catch (err) {
            setNotice(err.message);
        }
        renderPanel();
    }, modCtx.signal);

    // Wire floor chip when a floor has active undoable rewrite history
    floorBar?.registerProvider?.(
        modCtx.id,
        ({ mesId, message }) => {
            const sc = scopeOf(ctx());
            const swipeId = Number(message.swipe_id ?? 0);
            const applied = controller.state.history.filter(
                h => h.status === 'applied' && h.scope === sc && h.mesId === mesId && h.swipeId === swipeId,
            );
            if (!applied.length) return null;
            return {
                label: `已改写(${applied.length}) · 可撤销`,
                tone: 'info',
                title: '点击查看本楼局部改写记录或一键撤销还原',
                renderDrawer: (container, { rerender }) => {
                    const box = el('div', undefined, 'wbw-lr-floor-box');
                    for (const rec of applied) {
                        const row = el('div', undefined, 'wbw-module-row-head');
                        row.append(el('small', `${modeLabel(rec.mode)} · ${rec.acceptedCount} 处已写入`));
                        const uBtn = el('button', '↶ 撤销还原', 'menu_button');
                        uBtn.type = 'button';
                        uBtn.addEventListener('click', async () => {
                            const res = await controller.undoHistory(rec.id, {
                                currentScope: scopeOf(ctx()),
                                chat: ctx()?.chat ?? [],
                                saveChat: ctx()?.saveChat ? () => ctx().saveChat() : null,
                                updateMessageBlock: ctx()?.updateMessageBlock ? (...args) => ctx().updateMessageBlock(...args) : null,
                                onAfterSuccess: ({ mesId: id }) => notifyFloorRefreshed(id),
                            });
                            setNotice(res.ok ? '已从楼层快捷栏撤销改写。' : res.error);
                            rerender();
                        });
                        row.append(uBtn);
                        box.append(row);
                    }
                    container.append(box);
                },
            };
        },
        modCtx.signal,
    );

    // Wire host generation events for Regenerate-with-Requirements (B3)
    const events = ctx()?.eventTypes ?? ctx()?.event_types ?? {};
    if (events.GENERATION_STARTED) {
        modCtx.onEvent(events.GENERATION_STARTED, (type, _options, dryRun) => {
            const c = ctx();
            controller.onGenerationStarted({
                currentScope: scopeOf(c),
                type,
                dryRun,
                setExtensionPrompt: c?.setExtensionPrompt,
            });
        });
    }
    if (events.GENERATION_STOPPED) {
        modCtx.onEvent(events.GENERATION_STOPPED, () => {
            controller.onGenerationStopped({ setExtensionPrompt: ctx()?.setExtensionPrompt });
        });
    }
    if (events.GENERATION_ENDED) {
        modCtx.onEvent(events.GENERATION_ENDED, () => {
            // Ensure temporary extension prompt never lingers after a generation finishes.
            ctx()?.setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
        });
    }
    if (events.MESSAGE_RECEIVED) {
        modCtx.onEvent(events.MESSAGE_RECEIVED, (id, type) => {
            const c = ctx();
            const sp = c?.streamingProcessor;
            const isStopped = Boolean(sp && (sp.isStopped || sp.abortController?.signal?.aborted || !sp.isFinished));
            controller.onMessageReceived({
                currentScope: scopeOf(c),
                message: c?.chat?.[id],
                type,
                isStopped,
                setExtensionPrompt: c?.setExtensionPrompt,
            });
        }, { last: true });
    }
    if (events.CHAT_CHANGED) {
        modCtx.onEvent(events.CHAT_CHANGED, () => {
            controller.onChatChanged({ setExtensionPrompt: ctx()?.setExtensionPrompt });
            renderPanel();
        });
    }

    renderPanel();

    function unmount() {
        inFlightAbort?.abort();
        inFlightAbort = null;
        closeRegenModal();
        closeQuickModal();
        clearUndoToast();
        regenMenuEntry?.remove();
        regenMenuEntry = null;
        try {
            ctx()?.setExtensionPrompt?.(REQ_PROMPT_KEY, '', 1, 0, false, 0);
        } catch {}
        panel?.remove();
    }

    modCtx.signal.addEventListener('abort', unmount, { once: true });

    return {
        element: panel,
        controller,
        openRegenModal,
        triggerRegeneration,
        onPopupOpen: () => renderPanel(),
        unmount,
    };
}

import {
    applyCotCleanupBatch,
    buildBackupJsonPayload,
    DEFAULT_COT_TAGS,
    normalizeSettings,
    scanChatLeadingCot,
    SETTINGS_STORAGE_KEY,
    undoCotCleanupBatch,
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

function readSettings(storage) {
    try {
        const raw = storage?.getItem?.(SETTINGS_STORAGE_KEY);
        return normalizeSettings(raw ? JSON.parse(raw) : {});
    } catch {
        return normalizeSettings({});
    }
}

function writeSettings(storage, settings) {
    try {
        storage?.setItem?.(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // ignore quota errors
    }
}

export function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const storage = modCtx.hostApis?.storage ?? globalThis.localStorage;
    const ctx = () => modCtx.getHostContext();

    let settings = readSettings(storage);
    let scanResult = null;
    let lastUndoRecord = null;
    let filterMode = 'all'; // 'all' | 'safe' | 'blocked'
    let statusText = '';
    let activeDialog = null;
    let dialogKeyHandler = null;
    let disposed = false;

    function setStatus(msg) {
        statusText = msg;
        const node = panel?.querySelector('[data-cot-status]');
        if (node) node.textContent = msg;
    }

    function updateSettings(patch) {
        settings = normalizeSettings({ ...settings, ...patch });
        writeSettings(storage, settings);
        renderPanel();
    }

    function closeDialog() {
        if (dialogKeyHandler && hasDom) {
            document.removeEventListener('keydown', dialogKeyHandler, true);
            dialogKeyHandler = null;
        }
        if (activeDialog) {
            try { if (activeDialog.open && typeof activeDialog.close === 'function') activeDialog.close(); } catch {}
            activeDialog.remove();
            activeDialog = null;
        }
    }

    function openConfirmCleanupDialog(selectedItems) {
        if (!hasDom) return;
        closeDialog();
        const totalChars = selectedItems.reduce((sum, it) => sum + it.removedChars, 0);
        const totalTok = selectedItems.reduce((sum, it) => sum + it.estimatedTokens, 0);

        const useDialog = typeof HTMLDialogElement !== 'undefined' && typeof document.createElement('dialog').showModal === 'function';
        const overlay = el(useDialog ? 'dialog' : 'div', undefined, 'wbw-cot-modal-backdrop');
        const box = el('div', undefined, 'wbw-cot-modal');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '确认批量清理思维链');

        const head = el('div', undefined, 'wbw-module-row-head');
        const xBtn = el('button', '×', 'menu_button');
        xBtn.type = 'button';
        xBtn.addEventListener('click', closeDialog);
        head.append(el('strong', `确认批量清理（${selectedItems.length} 楼）`), xBtn);
        box.append(head);

        box.append(
            el('div', `将删除 ${selectedItems.length} 楼最开头的成对思维链 XML 标签（约 ${totalChars} 字 / ≈ ${totalTok} tokens），保留全部正文与其他备选。`, 'wbw-cot-warn'),
            el('small', settings.clearNativeReasoning
                ? '⚠️ 同时会清空所选楼层的酒馆原生 extra.reasoning 字段（可撤销）。'
                : '酒馆原生 extra.reasoning 字段不会被改动。', 'wbw-muted-text'),
            el('small', '清理完成后仍可在当前会话一键撤销；如需跨刷新长期保留，建议先点「导出清理前备份（JSON）」。', 'wbw-muted-text'),
        );

        const actions = el('div', undefined, 'wbw-actions');
        const goBtn = el('button', `确认清理这 ${selectedItems.length} 楼`, 'menu_button wbw-cot-danger');
        goBtn.type = 'button';
        goBtn.addEventListener('click', async () => {
            goBtn.disabled = true;
            closeDialog();
            const c = ctx();
            const res = await applyCotCleanupBatch({
                scanResult,
                selectedMesIds: selectedItems.map(it => it.mesId),
                currentScope: scopeOf(c),
                chat: c?.chat ?? [],
                clearNativeReasoning: settings.clearNativeReasoning,
                saveChat: c?.saveChat ? () => c.saveChat() : null,
                updateMessageBlock: c?.updateMessageBlock ? (...args) => c.updateMessageBlock(...args) : null,
            });
            if (!res.ok) {
                setStatus(res.error);
                renderPanel();
                return;
            }
            lastUndoRecord = res.undoRecord;
            modCtx.track?.('cot_batch_clean');
            const staleNote = res.skippedStale.length ? `（跳过变动楼层：${res.skippedStale.join('、')}）` : '';
            setStatus(`已成功清理 ${res.appliedCount} 楼开头思维链并保存聊天${staleNote}。随时可点「撤销上次批量清理」。`);
            scanResult = null;
            renderPanel();
        });
        const cancelBtn = el('button', '取消', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeDialog);
        actions.append(goBtn, cancelBtn);
        box.append(actions);

        overlay.append(box);
        if (useDialog) {
            overlay.addEventListener('cancel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                closeDialog();
            });
        }
        overlay.addEventListener('click', e => { if (e.target === overlay) closeDialog(); });
        dialogKeyHandler = e => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                closeDialog();
            }
        };
        document.addEventListener('keydown', dialogKeyHandler, true);
        document.body.appendChild(overlay);
        if (useDialog) {
            try { overlay.showModal(); } catch {}
        }
        activeDialog = overlay;
    }

    function runScan() {
        const c = ctx();
        scanResult = scanChatLeadingCot({
            scope: scopeOf(c),
            chat: c?.chat ?? [],
            settings,
        });
        filterMode = 'all';
        modCtx.track?.('cot_scan');
        setStatus(`扫描完成：共 ${scanResult.totalMessages} 楼（跳过用户/系统 ${scanResult.userOrSystemSkipped} 楼），命中 ${scanResult.hitCount} 楼（可安全清理 ${scanResult.safeCount} 楼，拦截 ${scanResult.blockedCount} 楼）。`);
        renderPanel();
    }

    const events = ctx()?.eventTypes ?? ctx()?.event_types ?? {};
    if (events.CHAT_CHANGED) {
        modCtx.onEvent(events.CHAT_CHANGED, () => {
            scanResult = null;
            renderPanel();
        });
    }

    const panel = hasDom ? el('div', undefined, 'wbw-module-panel wbw-cot-panel') : null;
    if (panel) {
        panel.dataset.modulePanel = modCtx.id;
        modCtx.mountPanel(panel);
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
    }

    function renderPanel() {
        if (!panel || !modCtx.isCurrent() || disposed) return;
        panel.replaceChildren();

        const c = ctx();
        const sc = scopeOf(c);

        // Config card
        const cfgCard = el('div', undefined, 'wbw-card wbw-cot-card');
        cfgCard.append(
            el('strong', '仅清理 AI 消息最开头的成对 XML 思维链标签'),
            el('small', '严格只扫描每条 AI 回复最开头的闭合标签块（支持连续多个开头标签），绝不扫描正文中间或末尾；先只读预览并逐楼确认，再批量删除并支持撤销。', 'wbw-muted-text'),
        );

        const tagInp = document.createElement('input');
        tagInp.type = 'text';
        tagInp.className = 'text_pole';
        tagInp.dataset.cotTags = '';
        tagInp.value = settings.tags.join(', ');
        tagInp.placeholder = '例如：think, thinking, thought, reasoning, cot, analysis, 思考';
        tagInp.addEventListener('change', () => updateSettings({ tags: tagInp.value }));
        const tagLbl = el('label', '标签白名单（逗号或空格分隔，支持英文/冒号/中文）');
        tagLbl.append(tagInp);

        const optGrid = el('div', undefined, 'wbw-cot-grid-2');
        const minInp = document.createElement('input');
        minInp.type = 'number';
        minInp.min = '1';
        minInp.max = '50';
        minInp.className = 'text_pole';
        minInp.value = String(settings.minRemainingChars);
        minInp.addEventListener('change', () => updateSettings({ minRemainingChars: minInp.value }));
        const minLbl = el('label', '删后最少保留正文（非空字数，防删空）');
        minLbl.append(minInp);

        const nativeLbl = el('label', undefined, 'checkbox_label wbw-cot-native-chk');
        const nativeChk = document.createElement('input');
        nativeChk.type = 'checkbox';
        nativeChk.checked = settings.clearNativeReasoning;
        nativeChk.addEventListener('change', () => updateSettings({ clearNativeReasoning: nativeChk.checked }));
        nativeLbl.append(nativeChk, el('span', '同时清空所选楼层的原生 extra.reasoning'));
        optGrid.append(minLbl, nativeLbl);

        const topBtns = el('div', undefined, 'wbw-actions');
        const scanBtn = el('button', '扫描当前聊天（只读预览）', 'menu_button');
        scanBtn.type = 'button';
        scanBtn.dataset.cotScan = '';
        scanBtn.addEventListener('click', runScan);

        const resetBtn = el('button', '恢复默认标签', 'menu_button');
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => updateSettings({ tags: [...DEFAULT_COT_TAGS] }));
        topBtns.append(scanBtn, resetBtn);

        if (lastUndoRecord && lastUndoRecord.scope === sc) {
            const undoBtn = el('button', `↶ 撤销上次批量清理（${lastUndoRecord.snapshots.length} 楼）`, 'menu_button');
            undoBtn.type = 'button';
            undoBtn.dataset.cotUndo = '';
            undoBtn.addEventListener('click', async () => {
                const res = await undoCotCleanupBatch({
                    undoRecord: lastUndoRecord,
                    currentScope: scopeOf(ctx()),
                    chat: ctx()?.chat ?? [],
                    saveChat: ctx()?.saveChat ? () => ctx().saveChat() : null,
                    updateMessageBlock: ctx()?.updateMessageBlock ? (...args) => ctx().updateMessageBlock(...args) : null,
                });
                if (!res.ok) {
                    setStatus(res.error);
                } else {
                    lastUndoRecord = null;
                    setStatus(`已恢复 ${res.restoredCount} 楼原文${res.conflicts.length ? `（跳过冲突：${res.conflicts.join('、')}）` : ''}。`);
                }
                renderPanel();
            });
            topBtns.append(undoBtn);
        }

        const stNode = el('div', statusText, 'wbw-status');
        stNode.dataset.cotStatus = '';
        cfgCard.append(tagLbl, optGrid, topBtns, stNode);
        panel.append(cfgCard);

        // Scan result preview card
        if (!scanResult) return;

        const resCard = el('div', undefined, 'wbw-card wbw-cot-card');
        const selectedSafe = scanResult.items.filter(it => it.safe && it.selected);
        const selChars = selectedSafe.reduce((s, it) => s + it.removedChars, 0);
        const selTok = selectedSafe.reduce((s, it) => s + it.estimatedTokens, 0);

        resCard.append(
            el('strong', `预览结果：命中 ${scanResult.hitCount} 楼（安全 ${scanResult.safeCount} / 拦截 ${scanResult.blockedCount}）`),
            el('small', `当前已选 ${selectedSafe.length} 楼，预计删除 ${selChars} 字（≈ ${selTok} tokens）；${scanResult.nativeReasoningCount > 0 ? `另有 ${scanResult.nativeReasoningCount} 楼含原生 extra.reasoning（默认不动）。` : '未检测到原生 extra.reasoning。'}`, 'wbw-muted-text'),
        );

        if (scanResult.unknownTags.length) {
            const unkWrap = el('div', undefined, 'wbw-cot-unknown');
            unkWrap.append(el('small', '检测到未在白名单的开头成对标签（默认不会删除，点此可加入并重扫）：'));
            for (const u of scanResult.unknownTags) {
                const addBtn = el('button', `+ <${u.tag}>（${u.count} 楼）`, 'menu_button');
                addBtn.type = 'button';
                addBtn.addEventListener('click', () => {
                    settings = normalizeSettings({ ...settings, tags: [...settings.tags, u.tag] });
                    writeSettings(storage, settings);
                    runScan();
                });
                unkWrap.append(addBtn);
            }
            resCard.append(unkWrap);
        }

        if (!scanResult.items.length) {
            resCard.append(el('small', '当前聊天没有发现符合白名单的开头 XML 思维链标签。', 'wbw-muted-text'));
            panel.append(resCard);
            return;
        }

        // Filter & bulk selection controls
        const ctlRow = el('div', undefined, 'wbw-actions');
        for (const [id, label] of [['all', '全部命中'], ['safe', '仅安全项'], ['blocked', '仅拦截项']]) {
            const b = el('button', label, 'menu_button');
            b.type = 'button';
            b.dataset.active = String(filterMode === id);
            b.addEventListener('click', () => { filterMode = id; renderPanel(); });
            ctlRow.append(b);
        }
        const selAllBtn = el('button', '全选安全项', 'menu_button');
        selAllBtn.type = 'button';
        selAllBtn.addEventListener('click', () => {
            for (const it of scanResult.items) if (it.safe) it.selected = true;
            renderPanel();
        });
        const selNoneBtn = el('button', '全部取消', 'menu_button');
        selNoneBtn.type = 'button';
        selNoneBtn.addEventListener('click', () => {
            for (const it of scanResult.items) it.selected = false;
            renderPanel();
        });
        ctlRow.append(selAllBtn, selNoneBtn);
        resCard.append(ctlRow);

        const listWrap = el('div', undefined, 'wbw-cot-list');
        const visible = scanResult.items.filter(it =>
            filterMode === 'all' ? true : (filterMode === 'safe' ? it.safe : !it.safe),
        );
        for (const it of visible) {
            const row = el('div', undefined, 'wbw-cot-item');
            const head = el('div', undefined, 'wbw-module-row-head');
            const left = el('label', undefined, 'checkbox_label');
            const chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.checked = it.selected;
            chk.disabled = !it.safe;
            chk.addEventListener('change', () => {
                it.selected = chk.checked;
                renderPanel();
            });
            left.append(chk, el('strong', `#${it.mesId} 楼`), el('small', it.tags.map(t => `<${t}>`).join(' ')));

            const badge = el('span', it.safe ? `✓ 可清 ${it.removedChars} 字` : '⚠ 已拦截', 'wbw-badge');
            badge.dataset.tone = it.safe ? 'ok' : 'warn';
            head.append(left, badge);
            row.append(head);

            if (!it.safe) {
                row.append(el('small', `跳过原因：${it.skipReason}`, 'wbw-cot-warn-text'));
            } else {
                row.append(el('small', `删后正文开头：${it.remainingPreview}…`, 'wbw-cot-keep'));
            }

            const det = el('details', undefined, 'wbw-cot-details');
            det.append(el('summary', '展开查看待删标签内容'));
            det.append(el('pre', it.removedPreview || '（未闭合标签，已拒绝截取）', 'wbw-content'));
            row.append(det);
            listWrap.append(row);
        }
        resCard.append(listWrap);

        const execRow = el('div', undefined, 'wbw-actions');
        const backupBtn = el('button', '导出清理前备份（JSON）', 'menu_button');
        backupBtn.type = 'button';
        backupBtn.disabled = selectedSafe.length === 0;
        backupBtn.addEventListener('click', () => {
            const payload = buildBackupJsonPayload(scanResult, selectedSafe.map(x => x.mesId));
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `wbw-cot-backup-${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            setStatus(`已导出 ${payload.entryCount} 楼的清理前 JSON 备份。`);
        });

        const applyBtn = el('button', `清理已选（${selectedSafe.length} 楼）`, 'menu_button wbw-cot-danger');
        applyBtn.type = 'button';
        applyBtn.dataset.cotApply = '';
        applyBtn.disabled = selectedSafe.length === 0;
        applyBtn.addEventListener('click', () => openConfirmCleanupDialog(selectedSafe));
        execRow.append(backupBtn, applyBtn);
        resCard.append(execRow);

        panel.append(resCard);
    }

    renderPanel();

    function unmount() {
        disposed = true;
        closeDialog();
        panel?.remove();
    }

    modCtx.signal.addEventListener('abort', unmount, { once: true });

    return {
        element: panel,
        getSettings: () => settings,
        runScan,
        onPopupOpen: () => renderPanel(),
        unmount,
    };
}

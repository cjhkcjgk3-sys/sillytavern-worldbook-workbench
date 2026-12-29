import { clampPopupSize } from '../../core/popup-shell.js';
import {
    buildDiffSummary,
    createUndoStore,
    extractSourcePlan,
    inspectXmlWrapper,
    isSameRef,
    normalizeSettings,
    rankCandidates,
    readPinnedSource,
    resolveSingleText,
    writePinnedSource,
} from './core.js';
import {
    collectPresetCandidates,
    collectWorldbookCandidates,
    createShardHttpClient,
    readEntryContent,
    replacePresetPrompt,
    replaceWorldbookEntry,
    undoReplaceRecord,
} from './adapters.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function candidateId(c) {
    return `${c.kind}::${c.targetName}::${c.entryKey}`;
}

function candidateLabel(c) {
    const kindText = c.kind === 'preset' ? '预设' : (c.isShard ? '分片书' : '世界书');
    return `[${kindText}] ${c.targetName} → ${c.title || c.entryKey}`;
}

function readViewport() {
    const vv = globalThis.visualViewport;
    return {
        width: Math.round(vv?.width || globalThis.innerWidth || 390),
        height: Math.round(vv?.height || globalThis.innerHeight || 640),
    };
}

function pickDefaultWorldbook(ctx, cfg, worldbook) {
    const names = worldbook?.getNames?.() || [];
    if (!names.length) return '';
    if (cfg.lastWorldbook && names.includes(cfg.lastWorldbook)) return cfg.lastWorldbook;
    const pinned = readPinnedSource(ctx?.chatMetadata);
    if (pinned?.kind === 'worldbook' && names.includes(pinned.targetName)) return pinned.targetName;
    const charBook = ctx?.characters?.[ctx?.characterId]?.data?.extensions?.world;
    if (charBook && names.includes(charBook)) return charBook;
    return names[0];
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    if (hasDom) modCtx.loadStyle(new URL('./style.css', import.meta.url).href);

    const rawCfg = modCtx.getModuleSettings();
    const cfg = Object.assign(rawCfg, normalizeSettings(rawCfg));
    const storage = modCtx.hostApis?.storage ?? globalThis.localStorage;
    const floorBar = modCtx.hostApis?.floorBar ?? null;
    const worldbook = modCtx.worldbook;
    const getCtx = () => modCtx.getHostContext();

    const getHeaders = () => {
        const c = getCtx();
        return typeof c?.getRequestHeaders === 'function'
            ? c.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
    };
    const shardClient = createShardHttpClient({
        fetchImpl: modCtx.hostApis?.shardStoreFetchImpl ?? null,
        getHeaders,
    });
    const undoStore = createUndoStore({
        storage,
        maxEntries: cfg.maxUndoEntries,
        maxBytes: cfg.maxUndoBytes,
    });

    let panel = null;
    let activeOverlay = null;
    let toastNode = null;
    let toastTimer = null;
    let statusText = '';
    const bookCache = new Map();

    function saveCfg() {
        modCtx.saveSettings?.();
        floorBar?.scheduleRender?.(0);
    }

    function clearToast() {
        if (toastTimer !== null) {
            globalThis.clearTimeout(toastTimer);
            toastTimer = null;
        }
        toastNode?.remove();
        toastNode = null;
    }

    function showToast(msg, { tone = 'info', undoRecord = null, undoBatchId = null, durationMs = 7000 } = {}) {
        statusText = msg;
        const st = panel?.querySelector('[data-cr-status]');
        if (st) st.textContent = msg;
        if (!hasDom) return;
        clearToast();
        const node = el('div', 'wbw-cr-toast');
        node.dataset.tone = tone;
        node.setAttribute('role', 'status');
        node.append(el('span', '', msg));
        if (undoRecord || undoBatchId) {
            const btn = el('button', 'menu_button', '撤销');
            btn.type = 'button';
            btn.addEventListener('click', async () => {
                clearToast();
                if (undoBatchId) await handleUndoBatch(undoBatchId);
                else await handleUndoLatest(undoRecord.id);
            });
            node.append(btn);
        }
        const x = el('button', 'menu_button', '×');
        x.type = 'button';
        x.setAttribute('aria-label', '关闭提示');
        x.addEventListener('click', clearToast);
        node.append(x);
        document.body.append(node);
        toastNode = node;
        if (durationMs > 0) toastTimer = globalThis.setTimeout(clearToast, durationMs);
    }

    function closeOverlay() {
        activeOverlay?.cleanup?.();
        activeOverlay?.backdrop?.remove();
        activeOverlay = null;
    }

    async function loadCandidates({ includePreset = true, bookName = '', forceReloadBook = false } = {}) {
        const c = getCtx();
        const all = [];
        const presetManager = c?.getPresetManager?.('openai') ?? null;
        if (includePreset) {
            const p = collectPresetCandidates(presetManager);
            all.push(...p.candidates);
        }
        const targetBook = String(bookName ?? '').trim();
        if (targetBook && worldbook?.read) {
            if (forceReloadBook || !bookCache.has(targetBook)) {
                const data = await worldbook.read(targetBook);
                bookCache.set(targetBook, data);
            }
            all.push(...collectWorldbookCandidates(targetBook, bookCache.get(targetBook)));
        }
        return { all, presetManager };
    }

    async function handleUndoLatest(targetId = null) {
        const record = targetId ? undoStore.popById(targetId) : undoStore.popLatest();
        if (!record) {
            showToast('暂无可撤销的替换记录。', { tone: 'warn', durationMs: 3500 });
            return;
        }
        const c = getCtx();
        const res = await undoReplaceRecord({
            record,
            worldbook,
            shardClient,
            presetManager: c?.getPresetManager?.('openai') ?? null,
            fetchImpl: modCtx.hostApis?.presetFetchImpl ?? null,
            getHeaders,
        });
        if (res.ok) {
            bookCache.delete(record.targetName);
            showToast(`已撤销：${candidateLabel(record)} 已恢复原文。`, { durationMs: 4500 });
            renderPanel();
        } else {
            // Keep record so user can retry after fixing transient error.
            undoStore.push({
                batchId: record.batchId,
                kind: record.kind,
                targetName: record.targetName,
                entryKey: record.entryKey,
                title: record.title,
                isShard: record.isShard,
                shardBookId: record.shardBookId,
                oldContent: record.oldContent,
                oldHash: record.oldHash,
                newHash: record.newHash,
            });
            showToast(res.error || '撤销失败。', { tone: 'warn', durationMs: 5500 });
        }
    }

    async function handleUndoBatch(batchId) {
        const records = undoStore.popBatch(batchId).reverse();
        if (!records.length) {
            showToast('未找到该批次的撤销记录。', { tone: 'warn', durationMs: 3500 });
            return;
        }
        const c = getCtx();
        const presetManager = c?.getPresetManager?.('openai') ?? null;
        let okCount = 0;
        const failed = [];
        for (const rec of records) {
            const res = await undoReplaceRecord({
                record: rec,
                worldbook,
                shardClient,
                presetManager,
                fetchImpl: modCtx.hostApis?.presetFetchImpl ?? null,
                getHeaders,
            });
            if (res.ok) {
                okCount += 1;
                bookCache.delete(rec.targetName);
            } else {
                failed.push(rec.title || rec.entryKey);
                undoStore.push(rec);
            }
        }
        if (!failed.length) {
            showToast(`已整批撤销 ${okCount} 条修改，原文已恢复。`, { durationMs: 5000 });
        } else {
            showToast(`撤销完成 ${okCount} 条，失败 ${failed.length} 条：${failed.join('、')}`, { tone: 'warn', durationMs: 6500 });
        }
        renderPanel();
    }

    async function applySingle({ candidate, text, expectedHash, preserveShell, batchId = null }) {
        const c = getCtx();
        const presetManager = c?.getPresetManager?.('openai') ?? null;
        const loaded = await readEntryContent({ worldbook, shardClient, presetManager, ref: candidate });
        if (!loaded.ok) return loaded;

        const hashToCheck = expectedHash || loaded.hash;
        const wrapInfo = inspectXmlWrapper(loaded.content, text);
        const finalContent = preserveShell && wrapInfo.status === 'missing_in_new' && wrapInfo.canRestoreShell
            ? wrapInfo.restoredText
            : text;

        if (candidate.kind === 'preset') {
            return replacePresetPrompt({
                presetManager,
                fetchImpl: modCtx.hostApis?.presetFetchImpl ?? null,
                getHeaders,
                presetName: candidate.targetName,
                identifier: candidate.entryKey,
                expectedHash: hashToCheck,
                newContent: finalContent,
                undoStore,
                batchId,
            });
        }
        const res = await replaceWorldbookEntry({
            worldbook,
            shardClient,
            bookName: candidate.targetName,
            uid: candidate.entryKey,
            expectedHash: hashToCheck,
            newContent: finalContent,
            undoStore,
            batchId,
        });
        if (res.ok) bookCache.delete(candidate.targetName);
        return res;
    }

    function openQuotePicker() {
        if (!hasDom) return;
        closeOverlay();
        const c = getCtx();
        const backdrop = el('div', 'wbw-cr-backdrop');
        const modal = el('div', 'wbw-cr-modal');
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-label', '引用到聊天修改');

        const head = el('div', 'wbw-cr-head');
        head.append(el('h3', '', '引用设定到聊天修改'));
        const closeBtn = el('button', 'menu_button', '关闭');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeOverlay);
        head.append(closeBtn);

        const body = el('div', 'wbw-cr-body');
        body.append(el('div', 'wbw-cr-muted', '选定一条预设或世界书条目后会记为本聊天默认来源，点「替换进设定」时直接精确锁定。'));

        const controls = el('div', 'wbw-cr-row');
        const bookSel = el('select', 'text_pole');
        bookSel.setAttribute('aria-label', '选择世界书');
        bookSel.append(new Option('（不选世界书，仅看当前预设）', ''));
        const bookNames = worldbook?.getNames?.() || [];
        for (const name of bookNames) bookSel.append(new Option(name, name));
        bookSel.value = pickDefaultWorldbook(c, cfg, worldbook);

        const queryInput = el('input', 'text_pole');
        queryInput.type = 'search';
        queryInput.placeholder = '搜索标题、关键词或内容…';

        const listBox = el('div', '');
        listBox.style.display = 'flex';
        listBox.style.flexDirection = 'column';
        listBox.style.gap = '.4em';

        const insertCbLabel = el('label', 'wbw-cr-toggle');
        const insertCb = document.createElement('input');
        insertCb.type = 'checkbox';
        insertCb.checked = true;
        insertCbLabel.append(insertCb, el('span', '', '同时把原文（用反引号代码块包裹）填入输入框'));

        controls.append(bookSel, queryInput);
        body.append(controls, insertCbLabel, listBox);

        let allCands = [];
        let selectedCand = null;

        function renderList() {
            const q = queryInput.value.trim().toLowerCase();
            const filtered = allCands.filter(item => {
                if (!q) return true;
                return [item.title, item.targetName, ...item.keys, item.content].join(' ').toLowerCase().includes(q);
            }).slice(0, 30);
            listBox.replaceChildren();
            if (!filtered.length) {
                listBox.append(el('div', 'wbw-cr-muted', '没有匹配条目。'));
                return;
            }
            for (const item of filtered) {
                const btn = el('button', 'wbw-cr-cand');
                btn.type = 'button';
                btn.dataset.selected = String(selectedCand ? isSameRef(item, selectedCand) : false);
                btn.append(el('span', 'wbw-cr-cand-title', candidateLabel(item)));
                btn.append(el('span', 'wbw-cr-cand-meta', item.isShard ? '分片条目（读取时联网取正文）' : `${item.content.length} 字`));
                btn.addEventListener('click', () => {
                    selectedCand = item;
                    renderList();
                    confirmBtn.disabled = false;
                });
                listBox.append(btn);
            }
        }

        async function reload() {
            listBox.replaceChildren(el('div', 'wbw-cr-muted', '读取中…'));
            if (bookSel.value) {
                cfg.lastWorldbook = bookSel.value;
                saveCfg();
            }
            try {
                const { all } = await loadCandidates({ includePreset: true, bookName: bookSel.value, forceReloadBook: true });
                allCands = all;
                selectedCand = null;
                confirmBtn.disabled = true;
                renderList();
            } catch (err) {
                listBox.replaceChildren(el('div', 'wbw-cr-warn', err?.message || '读取条目失败。'));
            }
        }

        const footer = el('div', 'wbw-cr-footer');
        const cancelBtn = el('button', 'menu_button', '取消');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeOverlay);
        const confirmBtn = el('button', 'menu_button', '记住来源并引用');
        confirmBtn.type = 'button';
        confirmBtn.disabled = true;
        confirmBtn.addEventListener('click', async () => {
            if (!selectedCand) return;
            const liveCtx = getCtx();
            liveCtx.chatMetadata ??= {};
            writePinnedSource(liveCtx.chatMetadata, selectedCand);
            liveCtx.saveMetadataDebounced?.();
            if (insertCb.checked) {
                const loaded = await readEntryContent({
                    worldbook,
                    shardClient,
                    presetManager: liveCtx?.getPresetManager?.('openai') ?? null,
                    ref: selectedCand,
                });
                const textarea = document.querySelector('#send_textarea');
                if (loaded.ok && textarea) {
                    const snippet = `\`\`\`\n${loaded.content}\n\`\`\``;
                    textarea.value = textarea.value ? `${textarea.value}\n\n${snippet}` : snippet;
                    textarea.dispatchEvent(new Event('input', { bubbles: true }));
                } else if (!loaded.ok) {
                    showToast(`已锁定来源，但读取原文失败：${loaded.error}`, { tone: 'warn', durationMs: 5500 });
                    closeOverlay();
                    return;
                }
            }
            showToast(`已锁定本聊天修改来源：${candidateLabel(selectedCand)}`, { durationMs: 4500 });
            closeOverlay();
            renderPanel();
        });
        footer.append(cancelBtn, confirmBtn);

        modal.append(head, body, footer);
        backdrop.append(modal);
        backdrop.addEventListener('click', e => { if (e.target === backdrop) closeOverlay(); });
        document.body.append(backdrop);
        activeOverlay = { backdrop, cleanup: () => {} };

        bookSel.addEventListener('change', () => { void reload(); });
        queryInput.addEventListener('input', renderList);
        void reload();
    }

    function openReplaceModal({ mesId, message }) {
        if (!hasDom) return;
        if (!cfg.singleEnabled && !cfg.batchEnabled) {
            showToast('请先在工作台启用「单条整条替换」或「多块识别与批量替换」。', { tone: 'warn' });
            return;
        }
        closeOverlay();

        const c = getCtx();
        const rawText = String(message?.mes ?? '');
        const plan = extractSourcePlan(rawText, { preferCodeBlock: cfg.preferCodeBlock });
        const pinnedRef = readPinnedSource(c?.chatMetadata);

        let viewMode = 'single';
        if (cfg.batchEnabled && plan.hasMultiple) viewMode = 'batch';
        else if (!cfg.singleEnabled && cfg.batchEnabled) viewMode = 'batch';
        let sourceMode = plan.defaultMode;
        let query = '';
        let allCandidates = [];
        let selectedSingle = null;
        let selectedEntryPreview = null; // { content, hash, isShard, error }
        let preserveShellSingle = cfg.preserveOuterXml;
        let batchItems = []; // [{ block, checked, candidate, preserveShell }]
        let busy = false;
        let previewReqSeq = 0;

        const backdrop = el('div', 'wbw-cr-backdrop');
        const modal = el('div', 'wbw-cr-modal');
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-label', '替换进设定');

        const syncSize = () => {
            const vp = readViewport();
            modal.style.setProperty('--wbw-vvh', `${vp.height}px`);
            const clamped = clampPopupSize({ width: 640, height: Math.round(vp.height * 0.88) }, vp);
            if (clamped) modal.style.maxHeight = `${clamped.height}px`;
        };
        syncSize();
        const onVpResize = () => syncSize();
        globalThis.visualViewport?.addEventListener?.('resize', onVpResize);
        globalThis.addEventListener?.('resize', onVpResize);

        const head = el('div', 'wbw-cr-head');
        head.append(el('h3', '', `替换进设定 · #${mesId} 楼`));
        const quoteQuickBtn = el('button', 'menu_button', '更换引用');
        quoteQuickBtn.type = 'button';
        quoteQuickBtn.addEventListener('click', openQuotePicker);
        const closeBtn = el('button', 'menu_button', '×');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.addEventListener('click', closeOverlay);
        const headRight = el('div', 'wbw-cr-row');
        headRight.append(quoteQuickBtn, closeBtn);
        head.append(headRight);

        const body = el('div', 'wbw-cr-body');
        const modeBar = el('div', 'wbw-cr-tabs');
        const srcBar = el('div', 'wbw-cr-tabs');
        const filterRow = el('div', 'wbw-cr-row');
        const bookSel = el('select', 'text_pole');
        bookSel.setAttribute('aria-label', '选择目标世界书');
        bookSel.append(new Option('仅看当前预设', ''));
        for (const name of (worldbook?.getNames?.() || [])) bookSel.append(new Option(name, name));
        bookSel.value = pickDefaultWorldbook(c, cfg, worldbook);

        const searchInput = el('input', 'text_pole');
        searchInput.type = 'search';
        searchInput.placeholder = '筛选条目（标题/关键词）…';
        filterRow.append(bookSel, searchInput);

        const contentArea = el('div', '');
        contentArea.style.display = 'flex';
        contentArea.style.flexDirection = 'column';
        contentArea.style.gap = '.55em';

        const statusNode = el('div', 'wbw-cr-status');
        statusNode.setAttribute('role', 'status');

        body.append(modeBar, srcBar, filterRow, contentArea, statusNode);

        const footer = el('div', 'wbw-cr-footer');
        const cancelBtn = el('button', 'menu_button', '取消');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeOverlay);
        const undoBtn = el('button', 'menu_button', '撤销上次');
        undoBtn.type = 'button';
        undoBtn.disabled = !undoStore.latest();
        undoBtn.addEventListener('click', async () => {
            if (busy) return;
            busy = true;
            undoBtn.disabled = true;
            try {
                await handleUndoLatest();
                undoBtn.disabled = !undoStore.latest();
                if (selectedSingle) void refreshSinglePreview();
            } finally {
                busy = false;
            }
        });
        const confirmBtn = el('button', 'menu_button', '确认替换');
        confirmBtn.type = 'button';
        confirmBtn.disabled = true;
        footer.append(cancelBtn, undoBtn, confirmBtn);

        modal.append(head, body, footer);
        backdrop.append(modal);
        backdrop.addEventListener('click', e => { if (e.target === backdrop) closeOverlay(); });
        document.body.append(backdrop);
        activeOverlay = {
            backdrop,
            cleanup: () => {
                globalThis.visualViewport?.removeEventListener?.('resize', onVpResize);
                globalThis.removeEventListener?.('resize', onVpResize);
            },
        };

        function currentSingleText() {
            return resolveSingleText(plan, sourceMode);
        }

        function filteredCandidates() {
            const q = query.trim().toLowerCase();
            if (!q) return allCandidates;
            return allCandidates.filter(item => [item.title, item.targetName, ...item.keys, item.content].join(' ').toLowerCase().includes(q));
        }

        function initBatchItems() {
            const pool = allCandidates;
            batchItems = plan.multiBlocks.map((block, idx) => {
                const ranked = rankCandidates(block.content, pool, { pinnedRef: idx === 0 ? pinnedRef : null, limit: 5 });
                const top = ranked[0]?.candidate ?? null;
                return {
                    block,
                    ranked,
                    checked: Boolean(top),
                    candidate: top,
                    preserveShell: cfg.preserveOuterXml,
                };
            });
        }

        async function refreshSinglePreview() {
            const seq = ++previewReqSeq;
            if (!selectedSingle) {
                selectedEntryPreview = null;
                renderContent();
                return;
            }
            selectedEntryPreview = { loading: true };
            renderContent();
            try {
                const loaded = await readEntryContent({
                    worldbook,
                    shardClient,
                    presetManager: getCtx()?.getPresetManager?.('openai') ?? null,
                    ref: selectedSingle,
                });
                if (seq !== previewReqSeq) return;
                selectedEntryPreview = loaded.ok ? loaded : { error: loaded.error };
            } catch (err) {
                if (seq !== previewReqSeq) return;
                selectedEntryPreview = { error: err?.message || '读取条目正文失败。' };
            }
            renderContent();
        }

        function renderBars() {
            modeBar.replaceChildren();
            if (cfg.singleEnabled && cfg.batchEnabled && plan.hasMultiple) {
                const sBtn = el('button', 'wbw-cr-tab', '单条替换');
                sBtn.type = 'button';
                sBtn.setAttribute('aria-pressed', String(viewMode === 'single'));
                sBtn.addEventListener('click', () => { viewMode = 'single'; renderAll(); });
                const bBtn = el('button', 'wbw-cr-tab', `多块批量 (${plan.multiBlocks.length})`);
                bBtn.type = 'button';
                bBtn.setAttribute('aria-pressed', String(viewMode === 'batch'));
                bBtn.addEventListener('click', () => { viewMode = 'batch'; renderAll(); });
                modeBar.append(sBtn, bBtn);
            }
            modeBar.hidden = modeBar.childElementCount === 0;

            srcBar.replaceChildren();
            if (viewMode === 'single') {
                const modes = [
                    { id: 'code', label: plan.codeBlocks.length ? `仅代码块 (${plan.codeBlocks.length})` : '仅代码块（无）', disabled: !plan.codeBlocks.length },
                    { id: 'visible', label: '可见正文', disabled: false },
                    { id: 'raw', label: '整条原文', disabled: false },
                ];
                for (const m of modes) {
                    const btn = el('button', 'wbw-cr-tab', m.label);
                    btn.type = 'button';
                    btn.disabled = m.disabled;
                    btn.setAttribute('aria-pressed', String(sourceMode === m.id));
                    btn.addEventListener('click', () => {
                        sourceMode = m.id;
                        const ranked = rankCandidates(currentSingleText(), filteredCandidates(), { pinnedRef, limit: 5 });
                        selectedSingle = ranked[0]?.candidate ?? selectedSingle;
                        renderAll();
                        void refreshSinglePreview();
                    });
                    srcBar.append(btn);
                }
            }
            srcBar.hidden = srcBar.childElementCount === 0;
        }

        function renderContent() {
            contentArea.replaceChildren();
            if (viewMode === 'batch') {
                if (!plan.hasMultiple) {
                    contentArea.append(el('div', 'wbw-cr-muted', '当前回复未检测到 2 个及以上反引号代码块或独立标签块。如需单条替换，请在模块设置开启「单条整条替换」。'));
                    confirmBtn.disabled = true;
                    confirmBtn.textContent = '确认替换';
                    return;
                }
                const sourceHint = plan.codeBlocks.length >= 2 ? '已按反引号代码块自动拆分，忽略周边解说。' : '未检测到多段代码块，已按顶层独立 XML 标签拆块。';
                contentArea.append(el('div', 'wbw-cr-muted', sourceHint));

                for (const item of batchItems) {
                    const card = el('div', 'wbw-cr-card');
                    const topRow = el('div', 'wbw-cr-row');
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.checked = item.checked;
                    cb.addEventListener('change', () => {
                        item.checked = cb.checked;
                        updateConfirmState();
                    });
                    const tagText = item.block.outerXmlTag ? ` <${item.block.outerXmlTag}>` : (item.block.lang ? ` [${item.block.lang}]` : '');
                    topRow.append(cb, el('strong', '', `块 #${item.block.index + 1}${tagText} · ${item.block.content.length} 字`));
                    card.append(topRow);
                    card.append(el('div', 'wbw-cr-preview', item.block.preview));

                    const sel = el('select', 'text_pole');
                    sel.append(new Option('（跳过，不替换）', ''));
                    const seen = new Set();
                    for (const r of item.ranked) {
                        const cid = candidateId(r.candidate);
                        seen.add(cid);
                        sel.append(new Option(`${candidateLabel(r.candidate)}（${r.reasons.slice(0, 2).join(' · ')}）`, cid));
                    }
                    for (const cand of filteredCandidates().slice(0, 40)) {
                        const cid = candidateId(cand);
                        if (seen.has(cid)) continue;
                        sel.append(new Option(candidateLabel(cand), cid));
                    }
                    sel.value = item.candidate ? candidateId(item.candidate) : '';
                    sel.addEventListener('change', () => {
                        item.candidate = allCandidates.find(x => candidateId(x) === sel.value) ?? null;
                        item.checked = Boolean(item.candidate);
                        cb.checked = item.checked;
                        updateConfirmState();
                    });
                    card.append(sel);

                    if (item.candidate && !item.candidate.isShard && item.candidate.content) {
                        const wrap = inspectXmlWrapper(item.candidate.content, item.block.content);
                        if (wrap.status === 'missing_in_new' && wrap.canRestoreShell) {
                            const w = el('label', 'wbw-cr-warn wbw-cr-toggle');
                            const wcb = document.createElement('input');
                            wcb.type = 'checkbox';
                            wcb.checked = item.preserveShell;
                            wcb.addEventListener('change', () => { item.preserveShell = wcb.checked; });
                            w.append(wcb, el('span', '', `原条目有 <${wrap.oldTag}> 外壳，新块缺失，勾选自动补回`));
                            card.append(w);
                        }
                    }
                    contentArea.append(card);
                }
                updateConfirmState();
                return;
            }

            // Single mode
            const newText = currentSingleText();
            if (!newText) {
                contentArea.append(el('div', 'wbw-cr-warn', '提取出的正文为空，已禁用替换。可切换上方来源重试。'));
                confirmBtn.disabled = true;
                confirmBtn.textContent = '确认替换';
                return;
            }
            const pool = filteredCandidates();
            const ranked = rankCandidates(newText, pool, { pinnedRef, limit: 5 });
            const listCard = el('div', 'wbw-cr-card');
            listCard.append(el('div', 'wbw-cr-muted', ranked.length ? '最匹配的候选条目（点击切换）：' : '暂无自动匹配候选，可切换世界书或输入关键词筛选。'));
            for (const r of ranked) {
                const btn = el('button', 'wbw-cr-cand');
                btn.type = 'button';
                btn.dataset.selected = String(selectedSingle ? isSameRef(r.candidate, selectedSingle) : false);
                btn.append(el('span', 'wbw-cr-cand-title', candidateLabel(r.candidate)));
                btn.append(el('span', 'wbw-cr-cand-meta', r.reasons.join(' · ')));
                btn.addEventListener('click', () => {
                    selectedSingle = r.candidate;
                    void refreshSinglePreview();
                });
                listCard.append(btn);
            }
            if (query.trim() && pool.length > ranked.length) {
                for (const cand of pool.slice(0, 10)) {
                    if (ranked.some(r => isSameRef(r.candidate, cand))) continue;
                    const btn = el('button', 'wbw-cr-cand');
                    btn.type = 'button';
                    btn.dataset.selected = String(selectedSingle ? isSameRef(cand, selectedSingle) : false);
                    btn.append(el('span', 'wbw-cr-cand-title', candidateLabel(cand)));
                    btn.append(el('span', 'wbw-cr-cand-meta', '搜索结果'));
                    btn.addEventListener('click', () => {
                        selectedSingle = cand;
                        void refreshSinglePreview();
                    });
                    listCard.append(btn);
                }
            }
            contentArea.append(listCard);

            const previewCard = el('div', 'wbw-cr-card');
            if (!selectedSingle) {
                previewCard.append(el('div', 'wbw-cr-muted', '请选择一个目标条目查看预览。'));
            } else if (selectedEntryPreview?.loading) {
                previewCard.append(el('div', 'wbw-cr-muted', '正在读取目标条目原文…'));
            } else if (selectedEntryPreview?.error) {
                previewCard.append(el('div', 'wbw-cr-warn', selectedEntryPreview.error));
            } else if (selectedEntryPreview?.content !== undefined) {
                const wrap = inspectXmlWrapper(selectedEntryPreview.content, newText);
                const finalText = preserveShellSingle && wrap.status === 'missing_in_new' && wrap.canRestoreShell
                    ? wrap.restoredText
                    : newText;
                const diff = buildDiffSummary(selectedEntryPreview.content, finalText);
                previewCard.append(el('strong', '', `预览：${candidateLabel(selectedSingle)}`));
                const sign = diff.deltaChars >= 0 ? `+${diff.deltaChars}` : `${diff.deltaChars}`;
                previewCard.append(el('div', 'wbw-cr-muted', `字数 ${diff.oldChars} → ${diff.newChars}（${sign}） · 新增 ${diff.addedLines} 行 / 删改 ${diff.removedLines} 行${selectedEntryPreview.isShard ? ' · 分片单条原子写入' : ''}`));
                if (wrap.status === 'missing_in_new' && wrap.canRestoreShell) {
                    const w = el('label', 'wbw-cr-warn wbw-cr-toggle');
                    const wcb = document.createElement('input');
                    wcb.type = 'checkbox';
                    wcb.checked = preserveShellSingle;
                    wcb.addEventListener('change', () => {
                        preserveShellSingle = wcb.checked;
                        renderContent();
                    });
                    w.append(wcb, el('span', '', `原条目包着 <${wrap.oldTag}> 外壳，新内容缺失；勾选保留原头尾标签`));
                    previewCard.append(w);
                } else if (wrap.status === 'tag_mismatch') {
                    previewCard.append(el('div', 'wbw-cr-warn', `注意：原外层标签是 <${wrap.oldTag}>，新内容是 <${wrap.newTag}>，请核对是否选错条目。`));
                } else if (wrap.status === 'added_in_new') {
                    previewCard.append(el('div', 'wbw-cr-muted', `提示：原条目无外层标签，新内容包含 <${wrap.newTag}>。`));
                }
                if (diff.identical) {
                    previewCard.append(el('div', 'wbw-cr-muted', '内容与原文完全一致，无需写入。'));
                }
                previewCard.append(el('div', 'wbw-cr-muted', `新内容摘要：${diff.previewNew}`));
            }
            contentArea.append(previewCard);
            updateConfirmState();
        }

        function updateConfirmState() {
            if (busy) {
                confirmBtn.disabled = true;
                return;
            }
            if (viewMode === 'batch') {
                const selected = batchItems.filter(i => i.checked && i.candidate);
                const seenTargets = new Set();
                const dupTitles = [];
                for (const item of selected) {
                    const cid = candidateId(item.candidate);
                    if (seenTargets.has(cid)) dupTitles.push(item.candidate.title || item.candidate.entryKey);
                    else seenTargets.add(cid);
                }
                if (dupTitles.length) {
                    statusNode.textContent = `拦截：多个已勾选块指向同一条目（${[...new Set(dupTitles)].join('、')}），请取消重复项或改选其他条目。`;
                    confirmBtn.textContent = '目标重复，请调整';
                    confirmBtn.disabled = true;
                } else {
                    if (statusNode.textContent.startsWith('拦截：多个已勾选块')) statusNode.textContent = '';
                    const count = selected.length;
                    confirmBtn.textContent = count ? `确认替换已勾选 (${count})` : '确认替换';
                    confirmBtn.disabled = count === 0;
                }
            } else {
                const newText = currentSingleText();
                const ready = Boolean(newText && selectedSingle && selectedEntryPreview && !selectedEntryPreview.loading && !selectedEntryPreview.error && selectedEntryPreview.content !== undefined);
                confirmBtn.textContent = '确认替换';
                confirmBtn.disabled = !ready;
            }
        }

        function renderAll() {
            renderBars();
            renderContent();
        }

        async function loadTargets(forceReload = false) {
            statusNode.textContent = '正在加载候选条目…';
            if (bookSel.value) {
                cfg.lastWorldbook = bookSel.value;
                saveCfg();
            }
            try {
                const { all } = await loadCandidates({ includePreset: true, bookName: bookSel.value, forceReloadBook: forceReload });
                allCandidates = all;
                initBatchItems();
                const ranked = rankCandidates(currentSingleText(), filteredCandidates(), { pinnedRef, limit: 5 });
                selectedSingle = ranked[0]?.candidate ?? null;
                statusNode.textContent = all.length ? '' : '当前没有可用的预设或世界书条目。';
                renderAll();
                if (viewMode === 'single' && selectedSingle) void refreshSinglePreview();
            } catch (err) {
                statusNode.textContent = err?.message || '读取候选条目失败。';
            }
        }

        confirmBtn.addEventListener('click', async () => {
            if (busy) return;
            busy = true;
            confirmBtn.disabled = true;
            statusNode.textContent = '正在写入并校验…';
            try {
                if (viewMode === 'batch') {
                    const selected = batchItems.filter(i => i.checked && i.candidate);
                    const seenTargets = new Set();
                    for (const item of selected) {
                        const cid = candidateId(item.candidate);
                        if (seenTargets.has(cid)) {
                            statusNode.textContent = `拦截：多个已勾选块指向同一条目（${item.candidate.title || item.candidate.entryKey}），请调整后再替换。`;
                            return;
                        }
                        seenTargets.add(cid);
                    }
                    const batchId = `batch_${Date.now()}`;
                    let okCount = 0;
                    const errs = [];
                    for (const item of selected) {
                        const res = await applySingle({
                            candidate: item.candidate,
                            text: item.block.content,
                            expectedHash: null,
                            preserveShell: item.preserveShell,
                            batchId,
                        });
                        if (res.ok) okCount += 1;
                        else errs.push(`${item.candidate.title}：${res.error}`);
                    }
                    if (!errs.length) {
                        closeOverlay();
                        showToast(`已批量替换 ${okCount} 条设定。`, { undoBatchId: batchId, durationMs: 9000 });
                        renderPanel();
                    } else {
                        statusNode.textContent = `成功 ${okCount} 条，失败 ${errs.length} 条：${errs.join('；')}`;
                        showToast(`批量替换部分失败（成功 ${okCount} / 失败 ${errs.length}）`, { tone: 'warn', undoBatchId: okCount ? batchId : null, durationMs: 8000 });
                        undoBtn.disabled = !undoStore.latest();
                    }
                } else {
                    const newText = currentSingleText();
                    const res = await applySingle({
                        candidate: selectedSingle,
                        text: newText,
                        expectedHash: selectedEntryPreview?.hash || null,
                        preserveShell: preserveShellSingle,
                    });
                    if (res.ok) {
                        const refHint = res.relatedRefs > 0 ? `；另有 ${res.relatedRefs} 条引用该名称` : '';
                        const msg = res.unchanged
                            ? `内容无变化：${candidateLabel(selectedSingle)}`
                            : `已替换并核验：${candidateLabel(selectedSingle)}${refHint}`;
                        closeOverlay();
                        showToast(msg, { undoRecord: res.undoMeta?.item || null, durationMs: 8500 });
                        renderPanel();
                    } else {
                        statusNode.textContent = res.error || '替换失败。';
                        if (res.conflict) void refreshSinglePreview();
                    }
                }
            } catch (err) {
                statusNode.textContent = err?.message || '替换时发生异常。';
            } finally {
                busy = false;
                updateConfirmState();
            }
        });

        bookSel.addEventListener('change', () => { void loadTargets(true); });
        searchInput.addEventListener('input', () => {
            query = searchInput.value;
            renderContent();
        });
        void loadTargets(false);
    }

    function renderPanel() {
        if (!panel) return;
        panel.replaceChildren();

        const toggles = el('div', 'wbw-cr-toggle-list');
        const makeToggle = (key, label) => {
            const lab = el('label', 'wbw-cr-toggle');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = Boolean(cfg[key]);
            cb.dataset.crToggle = key;
            cb.addEventListener('change', () => {
                cfg[key] = cb.checked;
                saveCfg();
                renderPanel();
            });
            lab.append(cb, el('span', '', label));
            return lab;
        };
        toggles.append(
            makeToggle('singleEnabled', '单条整条替换（1 楼改 1 条，原地两步回填）'),
            makeToggle('batchEnabled', '多块识别与批量替换（1 楼多块自动拆开勾选）'),
            makeToggle('preferCodeBlock', '有反引号代码块时默认只提取代码块（避开无关解说）'),
            makeToggle('preserveOuterXml', '原条目有外层 XML 标签而新内容缺失时，默认保留原外壳'),
        );
        panel.append(toggles);

        if (!cfg.singleEnabled && !cfg.batchEnabled) {
            panel.append(el('div', 'wbw-cr-warn', '两个模式都已关闭，楼层上的「替换进设定」按钮已自动隐藏。'));
        }

        const pinned = readPinnedSource(getCtx()?.chatMetadata);
        panel.append(el('div', 'wbw-cr-muted', pinned ? `当前聊天引用来源：${candidateLabel(pinned)}` : '当前聊天尚未锁定引用来源（打开时自动按标签与文本重合列候选）。'));

        const actions = el('div', 'wbw-cr-row');
        const quoteBtn = el('button', 'menu_button', '引用到聊天修改');
        quoteBtn.type = 'button';
        quoteBtn.addEventListener('click', openQuotePicker);
        const latestUndo = undoStore.latest();
        const undoLabel = latestUndo
            ? (latestUndo.batchId
                ? `撤销上次（${latestUndo.title || latestUndo.entryKey} · 批次单条）`
                : `撤销上次（${latestUndo.title || latestUndo.entryKey}）`)
            : '暂无可撤销记录';
        const undoBtn = el('button', 'menu_button', undoLabel);
        undoBtn.type = 'button';
        undoBtn.disabled = !latestUndo;
        undoBtn.addEventListener('click', () => { void handleUndoLatest(); });
        actions.append(quoteBtn, undoBtn);
        panel.append(actions);

        const st = el('div', 'wbw-cr-status', statusText);
        st.dataset.crStatus = '';
        panel.append(st);

        panel.append(el('div', 'wbw-cr-muted', '提示：预设一期仅开放 Chat Completion（openai）预设的提示词条目；撤销快照仅存浏览器本地（最多 5 份 / 单份 512 KB），不写入 settings.json。'));
    }

    if (hasDom) {
        panel = el('div', 'wbw-cr-panel');
        panel.dataset.modulePanel = modCtx.id;
        renderPanel();
        modCtx.mountPanel(panel);
    }

    if (floorBar?.registerProvider) {
        floorBar.registerProvider(modCtx.id, ({ mesId, message }) => {
            if (!cfg.singleEnabled && !cfg.batchEnabled) return null;
            if (!message || message.is_user || message.is_system) return null;
            const text = String(message.mes ?? '').trim();
            if (!text) return null;
            return {
                label: '替换进设定',
                title: '提取本楼内容（优先反引号代码块），匹配并替换进预设或世界书',
                onClick: () => openReplaceModal({ mesId, message }),
            };
        }, modCtx.signal);
    }

    return {
        element: panel,
        onPopupOpen: renderPanel,
        unmount() {
            closeOverlay();
            clearToast();
            panel?.remove();
        },
    };
}

import {
    buildFlatPreviewList,
    buildRecentScanText,
    createPortraitSessionTracker,
    emptyManifest,
    filterAndSortCharacters,
    findCharacterForImport,
    formatBatchRosterName,
    injectEphemeralPortraits,
    listWorksFromManifest,
    makeSafeId,
    matchCharacterForBatchName,
    normalizeSettings,
    parseAliasesInput,
    parsePortraitFilename,
    resolveEffectiveSkinId,
    SETTINGS_STORAGE_KEY,
    SKIN_PREF_STORAGE_KEY,
    stripCommonRootFolder,
} from './core.js';
import { decodeImageBlob, preprocessPortraitBlob, preprocessPortraitImage } from './preprocess.js';
import {
    reviewScope, reviewQueue, REVIEW_STORAGE_KEY, SKIN_REVIEW_KEY,
    clearReviewState,
    formatReviewReport,
    getCharacterReviewSummary,
    getReviewMark,
    loadReviewState,
    saveReviewState,
    setReviewMark,
    summarizeReview,
} from './review.js';
import { createPortraitStorage } from './storage.js';
import { createPortraitViewer } from './viewer.js';
import { parseZipEntries } from './zip-reader.js';

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(2)} MB`;
}

function scopeOf(c) {
    if (!c) return '';
    return JSON.stringify([
        c.groupId ?? null,
        c.groupId ? null : c.characters?.[c.characterId]?.avatar ?? null,
        c.getCurrentChatId?.() ?? c.chatId ?? null,
    ]);
}

function readJsonStorage(storage, key, fallback) {
    try {
        const raw = storage?.getItem?.(key);
        if (!raw) return fallback;
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function writeJsonStorage(storage, key, value) {
    try {
        storage?.setItem?.(key, JSON.stringify(value));
    } catch {
        // ignore quota errors
    }
}

const REASON_LABELS = Object.freeze({
    first_seen: '首次登场',
    skin_changed: '切换皮肤',
    manual_resend: '手动补发',
    always_mentioned: '每次提及',
});

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const localStore = modCtx.hostApis?.storage ?? globalThis.localStorage;
    const floorBar = modCtx.hostApis?.floorBar ?? null;
    const portraitsBridge = modCtx.hostApis?.portraitsBridge ?? null;
    const openModuleTab = modCtx.hostApis?.openModuleTab ?? null;
    const ctx = () => modCtx.getHostContext();

    let galleryQuery = '';
    let galleryWork = '';
    let galleryView = 'grid'; // 'grid' | 'list'
    let galleryPage = 1;
    let reviewKey = SKIN_REVIEW_KEY;
    let reviewState = loadReviewState(localStore, reviewKey);
    let reportEntries = [];
    let queueFilter = 'pending';
    let reviewBarOpen = false;
    let reviewClearArmed = false;
    let reviewClearTimer = null;
    const PAGE_SIZE = 24;

    let settings = normalizeSettings(readJsonStorage(localStore, SETTINGS_STORAGE_KEY, {}));
    const tracker = createPortraitSessionTracker({
        skinPrefs: readJsonStorage(localStore, SKIN_PREF_STORAGE_KEY, {}),
        onSkinPrefsChange: prefs => writeJsonStorage(localStore, SKIN_PREF_STORAGE_KEY, prefs),
    });

    let storage = null;
    let manifest = emptyManifest();
    let statusText = '';
    let lastAttachSummary = '本会话尚未附带过立绘。';
    let lastPromptDryRun = false;
    let activeModal = null;
    let modalKeyHandler = null;
    let modalDisposeFn = null;
    let sendToast = null;
    let sendToastTimer = null;
    let initError = '';
    let disposed = false;

    function clearSendToast() {
        if (sendToastTimer !== null) {
            globalThis.clearTimeout(sendToastTimer);
            sendToastTimer = null;
        }
        sendToast?.remove();
        sendToast = null;
    }

    function showSendToast(text, { tone = 'ok', durationMs = 6000 } = {}) {
        if (!hasDom || !settings.showSendToast) return;
        clearSendToast();
        const toast = el('div', undefined, 'wbw-cp-toast');
        toast.dataset.tone = tone;
        toast.setAttribute('role', 'status');
        toast.append(el('span', text));
        const closeBtn = el('button', '×', 'menu_button');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', '关闭提示');
        closeBtn.addEventListener('click', clearSendToast);
        toast.append(closeBtn);

        const formRect = document.querySelector('#form_sheld')?.getBoundingClientRect?.();
        const vh = window.visualViewport?.height || window.innerHeight || 640;
        if (formRect && formRect.height > 0 && formRect.top > 80 && formRect.top < vh) {
            toast.style.bottom = `${Math.max(12, Math.round(vh - formRect.top + 10))}px`;
        }
        document.body.appendChild(toast);
        sendToast = toast;
        if (durationMs > 0) {
            sendToastTimer = globalThis.setTimeout(clearSendToast, durationMs);
        }
    }

    function setStatus(msg) {
        statusText = msg;
        const node = panel?.querySelector('[data-cp-status]');
        if (node) node.textContent = msg;
    }

    function updateSettings(patch) {
        settings = normalizeSettings({ ...settings, ...patch });
        writeJsonStorage(localStore, SETTINGS_STORAGE_KEY, settings);
        renderPanel();
    }

    async function initStorage(preferredMode = settings.storageBackend) {
        initError = '';
        try {
            const next = await createPortraitStorage({
                preferredMode,
                getHeaders: () => ctx()?.getRequestHeaders?.() || {},
            });
            if (disposed) return;
            storage = next;
            manifest = await storage.getManifest();
            portraitsBridge?.notifyChange?.();
            setStatus(`图库就绪：${storage.label}`);
        } catch (err) {
            if (disposed) return;
            initError = err?.message || '初始化立绘图库失败。';
            setStatus(initError);
        }
        renderPanel();
    }

    function closeModal() {
        if (modalKeyHandler && hasDom) {
            document.removeEventListener('keydown', modalKeyHandler, true);
            modalKeyHandler = null;
        }
        try { modalDisposeFn?.(); } catch {}
        modalDisposeFn = null;
        if (activeModal) {
            try { if (activeModal.open && typeof activeModal.close === 'function') activeModal.close(); } catch {}
            activeModal.remove();
            activeModal = null;
        }
    }

    function mountTopLayerModal(box, { canClose = () => true } = {}) {
        // SillyTavern's workbench popup uses native <dialog>.showModal() (browser top-layer),
        // so appending a plain <div> with z-index to document.body gets buried underneath!
        // Using a nested native <dialog>.showModal() guarantees it always floats on top.
        const useDialog = typeof HTMLDialogElement !== 'undefined' && typeof document.createElement('dialog').showModal === 'function';
        const overlay = el(useDialog ? 'dialog' : 'div', undefined, 'wbw-cp-modal-backdrop');
        overlay.append(box);
        if (useDialog) {
            overlay.addEventListener('cancel', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (canClose()) closeModal();
            });
        }
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay && canClose()) closeModal();
        });
        modalKeyHandler = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                if (canClose()) closeModal();
            }
        };
        document.addEventListener('keydown', modalKeyHandler, true);
        document.body.appendChild(overlay);
        if (useDialog) {
            try { overlay.showModal(); } catch {}
        }
        activeModal = overlay;
        return overlay;
    }

    function openBatchImportModal(rawItems, { sourceLabel = '批量文件', skipped = [] } = {}) {
        if (!hasDom || !storage) return;
        closeModal();

        const box = el('div', undefined, 'wbw-cp-modal wbw-cp-modal-wide');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '批量导入角色立绘');

        const head = el('div', undefined, 'wbw-module-row-head');
        const closeBtn = el('button', '×', 'menu_button');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeModal);
        head.append(el('strong', `批量导入预览 · ${sourceLabel}（待处理 ${rawItems.length} 张）`), closeBtn);
        box.append(head);

        const modeRow = el('div', undefined, 'wbw-cp-grid-2');
        const folderSel = document.createElement('select');
        folderSel.className = 'text_pole';
        folderSel.add(new Option('文件夹作为作品名（推荐：企业_原皮.png、企业_礼服.png）', 'work'));
        folderSel.add(new Option('文件夹作为角色名（如：企业/原皮.png、企业/礼服.png）', 'character'));
        const fLbl = el('label', '目录命名解析方式');
        fLbl.append(folderSel);
        const ruleHint = el(
            'small',
            '推荐命名：企业.png（原皮）、企业_礼服.png / 企业-泳装.png / 企业（婚纱）.png；同角色会合并到同一条目并兼容正文及 [作品名] 角色名 世界书条目。可直接在下方微调每行的作品/角色名/皮肤名。',
            'wbw-muted-text',
        );
        modeRow.append(fLbl, ruleHint);
        box.append(modeRow);

        const strippedPaths = stripCommonRootFolder(rawItems.map(it => it.path));
        const rows = rawItems.map((it, idx) => ({
            ...it,
            displayPath: strippedPaths[idx],
            include: true,
            work: '',
            charName: '',
            skinLabel: '',
            isDefaultHint: false,
        }));

        function applyFolderMode() {
            const mode = folderSel.value;
            for (const r of rows) {
                const parsed = parsePortraitFilename(r.displayPath, { folderMode: mode });
                r.work = parsed.work;
                r.charName = parsed.charName;
                r.skinLabel = parsed.skinLabel;
                r.isDefaultHint = parsed.isDefaultHint;
            }
        }
        applyFolderMode();

        if (skipped.length) {
            box.append(el(
                'small',
                `已自动跳过 ${skipped.length} 个非图片/不支持条目（示例：${skipped.slice(0, 3).map(s => `${s.path}:${s.reason}`).join('；')}）`,
                'wbw-muted-text',
            ));
        }

        const listWrap = el('div', undefined, 'wbw-cp-batch-list');
        const progressNode = el('div', '', 'wbw-status');
        const errBox = el('div', '', 'wbw-cp-err');
        errBox.hidden = true;
        const startBtn = el('button', `开始批量导入（${rows.length} 张）`, 'menu_button');
        startBtn.type = 'button';

        function syncCount() {
            const cnt = rows.filter(r => r.include).length;
            startBtn.textContent = `开始批量导入（${cnt} 张）`;
            startBtn.disabled = cnt === 0;
        }

        function renderRows() {
            listWrap.replaceChildren();
            const existingNames = new Set(Object.values(manifest.characters || {}).map(c => c.name.normalize('NFKC').trim().toLowerCase()));
            const seenInBatch = new Set();
            for (const r of rows) {
                const rowEl = el('div', undefined, 'wbw-cp-batch-row');
                const chk = document.createElement('input');
                chk.type = 'checkbox';
                chk.checked = r.include;
                chk.addEventListener('change', () => {
                    r.include = chk.checked;
                    syncCount();
                });

                const fileTag = el('small', r.displayPath, 'wbw-cp-batch-path');
                const wInp = document.createElement('input');
                wInp.type = 'text';
                wInp.className = 'text_pole';
                wInp.placeholder = '作品（可选）';
                wInp.value = r.work;
                wInp.addEventListener('input', () => { r.work = wInp.value.trim(); });

                const cInp = document.createElement('input');
                cInp.type = 'text';
                cInp.className = 'text_pole';
                cInp.placeholder = '角色主名';
                cInp.value = r.charName;
                cInp.addEventListener('input', () => { r.charName = cInp.value.trim(); });

                const sInp = document.createElement('input');
                sInp.type = 'text';
                sInp.className = 'text_pole';
                sInp.placeholder = '皮肤名';
                sInp.value = r.skinLabel;
                sInp.addEventListener('input', () => { r.skinLabel = sInp.value.trim() || '原皮'; });

                const key = r.charName.normalize('NFKC').trim().toLowerCase();
                const isMerge = existingNames.has(key) || seenInBatch.has(key);
                if (key) seenInBatch.add(key);
                const badge = el('span', isMerge ? '归组皮肤' : '新建角色', 'wbw-badge');
                badge.dataset.tone = isMerge ? 'info' : 'ok';

                rowEl.append(chk, fileTag, wInp, cInp, sInp, badge);
                listWrap.append(rowEl);
            }
            syncCount();
        }

        folderSel.addEventListener('change', () => {
            applyFolderMode();
            renderRows();
        });
        renderRows();

        let importing = false;
        let cancelRequested = false;
        const cancelBtn = el('button', '取消', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
            if (importing) {
                cancelRequested = true;
                progressNode.textContent = '正在停止，等待当前图片完成…';
            } else {
                closeModal();
            }
        });

        startBtn.addEventListener('click', async () => {
            const todo = rows.filter(r => r.include);
            if (!todo.length || importing) return;
            importing = true;
            cancelRequested = false;
            startBtn.disabled = true;
            folderSel.disabled = true;
            errBox.hidden = true;

            let okCount = 0;
            const fails = [];
            for (let i = 0; i < todo.length; i++) {
                if (cancelRequested || disposed) break;
                const r = todo[i];
                progressNode.textContent = `正在处理 ${i + 1}/${todo.length}：${r.displayPath}…`;
                try {
                    const charName = r.charName.trim();
                    if (!charName) throw new Error('角色主名为空');
                    const skinLabel = r.skinLabel.trim() || '原皮';

                    const blob = await r.readBlob();
                    const processed = await preprocessPortraitBlob(blob, {
                        fileName: r.displayPath,
                        bgColor: settings.bgColor,
                        maxLongSide: settings.maxLongSide,
                        quality: settings.quality,
                        trimAlpha: settings.trimAlpha,
                    });

                    let targetChar = findCharacterForImport(manifest, charName, r.work);
                    if (!targetChar) {
                        const resC = await storage.upsertCharacter({
                            id: makeSafeId('char'),
                            name: charName,
                            aliases: [],
                            work: r.work,
                        });
                        manifest = resC.manifest;
                        targetChar = resC.character;
                    }
                    const skinId = makeSafeId('skin');
                    const setDefault = r.isDefaultHint || !targetChar.defaultSkinId || Object.keys(targetChar.skins || {}).length === 0;
                    const resS = await storage.putSkin(targetChar.id, skinId, {
                        label: skinLabel,
                        mimeType: processed.mimeType,
                        base64: processed.base64,
                        bytes: processed.bytes,
                        width: processed.width,
                        height: processed.height,
                        hasFaceInset: false,
                        setDefault,
                    });
                    manifest = resS.manifest;
                    okCount += 1;
                } catch (err) {
                    fails.push(`${r.displayPath}：${err?.message || '未知错误'}`);
                }
            }

            importing = false;
            const summary = `批量导入完成：成功 ${okCount} 张${fails.length ? `，失败 ${fails.length} 张` : ''}${cancelRequested ? '（已中途取消）' : ''}。`;
            setStatus(summary);
            progressNode.textContent = summary;
            renderPanel();
            if (fails.length) {
                errBox.textContent = `失败明细：\n${fails.slice(0, 12).join('\n')}${fails.length > 12 ? `\n…另有 ${fails.length - 12} 条` : ''}`;
                errBox.hidden = false;
                startBtn.disabled = true;
                cancelBtn.textContent = '关闭';
            } else {
                closeModal();
            }
        });

        const actions = el('div', undefined, 'wbw-actions');
        actions.append(startBtn, cancelBtn);
        box.append(listWrap, progressNode, errBox, actions);
        mountTopLayerModal(box, { canClose: () => !importing });
    }

    function openUploadSkinModal(charObj) {
        if (!hasDom || !storage) return;
        closeModal();
        const box = el('div', undefined, 'wbw-cp-modal');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', `上传立绘皮肤 - ${charObj.name}`);

        const head = el('div', undefined, 'wbw-module-row-head');
        const closeBtn = el('button', '×', 'menu_button');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeModal);
        head.append(el('strong', `为「${charObj.name}」上传立绘 / 皮肤`), closeBtn);
        box.append(head);

        const labelInp = document.createElement('input');
        labelInp.type = 'text';
        labelInp.className = 'text_pole';
        labelInp.placeholder = '皮肤名称（如：原皮、礼服、泳装、睡衣）';
        labelInp.value = Object.keys(charObj.skins || {}).length === 0 ? '原皮' : '';

        const setDefaultLbl = el('label', undefined, 'checkbox_label');
        const setDefaultChk = document.createElement('input');
        setDefaultChk.type = 'checkbox';
        setDefaultChk.checked = Object.keys(charObj.skins || {}).length === 0;
        setDefaultLbl.append(setDefaultChk, el('span', '设为默认皮肤'));

        const fileInp = document.createElement('input');
        fileInp.type = 'file';
        fileInp.accept = 'image/*';
        fileInp.className = 'text_pole';

        const cropHint = el(
            'small',
            '支持 PNG / JPG / JPEG / JFIF / WebP / AVIF / GIF / BMP 等浏览器可解码格式（自动裁掉透明空白并铺中性浅灰底，完整保留发型、五官、服饰与配饰细节）。如想额外放大某一处局部细节（可选），可在原图上拖框。',
            'wbw-muted-text',
        );

        const stageWrap = el('div', undefined, 'wbw-cp-stage-wrap');
        stageWrap.hidden = true;
        const stage = el('div', undefined, 'wbw-cp-crop-stage');
        const srcImg = document.createElement('img');
        srcImg.alt = '原图预览';
        srcImg.draggable = false;
        const selBox = el('div', undefined, 'wbw-cp-crop-box');
        selBox.hidden = true;
        stage.append(srcImg, selBox);

        const clearBoxBtn = el('button', '清除特写框（仅用全身紧裁）', 'menu_button');
        clearBoxBtn.type = 'button';

        const previewWrap = el('div', undefined, 'wbw-cp-preview-wrap');
        const previewImg = document.createElement('img');
        previewImg.alt = '预处理输出预览';
        const previewMeta = el('small', '', 'wbw-muted-text');
        previewWrap.append(previewImg, previewMeta);
        stageWrap.append(
            el('small', '① 可选：在原图上拖动圈出要额外放大的局部细节框（如面部、头饰或纹章）：', 'wbw-muted-text'),
            stage,
            clearBoxBtn,
            el('small', '② 实际发给模型的参考板预览：', 'wbw-muted-text'),
            previewWrap,
        );

        const errNode = el('div', '', 'wbw-cp-err');
        errNode.hidden = true;

        const saveBtn = el('button', '保存皮肤到图库', 'menu_button');
        saveBtn.type = 'button';
        saveBtn.disabled = true;

        let loadedImg = null;
        let currentObjectUrl = null;
        let insetNormRect = null;
        let processed = null;
        let dragStart = null;
        let reprocessSeq = 0;
        modalDisposeFn = () => {
            if (currentObjectUrl) {
                URL.revokeObjectURL(currentObjectUrl);
                currentObjectUrl = null;
            }
        };

        async function rebuildPreview() {
            if (!loadedImg) return;
            const mySeq = ++reprocessSeq;
            errNode.hidden = true;
            try {
                const res = await preprocessPortraitImage(loadedImg, {
                    bgColor: settings.bgColor,
                    maxLongSide: settings.maxLongSide,
                    quality: settings.quality,
                    trimAlpha: settings.trimAlpha,
                    insetNormRect,
                });
                if (mySeq !== reprocessSeq) return;
                processed = res;
                previewImg.src = res.dataUrl;
                previewMeta.textContent = `输出 ${res.width}×${res.height} · ${res.mimeType.replace('image/', '').toUpperCase()} · ${formatBytes(res.bytes)}${res.trimmed ? ' · 已裁空白' : ''}${res.hasFaceInset ? ' · 含局部特写' : ''}（原图 ${res.originalW}×${res.originalH}）`;
                saveBtn.disabled = false;
            } catch (err) {
                if (mySeq !== reprocessSeq) return;
                processed = null;
                saveBtn.disabled = true;
                errNode.textContent = err?.message || '预处理失败。';
                errNode.hidden = false;
            }
        }

        function syncBoxVisual() {
            if (!insetNormRect) {
                selBox.hidden = true;
                return;
            }
            selBox.hidden = false;
            selBox.style.left = `${(insetNormRect.x * 100).toFixed(2)}%`;
            selBox.style.top = `${(insetNormRect.y * 100).toFixed(2)}%`;
            selBox.style.width = `${(insetNormRect.w * 100).toFixed(2)}%`;
            selBox.style.height = `${(insetNormRect.h * 100).toFixed(2)}%`;
        }

        const normPoint = (ev) => {
            const r = srcImg.getBoundingClientRect();
            const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
            const y = Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height)));
            return { x, y };
        };

        stage.addEventListener('pointerdown', (ev) => {
            if (!loadedImg) return;
            ev.preventDefault();
            stage.setPointerCapture?.(ev.pointerId);
            dragStart = normPoint(ev);
        });
        stage.addEventListener('pointermove', (ev) => {
            if (!dragStart) return;
            ev.preventDefault();
            const cur = normPoint(ev);
            insetNormRect = {
                x: Math.min(dragStart.x, cur.x),
                y: Math.min(dragStart.y, cur.y),
                w: Math.abs(cur.x - dragStart.x),
                h: Math.abs(cur.y - dragStart.y),
            };
            syncBoxVisual();
        });
        const endDrag = () => {
            if (!dragStart) return;
            dragStart = null;
            if (insetNormRect && (insetNormRect.w < 0.03 || insetNormRect.h < 0.03)) {
                insetNormRect = null;
                syncBoxVisual();
            }
            void rebuildPreview();
        };
        stage.addEventListener('pointerup', endDrag);
        stage.addEventListener('pointercancel', endDrag);

        clearBoxBtn.addEventListener('click', () => {
            insetNormRect = null;
            syncBoxVisual();
            void rebuildPreview();
        });

        fileInp.addEventListener('change', async () => {
            const file = fileInp.files?.[0];
            if (!file) return;
            errNode.hidden = true;
            try {
                if (currentObjectUrl) {
                    URL.revokeObjectURL(currentObjectUrl);
                    currentObjectUrl = null;
                }
                const decoded = await decodeImageBlob(file, file.name);
                loadedImg = decoded.source;
                if (typeof URL?.createObjectURL === 'function') {
                    currentObjectUrl = URL.createObjectURL(file);
                    srcImg.src = currentObjectUrl;
                }
                insetNormRect = null;
                syncBoxVisual();
                stageWrap.hidden = false;
                if (!labelInp.value.trim()) {
                    labelInp.value = file.name.replace(/\.[^.]+$/, '').slice(0, 24);
                }
                await rebuildPreview();
            } catch (err) {
                errNode.textContent = err?.message || '读取图片失败。';
                errNode.hidden = false;
            }
        });

        saveBtn.addEventListener('click', async () => {
            if (!processed) return;
            saveBtn.disabled = true;
            try {
                const skinId = makeSafeId('skin');
                const label = labelInp.value.trim() || skinId;
                const res = await storage.putSkin(charObj.id, skinId, {
                    label,
                    mimeType: processed.mimeType,
                    base64: processed.base64,
                    bytes: processed.bytes,
                    width: processed.width,
                    height: processed.height,
                    hasFaceInset: processed.hasFaceInset,
                    setDefault: setDefaultChk.checked,
                });
                manifest = res.manifest;
                // Automatically switch current chat preview to newly uploaded skin if it's default
                if (setDefaultChk.checked) {
                    tracker.queueResend(scopeOf(ctx()), charObj.id);
                }
                closeModal();
                setStatus(`已保存「${charObj.name} - ${label}」（${formatBytes(processed.bytes)}）。`);
                renderPanel();
            } catch (err) {
                saveBtn.disabled = false;
                errNode.textContent = err?.message || '保存皮肤失败。';
                errNode.hidden = false;
            }
        });

        const actions = el('div', undefined, 'wbw-actions');
        const cancelBtn = el('button', '取消', 'menu_button');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeModal);
        actions.append(saveBtn, cancelBtn);

        box.append(labelInp, setDefaultLbl, fileInp, cropHint, stageWrap, errNode, actions);
        mountTopLayerModal(box, { canClose: () => true });
    }

    function sendEntryToBatch(entry) {
        const ch = manifest.characters?.[entry?.charId];
        const rosterName = ch ? formatBatchRosterName(manifest, ch) : String(entry?.charName ?? '').trim();
        if (!rosterName) return;
        const result = portraitsBridge?.enqueueBatchRole({
            name: rosterName,
            charId: entry.charId,
            skinId: entry.skinId,
            skinLabel: entry.skinLabel,
            work: entry.work || ch?.work || '',
        });
        const switched = openModuleTab?.('role_card_batch');
        if (result?.status === 'queued_pending_module' || !switched) {
            showSendToast(`已暂存「${rosterName}」—— 请在「模块管理」启用「角色卡批量生成」，启用后自动带入名单`, { tone: 'warn', durationMs: 6500 });
            setStatus(`已暂存「${rosterName}」，启用「角色卡批量生成」后自动带入名单。`);
        } else {
            showSendToast(`已送往「角色卡批量生成」：${rosterName}${entry.skinLabel ? `（${entry.skinLabel}）` : ''}`, { tone: 'ok', durationMs: 4200 });
        }
    }

    function resolvePreviewUrl(charId, skinId) {
        if (!storage) return Promise.resolve(null);
        const s = manifest.characters?.[charId]?.skins?.[skinId];
        return storage.getSkinPreviewUrl(charId, skinId, s?.updatedAt || '');
    }

    function persistReview(nextState) {
        reviewState = nextState;
        if (!saveReviewState(localStore, reviewState, reviewKey)) setStatus('审核进度保存失败，请先导出日志。');
    }

    function getCurrentFilteredChars() {
        const works = listWorksFromManifest(manifest);
        if (galleryWork && !works.includes(galleryWork)) galleryWork = '';
        return filterAndSortCharacters(manifest, { query: galleryQuery, work: galleryWork });
    }

    function buildFilterLabel() {
        const parts = [galleryWork || '全部作品'];
        if (galleryQuery.trim()) parts.push(`搜索「${galleryQuery.trim()}」`);
        parts.push(reviewKey === SKIN_REVIEW_KEY ? '仅换装' : '全图库（原记录）');
        return parts.join(' · ');
    }

    function openReviewReportModal(text) {
        if (!hasDom) return;
        closeModal();
        const box = el('div', undefined, 'wbw-cp-modal wbw-cp-modal-wide');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-label', '立绘审核日志');
        const head = el('div', undefined, 'wbw-module-row-head');
        const closeBtn = el('button', '×', 'menu_button');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeModal);
        head.append(el('strong', '立绘人工审核日志（可全选复制发给 AI 处理）'), closeBtn);
        const ta = document.createElement('textarea');
        ta.className = 'text_pole wbw-cp-review-textarea';
        ta.readOnly = true;
        ta.rows = 14;
        ta.value = text;
        const acts = el('div', undefined, 'wbw-actions');
        const selBtn = el('button', '全选', 'menu_button');
        selBtn.type = 'button';
        selBtn.addEventListener('click', () => { ta.focus(); ta.select(); });
        const dlBtn = el('button', '下载 .txt', 'menu_button');
        dlBtn.type = 'button';
        dlBtn.addEventListener('click', () => downloadReviewReport(text));
        const closeFootBtn = el('button', '关闭', 'menu_button');
        closeFootBtn.type = 'button';
        closeFootBtn.addEventListener('click', closeModal);
        acts.append(selBtn, dlBtn, closeFootBtn);
        box.append(head, ta, acts);
        mountTopLayerModal(box, { canClose: () => true });
        setTimeout(() => { try { ta.focus(); ta.select(); } catch {} }, 30);
    }

    async function copyReviewReport(entries) {
        const text = formatReviewReport(reviewState, entries, { filterLabel: buildFilterLabel(), includeExtra: false });
        try {
            if (navigator?.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                showSendToast('已复制审核异常日志，直接粘贴发给 AI 处理即可。', { tone: 'ok', durationMs: 4200 });
                setStatus('已复制审核异常日志到剪贴板。');
                return;
            }
        } catch {}
        openReviewReportModal(text);
    }

    function downloadReviewReport(text) {
        if (!hasDom) return;
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `wbw-portrait-review-${new Date().toISOString().slice(0, 10)}.txt`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus('已下载立绘审核日志。');
    }

    const viewer = createPortraitViewer({
        resolveImageUrl: resolvePreviewUrl,
        onSetActiveSkin: (entry) => {
            tracker.setSkinOverride(scopeOf(ctx()), entry.charId, entry.skinId);
            setStatus(`已为本聊天切换「${entry.charName}」为皮肤「${entry.skinLabel}」，下次提及将自动重发。`);
            showSendToast(`已切换「${entry.charName}」皮肤为「${entry.skinLabel}」`, { tone: 'ok', durationMs: 3200 });
            renderPanel();
        },
        onQueueResend: (entry) => {
            tracker.setSkinOverride(scopeOf(ctx()), entry.charId, entry.skinId);
            tracker.queueResend(scopeOf(ctx()), entry.charId);
            setStatus(`已将「${entry.charName}（${entry.skinLabel}）」加入下一轮强制补发队列。`);
            showSendToast(`已预约下轮补发「${entry.charName}（${entry.skinLabel}）」`, { tone: 'ok', durationMs: 3600 });
            renderPanel();
        },
        onSendToBatch: portraitsBridge ? sendEntryToBatch : null,
        getReviewMark: (entry) => getReviewMark(reviewState, entry),
        onReviewMark: (entry, status, idx) => {
            persistReview(setReviewMark(reviewState, entry, status, idx));
        },
        getReviewSummary: () => summarizeReview(reviewState, reportEntries),
        onReviewExport: () => { void copyReviewReport(reportEntries); },
        onClose: () => renderPanel(),
    });

    function openGalleryPreview(filteredChars, targetCharId, targetSkinId = '', { reviewMode = false, startIndex = -1 } = {}) {
        const sc = scopeOf(ctx());
        const flat = buildFlatPreviewList(filteredChars, {
            getActiveSkinId: (ch) => resolveEffectiveSkinId(ch, tracker.getSkinOverride(sc, ch.id)),
        });
        if (!flat.length) {
            setStatus('当前筛选范围内没有可预览的图片。');
            return;
        }
        let startIdx = startIndex;
        if (startIdx < 0) {
            startIdx = flat.findIndex(e => e.charId === targetCharId && (!targetSkinId || e.skinId === targetSkinId));
            if (startIdx < 0) startIdx = flat.findIndex(e => e.charId === targetCharId);
            if (startIdx < 0) startIdx = 0;
        }
        viewer.open(flat, startIdx, { reviewMode });
    }

    portraitsBridge?.registerProvider({
        getSummary: () => {
            const chars = Object.values(manifest.characters || {});
            const skinCount = chars.reduce((acc, ch) => acc + Object.keys(ch.skins || {}).length, 0);
            return { charCount: chars.length, skinCount, backend: storage?.name || '' };
        },
        getManifest: () => manifest,
        matchByName: (rawName, opts) => {
            const res = matchCharacterForBatchName(manifest, rawName, opts);
            if (res.status !== 'matched' || !res.item) return res;
            const item = { ...res.item };
            if (storage?.name === 'server') {
                const ver = item.updatedAt ? `?v=${encodeURIComponent(String(item.updatedAt))}` : '';
                item.path = `/api/plugins/wbw-portraits-store/characters/${encodeURIComponent(item.charId)}/skins/${encodeURIComponent(item.skinId)}/raw${ver}`;
                item.thumbPath = item.path;
            }
            return { ...res, item };
        },
        resolveRequestImage: async (rawName, opts) => {
            if (!storage) return null;
            const res = matchCharacterForBatchName(manifest, rawName, opts);
            if (res.status !== 'matched' || !res.item) return null;
            const item = { ...res.item };
            if (storage.name === 'server') {
                const ver = item.updatedAt ? `?v=${encodeURIComponent(String(item.updatedAt))}` : '';
                item.path = `/api/plugins/wbw-portraits-store/characters/${encodeURIComponent(item.charId)}/skins/${encodeURIComponent(item.skinId)}/raw${ver}`;
                item.thumbPath = item.path;
                return item;
            }
            const dataUrl = await storage.getSkinDataUrl(item.charId, item.skinId);
            if (!dataUrl) return null;
            item.path = dataUrl;
            return item;
        },
    }, modCtx.signal);

    function refreshManifestAndNotify(nextManifest) {
        manifest = nextManifest;
        portraitsBridge?.notifyChange?.();
    }

    // --- Event hooks: ephemeral injection with zero window.fetch patch ---
    const events = ctx()?.eventTypes ?? ctx()?.event_types ?? {};
    if (events.CHAT_COMPLETION_PROMPT_READY) {
        modCtx.onEvent(events.CHAT_COMPLETION_PROMPT_READY, (eventData) => {
            lastPromptDryRun = Boolean(eventData?.dryRun);
        });
    }
    if (events.CHAT_COMPLETION_SETTINGS_READY) {
        modCtx.onEvent(events.CHAT_COMPLETION_SETTINGS_READY, async (generateData) => {
            const isDryRun = lastPromptDryRun;
            lastPromptDryRun = false;
            if (isDryRun || !storage || !generateData || !Array.isArray(generateData.messages)) return;
            const c = ctx();
            const sc = scopeOf(c);
            const scanText = buildRecentScanText(c?.chat ?? [], settings.scanMessageCount);
            const selected = tracker.selectForTurn({
                scope: sc,
                manifest,
                scanText,
                sendMode: settings.sendMode,
                maxImages: settings.maxImagesPerRequest,
            });
            if (!selected.length) return;

            const attachments = [];
            for (const item of selected) {
                try {
                    const dataUrl = await storage.getSkinDataUrl(item.charId, item.skinId);
                    const skinMeta = manifest.characters?.[item.charId]?.skins?.[item.skinId];
                    if (dataUrl) {
                        attachments.push({
                            ...item,
                            dataUrl,
                            bytes: skinMeta?.bytes || Math.round(dataUrl.length * 0.75),
                            width: skinMeta?.width || 0,
                            height: skinMeta?.height || 0,
                            detailLevel: settings.detailLevel,
                        });
                    }
                } catch (err) {
                    console.warn('[立绘挂载] 读取皮肤失败：', item.charId, item.skinId, err);
                }
            }
            if (!attachments.length) return;

            const res = injectEphemeralPortraits(generateData, attachments, {
                detailLevel: settings.detailLevel,
                includePromptHint: settings.includePromptHint,
                dryRun: isDryRun,
            });
            if (res.injected) {
                tracker.beginPending(sc, attachments);
                const totalBytes = attachments.reduce((acc, it) => acc + (it.bytes || 0), 0);
                const reasonText = attachments.map(it => `${it.charName}（${it.skinLabel}·${REASON_LABELS[it.reason] || '本次'}）`).join('、');
                lastAttachSummary = `最近请求已临时附带 ${res.count} 张（${settings.detailLevel} · 约 ${formatBytes(totalBytes)}）：${reasonText}`;
                modCtx.track?.('attach_portrait_turn');
                const sumNode = panel?.querySelector('[data-cp-last]');
                if (sumNode) sumNode.textContent = lastAttachSummary;
                showSendToast(`🖼 已随本次请求发送 ${res.count} 张立绘：${res.labels.join('、')}（${settings.detailLevel} · ${formatBytes(totalBytes)}）`, { tone: 'ok', durationMs: 6500 });
            }
        });
    }
    if (events.MESSAGE_RECEIVED) {
        modCtx.onEvent(events.MESSAGE_RECEIVED, (mesId) => {
            const c = ctx();
            const committed = tracker.commitPending(scopeOf(c), mesId);
            if (committed) {
                floorBar?.scheduleRender?.(15);
                renderPanel();
            }
        });
    }
    if (events.GENERATION_STOPPED) {
        modCtx.onEvent(events.GENERATION_STOPPED, () => {
            const hadPending = tracker.abortPending();
            if (hadPending) {
                showSendToast('生成已中止，立绘未记为已发（下次会重试）', { tone: 'warn', durationMs: 4500 });
            }
        });
    }
    if (events.CHAT_CHANGED) {
        modCtx.onEvent(events.CHAT_CHANGED, () => {
            tracker.abortPending();
            clearSendToast();
            floorBar?.scheduleRender?.(15);
            renderPanel();
        });
    }

    // Wire floor chip so each reply shows exactly which portrait(s) were sent with that turn
    floorBar?.registerProvider?.(
        modCtx.id,
        ({ mesId }) => {
            const sc = scopeOf(ctx());
            const items = tracker.getFloorAttachments(sc, mesId);
            if (!items?.length) return null;
            const shortNames = items.map(it => it.charName).join('、');
            const totalBytes = items.reduce((acc, it) => acc + (it.bytes || 0), 0);
            return {
                label: items.length === 1 ? `🖼 ${items[0].charName}(${items[0].skinLabel})` : `🖼 立绘(${items.length})：${shortNames}`,
                tone: 'info',
                title: `本轮生成时已临时附带 ${items.length} 张立绘（点击查看详情或预约下轮补发）`,
                renderDrawer: (container) => {
                    const box = el('div', undefined, 'wbw-cp-floor-box');
                    box.append(el('small', `本轮临时附带 ${items.length} 张 · ${items[0]?.detailLevel || 'high'} 档 · 约 ${formatBytes(totalBytes)}（未写入聊天记录）`, 'wbw-muted-text'));
                    for (const it of items) {
                        const row = el('div', undefined, 'wbw-module-row-head');
                        const metaText = `${it.charName}（${it.skinLabel}）· ${REASON_LABELS[it.reason] || '本次'}${it.width && it.height ? ` · ${it.width}×${it.height}` : ''}`;
                        const reBtn = el('button', '下轮再发', 'menu_button');
                        reBtn.type = 'button';
                        reBtn.addEventListener('click', () => {
                            tracker.queueResend(scopeOf(ctx()), it.charId);
                            showSendToast(`已预约下轮补发「${it.charName}（${it.skinLabel}）」`, { tone: 'ok', durationMs: 3600 });
                            renderPanel();
                        });
                        row.append(el('small', metaText), reBtn);
                        box.append(row);
                    }
                    container.append(box);
                },
            };
        },
        modCtx.signal,
    );

    // --- Passive drawer UI ---
    const panel = hasDom ? el('div', undefined, 'wbw-module-panel wbw-cp-panel') : null;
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
        const chars = Object.values(manifest.characters || {});
        const totalSkins = chars.reduce((acc, ch) => acc + Object.keys(ch.skins || {}).length, 0);

        // Status card
        const statusCard = el('div', undefined, 'wbw-card wbw-cp-card');
        const head = el('div', undefined, 'wbw-module-row-head');
        const badge = el('span', storage ? storage.label : (initError ? '初始化失败' : '检测存储中…'), 'wbw-badge');
        badge.dataset.tone = storage?.name === 'server' ? 'ok' : (storage ? 'info' : 'warn');
        const redetectBtn = el('button', '重新检测存储', 'menu_button');
        redetectBtn.type = 'button';
        redetectBtn.addEventListener('click', () => { void initStorage(settings.storageBackend); });
        head.append(el('strong', `已登记 ${chars.length} 角色 / ${totalSkins} 皮肤`), badge, redetectBtn);
        statusCard.append(head);

        const lastNode = el('small', lastAttachSummary, 'wbw-muted-text');
        lastNode.dataset.cpLast = '';
        const stNode = el('div', statusText, 'wbw-status');
        stNode.dataset.cpStatus = '';
        statusCard.append(
            lastNode,
            el('small', '挂在官方 CHAT_COMPLETION_SETTINGS_READY 钩子上：发请求前临时附带、发完即丢，不写入聊天正文/世界书/历史，不劫持 fetch，兼容 OpenAI 兼容、AI Studio 与 Vertex AI。', 'wbw-muted-text'),
            stNode,
        );
        panel.append(statusCard);

        // Strategy card
        const optCard = el('div', undefined, 'wbw-card wbw-cp-card');
        optCard.append(el('strong', '发送与预处理设置'));
        const grid = el('div', undefined, 'wbw-cp-grid-2');

        const backendSel = document.createElement('select');
        backendSel.className = 'text_pole';
        backendSel.add(new Option('自动（有服务端插件用硬盘，否则 IndexedDB）', 'auto'));
        backendSel.add(new Option('强制浏览器 IndexedDB', 'indexeddb'));
        backendSel.add(new Option('强制服务端硬盘目录', 'server'));
        backendSel.value = settings.storageBackend;
        backendSel.addEventListener('change', () => {
            updateSettings({ storageBackend: backendSel.value });
            void initStorage(backendSel.value);
        });
        const bLbl = el('label', '存储方式');
        bLbl.append(backendSel);

        const modeSel = document.createElement('select');
        modeSel.className = 'text_pole';
        modeSel.add(new Option('首次登场 + 切皮重发 + 一键补发（推荐省 Token）', 'first_seen'));
        modeSel.add(new Option('每次提到都发（便于测试对比）', 'always_mentioned'));
        modeSel.value = settings.sendMode;
        modeSel.addEventListener('change', () => updateSettings({ sendMode: modeSel.value }));
        const mLbl = el('label', '发送策略');
        mLbl.append(modeSel);

        const maxImgInp = document.createElement('input');
        maxImgInp.type = 'number';
        maxImgInp.min = '1';
        maxImgInp.max = '6';
        maxImgInp.className = 'text_pole';
        maxImgInp.value = String(settings.maxImagesPerRequest);
        maxImgInp.addEventListener('change', () => updateSettings({ maxImagesPerRequest: maxImgInp.value }));
        const maxLbl = el('label', '单轮最多附带（张）');
        maxLbl.append(maxImgInp);

        const detailSel = document.createElement('select');
        detailSel.className = 'text_pole';
        detailSel.add(new Option('高清晰度（high，完整还原发型/服饰/五官/配饰）', 'high'));
        detailSel.add(new Option('低清晰度（low，更省 Token）', 'low'));
        detailSel.value = settings.detailLevel;
        detailSel.addEventListener('change', () => updateSettings({ detailLevel: detailSel.value }));
        const dLbl = el('label', '图片清晰度档位');
        dLbl.append(detailSel);

        const sideInp = document.createElement('input');
        sideInp.type = 'number';
        sideInp.min = '512';
        sideInp.max = '2048';
        sideInp.step = '64';
        sideInp.className = 'text_pole';
        sideInp.value = String(settings.maxLongSide);
        sideInp.addEventListener('change', () => updateSettings({ maxLongSide: sideInp.value }));
        const sideLbl = el('label', '预处理最长边（px）');
        sideLbl.append(sideInp);

        const bgInp = document.createElement('input');
        bgInp.type = 'text';
        bgInp.className = 'text_pole';
        bgInp.value = settings.bgColor;
        bgInp.addEventListener('change', () => updateSettings({ bgColor: bgInp.value }));
        const bgLbl = el('label', '透明底填充色');
        bgLbl.append(bgInp);

        grid.append(bLbl, mLbl, maxLbl, dLbl, sideLbl, bgLbl);

        const chkRow = el('div', undefined, 'wbw-actions');
        const trimLbl = el('label', undefined, 'checkbox_label');
        const trimChk = document.createElement('input');
        trimChk.type = 'checkbox';
        trimChk.checked = settings.trimAlpha;
        trimChk.addEventListener('change', () => updateSettings({ trimAlpha: trimChk.checked }));
        trimLbl.append(trimChk, el('span', '自动裁掉透明空白边'));

        const hintLbl = el('label', undefined, 'checkbox_label');
        const hintChk = document.createElement('input');
        hintChk.type = 'checkbox';
        hintChk.checked = settings.includePromptHint;
        hintChk.addEventListener('change', () => updateSettings({ includePromptHint: hintChk.checked }));
        hintLbl.append(hintChk, el('span', '附带一句简短视觉参考提示'));

        const toastLbl = el('label', undefined, 'checkbox_label');
        const toastChk = document.createElement('input');
        toastChk.type = 'checkbox';
        toastChk.checked = settings.showSendToast;
        toastChk.addEventListener('change', () => updateSettings({ showSendToast: toastChk.checked }));
        toastLbl.append(toastChk, el('span', '发送时弹出轻量反馈提示'));

        const resetChatBtn = el('button', '重置本聊天已发记录', 'menu_button');
        resetChatBtn.type = 'button';
        resetChatBtn.addEventListener('click', () => {
            tracker.resetChat(sc);
            floorBar?.scheduleRender?.(15);
            setStatus('已重置本聊天立绘已发记录，下次提到角色时会重新发送 1 次。');
            renderPanel();
        });

        chkRow.append(trimLbl, hintLbl, toastLbl, resetChatBtn);
        optCard.append(grid, chkRow);
        panel.append(optCard);

        // Add character card
        const addCard = el('div', undefined, 'wbw-card wbw-cp-card');
        addCard.append(el('strong', '新增角色'));
        const addGrid = el('div', undefined, 'wbw-cp-grid-3');
        const nameInp = document.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'text_pole';
        nameInp.placeholder = '角色主名（如：企业）';
        const aliasInp = document.createElement('input');
        aliasInp.type = 'text';
        aliasInp.className = 'text_pole';
        aliasInp.placeholder = '别名，逗号分隔（可选）';
        const workInp = document.createElement('input');
        workInp.type = 'text';
        workInp.className = 'text_pole';
        workInp.placeholder = '作品名（如：碧蓝航线）';
        addGrid.append(nameInp, aliasInp, workInp);

        const addBtn = el('button', '添加角色到图库', 'menu_button');
        addBtn.type = 'button';
        addBtn.disabled = !storage;
        addBtn.addEventListener('click', async () => {
            const name = nameInp.value.trim();
            if (!name) { setStatus('请输入角色主名。'); return; }
            try {
                const res = await storage.upsertCharacter({
                    id: makeSafeId('char'),
                    name,
                    aliases: parseAliasesInput(aliasInp.value),
                    work: workInp.value.trim(),
                });
                manifest = res.manifest;
                setStatus(`已新增角色「${name}」，可点击下方「上传皮肤」导入立绘。`);
                renderPanel();
            } catch (err) {
                setStatus(err?.message || '新增角色失败。');
            }
        });
        addCard.append(addGrid, addBtn);
        panel.append(addCard);

        // Batch upload card (ZIP archive or multi-file images)
        const batchCard = el('div', undefined, 'wbw-card wbw-cp-card');
        batchCard.append(
            el('strong', '批量上传立绘（ZIP 压缩包 / 多选图片）'),
            el('small', '支持直接上传包含多张图片的 .zip 压缩包或一次多选多张图片（PNG/JPG/JPEG/JFIF/WebP/AVIF/GIF/BMP）。推荐统一按角色名命名（如 企业.png、企业_礼服.png、企业-泳装.png），会自动归组到同一角色并预览核对后导入。', 'wbw-muted-text'),
        );
        const batchActions = el('div', undefined, 'wbw-actions');

        const zipInp = document.createElement('input');
        zipInp.type = 'file';
        zipInp.accept = '.zip,application/zip,application/x-zip-compressed';
        zipInp.hidden = true;
        zipInp.addEventListener('change', async () => {
            const file = zipInp.files?.[0];
            if (!file) return;
            try {
                setStatus(`正在读取压缩包「${file.name}」…`);
                const buf = await file.arrayBuffer();
                const parsed = parseZipEntries(buf);
                if (!parsed.entries.length) {
                    setStatus(`压缩包内未找到可用图片（已跳过 ${parsed.skipped.length} 项）。`);
                    return;
                }
                setStatus(`已读取「${file.name}」（共 ${parsed.entries.length} 张图片），请在弹窗中核对并点击「开始批量导入」。`);
                openBatchImportModal(parsed.entries, { sourceLabel: file.name, skipped: parsed.skipped });
            } catch (err) {
                setStatus(err?.message || '读取 ZIP 压缩包失败。');
            } finally {
                zipInp.value = '';
            }
        });
        const zipBtn = el('button', '上传 ZIP 压缩包', 'menu_button');
        zipBtn.type = 'button';
        zipBtn.disabled = !storage;
        zipBtn.addEventListener('click', () => zipInp.click());

        const multiInp = document.createElement('input');
        multiInp.type = 'file';
        multiInp.accept = 'image/*';
        multiInp.multiple = true;
        multiInp.hidden = true;
        multiInp.addEventListener('change', () => {
            const files = [...(multiInp.files || [])];
            if (!files.length) return;
            const items = files.map(f => ({
                path: f.webkitRelativePath || f.name,
                mimeType: f.type || 'image/*',
                readBlob: async () => f,
            }));
            openBatchImportModal(items, { sourceLabel: `已选 ${files.length} 张图片`, skipped: [] });
            multiInp.value = '';
        });
        const multiBtn = el('button', '多选图片批量导入', 'menu_button');
        multiBtn.type = 'button';
        multiBtn.disabled = !storage;
        multiBtn.addEventListener('click', () => multiInp.click());

        batchActions.append(zipBtn, multiBtn, zipInp, multiInp);
        batchCard.append(batchActions);
        panel.append(batchCard);

        // Character & skins gallery browser (search + work filter + grid/list + pagination + fullscreen viewer)
        const listCard = el('div', undefined, 'wbw-card wbw-cp-card');
        const works = listWorksFromManifest(manifest);
        const filteredChars = getCurrentFilteredChars();
        const galleryEntries = buildFlatPreviewList(filteredChars, {
            getActiveSkinId: (ch) => resolveEffectiveSkinId(ch, tracker.getSkinOverride(sc, ch.id)),
        });
        const flatScopeEntries = reviewScope(galleryEntries, reviewKey === SKIN_REVIEW_KEY);
        const queue = reviewQueue(reviewState, flatScopeEntries, queueFilter);
        const reviewSum = summarizeReview(reviewState, flatScopeEntries);
        const totalPages = Math.max(1, Math.ceil(filteredChars.length / PAGE_SIZE));
        if (galleryPage > totalPages) galleryPage = totalPages;
        if (galleryPage < 1) galleryPage = 1;
        const pageStart = (galleryPage - 1) * PAGE_SIZE;
        const pageChars = filteredChars.slice(pageStart, pageStart + PAGE_SIZE);

        const listHead = el('div', undefined, 'wbw-module-row-head');
        listHead.append(el('strong', `立绘浏览与清单（${filteredChars.length}/${chars.length} 角色）`));
        const headActions = el('div', undefined, 'wbw-actions wbw-cp-head-actions');
        const openViewerBtn = el('button', '全屏阅览（左滑/右滑）', 'menu_button');
        openViewerBtn.type = 'button';
        openViewerBtn.disabled = !storage || !filteredChars.length || totalSkins === 0;
        openViewerBtn.addEventListener('click', () => {
            const firstWithSkin = filteredChars.find(ch => Object.keys(ch.skins || {}).length > 0);
            if (firstWithSkin) openGalleryPreview(filteredChars, firstWithSkin.id);
        });
        const reviewToggleLabel = reviewSum.allBadCount + reviewSum.allBgCount > 0
            ? `审核模式（问题 ${reviewSum.allBadCount + reviewSum.allBgCount}）`
            : '审核模式';
        const reviewToggleBtn = el('button', reviewToggleLabel, `menu_button wbw-cp-review-toggle${reviewBarOpen ? ' is-active' : ''}`);
        reviewToggleBtn.type = 'button';
        reviewToggleBtn.title = '一键进入电脑端人工审核模式：✓ 正常 / ✗ 异常 / 缺背景 自动切下一张';
        reviewToggleBtn.disabled = !storage || totalSkins === 0;
        reviewToggleBtn.addEventListener('click', () => {
            reviewBarOpen = !reviewBarOpen;
            renderPanel();
        });
        headActions.append(openViewerBtn, reviewToggleBtn);
        listHead.append(headActions);
        listCard.append(listHead);

        const filterBar = el('div', undefined, 'wbw-cp-filter-bar');
        const searchInp = document.createElement('input');
        searchInp.type = 'search';
        searchInp.className = 'text_pole';
        searchInp.placeholder = '搜索角色名 / 别名 / 皮肤名…';
        searchInp.value = galleryQuery;
        searchInp.setAttribute('aria-label', '搜索立绘角色');
        let searchTimer = null;
        searchInp.addEventListener('input', () => {
            galleryQuery = searchInp.value;
            galleryPage = 1;
            if (searchTimer !== null) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                searchTimer = null;
                renderPanel();
                const ref = panel?.querySelector('[data-cp-search]');
                if (ref) {
                    ref.focus();
                    try { ref.setSelectionRange(ref.value.length, ref.value.length); } catch {}
                }
            }, 140);
        });
        searchInp.dataset.cpSearch = '';

        const workSel = document.createElement('select');
        workSel.className = 'text_pole';
        workSel.setAttribute('aria-label', '按作品筛选');
        workSel.add(new Option(`全部作品（${chars.length}）`, ''));
        for (const w of works) workSel.add(new Option(w, w));
        workSel.value = galleryWork;
        workSel.addEventListener('change', () => {
            galleryWork = workSel.value;
            galleryPage = 1;
            renderPanel();
        });

        const viewBtn = el('button', galleryView === 'grid' ? '切换列表' : '切换网格', 'menu_button');
        viewBtn.type = 'button';
        viewBtn.addEventListener('click', () => {
            galleryView = galleryView === 'grid' ? 'list' : 'grid';
            renderPanel();
        });

        filterBar.append(searchInp, workSel, viewBtn);
        listCard.append(filterBar);

        if (reviewBarOpen) {
            const revBar = el('div', undefined, 'wbw-cp-review-bar');
            const revInfo = el(
                'small',
                `审核进度：已审 ${reviewSum.reviewed} / ${reviewSum.total} · ✓ 正常 ${reviewSum.okCount} · ✗ 异常 ${reviewSum.badCount} · 缺背景 ${reviewSum.bgCount} · 剩 ${reviewSum.remaining}（日志含当前作品和搜索范围内的全部问题）`,
            );
            const revActs = el('div', undefined, 'wbw-actions');
            const scope = document.createElement('select');
            scope.setAttribute('aria-label', '审核范围');
            scope.add(new Option('仅换装（不含原皮）', SKIN_REVIEW_KEY));
            scope.add(new Option('全图库（原记录）', REVIEW_STORAGE_KEY));
            scope.value = reviewKey;
            scope.addEventListener('change', () => {
                reviewClearArmed = false;
                reviewKey = scope.value;
                queueFilter = 'pending';
                reviewState = loadReviewState(localStore, reviewKey);
                renderPanel();
            });
            const filter = document.createElement('select');
            filter.setAttribute('aria-label', '审核状态');
            for (const [key, label, count] of [
                ['pending', '未审核', reviewSum.remaining],
                ['bad', '异常', reviewSum.badCount],
                ['bg', '缺背景', reviewSum.bgCount],
                ['ok', '正常', reviewSum.okCount],
                ['all', '全部', reviewSum.total],
            ]) filter.add(new Option(label + '（' + count + '）', key));
            filter.value = queueFilter;
            filter.addEventListener('change', () => {
                queueFilter = filter.value;
                renderPanel();
            });
            const startRevBtn = el('button', queue.length
                ? (queueFilter !== 'pending' ? '复核所选' : reviewSum.reviewed ? '继续审核' : '开始审核')
                : '暂无图片', 'menu_button wbw-cp-btn-ok');
            startRevBtn.type = 'button';
            startRevBtn.disabled = !queue.length;
            startRevBtn.addEventListener('click', () => {
                reportEntries = flatScopeEntries;
                viewer.open(queue, 0, { reviewMode: true });
            });

            const copyLogBtn = el('button', '复制异常日志', 'menu_button');
            copyLogBtn.type = 'button';
            copyLogBtn.disabled = reviewSum.allReviewedCount === 0;
            copyLogBtn.addEventListener('click', () => { void copyReviewReport(flatScopeEntries); });

            const dlLogBtn = el('button', '下载日志', 'menu_button');
            dlLogBtn.type = 'button';
            dlLogBtn.disabled = reviewSum.allReviewedCount === 0;
            dlLogBtn.addEventListener('click', () => {
                downloadReviewReport(formatReviewReport(reviewState, flatScopeEntries, { filterLabel: buildFilterLabel(), includeExtra: false }));
            });

            const clearBtn = el('button', reviewClearArmed ? '再点确认清空' : '清空本轮记录', 'menu_button');
            clearBtn.type = 'button';
            clearBtn.disabled = reviewSum.allReviewedCount === 0;
            clearBtn.addEventListener('click', () => {
                if (!reviewClearArmed) {
                    reviewClearArmed = true;
                    if (reviewClearTimer !== null) clearTimeout(reviewClearTimer);
                    reviewClearTimer = setTimeout(() => {
                        reviewClearArmed = false;
                        reviewClearTimer = null;
                        if (!disposed) renderPanel();
                    }, 4000);
                    renderPanel();
                    return;
                }
                if (reviewClearTimer !== null) {
                    clearTimeout(reviewClearTimer);
                    reviewClearTimer = null;
                }
                reviewClearArmed = false;
                queueFilter = 'pending';
                persistReview(clearReviewState(localStore, reviewKey));
                setStatus('已清空所选审核轮次的记录。');
                renderPanel();
            });

            revActs.append(scope, filter, startRevBtn, copyLogBtn, dlLogBtn, clearBtn);
            revBar.append(revInfo, revActs);
            listCard.append(revBar);
        }

        if (!chars.length) {
            listCard.append(el('small', '还没有登记任何角色。先在上面添加角色名，再上传 1 张或多张皮肤立绘即可试跑。', 'wbw-muted-text'));
        } else if (!filteredChars.length) {
            listCard.append(el('small', '没有符合当前筛选条件的角色。', 'wbw-muted-text'));
        } else {
            const pendingSet = new Set(tracker.getPendingResendList(sc));
            const wrap = el('div', undefined, galleryView === 'grid' ? 'wbw-cp-gallery-grid' : 'wbw-cp-gallery-list');

            const attachThumb = (imgNode, charId, skinId) => {
                if (!storage || !skinId) return;
                imgNode.loading = 'lazy';
                imgNode.decoding = 'async';
                imgNode.draggable = false;
                void resolvePreviewUrl(charId, skinId).then((url) => {
                    if (url && !disposed && imgNode.isConnected) imgNode.src = url;
                }).catch(() => {});
            };

            for (const ch of pageChars) {
                const skinIds = Object.keys(ch.skins || {});
                const effSkin = resolveEffectiveSkinId(ch, tracker.getSkinOverride(sc, ch.id));
                const skinMeta = effSkin ? ch.skins?.[effSkin] : null;
                const sentSkin = tracker.getSentStatus(sc, ch.id);
                const stateText = pendingSet.has(ch.id) ? '待补发' : (sentSkin === effSkin && effSkin ? '已发' : '未发');
                const stateTone = pendingSet.has(ch.id) ? 'warn' : (sentSkin === effSkin && effSkin ? 'ok' : 'muted');

                if (galleryView === 'grid') {
                    const card = el('div', undefined, 'wbw-cp-tile');
                    const thumbBtn = el('button', undefined, 'wbw-cp-tile-thumb');
                    thumbBtn.type = 'button';
                    thumbBtn.disabled = !skinIds.length;
                    thumbBtn.title = skinIds.length ? `点击放大预览：${ch.name}（${skinMeta?.label || ''}）` : '暂无立绘';
                    if (skinIds.length && effSkin) {
                        const imgNode = document.createElement('img');
                        imgNode.alt = `${ch.name} - ${skinMeta?.label || ''}`;
                        thumbBtn.append(imgNode);
                        attachThumb(imgNode, ch.id, effSkin);
                        thumbBtn.addEventListener('click', () => openGalleryPreview(filteredChars, ch.id, effSkin));
                    } else {
                        thumbBtn.append(el('span', '无图', 'wbw-muted-text'));
                    }
                    const skinCountTag = skinIds.length > 1 ? el('span', `${skinIds.length} 皮`, 'wbw-cp-tile-count') : null;
                    if (skinCountTag) thumbBtn.append(skinCountTag);
                    const chRev = getCharacterReviewSummary(reviewState, ch, effSkin);
                    if (chRev.badCount > 0 || chRev.bgCount > 0 || chRev.effStatus === 'ok') {
                        const revTag = el(
                            'span',
                            chRev.badCount > 0 ? (chRev.badCount > 1 ? `✗ ${chRev.badCount}` : '✗') : chRev.bgCount ? '缺背景' : '✓',
                            'wbw-cp-tile-review',
                        );
                        revTag.dataset.status = chRev.badCount > 0 ? 'bad' : chRev.bgCount ? 'bg' : 'ok';
                        thumbBtn.append(revTag);
                    }

                    const meta = el('div', undefined, 'wbw-cp-tile-meta');
                    meta.append(
                        el('strong', ch.name, 'wbw-cp-tile-name'),
                        el('small', `${ch.work ? `[${ch.work}] ` : ''}${skinMeta?.label || '未传皮肤'}`, 'wbw-cp-tile-sub'),
                    );

                    const foot = el('div', undefined, 'wbw-cp-tile-actions');
                    const pvBtn = el('button', '看图', 'menu_button');
                    pvBtn.type = 'button';
                    pvBtn.disabled = !skinIds.length;
                    pvBtn.addEventListener('click', () => openGalleryPreview(filteredChars, ch.id, effSkin));

                    const toBatchBtn = el('button', '制卡', 'menu_button');
                    toBatchBtn.type = 'button';
                    toBatchBtn.title = '送到「角色卡批量生成」名单并携带当前皮肤';
                    toBatchBtn.disabled = !portraitsBridge;
                    toBatchBtn.addEventListener('click', () => sendEntryToBatch({
                        charId: ch.id,
                        charName: ch.name,
                        work: ch.work || '',
                        skinId: effSkin || '',
                        skinLabel: skinMeta?.label || '',
                    }));

                    const upBtn = el('button', '传皮', 'menu_button');
                    upBtn.type = 'button';
                    upBtn.disabled = !storage;
                    upBtn.addEventListener('click', () => openUploadSkinModal(ch));

                    foot.append(pvBtn, toBatchBtn, upBtn);
                    card.append(thumbBtn, meta, foot);
                    wrap.append(card);
                } else {
                    const row = el('div', undefined, 'wbw-cp-char-row');
                    const top = el('div', undefined, 'wbw-cp-list-head');
                    const thumbBtn = el('button', undefined, 'wbw-cp-row-thumb');
                    thumbBtn.type = 'button';
                    thumbBtn.disabled = !skinIds.length;
                    if (skinIds.length && effSkin) {
                        const imgNode = document.createElement('img');
                        imgNode.alt = ch.name;
                        thumbBtn.append(imgNode);
                        attachThumb(imgNode, ch.id, effSkin);
                        thumbBtn.addEventListener('click', () => openGalleryPreview(filteredChars, ch.id, effSkin));
                    } else {
                        thumbBtn.append(el('span', '无', 'wbw-muted-text'));
                    }
                    const titleWrap = el('span', undefined, 'wbw-cp-row-title');
                    titleWrap.append(el('strong', ch.work ? `[${ch.work}] ${ch.name}` : ch.name));
                    if (ch.aliases?.length) titleWrap.append(el('small', `（别名：${ch.aliases.join('、')}）`, 'wbw-muted-text'));
                    const stateBadge = el('span', stateText, 'wbw-badge');
                    stateBadge.dataset.tone = stateTone;
                    const chRev = getCharacterReviewSummary(reviewState, ch, effSkin);
                    top.append(thumbBtn, titleWrap);
                    if (chRev.badCount > 0 || chRev.bgCount > 0 || chRev.effStatus === 'ok') {
                        const revBadge = el('span', chRev.badCount > 0 ? `✗ ${chRev.badCount}` : chRev.bgCount ? '缺背景' : '✓', 'wbw-cp-row-review');
                        revBadge.dataset.status = chRev.badCount > 0 ? 'bad' : chRev.bgCount ? 'bg' : 'ok';
                        top.append(revBadge);
                    }
                    top.append(stateBadge);
                    row.append(top);

                    const ctl = el('div', undefined, 'wbw-actions');
                    if (skinIds.length) {
                        const skinSel = document.createElement('select');
                        skinSel.className = 'text_pole wbw-cp-skin-sel';
                        for (const sid of skinIds) {
                            const s = ch.skins[sid];
                            skinSel.add(new Option(`${s.label} (${s.width}×${s.height}${s.hasFaceInset ? '·特写' : ''})`, sid, sid === effSkin, sid === effSkin));
                        }
                        skinSel.addEventListener('change', () => {
                            tracker.setSkinOverride(sc, ch.id, skinSel.value);
                            setStatus(`已为本聊天切换「${ch.name}」为皮肤「${ch.skins[skinSel.value]?.label || skinSel.value}」，下次提及将自动重发。`);
                            renderPanel();
                        });
                        ctl.append(skinSel);

                        const pvBtn = el('button', '预览', 'menu_button');
                        pvBtn.type = 'button';
                        pvBtn.addEventListener('click', () => openGalleryPreview(filteredChars, ch.id, effSkin));
                        ctl.append(pvBtn);

                        const resendBtn = el('button', '本轮补发', 'menu_button');
                        resendBtn.type = 'button';
                        resendBtn.addEventListener('click', () => {
                            tracker.queueResend(sc, ch.id);
                            setStatus(`已将「${ch.name}」加入下一轮强制补发队列（仅发送 1 次）。`);
                            renderPanel();
                        });
                        ctl.append(resendBtn);

                        const delSkinBtn = el('button', '删当前皮', 'menu_button');
                        delSkinBtn.type = 'button';
                        delSkinBtn.addEventListener('click', async () => {
                            if (!effSkin) return;
                            try {
                                const res = await storage.deleteSkin(ch.id, effSkin);
                                refreshManifestAndNotify(res.manifest);
                                renderPanel();
                            } catch (err) {
                                setStatus(err?.message || '删除皮肤失败。');
                            }
                        });
                        ctl.append(delSkinBtn);
                    }

                    const toBatchBtn = el('button', '送去批量制卡', 'menu_button');
                    toBatchBtn.type = 'button';
                    toBatchBtn.disabled = !portraitsBridge;
                    toBatchBtn.addEventListener('click', () => sendEntryToBatch({
                        charId: ch.id,
                        charName: ch.name,
                        work: ch.work || '',
                        skinId: effSkin || '',
                        skinLabel: skinMeta?.label || '',
                    }));

                    const upBtn = el('button', '上传皮肤', 'menu_button');
                    upBtn.type = 'button';
                    upBtn.disabled = !storage;
                    upBtn.addEventListener('click', () => openUploadSkinModal(ch));

                    const delCharBtn = el('button', '删角色', 'menu_button');
                    delCharBtn.type = 'button';
                    delCharBtn.disabled = !storage;
                    delCharBtn.addEventListener('click', async () => {
                        try {
                            const res = await storage.deleteCharacter(ch.id);
                            refreshManifestAndNotify(res.manifest);
                            renderPanel();
                        } catch (err) {
                            setStatus(err?.message || '删除角色失败。');
                        }
                    });

                    ctl.append(toBatchBtn, upBtn, delCharBtn);
                    row.append(ctl);
                    wrap.append(row);
                }
            }
            listCard.append(wrap);

            if (totalPages > 1) {
                const pager = el('div', undefined, 'wbw-cp-pager');
                const prevP = el('button', '上一页', 'menu_button');
                prevP.type = 'button';
                prevP.disabled = galleryPage <= 1;
                prevP.addEventListener('click', () => { galleryPage -= 1; renderPanel(); });
                const nextP = el('button', '下一页', 'menu_button');
                nextP.type = 'button';
                nextP.disabled = galleryPage >= totalPages;
                nextP.addEventListener('click', () => { galleryPage += 1; renderPanel(); });
                pager.append(prevP, el('small', `第 ${galleryPage} / ${totalPages} 页 · 本页 ${pageChars.length} 角色`), nextP);
                listCard.append(pager);
            }
        }
        panel.append(listCard);

        // Import / Export pack
        const packCard = el('div', undefined, 'wbw-card wbw-cp-card');
        packCard.append(el('strong', '图库包导入 / 导出（IndexedDB 与服务端目录互通）'));
        const pActions = el('div', undefined, 'wbw-actions');
        const exportBtn = el('button', '导出图库包（JSON）', 'menu_button');
        exportBtn.type = 'button';
        exportBtn.disabled = !storage || !chars.length;
        exportBtn.addEventListener('click', async () => {
            try {
                const pack = await storage.exportPack();
                const blob = new Blob([JSON.stringify(pack)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `wbw-portraits-pack-${new Date().toISOString().slice(0, 10)}.json`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                setStatus('已导出便携图库包。');
            } catch (err) {
                setStatus(err?.message || '导出失败。');
            }
        });

        const importInp = document.createElement('input');
        importInp.type = 'file';
        importInp.accept = 'application/json';
        importInp.hidden = true;
        importInp.addEventListener('change', async () => {
            const file = importInp.files?.[0];
            if (!file) return;
            try {
                const text = await file.text();
                const res = await storage.importPack(JSON.parse(text));
                manifest = res.manifest;
                setStatus(`已导入 ${res.charCount} 个角色 / ${res.skinCount} 张立绘皮肤。`);
                renderPanel();
            } catch (err) {
                setStatus(err?.message || '导入失败。');
            } finally {
                importInp.value = '';
            }
        });
        const importBtn = el('button', '导入图库包（JSON）', 'menu_button');
        importBtn.type = 'button';
        importBtn.disabled = !storage;
        importBtn.addEventListener('click', () => importInp.click());

        pActions.append(exportBtn, importBtn, importInp);
        packCard.append(pActions);
        panel.append(packCard);
    }

    if (hasDom) {
        await initStorage(settings.storageBackend);
    }

    function unmount() {
        disposed = true;
        if (reviewClearTimer !== null) {
            clearTimeout(reviewClearTimer);
            reviewClearTimer = null;
        }
        viewer.dispose();
        closeModal();
        clearSendToast();
        storage?.clearCache?.();
        tracker.abortPending();
        panel?.remove();
    }

    modCtx.signal.addEventListener('abort', unmount, { once: true });

    return {
        element: panel,
        tracker,
        getSettings: () => settings,
        updateSettings,
        refreshStorage: () => initStorage(settings.storageBackend),
        onPopupOpen: () => renderPanel(),
        unmount,
    };
}

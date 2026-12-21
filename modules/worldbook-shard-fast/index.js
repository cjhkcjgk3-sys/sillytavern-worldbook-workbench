import {
    applyHydratedContent,
    buildMergedWorldbookJson,
    computeShardFillPlan,
    createLruMap,
    detectBookShardId,
    fastFilterEntries,
    formatBytes,
    formatSnapshotReason,
    normalizeSettings,
    parseShardPointer,
} from './core.js';
import { createShardStoreClient } from './client.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function downloadJson(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function defaultLoadHostWorldInfoModules() {
    if (typeof window === 'undefined') return null;
    try {
        const wiMod = await import('/scripts/world-info.js');
        const filtersMod = await import('/scripts/filters.js');
        return {
            worldInfoFilter: wiMod?.worldInfoFilter ?? null,
            filterType: filtersMod?.FILTER_TYPES?.WORLD_INFO_SEARCH ?? 'world_info_search',
            loadWorldInfo: wiMod?.loadWorldInfo ?? null,
        };
    } catch {
        return null;
    }
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const rawSettings = modCtx.getModuleSettings();
    const initial = normalizeSettings(rawSettings);
    Object.assign(rawSettings, initial);

    const shardCache = createLruMap(64);
    const bodySearchCache = createLruMap(30);
    const stats = {
        searchFastCount: 0,
        hydratedCount: 0,
        hydrateChars: 0,
        hydrateMissCount: 0,
        savedCount: 0,
        rollbackCount: 0,
        lastSearchMs: 0,
    };

    const getCtx = () => modCtx.getHostContext();
    const getHeaders = () => {
        const ctx = getCtx();
        return typeof ctx?.getRequestHeaders === 'function'
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
    };

    let panelEl = null;
    let activeOverlay = null;
    let entriesObserver = null;
    let activeEditorBookName = '';
    let activeEditorBookData = null;
    let activeEditorBookId = null;
    let lastWarnAt = 0;
    let searchSeq = 0;
    let origFilterFn = null;
    let hookedFilterObj = null;
    let hookedFilterKey = null;
    let hostWiModules = null;

    const client = createShardStoreClient({
        fetchImpl: modCtx.hostApis?.shardStoreFetchImpl ?? null,
        getHeaders,
        onStatusChange: () => renderUI(),
    });

    function notifyWarn(msg) {
        const now = Date.now();
        if (now - lastWarnAt < 30000) return;
        lastWarnAt = now;
        const t = globalThis.toastr;
        if (typeof t?.warning === 'function') t.warning(msg, '大书分片与极速检索');
        else console.warn('[WBW ShardFast]', msg);
    }

    function notifyOk(msg) {
        const t = globalThis.toastr;
        if (typeof t?.success === 'function') t.success(msg, '大书分片与极速检索');
    }

    function setPanelStatus(msg) {
        const node = panelEl?.querySelector('[data-sf-status]');
        if (node) node.textContent = msg;
    }

    function renderUI(statusMsg = '') {
        if (!panelEl || !modCtx.isCurrent()) return;
        const s = normalizeSettings(rawSettings);
        const health = client.getStatus();

        const badge = panelEl.querySelector('[data-sf-badge]');
        if (badge) {
            if (!s.enabled) {
                badge.dataset.tone = 'muted';
                badge.textContent = '○ 已暂停（已恢复原生搜索）';
            } else if (health.ready) {
                const lim = health.limits;
                const limText = lim ? ` · 快照上限 ${lim.perEntry}/条、${lim.perBook}/书` : '';
                badge.dataset.tone = 'ok';
                badge.textContent = `✓ 分片服务端已就绪${limText}`;
            } else {
                badge.dataset.tone = 'warn';
                badge.textContent = `⚠ 未检测到分片服务端（仅极速搜索生效）`;
            }
        }

        const enabledEl = panelEl.querySelector('[data-sf-enabled]');
        const searchEl = panelEl.querySelector('[data-sf-search]');
        const bodyEl = panelEl.querySelector('[data-sf-body]');
        const hydrateEl = panelEl.querySelector('[data-sf-hydrate]');
        const statsEl = panelEl.querySelector('[data-sf-stats]');
        const hintEl = panelEl.querySelector('[data-sf-error-hint]');

        if (enabledEl) enabledEl.checked = s.enabled;
        if (searchEl) searchEl.checked = s.accelerateSearch;
        if (bodyEl) bodyEl.checked = s.includeBodySearch;
        if (hydrateEl) hydrateEl.checked = s.hydrateEnabled;

        if (hintEl) {
            hintEl.textContent = health.ready || !health.checked
                ? ''
                : `检测结果：${health.error}（请按下方步骤安装 server-plugins/wbw-shard-store 并开启 enableServerPlugins: true）`;
        }

        if (statsEl) {
            const bookHint = activeEditorBookId ? ` · 当前编辑分片书：${activeEditorBookId}` : '';
            statsEl.textContent = `本次会话：快搜 ${stats.searchFastCount} 次（最近 ${stats.lastSearchMs.toFixed(1)} ms） · 补填 ${stats.hydratedCount} 条（${formatBytes(stats.hydrateChars * 2)}） · 缺失 ${stats.hydrateMissCount} 条 · 保存 ${stats.savedCount} 次 · 回滚 ${stats.rollbackCount} 次${bookHint}`;
        }

        if (statusMsg) setPanelStatus(statusMsg);
    }

    function restoreSearchHook() {
        if (hookedFilterObj && hookedFilterKey && origFilterFn) {
            hookedFilterObj.filterFunctions[hookedFilterKey] = origFilterFn;
        }
        hookedFilterObj = null;
        hookedFilterKey = null;
        origFilterFn = null;
    }

    function installSearchHook(mods) {
        restoreSearchHook();
        if (!mods?.worldInfoFilter?.filterFunctions) return false;
        const filterObj = mods.worldInfoFilter;
        const key = mods.filterType || 'world_info_search';
        if (typeof filterObj.filterFunctions[key] !== 'function') return false;

        hookedFilterObj = filterObj;
        hookedFilterKey = key;
        origFilterFn = filterObj.filterFunctions[key];

        const wbwFastWiSearch = function wbwFastWiSearch(data) {
            const s = normalizeSettings(rawSettings);
            if (!modCtx.isCurrent() || !s.enabled || !s.accelerateSearch) {
                return origFilterFn.call(filterObj, data);
            }
            const term = filterObj.filterData?.[key];
            if (!term || !String(term).trim()) {
                return data;
            }

            const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
            const bookId = detectBookShardId(data);
            const cacheKey = bookId ? `${bookId}::${String(term).trim().toLowerCase()}` : null;
            let bodyHitUids = null;

            if (s.includeBodySearch && bookId) {
                const cached = bodySearchCache.get(cacheKey);
                if (cached instanceof Set) {
                    bodyHitUids = cached;
                } else if (client.getStatus().ready) {
                    const seq = ++searchSeq;
                    const expectedTerm = term;
                    client.searchBody(bookId, term).then((res) => {
                        if (!modCtx.isCurrent() || seq !== searchSeq) return;
                        if (String(filterObj.filterData?.[key] ?? '') !== String(expectedTerm)) return;
                        const uidSet = new Set((res?.uids || []).map(String));
                        bodySearchCache.set(cacheKey, uidSet);
                        filterObj.onDataChanged?.();
                    }).catch(() => {
                        // keep metadata hits if server search fails
                    });
                }
            }

            const result = fastFilterEntries(data, term, {
                includeBody: s.includeBodySearch,
                bodyHitUids,
            });
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            stats.searchFastCount += 1;
            stats.lastSearchMs = Math.max(0, elapsed);

            if (typeof filterObj.cacheScores === 'function') {
                filterObj.cacheScores(key, result.scores);
            }
            return result.filtered;
        };
        // ST FilterHelper.applyFilters invokes Object.values(filterFunctions) without `this`.
        filterObj.filterFunctions[key] = wbwFastWiSearch.bind(filterObj);
        return true;
    }

    const onScanDone = async (args) => {
        const s = normalizeSettings(rawSettings);
        if (!modCtx.isCurrent() || !s.enabled || !s.hydrateEnabled) return;
        const activatedMap = args?.activated?.entries;
        if (!activatedMap) return;

        const { plan, byBook } = computeShardFillPlan(activatedMap, {
            maxEntries: s.maxHydrateEntries,
        });
        if (!plan.length) return;

        const contentByBook = new Map();
        const fetchJobs = [];

        for (const [bookId, uids] of byBook.entries()) {
            const bookMap = new Map();
            contentByBook.set(bookId, bookMap);
            const missingUids = [];
            for (const uid of uids) {
                const cached = shardCache.get(`${bookId}:${uid}`);
                if (typeof cached === 'string') {
                    bookMap.set(uid, cached);
                } else {
                    missingUids.push(uid);
                }
            }
            if (missingUids.length) {
                fetchJobs.push(
                    client.batchGet(bookId, missingUids).then((res) => {
                        const returned = res?.entries && typeof res.entries === 'object' ? res.entries : {};
                        for (const [uid, text] of Object.entries(returned)) {
                            if (typeof text === 'string') {
                                bookMap.set(uid, text);
                                shardCache.set(`${bookId}:${uid}`, text);
                            }
                        }
                    }).catch((err) => {
                        notifyWarn(`无法读取分片世界书「${bookId}」正文：${err?.message || '服务端未连接'}。请先安装 wbw-shard-store 插件。`);
                    }),
                );
            }
        }

        if (fetchJobs.length) {
            await Promise.all(fetchJobs);
        }

        const applied = applyHydratedContent(plan, contentByBook, { maxChars: s.maxHydrateChars });
        stats.hydratedCount += applied.filled;
        stats.hydrateChars += applied.totalChars;
        stats.hydrateMissCount += applied.missing.length;

        if (applied.missing.length > 0) {
            notifyWarn(`有 ${applied.missing.length} 个分片条目未读取到正文（请确认服务端分片插件和目录已就绪）。`);
        }
        if (applied.budgetSkipped.length > 0) {
            notifyWarn(`已按单轮字符上限跳过 ${applied.budgetSkipped.length} 条分片正文补填。`);
        }
        modCtx.track?.('hydrate');
        renderUI();
    };

    function closeOverlay() {
        activeOverlay?.remove();
        activeOverlay = null;
    }

    function openOverlayShell(titleText) {
        closeOverlay();
        const overlay = el('div', 'wbw-sf-overlay');
        const modal = el('div', 'wbw-sf-modal');
        const head = el('div', 'wbw-sf-modal-head');
        const title = el('h3', '', titleText);
        const closeBtn = el('button', 'menu_button', '关闭');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeOverlay);
        head.append(title, closeBtn);
        const body = el('div', 'wbw-sf-modal-body');
        modal.append(head, body);
        overlay.append(modal);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeOverlay();
        });
        document.body.append(overlay);
        activeOverlay = overlay;
        return { overlay, modal, body, title };
    }

    async function readSelectedEditorBook() {
        if (!hasDom) return null;
        const select = document.querySelector('#world_editor_select');
        if (!select || !select.value) return null;
        const name = select.options?.[select.selectedIndex]?.text?.trim() || '';
        if (!name) return null;
        if (activeEditorBookName === name && activeEditorBookData) {
            return { name, data: activeEditorBookData, bookId: activeEditorBookId };
        }
        const loader = hostWiModules?.loadWorldInfo;
        let data = null;
        if (typeof loader === 'function') {
            data = await loader(name);
        } else {
            const res = await fetch('/api/worldinfo/get', {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify({ name }),
                cache: 'no-store',
            });
            if (res.ok) data = await res.json();
        }
        if (!data?.entries) return null;
        const bookId = detectBookShardId(Object.values(data.entries));
        activeEditorBookName = name;
        activeEditorBookData = data;
        activeEditorBookId = bookId;
        return { name, data, bookId };
    }

    async function openEntryEditorModal(bookId, uid, commentHint = '') {
        const { body, title } = openOverlayShell(`编辑分片正文 · ${commentHint || `UID ${uid}`}`);
        const statusLine = el('div', 'wbw-status', '正在读取单条正文（约 25 KB）…');
        const metaLine = el('small', 'wbw-muted-text', '');
        const textarea = el('textarea', 'text_pole wbw-sf-textarea');
        textarea.disabled = true;

        const actions = el('div', 'wbw-actions');
        const saveBtn = el('button', 'menu_button', '保存此条目（自动备份旧版）');
        saveBtn.type = 'button';
        saveBtn.disabled = true;
        const refreshSnapBtn = el('button', 'menu_button', '刷新历史快照');
        refreshSnapBtn.type = 'button';
        actions.append(saveBtn, refreshSnapBtn);

        const snapHeading = el('strong', 'wbw-diag-subtitle', '本条历史快照（滚动保留，点击一键回滚）');
        const snapList = el('div', 'wbw-sf-snap-list');
        body.append(statusLine, metaLine, textarea, actions, snapHeading, snapList);

        let loadedHash = '';
        let loadedComment = commentHint || '';

        async function loadSnapshots() {
            snapList.replaceChildren(el('small', 'wbw-muted-text', '加载快照中…'));
            try {
                const res = await client.listEntrySnapshots(bookId, uid);
                const list = Array.isArray(res?.snapshots) ? res.snapshots : [];
                snapList.replaceChildren();
                if (!list.length) {
                    snapList.append(el('small', 'wbw-muted-text', '暂无历史快照（首次修改保存后会自动生成）。'));
                    return;
                }
                for (const snap of list) {
                    const row = el('div', 'wbw-sf-item');
                    const main = el('div', 'wbw-sf-item-main');
                    main.append(
                        el('div', 'wbw-sf-item-title', `${snap.iso} · ${formatSnapshotReason(snap.reason)} · ${snap.chars} 字`),
                        el('div', 'wbw-sf-item-sub', snap.preview || '（空内容）'),
                    );
                    const rbBtn = el('button', 'menu_button', '回滚');
                    rbBtn.type = 'button';
                    rbBtn.addEventListener('click', async () => {
                        const ok = typeof window.confirm === 'function'
                            ? window.confirm(`确认将「${loadedComment || uid}」回滚到 ${snap.iso} 的版本吗？\n当前内容会先自动存一份快照，可随时反悔撤销。`)
                            : true;
                        if (!ok) return;
                        statusLine.textContent = '正在回滚并校验…';
                        try {
                            const rb = await client.rollback(bookId, uid, snap.id);
                            textarea.value = rb.content;
                            loadedHash = rb.hash;
                            shardCache.set(`${bookId}:${uid}`, rb.content);
                            bodySearchCache.clear();
                            stats.rollbackCount += 1;
                            metaLine.textContent = `书：${bookId} · UID：${uid} · 当前 ${rb.chars} 字（${formatBytes(rb.bytes)}）`;
                            statusLine.textContent = `✓ 已回滚至 ${rb.restoredFromIso}（回滚前版本已自动备份）。`;
                            notifyOk('已回滚至所选时间戳快照');
                            await loadSnapshots();
                            renderUI();
                        } catch (err) {
                            statusLine.textContent = `✗ 回滚失败：${err?.message || '未知错误'}`;
                        }
                    });
                    row.append(main, rbBtn);
                    snapList.append(row);
                }
            } catch (err) {
                snapList.replaceChildren(el('small', 'wbw-muted-text', `快照读取失败：${err?.message || '未知错误'}`));
            }
        }

        try {
            const data = await client.getEntry(bookId, uid);
            loadedHash = data.hash || '';
            loadedComment = data.comment || commentHint || '';
            title.textContent = `编辑分片正文 · ${loadedComment || `UID ${uid}`}`;
            textarea.value = data.content ?? '';
            textarea.disabled = false;
            saveBtn.disabled = false;
            metaLine.textContent = `书：${bookId} · UID：${uid} · 当前 ${data.chars} 字（${formatBytes(data.bytes)}）· 历史快照 ${data.snapshotCount ?? 0} 份`;
            statusLine.textContent = '✓ 已加载（仅读取本条分片）。';
            await loadSnapshots();
        } catch (err) {
            statusLine.textContent = `✗ 加载失败：${err?.message || '请确认服务端 wbw-shard-store 已就绪'}`;
            return;
        }

        textarea.addEventListener('input', () => {
            const len = textarea.value.length;
            metaLine.textContent = `书：${bookId} · UID：${uid} · 编辑中 ${len} 字（未保存）`;
        });

        saveBtn.addEventListener('click', async () => {
            saveBtn.disabled = true;
            statusLine.textContent = '正在原子写入并回读校验…';
            try {
                const res = await client.putEntry(bookId, uid, {
                    content: textarea.value,
                    expectedHash: loadedHash,
                    comment: loadedComment,
                });
                loadedHash = res.hash;
                shardCache.set(`${bookId}:${uid}`, textarea.value);
                bodySearchCache.clear();
                stats.savedCount += 1;
                metaLine.textContent = `书：${bookId} · UID：${uid} · 当前 ${res.chars} 字（${formatBytes(res.bytes)}）`;
                statusLine.textContent = res.unchanged
                    ? '内容无变化，未生成新快照。'
                    : `✓ 已保存并校验通过（仅上传 ${formatBytes(res.bytes)}，旧版已存快照${res.pruned ? `，滚动清理 ${res.pruned} 份旧快照` : ''}）。`;
                await loadSnapshots();
                renderUI();
            } catch (err) {
                statusLine.textContent = `✗ 保存失败：${err?.message || '未知错误'}`;
            } finally {
                saveBtn.disabled = false;
            }
        });

        refreshSnapBtn.addEventListener('click', loadSnapshots);
    }

    async function openQuickFinderModal() {
        const info = await readSelectedEditorBook();
        if (!info || !info.bookId) {
            setPanelStatus('请先在酒馆「世界信息」面板选中一本索引壳世界书（含 wbwShard 指针）。');
            return;
        }
        const entries = Object.values(info.data.entries).filter((e) => e && typeof e === 'object');
        const { body } = openOverlayShell(`极速查/改条目 · ${info.name}（${entries.length} 条）`);
        const searchInput = el('input', 'text_pole');
        searchInput.type = 'search';
        searchInput.placeholder = '输入名字/关键词/作品名（清空也是 0 ms，支持多词空格分隔）';
        const includeBodyLabel = el('label', 'checkbox_label');
        const includeBodyCb = el('input');
        includeBodyCb.type = 'checkbox';
        includeBodyLabel.append(includeBodyCb, document.createTextNode('同时搜正文（服务端精确检索，不拉整书到手机）'));

        const infoLine = el('small', 'wbw-muted-text', '');
        const listEl = el('div', 'wbw-sf-list');
        body.append(searchInput, includeBodyLabel, infoLine, listEl);

        let localSeq = 0;

        function renderResults(query, bodyHitSet = null, bodyElapsed = null) {
            const t0 = performance.now();
            const res = fastFilterEntries(entries, query, {
                includeBody: includeBodyCb.checked,
                bodyHitUids: bodyHitSet,
            });
            const ms = performance.now() - t0;
            const shown = res.filtered.slice(0, 80);
            listEl.replaceChildren();
            const bodyNote = bodyElapsed !== null ? ` · 服务端正文扫 ${bodyElapsed} ms` : '';
            infoLine.textContent = `命中 ${res.filtered.length} 条（显示前 ${shown.length} 条）· 本地耗时 ${ms.toFixed(1)} ms${bodyNote}`;
            for (const entry of shown) {
                const row = el('div', 'wbw-sf-item');
                const main = el('div', 'wbw-sf-item-main');
                const disabledTag = entry.disable ? ' [已停用]' : '';
                main.append(
                    el('div', 'wbw-sf-item-title', `${entry.comment || `UID ${entry.uid}`}${disabledTag}`),
                    el('div', 'wbw-sf-item-sub', `关键词：${(entry.key || []).join('、') || '（无）'}`),
                );
                const ptr = parseShardPointer(entry);
                const editBtn = el('button', 'menu_button', '编辑正文');
                editBtn.type = 'button';
                editBtn.disabled = !ptr;
                editBtn.addEventListener('click', () => {
                    if (ptr) void openEntryEditorModal(ptr.bookId, ptr.uid, entry.comment || '');
                });
                row.append(main, editBtn);
                listEl.append(row);
            }
        }

        const runQuery = () => {
            const q = searchInput.value;
            renderResults(q, null, null);
            if (!includeBodyCb.checked || !q.trim() || !client.getStatus().ready) return;
            const seq = ++localSeq;
            client.searchBody(info.bookId, q).then((res) => {
                if (seq !== localSeq || !activeOverlay) return;
                renderResults(q, new Set((res?.uids || []).map(String)), res?.elapsedMs ?? null);
            }).catch((err) => {
                infoLine.textContent = `服务端正文检索失败：${err?.message || '未知错误'}`;
            });
        };

        searchInput.addEventListener('input', runQuery);
        includeBodyCb.addEventListener('change', runQuery);
        renderResults('', null, null);
        searchInput.focus();
    }

    async function openBookSnapshotTimelineModal() {
        const info = await readSelectedEditorBook();
        const bookId = info?.bookId || (await client.listBooks().catch(() => null))?.books?.[0]?.bookId;
        if (!bookId) {
            setPanelStatus('未找到分片世界书，请先选中索引壳书并确认服务端分片插件已就绪。');
            return;
        }
        const { body } = openOverlayShell(`整书滚动快照时间轴 · ${bookId}`);
        const statusLine = el('div', 'wbw-status', '正在读取最近快照…');
        const listEl = el('div', 'wbw-sf-list');
        body.append(statusLine, listEl);

        async function load() {
            try {
                const res = await client.listBookSnapshots(bookId, 50);
                const list = Array.isArray(res?.snapshots) ? res.snapshots : [];
                statusLine.textContent = `整书共保留 ${res.total ?? list.length} 份滚动快照（展示最近 ${list.length} 份）。`;
                listEl.replaceChildren();
                if (!list.length) {
                    listEl.append(el('small', 'wbw-muted-text', '暂无任何编辑快照。'));
                    return;
                }
                for (const snap of list) {
                    const row = el('div', 'wbw-sf-item');
                    const main = el('div', 'wbw-sf-item-main');
                    main.append(
                        el('div', 'wbw-sf-item-title', `${snap.iso} · ${snap.comment || `UID ${snap.uid}`}`),
                        el('div', 'wbw-sf-item-sub', `${formatSnapshotReason(snap.reason)} · ${snap.chars} 字 · ${snap.preview || '（空）'}`),
                    );
                    const openBtn = el('button', 'menu_button', '查看/回滚');
                    openBtn.type = 'button';
                    openBtn.addEventListener('click', () => void openEntryEditorModal(bookId, snap.uid, snap.comment || ''));
                    row.append(main, openBtn);
                    listEl.append(row);
                }
            } catch (err) {
                statusLine.textContent = `✗ 读取失败：${err?.message || '未知错误'}`;
            }
        }
        await load();
    }

    async function handleExportFullJson() {
        const info = await readSelectedEditorBook();
        if (!info || !info.bookId) {
            setPanelStatus('请先在酒馆「世界信息」面板选中索引壳世界书。');
            return;
        }
        setPanelStatus('正在从服务端拉取分片并合成完整 JSON…');
        try {
            const exported = await client.exportBook(info.bookId);
            const merged = buildMergedWorldbookJson(info.data, info.bookId, exported.entries);
            downloadJson(`${info.name}_完整合成备份.json`, merged.data);
            setPanelStatus(`✓ 已导出完整版 JSON（还原 ${merged.restoredCount} 条${merged.missingCount ? `，缺失 ${merged.missingCount} 条` : ''}）。`);
        } catch (err) {
            setPanelStatus(`✗ 导出失败：${err?.message || '未知错误'}`);
        }
    }

    function decorateEntryRows() {
        if (!hasDom || !modCtx.isCurrent()) return;
        const s = normalizeSettings(rawSettings);
        const listEl = document.querySelector('#world_popup_entries_list');
        if (!listEl) return;
        if (!s.enabled || !activeEditorBookId || !activeEditorBookData) {
            listEl.querySelectorAll('.wbw-sf-row-btn').forEach((n) => n.remove());
            return;
        }
        const entries = activeEditorBookData.entries || {};
        const byUid = new Map();
        for (const e of Object.values(entries)) {
            if (e && typeof e === 'object') byUid.set(String(e.uid), e);
        }
        for (const row of listEl.querySelectorAll('.world_entry[uid]')) {
            if (row.querySelector('.wbw-sf-row-btn')) continue;
            const uid = row.getAttribute('uid');
            const entry = entries[uid] ?? byUid.get(String(uid));
            const ptr = parseShardPointer(entry);
            if (!ptr) continue;
            const anchor = row.querySelector('.WIEntryTitleAndStatus') || row.querySelector('.inline-drawer-header') || row;
            const btn = el('button', 'menu_button wbw-sf-row-btn', '✎ 分片正文');
            btn.type = 'button';
            btn.title = '仅加载/保存此单条分片正文，带滚动快照回滚';
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                void openEntryEditorModal(ptr.bookId, ptr.uid, entry?.comment || '');
            });
            anchor.append(btn);
        }
    }

    function startEntryObserver() {
        if (!hasDom || typeof MutationObserver === 'undefined') return;
        entriesObserver?.disconnect();
        const listEl = document.querySelector('#world_popup_entries_list');
        if (!listEl) return;
        entriesObserver = new MutationObserver(() => {
            decorateEntryRows();
        });
        entriesObserver.observe(listEl, { childList: true });
        decorateEntryRows();
    }

    const onEditorSelectChange = () => {
        activeEditorBookName = '';
        activeEditorBookData = null;
        activeEditorBookId = null;
        void readSelectedEditorBook().then(() => {
            decorateEntryRows();
            renderUI();
        }).catch(() => {});
    };

    const onBookUpdated = () => {
        activeEditorBookName = '';
        activeEditorBookData = null;
        activeEditorBookId = null;
        void readSelectedEditorBook().then(() => {
            decorateEntryRows();
            renderUI();
        }).catch(() => {});
    };

    hostWiModules = modCtx.hostApis?.worldInfoFilter
        ? {
            worldInfoFilter: modCtx.hostApis.worldInfoFilter,
            filterType: modCtx.hostApis.worldInfoSearchFilterType ?? 'world_info_search',
            loadWorldInfo: modCtx.hostApis.loadWorldInfo ?? null,
        }
        : (hasDom ? await defaultLoadHostWorldInfoModules() : null);

    if (rawSettings.enabled && rawSettings.accelerateSearch && hostWiModules) {
        installSearchHook(hostWiModules);
    }

    const ctx = getCtx();
    const et = ctx?.eventTypes ?? {};
    // Hydrate strictly AFTER worldbook-switch green-cap / pre-send confirm (`tailOrder: 0`).
    if (et.WORLDINFO_SCAN_DONE) {
        modCtx.onEvent(et.WORLDINFO_SCAN_DONE, onScanDone, { last: true, tailOrder: 10 });
    }
    if (et.WORLDINFO_UPDATED) {
        modCtx.onEvent(et.WORLDINFO_UPDATED, onBookUpdated);
    }

    let selectBoundEl = null;
    if (hasDom) {
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
        panelEl = el('div', 'wbw-module-panel wbw-sf-panel');
        panelEl.dataset.modulePanel = modCtx.id;
        panelEl.innerHTML = `<div class="wbw-card">
                <span class="wbw-sf-badge" data-tone="muted" data-sf-badge>⏳ 正在检测服务端分片插件…</span>
                <small class="wbw-muted-text" data-sf-error-hint></small>
                <label class="checkbox_label"><input type="checkbox" data-sf-enabled>启用大书分片与极速检索总开关</label>
                <label class="checkbox_label"><input type="checkbox" data-sf-search>直接加速酒馆原生搜索框（对全部世界书生效，2–5 ms）</label>
                <label class="checkbox_label"><input type="checkbox" data-sf-body>搜索时同时包含正文（精确匹配；分片大书走服务端索引）</label>
                <label class="checkbox_label"><input type="checkbox" data-sf-hydrate>启用按需正文补填（仅拉取本轮触发的少数角色）</label>
                <div class="wbw-actions">
                    <button type="button" class="menu_button" data-sf-recheck>重新检测服务端</button>
                    <button type="button" class="menu_button" data-sf-finder>极速查/改条目</button>
                    <button type="button" class="menu_button" data-sf-timeline>整书快照时间轴</button>
                    <button type="button" class="menu_button" data-sf-export>合成导出完整版 JSON</button>
                </div>
                <small class="wbw-muted-text" data-sf-stats></small>
                <details class="wbw-sf-guide">
                    <summary>服务端插件部署说明（默认未安装时看这里，PC / SillyDroid 通用）</summary>
                    <ol>
                        <li>将仓库 <code>server-plugins/wbw-shard-store</code> 复制到酒馆根目录 <code>plugins/</code> 下。</li>
                        <li>将离线拆包脚本生成的 <code>wbw-shards/&lt;bookId&gt;/</code> 复制到 <code>data/default-user/wbw-shards/</code> 下。</li>
                        <li>在酒馆 <code>config.yaml</code> 中确认 <code>enableServerPlugins: true</code> 并重启酒馆。</li>
                        <li>导入 <code>全部作品_角色世界书合集_索引壳.json</code>（约 1.37 MB）并勾选启用，点击上方「重新检测服务端」。</li>
                    </ol>
                </details>
                <div class="wbw-status" role="status" data-sf-status></div>
            </div>`;

        panelEl.querySelector('[data-sf-enabled]')?.addEventListener('change', (e) => {
            rawSettings.enabled = Boolean(e.target.checked);
            modCtx.saveSettings();
            if (rawSettings.enabled && rawSettings.accelerateSearch && hostWiModules) installSearchHook(hostWiModules);
            else restoreSearchHook();
            decorateEntryRows();
            renderUI(rawSettings.enabled ? '已启用大书分片与极速检索。' : '已暂停并恢复酒馆原生搜索。');
        });
        panelEl.querySelector('[data-sf-search]')?.addEventListener('change', (e) => {
            rawSettings.accelerateSearch = Boolean(e.target.checked);
            modCtx.saveSettings();
            if (rawSettings.enabled && rawSettings.accelerateSearch && hostWiModules) installSearchHook(hostWiModules);
            else restoreSearchHook();
            renderUI(rawSettings.accelerateSearch ? '已切换为原生搜索框极速模式。' : '已恢复酒馆原生 Fuse.js 搜索。');
        });
        panelEl.querySelector('[data-sf-body]')?.addEventListener('change', (e) => {
            rawSettings.includeBodySearch = Boolean(e.target.checked);
            modCtx.saveSettings();
            bodySearchCache.clear();
            renderUI(rawSettings.includeBodySearch ? '已开启精确正文检索（分片书走服务端索引）。' : '已切换为仅检索标题与关键词（最快）。');
        });
        panelEl.querySelector('[data-sf-hydrate]')?.addEventListener('change', (e) => {
            rawSettings.hydrateEnabled = Boolean(e.target.checked);
            modCtx.saveSettings();
            renderUI();
        });
        panelEl.querySelector('[data-sf-recheck]')?.addEventListener('click', async () => {
            setPanelStatus('正在检测服务端分片插件…');
            await client.checkHealth();
            renderUI(client.getStatus().ready ? '✓ 分片服务端连接正常。' : '⚠ 未检测到服务端分片插件。');
        });
        panelEl.querySelector('[data-sf-finder]')?.addEventListener('click', () => void openQuickFinderModal());
        panelEl.querySelector('[data-sf-timeline]')?.addEventListener('click', () => void openBookSnapshotTimelineModal());
        panelEl.querySelector('[data-sf-export]')?.addEventListener('click', () => void handleExportFullJson());

        selectBoundEl = document.querySelector('#world_editor_select');
        selectBoundEl?.addEventListener('change', onEditorSelectChange);
        startEntryObserver();
        void readSelectedEditorBook().then(() => {
            decorateEntryRows();
            renderUI();
        }).catch(() => {});

        modCtx.mountPanel(panelEl);
        renderUI();
        void client.checkHealth();
    }

    return {
        element: panelEl,
        client,
        onPopupOpen: () => {
            void readSelectedEditorBook().then(() => {
                decorateEntryRows();
                renderUI();
            }).catch(() => {});
            renderUI();
        },
        unmount: () => {
            searchSeq += 1;
            restoreSearchHook();
            entriesObserver?.disconnect();
            entriesObserver = null;
            selectBoundEl?.removeEventListener('change', onEditorSelectChange);
            selectBoundEl = null;
            closeOverlay();
            if (hasDom) {
                document.querySelectorAll('.wbw-sf-row-btn').forEach((n) => n.remove());
            }
            shardCache.clear();
            bodySearchCache.clear();
            panelEl?.remove();
            panelEl = null;
        },
    };
}

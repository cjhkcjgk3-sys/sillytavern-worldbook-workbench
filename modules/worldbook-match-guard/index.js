import {
    CHAT_META_KEY,
    DEFAULT_COLLAB_WHITELIST,
    entryKey,
    evaluateScanDone,
    filterLoadedEntriesByScope,
    normalizeChatMeta,
    normalizeSettings,
} from './core.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function splitListText(raw) {
    return String(raw ?? '')
        .split(/[\n,，、;；]+/)
        .map(s => s.trim())
        .filter(Boolean);
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    const rawSettings = modCtx.getModuleSettings();
    const initial = normalizeSettings(rawSettings);
    Object.assign(rawSettings, initial);

    let loadedEntries = [];
    let discoveredWorks = [];
    let recentLog = [];
    const stats = {
        cjkBlocked: 0,
        disambiguated: 0,
        scopeBlocked: 0,
    };

    const getChatMeta = () => {
        const ctx = modCtx.getHostContext();
        const raw = ctx?.chatMetadata?.[CHAT_META_KEY];
        return normalizeChatMeta(raw);
    };

    const saveChatMeta = (nextMeta) => {
        const ctx = modCtx.getHostContext();
        if (!ctx?.chatMetadata) return false;
        const clean = normalizeChatMeta(nextMeta);
        if (!clean.workScope.length && !Object.keys(clean.namePins).length) {
            delete ctx.chatMetadata[CHAT_META_KEY];
        } else {
            ctx.chatMetadata[CHAT_META_KEY] = clean;
        }
        (ctx.saveMetadataDebounced ?? ctx.saveMetadata)?.call(ctx);
        return true;
    };

    let panelEl = null;

    function pushLog(entry) {
        recentLog.unshift(entry);
        if (recentLog.length > 15) recentLog.length = 15;
    }

    function renderUI(statusMsg = '') {
        if (!panelEl || !modCtx.isCurrent()) return;
        const s = normalizeSettings(rawSettings);
        const meta = getChatMeta();

        const enabledEl = panelEl.querySelector('[data-mg-enabled]');
        const cjkEl = panelEl.querySelector('[data-mg-cjk]');
        const disEl = panelEl.querySelector('[data-mg-dis]');
        const statsEl = panelEl.querySelector('[data-mg-stats]');
        const pinsEl = panelEl.querySelector('[data-mg-pins]');
        const logEl = panelEl.querySelector('[data-mg-log]');
        const worksEl = panelEl.querySelector('[data-mg-works]');
        const collabEl = panelEl.querySelector('[data-mg-collab]');
        const compoundsEl = panelEl.querySelector('[data-mg-compounds]');
        const statusEl = panelEl.querySelector('[data-mg-status]');

        if (enabledEl) enabledEl.checked = s.enabled;
        if (cjkEl) cjkEl.checked = s.cjkWholeWord;
        if (disEl) disEl.checked = s.disambiguate;
        if (collabEl && document.activeElement !== collabEl) collabEl.value = s.collabWhitelist.join('\n');
        if (compoundsEl && document.activeElement !== compoundsEl) compoundsEl.value = s.extraCompounds.join('\n');

        if (statsEl) {
            const hasSegmenter = typeof Intl?.Segmenter === 'function';
            const segHint = hasSegmenter ? 'Intl.Segmenter 已就绪' : '仅启用词典边界';
            statsEl.textContent = `本次会话：全词拦截 ${stats.cjkBlocked} 次 · 跨作品消歧 ${stats.disambiguated} 次 · 作用域过滤 ${stats.scopeBlocked} 条（${segHint}）`;
        }

        if (pinsEl) {
            pinsEl.replaceChildren();
            const pinEntries = Object.entries(meta.namePins);
            if (!pinEntries.length) {
                pinsEl.append(el('small', 'wbw-muted-text', '本聊天暂无手动固定的同名偏好。'));
            } else {
                for (const [normName, work] of pinEntries) {
                    const chip = el('span', 'wbw-mg-chip');
                    chip.append(el('span', `${normName} → ${work}`));
                    const rm = el('button', 'wbw-mg-chip-btn', '×');
                    rm.type = 'button';
                    rm.title = `移除 ${normName} 的固定偏好`;
                    rm.addEventListener('click', () => {
                        const next = getChatMeta();
                        delete next.namePins[normName];
                        saveChatMeta(next);
                        renderUI(`已取消「${normName}」的固定偏好。`);
                    });
                    chip.append(rm);
                    pinsEl.append(chip);
                }
            }
        }

        if (logEl) {
            logEl.replaceChildren();
            if (!recentLog.length) {
                logEl.append(el('small', 'wbw-muted-text', '暂无拦截或消歧记录，正常聊天时将在后台静默生效。'));
            } else {
                for (const item of recentLog.slice(0, 8)) {
                    const row = el('div', 'wbw-mg-log-row');
                    if (item.kind === 'cjk') {
                        row.append(el('small', '', `全词拦截：${item.comment}（词「${item.key}」位于「${item.blockedBy}」内）`));
                    } else if (item.kind === 'disambiguate') {
                        const droppedText = item.dropped.map(d => d.comment).join('、');
                        row.append(el('small', '', `同名消歧（${item.reason}）：保留 ${item.winner.comment}，屏蔽 ${droppedText}`));
                        const actions = el('div', 'wbw-mg-log-actions');
                        for (const alt of item.dropped) {
                            const btn = el('button', 'menu_button wbw-mg-mini-btn', `本聊天改用 ${alt.comment}`);
                            btn.type = 'button';
                            btn.addEventListener('click', () => {
                                const next = getChatMeta();
                                next.namePins[item.normName] = alt.work;
                                saveChatMeta(next);
                                modCtx.track?.('pin_override');
                                renderUI(`已固定：本聊天「${item.roleName}」优先使用 ${alt.comment}（下回合生效）。`);
                            });
                            actions.append(btn);
                        }
                        row.append(actions);
                    }
                    logEl.append(row);
                }
            }
        }

        if (worksEl) {
            worksEl.replaceChildren();
            if (!discoveredWorks.length) {
                worksEl.append(el('small', 'wbw-muted-text', '尚未检测到带 [作品名] 前缀的世界书条目。'));
            } else {
                const scopeSet = new Set(meta.workScope);
                const clearBtn = el('button', 'menu_button wbw-mg-mini-btn', scopeSet.size ? '恢复全部作品' : '当前为全部作品');
                clearBtn.type = 'button';
                clearBtn.disabled = scopeSet.size === 0;
                clearBtn.addEventListener('click', () => {
                    const next = getChatMeta();
                    next.workScope = [];
                    saveChatMeta(next);
                    renderUI('已恢复本聊天为全部作品参与触发。');
                });
                worksEl.append(clearBtn);
                for (const w of discoveredWorks) {
                    const lbl = el('label', 'checkbox_label wbw-mg-work-chip');
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.checked = scopeSet.has(w);
                    cb.addEventListener('change', () => {
                        const next = getChatMeta();
                        const set = new Set(next.workScope);
                        if (cb.checked) set.add(w);
                        else set.delete(w);
                        next.workScope = [...set];
                        saveChatMeta(next);
                        renderUI(next.workScope.length ? `本聊天已限定作品：${next.workScope.join('、')}` : '已恢复本聊天为全部作品参与触发。');
                    });
                    lbl.append(cb, el('span', w));
                    worksEl.append(lbl);
                }
            }
        }

        if (statusEl && statusMsg) statusEl.textContent = statusMsg;
    }

    const onEntriesLoaded = (payload) => {
        const s = normalizeSettings(rawSettings);
        const meta = getChatMeta();
        const { allEntries, discoveredWorks: works, scopeBlockedCount } = filterLoadedEntriesByScope(
            payload,
            s.enabled ? meta : { workScope: [], namePins: {} },
        );
        loadedEntries = allEntries;
        discoveredWorks = works;
        if (scopeBlockedCount > 0) {
            stats.scopeBlocked += scopeBlockedCount;
            modCtx.track?.('scope_filter');
        }
    };

    const onScanDone = (args) => {
        const s = normalizeSettings(rawSettings);
        if (!s.enabled || (!s.cjkWholeWord && !s.disambiguate)) return;
        const accepted = args?.activated?.entries;
        if (!(accepted instanceof Map)) return;

        const ctx = modCtx.getHostContext();
        const scanOpts = modCtx.hostApis?.matchGuardScanOptions?.() ?? {
            scanDepth: Number(ctx?.worldInfoDepth ?? ctx?.extensionSettings?.world_info_depth ?? 2) || 2,
            maxRecursionSteps: Number(ctx?.worldInfoMaxRecursionSteps ?? 0) || 0,
            caseSensitive: Boolean(ctx?.worldInfoCaseSensitive ?? false),
        };
        const maxSteps = Number(scanOpts.maxRecursionSteps) || 0;
        if (args.state?.next !== undefined && args.state.next !== 0 && !(maxSteps > 0 && args.state?.loopCount >= maxSteps)) {
            return;
        }

        const charName = ctx?.characters?.[ctx?.characterId]?.name ?? ctx?.name2 ?? '';
        const hostHints = [charName, ...(ctx?.chatMetadata?.world_info ? [ctx.chatMetadata.world_info] : [])].filter(Boolean);

        const result = evaluateScanDone({
            acceptedEntries: [...accepted.values()],
            allLoadedEntries: loadedEntries,
            chat: ctx?.chat ?? [],
            settings: s,
            chatMeta: getChatMeta(),
            scanOptions: scanOpts,
            hostHints,
        });

        if (result.dropKeys.size > 0) {
            for (const [k, entry] of accepted) {
                if (!entry) continue;
                if (result.dropKeys.has(entryKey(entry.world, entry.uid))) {
                    accepted.delete(k);
                }
            }
        }
        if (result.cjkBlocked.length > 0) {
            stats.cjkBlocked += result.cjkBlocked.length;
            for (const b of result.cjkBlocked.slice(0, 5)) pushLog({ kind: 'cjk', ...b });
            modCtx.track?.('cjk_block');
        }
        if (result.disambiguated.length > 0) {
            stats.disambiguated += result.disambiguated.length;
            for (const d of result.disambiguated.slice(0, 5)) pushLog({ kind: 'disambiguate', ...d });
            modCtx.track?.('disambiguate');
        }
        renderUI();
    };

    const onChatChanged = () => {
        loadedEntries = [];
        recentLog = [];
        renderUI();
    };

    const onRefresh = () => {
        renderUI();
    };

    const ctx = modCtx.getHostContext();
    const et = ctx?.eventTypes ?? {};
    // Register with normal priority so we run BEFORE worldbook-switch's `{ last: true }` green cap.
    if (et.WORLDINFO_ENTRIES_LOADED) modCtx.onEvent(et.WORLDINFO_ENTRIES_LOADED, onEntriesLoaded);
    if (et.WORLDINFO_SCAN_DONE) modCtx.onEvent(et.WORLDINFO_SCAN_DONE, onScanDone);
    if (et.CHAT_CHANGED) modCtx.onEvent(et.CHAT_CHANGED, onChatChanged);
    if (et.WORLDINFO_UPDATED) modCtx.onEvent(et.WORLDINFO_UPDATED, onRefresh);
    if (et.WORLDINFO_SETTINGS_UPDATED) modCtx.onEvent(et.WORLDINFO_SETTINGS_UPDATED, onRefresh);

    if (hasDom) {
        modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
        panelEl = el('div', 'wbw-module-panel wbw-mg-panel');
        panelEl.dataset.modulePanel = modCtx.id;
        panelEl.innerHTML = `<div class="wbw-card">
                <label class="checkbox_label"><input type="checkbox" data-mg-enabled>启用后台被动守护（零配置静默生效）</label>
                <label class="checkbox_label"><input type="checkbox" data-mg-cjk>中文关键词全词匹配（防「女仆」误触「女仆长」/「米娅」误触「阿米娅」）</label>
                <label class="checkbox_label"><input type="checkbox" data-mg-dis>跨作品 [作品名] 主名自动消歧（专属词 &gt; 固定偏好 &gt; 上下文）</label>
                <small class="wbw-muted-text" data-mg-stats></small>
                <div class="wbw-mg-pins-wrap">
                    <strong class="wbw-diag-subtitle">本聊天固定同名偏好</strong>
                    <div class="wbw-mg-chips" data-mg-pins></div>
                </div>
                <div class="wbw-mg-log-wrap">
                    <strong class="wbw-diag-subtitle">最近静默生效记录</strong>
                    <div class="wbw-mg-log" data-mg-log></div>
                </div>
                <details class="wbw-mg-adv">
                    <summary>可选高级微调（作品范围 / 联动白名单 / 自定义复合词）</summary>
                    <div class="wbw-mg-adv-body">
                        <div class="wbw-mg-section">
                            <strong class="wbw-diag-subtitle">当前聊天作品范围（不勾选=全部参与）</strong>
                            <div class="wbw-mg-works" data-mg-works></div>
                        </div>
                        <label class="wbw-mg-field">
                            <span>联动同角色白名单（每行或逗号分隔，允许跨作品共存）</span>
                            <textarea class="text_pole" rows="3" data-mg-collab></textarea>
                        </label>
                        <label class="wbw-mg-field">
                            <span>自定义中文复合词（每行或逗号分隔，防止子词误触）</span>
                            <textarea class="text_pole" rows="2" data-mg-compounds placeholder="例如：女仆长、圣骑士团"></textarea>
                        </label>
                        <div class="wbw-actions">
                            <button type="button" class="menu_button" data-mg-save-adv>保存高级微调</button>
                            <button type="button" class="menu_button" data-mg-reset-collab>恢复默认白名单</button>
                        </div>
                    </div>
                </details>
                <div class="wbw-status" role="status" data-mg-status></div>
            </div>`;

        panelEl.querySelector('[data-mg-enabled]')?.addEventListener('change', (e) => {
            rawSettings.enabled = Boolean(e.target.checked);
            modCtx.saveSettings();
            renderUI(rawSettings.enabled ? '已启用后台被动守护。' : '已暂停后台被动守护。');
        });
        panelEl.querySelector('[data-mg-cjk]')?.addEventListener('change', (e) => {
            rawSettings.cjkWholeWord = Boolean(e.target.checked);
            modCtx.saveSettings();
            renderUI();
        });
        panelEl.querySelector('[data-mg-dis]')?.addEventListener('change', (e) => {
            rawSettings.disambiguate = Boolean(e.target.checked);
            modCtx.saveSettings();
            renderUI();
        });
        panelEl.querySelector('[data-mg-save-adv]')?.addEventListener('click', () => {
            const collabRaw = panelEl.querySelector('[data-mg-collab]')?.value ?? '';
            const compRaw = panelEl.querySelector('[data-mg-compounds]')?.value ?? '';
            rawSettings.collabWhitelist = splitListText(collabRaw);
            rawSettings.extraCompounds = splitListText(compRaw);
            modCtx.saveSettings();
            renderUI(`已保存（白名单 ${rawSettings.collabWhitelist.length} 词，自定义复合词 ${rawSettings.extraCompounds.length} 词）。`);
        });
        panelEl.querySelector('[data-mg-reset-collab]')?.addEventListener('click', () => {
            rawSettings.collabWhitelist = [...DEFAULT_COLLAB_WHITELIST];
            modCtx.saveSettings();
            renderUI('已恢复默认联动同角色白名单。');
        });

        modCtx.mountPanel(panelEl);
        renderUI();
    }

    return {
        element: panelEl,
        onPopupOpen: () => renderUI(),
        unmount: () => {
            loadedEntries = [];
            recentLog = [];
            panelEl?.remove();
            panelEl = null;
        },
    };
}

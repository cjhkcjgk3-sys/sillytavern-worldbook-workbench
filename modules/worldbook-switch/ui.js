import { workName, workKey, workClosed, entryKey, parseKey, hasSelection, managed, setEntrySelection, integer, selectionOf, VERSION } from './core.js';

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function checkbox(label, checked, callback) {
    const wrap = el('label', undefined, 'wsm-check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => callback(input.checked));
    const text = el('span', label);
    wrap.append(input, text);
    return { wrap, input, text };
}

function button(label, callback, className = 'menu_button') {
    const node = el('button', label, className);
    node.type = 'button';
    node.addEventListener('click', callback);
    return node;
}

function numberField(label, min, value, callback) {
    const wrap = el('label', undefined, 'wsm-number');
    const labelNode = el('span', label, 'wsm-field-label');
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    input.max = '100000';
    input.step = '1';
    input.value = value;
    input.className = 'text_pole';
    input.addEventListener('change', () => {
        input.value = integer(input.value, min);
        callback(Number(input.value));
    });
    wrap.append(labelNode, input);
    return { wrap, input };
}

function pill(text, tone = 'neutral') {
    const node = el('span', text, 'wsm-pill');
    node.dataset.tone = tone;
    return node;
}

// ---- 0.9.5 纯展示辅助：灯签、书签、同名、模式标签、命中高亮（不改任何数据或判定） ----
function hueOf(world) {
    let h = 0;
    for (const ch of String(world ?? '')) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
}
function bookChip(world) {
    const node = el('span', `《${world}》`, 'wbw-book');
    node.style.setProperty('--wbw-book-h', String(hueOf(world)));
    return node;
}
function light(kind) {
    const node = el('span', kind === 'cool' ? '❄' : '', 'wbw-lt');
    node.dataset.kind = kind;
    node.setAttribute('aria-hidden', 'true');
    return node;
}
function modeOf(item) {
    if (item?.mode === 'guide_appear') return 'guide';
    if (item?.mode === 'lore_only') return 'lore';
    const r = String(item?.reason ?? '');
    if (/登场引导|自然登场/.test(r)) return 'guide';
    if (/仅补资料|仅本轮补充角色资料|仅补充角色资料/.test(r)) return 'lore';
    return null;
}
function modeTag(mode) {
    if (!mode) return null;
    const node = el('span', mode === 'guide' ? '引导登场' : '仅补资料', 'wbw-mode');
    node.dataset.mode = mode;
    node.title = mode === 'guide' ? '补充角色资料，并附加一次自然登场引导' : '只补充角色资料，不附加登场要求';
    return node;
}
function entryTitle(e) {
    return e?.comment?.trim() || (e?.key ?? []).join('、') || `#${e?.uid ?? ''}`;
}
const dupCache = new WeakMap();
function dupWorlds(manager, title) {
    const entries = manager?.entries;
    if (!Array.isArray(entries) || !title) return 0;
    let map = dupCache.get(entries);
    if (!map) {
        map = new Map();
        for (const e of entries) {
            const t = entryTitle(e);
            if (!map.has(t)) map.set(t, new Set());
            map.get(t).add(String(e.world));
        }
        dupCache.set(entries, map);
    }
    return map.get(title)?.size ?? 0;
}
function dupBadge(n) {
    if (!(n > 1)) return null;
    const node = el('span', `同名·${n}本`, 'wbw-dup');
    node.title = `同名条目出现在 ${n} 本世界书中，请核对书名与 UID`;
    return node;
}
function highlight(text, term) {
    const s = String(text ?? '');
    const frag = document.createDocumentFragment();
    const i = term ? s.toLocaleLowerCase().indexOf(term) : -1;
    if (i < 0) { frag.append(s); return frag; }
    frag.append(s.slice(0, i), el('mark', s.slice(i, i + term.length), 'wbw-hit'), s.slice(i + term.length));
    return frag;
}
function entryHead(item, kind, manager, localDup = null) {
    const line = el('div', undefined, 'wsm-inspect-entry-title wbw-entry-top');
    if (kind) line.append(light(kind));
    line.append(el('strong', item.title, 'wbw-entry-name'), bookChip(item.world), el('span', `UID ${item.uid}`, 'wbw-uid'));
    const dup = dupBadge(Math.max(dupWorlds(manager, item.title), localDup?.get(item.title)?.size ?? 0));
    if (dup) line.append(dup);
    const tag = modeTag(modeOf(item));
    if (tag) line.append(tag);
    return line;
}
function reasonLine(item) {
    const p = el('p', undefined, 'wbw-why');
    if (item.matchedKeys?.length) {
        p.append(el('span', '命中 ', 'wbw-k'));
        item.matchedKeys.forEach((k, i) => { if (i) p.append('、'); p.append(el('mark', k, 'wbw-hit')); });
        p.append(' · ');
    }
    p.append(el('span', '原因 ', 'wbw-k'), String(item.reason ?? ''));
    return p;
}
const GROUP_LIGHT = { confirmed: 'inject', unconfirmed: 'pending', capSkipped: 'quota', aiBelowMin: 'thresh', preFiltered: 'cool', confirmCancelled: 'pending', keptAlive: 'inject' };
function entryBadges(manager, e, s) {
    const out = [];
    if (manager.settings.enabled && workClosed(manager.closedWorks, e)) return [['作品已关闭', 'manual']];
    if (e.disable) out.push(['原本已禁用', 'muted']);
    if (e.constant && !manager.settings.includeConstant) out.push(['蓝灯·不自动冷却', 'info']);
    else if (!managed(manager.settings, e.world, e.uid, Boolean(e.constant))) out.push(['未纳管', 'muted']);
    if (s.delay) out.push([`延迟剩余 ${s.delay} 回合`, 'warn']);
    if (s.cooldown) out.push([`自动冷却剩余 ${s.cooldown} 回合`, 'warn']);
    if (s.manual) out.push([`手动冻结剩余 ${s.manual} 回合`, 'manual']);
    if (!s.delay && !s.cooldown && !s.manual && !e.disable) out.push(['可激活', 'ok']);
    if (s.paused) out.push(['管理已暂停', 'muted']);
    return out;
}

function syncStatusBadges(statusEl, badges) {
    const sig = badges.map(([text, tone]) => `${tone}:${text}`).join('|');
    if (statusEl.dataset.wsmBadges === sig) return;
    statusEl.dataset.wsmBadges = sig;
    const nodes = [];
    for (let i = 0; i < badges.length; i++) {
        if (i > 0) nodes.push(document.createTextNode(' '));
        const badge = el('span', badges[i][0], 'wsm-badge');
        badge.dataset.tone = badges[i][1];
        nodes.push(badge);
    }
    statusEl.replaceChildren(...nodes);
}

export function renderFloorInspectionView(info, { extraActions = null, manager = null } = {}) {
    const box = el('div', undefined, 'wsm-inspect-view');
    if (!info) {
        box.append(el('small', '当前还没有可查看的回复楼层记录。', 'wsm-help'));
        return box;
    }

    const head = el('div', undefined, 'wsm-inspect-head');
    const roundText = Number.isFinite(info.round) ? ` · 第 ${info.round} 回合` : '';
    head.append(el('strong', `#${info.mesId} 楼（备选 ${(info.swipeId ?? 0) + 1}${roundText}）世界书注入明细`));
    box.append(head);

    if (info.statusNote) {
        const note = el('p', info.statusNote, 'wsm-help wsm-inspect-note');
        box.append(note);
    }

    // Compare against last voluntary pre-send preview if matching round
    const prevSnap = manager?.interventionService?.getLastPreviewSnapshot?.(manager.chatIdentity);
    if (prevSnap && Number.isFinite(info.round) && prevSnap.round === info.round && info.hasRecord && !info.legacy) {
        const predSet = new Set([
            ...prevSnap.constantPredicted,
            ...prevSnap.forceAddedPredicted,
            ...prevSnap.greenKept,
        ].map(x => `${x.world}/${x.uid}`));
        const actualSet = new Set(info.confirmed.map(x => `${x.world}/${x.uid}`));
        const onlyPred = [...predSet].filter(k => !actualSet.has(k));
        const onlyActual = [...actualSet].filter(k => !predSet.has(k));
        const diffText = (!onlyPred.length && !onlyActual.length)
            ? '与发送前预演对照：实际确认注入名单与预演一致。'
            : `与发送前预演对照：${onlyPred.length ? `预演有但未确认注入 [${onlyPred.join('、')}] ` : ''}${onlyActual.length ? `预演未列出但实际注入 [${onlyActual.join('、')}]（可能由递归或随机/其他扩展触发）` : ''}`;
        box.append(el('small', diffText, 'wsm-help'));
    }

    if (!info.hasRecord) return box;

    const groups = [
        ['confirmed', `已确认注入（${info.confirmed.length}）`, 'ok', info.confirmed],
        ['keptAlive', `AI 高频提及·豁免冷却（${(info.keptAlive ?? []).length}）`, 'ok', info.keptAlive ?? []],
        ['confirmCancelled', `发送前确认取消（${(info.confirmCancelled ?? []).length}）`, 'warn', info.confirmCancelled ?? []],
        ['unconfirmed', `获准激活但未能确认实际注入（${info.unconfirmed.length} · 未启动冷却）`, 'warn', info.unconfirmed],
        ['capSkipped', `因绿灯名额不足跳过（${info.capSkipped.length}）`, 'warn', info.capSkipped],
        ['aiBelowMin', `因仅 AI 提及次数未达门槛跳过（${info.aiBelowMin.length}）`, 'warn', info.aiBelowMin],
        ['preFiltered', `预过滤：冷却或手动冻结（${info.preFiltered.length} · 未参与本轮命中扫描）`, 'manual', info.preFiltered],
    ];

    let showBlue = true;
    let showGreen = true;
    const groupsHost = el('div', undefined, 'wsm-inspect-groups');
    if (!info.legacy) {
        const bar = el('div', undefined, 'wbw-light-checks');
        bar.append(el('span', '显示：', 'wbw-light-checks-label'));
        const bCheck = checkbox('蓝灯（常驻）', showBlue, v => { showBlue = v; drawGroups(); });
        const gCheck = checkbox('绿灯（触发）', showGreen, v => { showGreen = v; drawGroups(); });
        bCheck.wrap.classList.add('wbw-light-check');
        gCheck.wrap.classList.add('wbw-light-check');
        bar.append(bCheck.wrap, gCheck.wrap);
        box.append(bar);
    }
    box.append(groupsHost);

    const localDup = new Map();
    for (const [, , , list] of groups) {
        for (const it of list) {
            if (!localDup.has(it.title)) localDup.set(it.title, new Set());
            localDup.get(it.title).add(String(it.world));
        }
    }

    function drawGroups() {
        groupsHost.replaceChildren();
        if (!info.legacy && !showBlue && !showGreen) {
            groupsHost.append(el('small', '请至少勾选蓝灯或绿灯之一。', 'wsm-help'));
            return;
        }
        let renderedAny = false;
        for (const [groupKey, rawTitle, tone, rawItems] of groups) {
            const items = info.legacy
                ? rawItems
                : rawItems.filter(it => (it.constant ? showBlue : showGreen));
            if (!items.length) continue;
            const title = items.length === rawItems.length
                ? rawTitle
                : rawTitle.replace(/（\d+/, `（${items.length}`);
            renderedAny = true;
            const sec = el('div', undefined, 'wsm-inspect-group');
            sec.dataset.group = groupKey;
            const secHead = el('div', undefined, 'wsm-inspect-group-title');
            const badge = el('span', title, 'wsm-badge');
            badge.dataset.tone = tone;
            secHead.append(light(GROUP_LIGHT[groupKey]), badge);
            sec.append(secHead);

            for (const item of items) {
                const row = el('div', undefined, 'wsm-inspect-row');
                row.dataset.kind = GROUP_LIGHT[groupKey];
                const titleLine = entryHead(item, GROUP_LIGHT[groupKey], manager, localDup);
                if (item.userBypassed) {
                    const bypassTag = el('span', '⚡ 穿透冷却', 'wsm-badge');
                    bypassTag.dataset.tone = 'warn';
                    titleLine.append(bypassTag);
                }
                const detailParts = [];
                if (Number.isFinite(item.rank)) detailParts.push(`排序 #${item.rank}`);
                if (Number.isFinite(item.userHits) || Number.isFinite(item.aiHits)) {
                    detailParts.push(`提及：用户 ${item.userHits ?? 0} 次 / AI ${item.aiHits ?? 0} 次`);
                }
                const metaLine = el('small', detailParts.join(' · '), 'wsm-help wbw-meta');
                metaLine.hidden = !detailParts.length;
                row.append(titleLine, reasonLine(item), metaLine);

                if (manager && (groupKey === 'confirmed' || groupKey === 'unconfirmed' || groupKey === 'capSkipped' || groupKey === 'aiBelowMin')) {
                    const evHost = el('div', undefined, 'wsm-data-actions');
                    const scopeStr = manager.chatIdentity;
                    const activeFt = manager.interventionService?.state?.falseTriggers?.find(
                        ft => ft.active && ft.scope === scopeStr && ft.mesId === info.mesId
                            && ft.swipeId === (info.swipeId ?? 0) && String(ft.world) === String(item.world) && String(ft.uid) === String(item.uid),
                    );
                    const evBtn = button('查看触发依据', () => {
                        const existingPanel = row.querySelector('.wsm-ev-detail');
                        if (existingPanel) { existingPanel.remove(); return; }
                        const ev = manager.inspectEntryTriggerEvidence(info.mesId, item.world, item.uid);
                        const evBox = el('div', undefined, 'wsm-ev-detail wsm-inspect-note');
                        evBox.append(el('small', `判定等级：${ev.evidenceLabel}`));
                        if (ev.matches.length) {
                            for (const m of ev.matches) {
                                evBox.append(el('small', `来源 #${m.sourceFloor} 楼（${m.speaker}）命中词「${m.matchedKey}」：${m.contextSnippet}`));
                            }
                        }
                        row.append(evBox);
                    });
                    evHost.append(evBtn);

                    if (activeFt) {
                        const unmarkBtn = button('✓ 已标误触发（点击撤销）', () => {
                            manager.interventionService.unmarkFalseTrigger(activeFt.id);
                        });
                        evHost.append(unmarkBtn);
                    } else {
                        const markFtBtn = button('标记误触发', () => {
                            const ev = manager.inspectEntryTriggerEvidence(info.mesId, item.world, item.uid);
                            manager.interventionService.markFalseTrigger({
                                scope: scopeStr,
                                mesId: info.mesId,
                                swipeId: info.swipeId ?? 0,
                                world: item.world,
                                uid: item.uid,
                                title: item.title,
                                matchedKeys: ev.matchedKeys.length ? ev.matchedKeys : (item.matchedKeys ?? []),
                                evidenceLevel: ev.evidenceLevel,
                                contextSnippet: ev.matches[0]?.contextSnippet ?? '',
                            });
                        });
                        evHost.append(markFtBtn);
                    }
                    row.append(evHost);
                }

                if (typeof extraActions === 'function') {
                    const extra = extraActions(item, groupKey, info);
                    if (extra) row.append(extra);
                }
                sec.append(row);
            }
            groupsHost.append(sec);
        }

        if (!renderedAny) {
            groupsHost.append(el('small', info.legacy ? '该旧楼层未记录已注入条目，跳过与预过滤名单未知。' : '本轮当前筛选下无世界书条目记录。', 'wsm-help'));
        }
    }
    drawGroups();
    return box;
}

export function mountUI(manager, target, { open = false, inPopup = false, embedded = false } = {}) {
    const root = el('section', undefined, embedded ? 'wsm wsm-in-popup wsm-embedded' : (inPopup ? 'wsm wsm-in-popup' : 'wsm'));
    root.id = 'worldbook-switch-manager';
    root.setAttribute('aria-label', '世界书自动开关管理器');

    const body = el('div', undefined, 'wsm-body');
    let drawer = { open: true };
    if (embedded) {
        root.append(body);
    } else if (inPopup) {
        const header = el('header', undefined, 'wsm-header');
        header.append(el('h2', '世界书自动开关管理器', 'wsm-title'));
        root.append(header, body);
    } else {
        drawer = el('details');
        drawer.open = open;
        drawer.append(el('summary', '世界书自动开关管理器'), body);
        root.append(drawer);
    }

    const storageNotice = el('details', undefined, 'wsm-notice wsm-storage-notice');
    const storageNoticeBody = el('div', undefined, 'wsm-storage-notice-body');
    storageNoticeBody.append(
        el('p', '从 1.3.0 起，冷却和手动冻结记录保存在聊天楼层里：切换备选回复、开分支、删楼回退或刷新页面后，都会按当前看得到的楼层恢复。导出或分享聊天文件时会带上这些记录（只有世界书名和条目编号）。'),
        button('知道了', () => manager.updateSettings({ storageNoticeSeen: true })),
    );
    storageNotice.append(el('summary', '提示：冷却与冻结记录随聊天楼层保存（点此查看）'), storageNoticeBody);

    const summary = el('div', undefined, 'wsm-scope');
    summary.setAttribute('role', 'status');

    const notice = el('p', '', 'wsm-notice');
    notice.setAttribute('role', 'status');
    const orphans = el('div', undefined, 'wsm-notice wsm-orphans');

    const coreCard = el('details', undefined, 'wsm-card wsm-core-card');
    coreCard.open = typeof globalThis.innerWidth === 'number' ? globalThis.innerWidth >= 760 : true;
    const coreSummaryMeta = el('span', '', 'wbw-card-hint');
    const coreSummary = el('summary');
    coreSummary.append(el('span', '发送前确认、冷却与绿灯上限'), coreSummaryMeta);
    const coreBody = el('div', undefined, 'wsm-core-body');
    const enabled = checkbox('启用管理器', manager.settings.enabled, enabled => manager.updateSettings({ enabled }));
    const automatic = checkbox('成功注入后自动冷却', manager.settings.automatic, automatic => manager.updateSettings({ automatic }));
    const mainToggles = el('div', undefined, 'wsm-toggles');
    mainToggles.append(enabled.wrap, automatic.wrap);

    const delay = numberField('延迟回合', 0, manager.settings.delay, delay => manager.updateSettings({ delay }));
    const cooldown = numberField('冷却回合', 1, manager.settings.cooldown, cooldown => manager.updateSettings({ cooldown }));
    const rules = el('div', undefined, 'wsm-rules');
    rules.append(delay.wrap, cooldown.wrap);

    const capEnabled = checkbox('启用单回合绿灯触发上限（用户优先·频次排序）', manager.settings.capEnabled, capEnabled => manager.updateSettings({ capEnabled }));
    const capLimit = numberField('单回合绿灯上限（条）', 1, manager.settings.capLimit, capLimit => manager.updateSettings({ capLimit }));
    const capAiMinHits = numberField('AI 提及门槛（次，1=不限）', 1, manager.settings.capAiMinHits, capAiMinHits => manager.updateSettings({ capAiMinHits }));
    capAiMinHits.wrap.title = '仅在 AI 正文里提及且未达到该次数的绿灯条目会被拦截；用户消息提及的不受此限制，1 表示不限制。';
    const capFields = el('div', undefined, 'wsm-cap-fields');
    capFields.append(capLimit.wrap, capAiMinHits.wrap);
    const capRow = el('div', undefined, 'wsm-cap');
    capRow.append(capEnabled.wrap, capFields);

    // 0.11.0：用户穿透自动冷却、AI 回复高频留场豁免、发送前手动确认弹窗
    const userBypassCooldown = checkbox('最新用户消息命中时穿透自动冷却（不动手动冻结，仍受上限与防撞制约）', manager.settings.userBypassCooldown !== false, userBypassCooldown => manager.updateSettings({ userBypassCooldown }));
    const keepAliveEnabled = checkbox('AI 回复高频提及条目豁免本轮自动冷却', manager.settings.keepAliveEnabled !== false, keepAliveEnabled => manager.updateSettings({ keepAliveEnabled }));
    const keepAliveAiMinHits = numberField('留场免冷却阈值（次）', 1, manager.settings.keepAliveAiMinHits ?? 2, keepAliveAiMinHits => manager.updateSettings({ keepAliveAiMinHits: Math.min(20, keepAliveAiMinHits) }));
    const keepAliveExcludeTagsInput = document.createElement('input');
    keepAliveExcludeTagsInput.type = 'text';
    keepAliveExcludeTagsInput.className = 'text_pole';
    keepAliveExcludeTagsInput.placeholder = '留空 = 不过滤，例：think,reasoning';
    keepAliveExcludeTagsInput.value = manager.settings.keepAliveExcludeTags ?? '';
    keepAliveExcludeTagsInput.addEventListener('change', () => manager.updateSettings({ keepAliveExcludeTags: keepAliveExcludeTagsInput.value.trim() }));
    const keepAliveExcludeTagsWrap = el('label', undefined, 'wsm-number wsm-field-wide');
    keepAliveExcludeTagsWrap.append(el('span', '留场计数排除的 XML 标签（可留空）', 'wsm-field-label'), keepAliveExcludeTagsInput);
    const keepAliveFields = el('div', undefined, 'wsm-cap-fields');
    keepAliveFields.append(keepAliveAiMinHits.wrap, keepAliveExcludeTagsWrap);
    const keepAliveBox = el('div', undefined, 'wsm-cap');
    keepAliveBox.append(userBypassCooldown.wrap, keepAliveEnabled.wrap, keepAliveFields);

    const preSendConfirm = checkbox('发送前弹出世界书条目确认窗', Boolean(manager.settings.preSendConfirm), preSendConfirm => manager.updateSettings({ preSendConfirm }));
    const preSendConfirmOnlyGreen = checkbox('仅本轮有绿灯或穿透冷却条目时才弹出', Boolean(manager.settings.preSendConfirmOnlyGreen), preSendConfirmOnlyGreen => manager.updateSettings({ preSendConfirmOnlyGreen }));
    const preSendConfirmSkipContinue = checkbox('续写（Continue）时跳过确认弹窗', manager.settings.preSendConfirmSkipContinue !== false, preSendConfirmSkipContinue => manager.updateSettings({ preSendConfirmSkipContinue }));
    const confirmCancelCooldown = numberField('取消勾选的绿灯条目冷却回合（0=不冷却）', 0, manager.settings.confirmCancelCooldown ?? 1, confirmCancelCooldown => manager.updateSettings({ confirmCancelCooldown: Math.min(20, confirmCancelCooldown) }));
    const confirmBox = el('div', undefined, 'wsm-cap');
    const confirmHint = el('small', '', 'wsm-help');
    confirmBox.append(preSendConfirm.wrap, confirmHint, preSendConfirmOnlyGreen.wrap, preSendConfirmSkipContinue.wrap, confirmCancelCooldown.wrap);

    const priorityHint = el('small', '用户点名只能穿透自动冷却。临时加入和解除冻结可放行手动冻结的条目，临时排除优先。', 'wsm-help');
    coreBody.append(mainToggles, rules, capRow, keepAliveBox, confirmBox, priorityHint);
    coreCard.append(coreSummary, coreBody);

    let mode = 'scope';
    let filterMode = 'all';
    const modeTabs = el('div', undefined, 'wsm-tabs');
    modeTabs.setAttribute('role', 'tablist');
    modeTabs.setAttribute('aria-label', '选择用途');
    const scopeTab = button('自动管理范围', () => {
        if (mode === 'scope') return;
        mode = 'scope';
        render();
    }, 'wsm-tab');
    scopeTab.setAttribute('role', 'tab');
    scopeTab.dataset.mode = 'scope';
    const manualTab = button('临时手动冻结', () => {
        if (mode === 'manual') return;
        mode = 'manual';
        render();
    }, 'wsm-tab');
    manualTab.setAttribute('role', 'tab');
    manualTab.dataset.mode = 'manual';
    modeTabs.append(scopeTab, manualTab);

    const hint = el('p', '', 'wsm-help wsm-mode-hint');

    const manualActions = el('div', undefined, 'wsm-manual');
    const rounds = numberField('手动冻结回合', 1, 1, () => {});
    const selectedCount = el('span', '', 'wsm-pill wsm-selected-pill');
    const manualTop = el('div', undefined, 'wsm-manual-top');
    manualTop.append(rounds.wrap, selectedCount);
    const freezeButton = button('冻结所选', () => manager.manualFreeze(validManualKeys(), Number(rounds.input.value)));
    const thawButton = button('解除手动冻结', () => manager.manualUnfreeze(validManualKeys()));
    const manualBtns = el('div', undefined, 'wsm-manual-btns');
    manualBtns.append(freezeButton, thawButton);
    manualActions.append(manualTop, manualBtns);

    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = '搜书名、条目、关键词或 UID';
    search.className = 'text_pole';
    search.setAttribute('aria-label', search.placeholder);

    const filters = el('div', undefined, 'wsm-filters');
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', '快速筛选');
    const filterButtons = new Map();
    for (const [id, label] of [['all', '全部'], ['blocked', '延迟、冷却或冻结'], ['selected', '已勾选']]) {
        const btn = button(label, () => {
            if (filterMode === id) return;
            filterMode = id;
            limits.clear();
            userCollapsedFiltered.clear();
            render();
        }, 'wsm-filter');
        filterButtons.set(id, btn);
        filters.append(btn);
    }

    const lightFilterBar = el('div', undefined, 'wbw-light-checks');
    lightFilterBar.append(el('span', '显示：', 'wbw-light-checks-label'));
    const listShowBlue = checkbox('蓝灯（常驻）', manager.settings.listShowBlue !== false, v => {
        limits.clear();
        userCollapsedFiltered.clear();
        manager.updateSettings({ listShowBlue: v });
    });
    const listShowGreen = checkbox('绿灯（触发）', manager.settings.listShowGreen !== false, v => {
        limits.clear();
        userCollapsedFiltered.clear();
        manager.updateSettings({ listShowGreen: v });
    });
    listShowBlue.wrap.classList.add('wbw-light-check');
    listShowGreen.wrap.classList.add('wbw-light-check');
    lightFilterBar.append(listShowBlue.wrap, listShowGreen.wrap);

    const manualKeys = new Set();
    const expanded = new Set();
    const userCollapsedFiltered = new Set();
    const limits = new Map();
    const bookCache = new Map();
    let mountedSig = '';
    let lastAutoOpen = false;
    let session = manager.sessionRevision;
    let grouped = new Map();
    let groupedSource;

    const list = el('div', undefined, 'wsm-books');
    const toolbar = el('div', undefined, 'wsm-actions');

    function validManualKeys() {
        if (!manualKeys.size) return [];
        const active = manager.activeKeys;
        return [...manualKeys].filter(k => active.has(k));
    }

    function isSelected(e) {
        return mode === 'manual'
            ? manualKeys.has(entryKey(e.world, e.uid))
            : selectionOf(manager.settings, e.world) === '*' || Boolean(selectionOf(manager.settings, e.world)?.includes(String(e.uid)));
    }

    function visibleEntries() {
        const showBlue = manager.settings.listShowBlue !== false;
        const showGreen = manager.settings.listShowGreen !== false;
        if (!showBlue && !showGreen) return [];
        const term = search.value.trim().toLocaleLowerCase();
        return manager.entries.filter(e => {
            if (e.constant && !showBlue) return false;
            if (!e.constant && !showGreen) return false;
            if (term && ![e.world, e.comment, ...(e.key ?? []), String(e.uid)].join(' ').toLocaleLowerCase().includes(term)) return false;
            if (filterMode === 'blocked') {
                const s = manager.entryStatus(e);
                return Boolean(s.delay || s.cooldown || s.manual);
            }
            if (filterMode === 'selected') return isSelected(e);
            return true;
        });
    }

    function selectEntry(e, selected) {
        if (mode === 'manual') {
            const k = entryKey(e.world, e.uid);
            if (selected) manualKeys.add(k); else manualKeys.delete(k);
            render();
        } else {
            setEntrySelection(manager.settings, e.world, e.uid, selected, manager.entries.filter(x => x.world === e.world).map(x => x.uid));
            manager.updateSettings({});
        }
    }

    function batchSelection(selected) {
        const groups = new Map();
        for (const e of visibleEntries()) {
            if (!groups.has(e.world)) groups.set(e.world, []);
            groups.get(e.world).push(e);
        }
        for (const [world, entries] of groups) {
            if (mode === 'manual') {
                for (const e of entries) {
                    const key = entryKey(world, e.uid);
                    if (selected) manualKeys.add(key); else manualKeys.delete(key);
                }
            } else {
                const existing = selectionOf(manager.settings, world);
                // Preserve the future-entry semantics of a whole-book selection.
                if (selected && existing === '*') continue;
                const values = new Set(existing === '*' ? (grouped.get(world) ?? []).map(e => String(e.uid)) : existing ?? []);
                for (const e of entries) {
                    if (selected) values.add(String(e.uid)); else values.delete(String(e.uid));
                }
                if (values.size) manager.settings.selection[world] = [...values];
                else delete manager.settings.selection[world];
            }
        }
        if (mode === 'scope') manager.updateSettings({}); else render();
    }

    toolbar.append(
        button('全选结果', () => batchSelection(true)),
        button('取消结果', () => batchSelection(false)),
        button('清空选择', () => {
            if (mode === 'manual') {
                manualKeys.clear();
                render();
            } else {
                manager.updateSettings({ selection: {} });
            }
        }),
        button('刷新列表', () => {
            manager.track?.('refresh_books');
            manager.refresh();
        }),
    );

    const includeConstant = checkbox('常驻（蓝灯）条目也参与自动冷却', manager.settings.includeConstant, includeConstant => manager.updateSettings({ includeConstant }));
    const aiTurns = checkbox('AI 连续回复也算一回合', manager.settings.aiTurns, aiTurns => manager.updateSettings({ aiTurns }));
    const showFloorDetail = checkbox('在回复楼层显示本轮世界书注入/跳过明细入口（不依赖消息统计模块）', manager.settings.showFloorDetail !== false, showFloorDetail => manager.updateSettings({ showFloorDetail }));

    // Round & per-floor injection detail inspector card (A2)
    const inspectCard = el('details', undefined, 'wsm-card wsm-inspect-card');
    inspectCard.open = true;
    const inspectSummary = el('summary', '本轮与逐楼注入明细');
    const inspectControls = el('div', undefined, 'wsm-inspect-controls');
    const floorSelect = document.createElement('select');
    floorSelect.className = 'text_pole';
    floorSelect.setAttribute('aria-label', '选择要查看明细的回复楼层');
    let selectedInspectMesId = null;
    floorSelect.addEventListener('change', () => {
        selectedInspectMesId = floorSelect.value === '' ? null : Number(floorSelect.value);
        renderInspectionCard();
    });
    inspectControls.append(floorSelect);
    const inspectBody = el('div', undefined, 'wsm-inspect-body');
    inspectCard.append(inspectSummary, inspectControls, inspectBody);

    function renderInspectionCard() {
        const inspections = manager.listReplyInspections?.() ?? [];
        floorSelect.replaceChildren();
        if (!inspections.length) {
            floorSelect.add(new Option('当前聊天暂无 AI 回复楼层', ''));
            floorSelect.disabled = true;
            inspectBody.replaceChildren(el('small', '发送或收到回复后，这里会逐楼显示已确认注入、未确认、名额不足跳过、AI 门槛跳过与冷却/冻结预过滤名单。', 'wsm-help'));
            return;
        }
        floorSelect.disabled = false;
        if (selectedInspectMesId === null || !inspections.some(x => x.mesId === selectedInspectMesId)) {
            selectedInspectMesId = inspections[0].mesId;
        }
        for (const item of inspections) {
            const skipCount = item.capSkipped.length + item.aiBelowMin.length;
            const label = item.hasRecord
                ? (item.legacy
                    ? `#${item.mesId} 楼（旧记录 · 注入 ${item.confirmed.length}）`
                    : `#${item.mesId} 楼 · 备选 ${item.swipeId + 1}（注入 ${item.confirmed.length} · 跳过 ${skipCount}${item.preFiltered.length ? ` · 冷却/冻结 ${item.preFiltered.length}` : ''}）`)
                : `#${item.mesId} 楼（无记录 / 未知）`;
            floorSelect.add(new Option(label, String(item.mesId), item.mesId === selectedInspectMesId, item.mesId === selectedInspectMesId));
        }
        const chosen = inspections.find(x => x.mesId === selectedInspectMesId) ?? inspections[0];
        inspectBody.replaceChildren(renderFloorInspectionView(chosen, { manager }));
    }

    // --- Batch D UI Cards: Pre-Send Preview & Intervention + False-Trigger Summary + Character Watch ---
    const previewCard = el('details', undefined, 'wsm-card wsm-preview-card');
    previewCard.open = true;
    previewCard.append(el('summary', '下轮预演与临时调整（不会发送）'));
    const previewInner = el('div', undefined, 'wsm-more-body');
    const planBanner = el('div', undefined, 'wsm-help wsm-inspect-note');
    planBanner.hidden = true;

    const entryPickSel = document.createElement('select');
    entryPickSel.className = 'text_pole';
    const actionPickSel = document.createElement('select');
    actionPickSel.className = 'text_pole';
    for (const [val, txt] of [
        ['priority', '优先保留（本轮绿灯竞争置顶）'],
        ['force_lore', '仅补角色资料'],
        ['force_guide', '补资料并引导角色登场'],
        ['bypass_cd', '解除本次冷却 / 冻结'],
        ['exclude', '临时排除本轮注入'],
    ]) {
        actionPickSel.add(new Option(txt, val));
    }
    const planRoundsField = numberField('干预持续轮数（默认 1 轮后自动恢复）', 1, 1, val => {
        const sc = manager.chatIdentity;
        if (manager.interventionService.hasActivePlan(sc)) {
            manager.interventionService.setPlan(sc, p => { p.remainingRounds = val; p.totalRounds = val; });
        }
    });
    const tempCapInput = document.createElement('input');
    tempCapInput.type = 'number';
    tempCapInput.min = '1';
    tempCapInput.max = '100';
    tempCapInput.placeholder = '留空 = 沿用当前绿灯上限';
    tempCapInput.className = 'text_pole';
    tempCapInput.addEventListener('change', () => {
        const sc = manager.chatIdentity;
        const val = tempCapInput.value.trim() ? integer(tempCapInput.value, 1) : null;
        manager.interventionService.setPlan(sc, p => {
            p.overrideCapLimit = val;
            p.remainingRounds = integer(planRoundsField.input.value, 1);
            p.totalRounds = p.remainingRounds;
        });
    });
    const tempCapWrap = el('label', undefined, 'wsm-number');
    tempCapWrap.append(el('span', '临时调整绿灯名额（可选）', 'wsm-field-label'), tempCapInput);

    const addInterveneBtn = button('加入临时调整', () => {
        const key = entryPickSel.value;
        if (!key) return;
        const entry = manager.entries.find(e => entryKey(e.world, e.uid) === key);
        if (!entry) return;
        const title = entry?.comment?.trim() || `条目 #${entry?.uid ?? ''}`;
        const act = actionPickSel.value;
        const r = integer(planRoundsField.input.value, 1);
        manager.interventionService.setPlan(manager.chatIdentity, p => {
            p.remainingRounds = r;
            p.totalRounds = r;
            if (act === 'priority' && !p.priorityKeys.includes(key)) p.priorityKeys.push(key);
            if (act === 'bypass_cd' && !p.bypassCooldownKeys.includes(key)) p.bypassCooldownKeys.push(key);
            if (act === 'exclude' && !p.excludeKeys.includes(key)) p.excludeKeys.push(key);
            if (act === 'force_lore') p.forceAdd[key] = { mode: 'lore_only', title };
            if (act === 'force_guide') p.forceAdd[key] = { mode: 'guide_appear', title };
        });
    });

    const previewOutput = el('div', undefined, 'wsm-inspect-body');
    const runPreviewBtn = button('预演下一轮触发与占用', async () => {
        const draftEl = typeof document !== 'undefined' ? document.querySelector('#send_textarea') : null;
        const draftText = draftEl && typeof draftEl.value === 'string' ? draftEl.value : '';
        const previewSession = session;
        const res = await manager.previewNextTurn({ draftUserText: draftText, includeTokens: false });
        if (previewSession !== manager.sessionRevision || !root.isConnected) return;
        previewOutput.replaceChildren();
        previewOutput.append(
            el('strong', `第 ${res.round} 回合预演：预计注入 ${res.totalPredictedCount} 条（共 ${res.totalPredictedChars} 字，其中临时新增 ${res.addedInterventionChars} 字）`),
        );
        for (const cf of res.conflicts) {
            previewOutput.append(el('p', `⚠ 冲突提示：${cf}`, 'wsm-help wsm-inspect-note'));
        }
        const renderPredList = (label, list, kind) => {
            if (!list.length) return;
            const g = el('div', undefined, 'wsm-inspect-group');
            const head = el('div', undefined, 'wsm-inspect-group-title');
            head.append(light(kind), el('strong', `${label}（${list.length}）`));
            g.append(head);
            for (const x of list) {
                const row = el('div', undefined, 'wsm-inspect-row');
                row.dataset.kind = kind;
                row.append(entryHead(x, kind, manager), reasonLine(x));
                g.append(row);
            }
            previewOutput.append(g);
        };
        renderPredList('预计注入 · 临时加入', res.forceAddedPredicted, 'inject');
        renderPredList('预计注入 · 绿灯保留', res.greenKept, 'inject');
        renderPredList('预计注入 · 常驻蓝灯', res.constantPredicted, 'const');
        renderPredList('预计因名额不足跳过', res.capSkipped, 'quota');
        renderPredList('预计因 AI 门槛不足跳过', res.aiBelowMin, 'thresh');
        renderPredList('预计冷却/冻结预过滤', res.preFiltered, 'cool');
        renderPredList('本轮临时排除', res.excludedByIntervention, 'off');
        previewOutput.append(el('small', res.caveats.join(' '), 'wsm-help'));
    });

    const cancelPlanBtn = button('取消全部临时调整', () => {
        manager.interventionService.cancelPlan(manager.chatIdentity, {
            setExtensionPrompt: manager.context()?.setExtensionPrompt,
        });
        tempCapInput.value = '';
        previewOutput.replaceChildren(el('small', '已取消本轮所有临时调整，不会写入聊天或改动原书。', 'wsm-help'));
    });

    const previewBtns = el('div', undefined, 'wsm-data-actions');
    previewBtns.append(addInterveneBtn, runPreviewBtn, cancelPlanBtn);

    // 0.9.5/0.9.6：真实人物检索（只读 manager.entries），点「选为调整对象」仅设置下方原生条目下拉框。
    const pickSearchWrap = el('div', undefined, 'wbw-pick-search-bar');
    const pickSearch = document.createElement('input');
    pickSearch.type = 'search';
    pickSearch.className = 'text_pole wbw-pick-search';
    pickSearch.placeholder = '搜索人物：名称 / 关键词 / 书名 / UID';
    pickSearch.setAttribute('aria-label', pickSearch.placeholder);
    let pickCollapsed = false;
    const clearPickBtn = button('清空', () => {
        pickSearch.value = '';
        pickCollapsed = false;
        renderPickResults();
        pickSearch.focus();
    }, 'menu_button wbw-pick-clear');
    clearPickBtn.hidden = true;
    pickSearchWrap.append(pickSearch, clearPickBtn);
    const pickResults = el('div', undefined, 'wbw-pick-results');
    const actionHint = el('div', undefined, 'wbw-action-hint');
    function renderActionHint() {
        const act = actionPickSel.value;
        const tag = act === 'force_lore' ? modeTag('lore') : act === 'force_guide' ? modeTag('guide') : null;
        actionHint.replaceChildren();
        actionHint.hidden = !tag;
        if (tag) actionHint.append(tag, el('small', act === 'force_lore' ? '只送入角色资料，绝不附加登场写作要求。' : '补资料，并附带一次自然登场引导。', 'wsm-help'));
    }
    actionPickSel.addEventListener('change', renderActionHint);
    function renderPickResults() {
        const term = pickSearch.value.trim().toLocaleLowerCase();
        clearPickBtn.hidden = !term;
        if (!term) { pickResults.replaceChildren(); return; }
        const hits = [];
        const closed = manager.closedWorks;
        for (const e of manager.entries) {
            if (manager.settings.enabled && workClosed(closed, e)) continue;
            const t = entryTitle(e);
            if ([t, e.world, ...(e.key ?? []), String(e.uid)].join(' ').toLocaleLowerCase().includes(term)) hits.push([e, t]);
        }
        hits.sort((a, b) => (b[1].toLocaleLowerCase() === term) - (a[1].toLocaleLowerCase() === term) || a[1].length - b[1].length || a[1].localeCompare(b[1], 'zh') || String(a[0].world).localeCompare(String(b[0].world), 'zh'));
        const pickedHit = pickCollapsed && entryPickSel.value
            ? hits.find(([e]) => entryKey(e.world, e.uid) === entryPickSel.value)
            : null;
        if (pickedHit) {
            const [pe, pt] = pickedHit;
            const bar = el('div', undefined, 'wsm-inspect-row wbw-pick-collapsed');
            bar.dataset.kind = 'inject';
            const row = el('div', undefined, 'wbw-entry-top');
            row.append(
                el('span', '✓ 已选：', 'wbw-k'),
                el('strong', pt, 'wbw-entry-name'),
                bookChip(pe.world),
                el('span', `UID ${pe.uid}`, 'wbw-uid'),
            );
            if (hits.length > 1) {
                const expandBtn = button(`重选（共 ${hits.length} 条）`, () => {
                    pickCollapsed = false;
                    renderPickResults();
                }, 'menu_button wbw-pick-reopen');
                row.append(expandBtn);
            }
            bar.append(row);
            pickResults.replaceChildren(bar);
            return;
        }
        const nodes = [el('small', `匹配 ${hits.length} 条${hits.length > 30 ? ' · 显示前 30 条，请继续输入缩小范围' : ''}`, 'wsm-help')];
        for (const [e, t] of hits.slice(0, 30)) {
            const k = entryKey(e.world, e.uid);
            const s = manager.entryStatus(e);
            const kind = s.manual || s.cooldown || s.delay ? 'cool' : (e.constant ? 'const' : 'idle');
            const row = el('div', undefined, 'wsm-inspect-row wbw-pick-row');
            row.dataset.kind = kind;
            const top = el('div', undefined, 'wsm-inspect-entry-title wbw-entry-top');
            const name = el('strong', undefined, 'wbw-entry-name');
            name.append(highlight(t, term));
            top.append(light(kind), name, bookChip(e.world), el('span', `UID ${e.uid}`, 'wbw-uid'));
            const dup = dupBadge(dupWorlds(manager, t));
            if (dup) top.append(dup);
            const meta = el('p', undefined, 'wbw-why');
            if (e.key?.length) {
                meta.append(el('span', '关键词 ', 'wbw-k'));
                e.key.slice(0, 6).forEach((key, i) => { if (i) meta.append('、'); meta.append(highlight(key, term)); });
                meta.append(' · ');
            }
            meta.append(el('span', '状态 ', 'wbw-k'), entryBadges(manager, e, s).map(([text]) => text).join('、'));
            const chosen = entryPickSel.value === k;
            const pickBtn = button(chosen ? '✓ 已选为调整对象' : '选为调整对象', () => {
                entryPickSel.value = k;
                pickCollapsed = true;
                renderPickResults();
            });
            pickBtn.dataset.active = String(chosen);
            const acts = el('div', undefined, 'wsm-data-actions');
            acts.append(pickBtn);
            row.append(top, meta, acts);
            nodes.push(row);
        }
        pickResults.replaceChildren(...nodes);
    }
    pickSearch.addEventListener('input', () => {
        pickCollapsed = false;
        renderPickResults();
    });
    entryPickSel.addEventListener('change', renderPickResults);
    const planGrid = el('div', undefined, 'wsm-rules wbw-plan-grid');
    planRoundsField.wrap.querySelector('.wsm-field-label').textContent = '持续轮数（默认 1 轮）';
    tempCapWrap.querySelector('.wsm-field-label').textContent = '临时绿灯名额（可选）';
    planGrid.append(planRoundsField.wrap, tempCapWrap);
    const previewNote = el('details', undefined, 'wbw-inline-note');
    previewNote.append(
        el('summary', '仅补资料不附带登场要求 · 查看说明'),
        el('small', '默认不改变原世界书或其他聊天；选择「仅补充角色资料」绝不会附加登场写作要求。', 'wsm-help'),
    );
    previewInner.append(
        planBanner,
        pickSearchWrap,
        pickResults,
        entryPickSel,
        actionPickSel,
        actionHint,
        planGrid,
        previewBtns,
        previewOutput,
        previewNote,
    );
    previewCard.append(previewInner);

    // False-trigger & Character Watch Card
    const insightsCard = el('details', undefined, 'wsm-card');
    insightsCard.append(el('summary', '误触发汇总与关注角色'));
    const insightsBody = el('div', undefined, 'wsm-more-body');
    let ftIncludeQuotes = false;
    const ftSection = el('div', undefined, 'wsm-inspect-body');
    const wcSection = el('div', undefined, 'wsm-inspect-body');

    const wcNameInp = document.createElement('input');
    wcNameInp.type = 'text';
    wcNameInp.className = 'text_pole';
    wcNameInp.placeholder = '关注角色名（如：小雨）';
    const wcAliasInp = document.createElement('input');
    wcAliasInp.type = 'text';
    wcAliasInp.className = 'text_pole';
    wcAliasInp.placeholder = '角色别名（逗号分隔，如：雨姐, 小雨姐）';
    const wcEntrySel = document.createElement('select');
    wcEntrySel.className = 'text_pole';
    const addWcBtn = button('添加 / 更新关注角色', () => {
        try {
            const linked = wcEntrySel.value ? [JSON.parse(wcEntrySel.value)] : [];
            manager.interventionService.upsertWatchedCharacter({
                name: wcNameInp.value,
                aliases: wcAliasInp.value,
                linkedEntries: linked,
            });
            wcNameInp.value = '';
            wcAliasInp.value = '';
        } catch (err) {
            notice.textContent = err.message;
            notice.hidden = false;
        }
    });
    insightsBody.append(
        el('strong', '一、误触发标记汇总（可从上方逐楼明细一键标记或撤销）'),
        ftSection,
        el('strong', '二、关注角色与长文缺席轻提醒（提及≠出场，未提及≠离场）'),
        wcNameInp,
        wcAliasInp,
        wcEntrySel,
        addWcBtn,
        wcSection,
    );
    insightsCard.append(insightsBody);

    // Refresh the two large pickers only when the host replaces its entry list.
    let pickerSource, pickerFilter;
    const titles = new Map();
    const blockedByWork = new Set();
    function syncPickers() {
        const closed = manager.settings.enabled ? manager.closedWorks : new Set();
        const filter = JSON.stringify([...closed]);
        if (pickerSource === manager.entries && pickerFilter === filter) return;
        if (pickerFilter !== filter) previewOutput.replaceChildren();
        pickerFilter = filter;
        pickerSource = manager.entries;
        titles.clear();
        blockedByWork.clear();
        for (const e of manager.entries) {
            const title = entryTitle(e);
            if (workClosed(closed, e)) blockedByWork.add(entryKey(e.world, e.uid));
            titles.set(entryKey(e.world, e.uid), title + ' · 《' + e.world + '》#' + e.uid);
        }
        for (const [select, placeholder] of [[entryPickSel, '选择要临时调整的世界书条目…'], [wcEntrySel, '可选：关联该角色的主世界书条目…']]) {
            const previous = select.value;
            const options = document.createDocumentFragment();
            options.append(new Option(placeholder, ''));
            for (const [key, label] of titles) {
                if (select === entryPickSel && blockedByWork.has(key)) continue;
                options.append(new Option(label, key));
            }
            select.replaceChildren(options);
            select.value = titles.has(previous) && !(select === entryPickSel && blockedByWork.has(previous)) ? previous : '';
        }
    }

    function renderInterventions() {
        syncPickers();
        const sc = manager.chatIdentity;
        const plan = manager.interventionService.getPlan(sc);
        renderActionHint();
        if (pickSearch.value.trim()) renderPickResults();
        if (plan && manager.interventionService.hasActivePlan(sc)) {
            const describe = key => {
                const ref = parseKey(key);
                return titles.get(key) ?? ('《' + ref?.world + '》#' + ref?.uid + '（当前未加载）');
            };
            planBanner.replaceChildren(el('strong', '待生效的临时调整 · 剩余 ' + plan.remainingRounds + ' 轮'));
            const list = (label, keys) => {
                for (const key of keys) {
                    const conflict = label !== '临时排除' && plan.excludeKeys.includes(key);
                    const row = el('div', undefined, 'wbw-plan-item');
                    const tag = label === '仅补资料' ? modeTag('lore') : label === '补资料并附加登场引导' ? modeTag('guide') : null;
                    if (tag) row.append(tag);
                    row.append(el('span', label + '　' + describe(key) + (blockedByWork.has(key) ? '（作品已关闭，不生效）' : conflict ? '（排除优先，此项不生效）' : '')));
                    planBanner.append(row);
                }
            };
            list('优先保留', plan.priorityKeys);
            for (const [key, rule] of Object.entries(plan.forceAdd)) {
                list(rule.mode === 'guide_appear' ? '补资料并附加登场引导' : '仅补资料', [key]);
            }
            list('解除冷却或冻结', plan.bypassCooldownKeys);
            list('临时排除', plan.excludeKeys);
            if (plan.overrideCapLimit) planBanner.append(el('div', '临时绿灯名额 ' + plan.overrideCapLimit));
            planBanner.hidden = false;
        } else {
            planBanner.hidden = true;
            planBanner.textContent = '';
        }

        if (insightsCard.open) renderInsights();
    }

    let insightsRevision = 0;
    insightsCard.addEventListener('toggle', () => {
        if (insightsCard.open) renderInsights();
    });
    function renderInsights() {
        const revision = ++insightsRevision;
        const sc = manager.chatIdentity;
        // Render False-trigger summary
        const ftReport = manager.interventionService.buildFalseTriggerReport({
            chat: manager.context()?.chat ?? [],
            scope: sc,
            includeQuotes: ftIncludeQuotes,
        });
        ftSection.replaceChildren();
        ftSection.append(el('small', ftReport.payload.denominatorRule, 'wsm-help'));
        if (!ftReport.payload.entries.length) {
            ftSection.append(el('small', '当前聊天暂无已标记的误触发样本。', 'wsm-help'));
        } else {
            for (const item of ftReport.payload.entries) {
                const row = el('div', undefined, 'wsm-inspect-row');
                row.append(
                    el('strong', `${item.title} · 《${item.world}》#${item.uid} — 误触发 ${item.falseTriggerRateText}`),
                    el('small', `命中词：${item.matchedKeywords.join('、') || '未知'} · 证据分布：直接 ${item.evidenceBreakdown.direct || 0} / 推测 ${item.evidenceBreakdown.inferred || 0} / 未知 ${item.evidenceBreakdown.unknown || 0}`, 'wsm-help'),
                );
                ftSection.append(row);
            }
            const ftQuoteToggle = checkbox('导出中包含触发处短上下文片段（默认不勾 = 完全不带聊天原文）', ftIncludeQuotes, v => {
                ftIncludeQuotes = v;
                renderInsights();
            });
            const ftOut = el('pre', ftReport.json, 'wbw-content');
            ftOut.hidden = true;
            const ftBtns = el('div', undefined, 'wsm-data-actions');
            ftBtns.append(
                button('预览误触发导出 JSON', () => { ftOut.hidden = !ftOut.hidden; }),
                button('撤销上一步误触发操作', () => { manager.interventionService.undoFalseTriggerAction(); }),
            );
            ftSection.append(ftQuoteToggle.wrap, ftBtns, ftOut);
        }

        // Render Watched Characters asynchronously
        void manager.computeWatchedCharacters({ includeTokens: false }).then(list => {
            if (revision !== insightsRevision || sc !== manager.chatIdentity || !root.isConnected) return;
            wcSection.replaceChildren();
            if (!list.length) {
                wcSection.append(el('small', '尚未添加关注角色。', 'wsm-help'));
                return;
            }
            for (const wc of list) {
                const row = el('div', undefined, 'wsm-inspect-row');
                const injText = wc.confirmedInjectCount !== null ? `已确认注入 ${wc.confirmedInjectCount} 次` : '未绑定条目';
                row.append(
                    el('strong', `${wc.name}${wc.aliases.length ? `（别名：${wc.aliases.join('、')}）` : ''}`),
                    el('small', `正文提及 ${wc.mentionOccurrences} 次（${wc.mentionedFloors} 楼）· 距上次提及 ${wc.roundsSinceLastMention} 回合 / ${wc.bodyCharsSinceLastMention} 正文字 · ${injText} · 未知注入 ${wc.unknownInjectFloorCount} 楼`, 'wsm-help'),
                );
                if (wc.shouldRemind) {
                    row.append(el('p', wc.reminderNote, 'wsm-help wsm-inspect-note'));
                }
                const btns = el('div', undefined, 'wsm-data-actions');
                if (wc.shouldRemind) {
                    btns.append(button('忽略本次提醒', () => {
                        manager.interventionService.muteWatchedCharacterReminder(wc.id, (manager.context()?.chat?.length ?? 1) - 1);
                    }));
                }
                if (wc.linkedEntries.length) {
                    const [lw, lu] = wc.linkedEntries[0];
                    const lKey = entryKey(lw, lu);
                    btns.append(
                        button('下一轮仅补资料', () => {
                            manager.interventionService.setPlan(sc, p => {
                                p.forceAdd[lKey] = { mode: 'lore_only', title: wc.name };
                            });
                        }),
                        button('下一轮补资料+自然登场参考', () => {
                            manager.interventionService.setPlan(sc, p => {
                                p.forceAdd[lKey] = { mode: 'guide_appear', title: wc.name };
                            });
                        }),
                    );
                }
                btns.append(button('移除关注', () => manager.interventionService.removeWatchedCharacter(wc.id)));
                row.append(btns);
                wcSection.append(row);
            }
        });
    }
    const clearButton = button('清除本聊天插件数据', async () => {
        const ctx = manager.context();
        const text = '将删除当前聊天所有楼层（含备选回复）里本插件写入的冷却记录、手动冻结草稿和作品开关设置，不影响世界书和聊天内容。确定吗？';
        const ok = typeof ctx.callGenericPopup === 'function' && ctx.POPUP_TYPE?.CONFIRM !== undefined
            ? await ctx.callGenericPopup(text, ctx.POPUP_TYPE.CONFIRM)
            : globalThis.confirm(text);
        if (ok) await manager.clearChatData();
    });
    const dataActions = el('div', undefined, 'wsm-data-actions');
    dataActions.append(clearButton);

    const moreDetails = el('details', undefined, 'wsm-more');
    moreDetails.append(
        el('summary', '楼层入口、蓝灯冷却、回合计数与数据'),
        (() => {
            const inner = el('div', undefined, 'wsm-more-body');
            inner.append(
                showFloorDetail.wrap,
                includeConstant.wrap,
                aiTurns.wrap,
                el('p', '一个用户消息开启一回合（隐藏的也算）；同一回合内的备选回复、重新生成、继续都沿用该回合。状态显示下一次新回合。解除手动冻结后，自动冷却仍可能生效。', 'wsm-help'),
                dataActions,
            );
            return inner;
        })(),
    );

    const versionNote = el('p', '', 'wsm-help wsm-version');

    const jumpTo = (cardNode, focusNode = null) => {
        if (cardNode && 'open' in cardNode) cardNode.open = true;
        const scroller = root.closest('.wbw-body');
        const targetEl = focusNode || cardNode;
        if (scroller && targetEl) {
            const sr = scroller.getBoundingClientRect();
            const tr = targetEl.getBoundingClientRect();
            scroller.scrollTop += tr.top - sr.top - 6;
        } else {
            targetEl?.scrollIntoView?.({ block: 'start' });
        }
        focusNode?.focus?.();
    };
    const quickNav = el('nav', undefined, 'wbw-quick-nav');
    quickNav.setAttribute('aria-label', '常用功能直达');
    quickNav.append(
        button('逐楼明细', () => jumpTo(inspectCard), 'menu_button wbw-quick-btn'),
        button('下轮预演', () => jumpTo(previewCard), 'menu_button wbw-quick-btn'),
        button('人物搜索', () => jumpTo(previewCard, pickSearch), 'menu_button wbw-quick-btn'),
        button('手动冻结', () => {
            if (mode !== 'manual') {
                mode = 'manual';
                render();
            }
            jumpTo(modeTabs);
        }, 'menu_button wbw-quick-btn'),
    );

    const colMain = el('div', undefined, 'wsm-col wsm-col-main');
    colMain.append(coreCard, inspectCard, previewCard, insightsCard);
    const colSide = el('div', undefined, 'wsm-col wsm-col-side');
    colSide.append(modeTabs, hint, manualActions, search, filters, lightFilterBar, toolbar, list, moreDetails);
    const workPanel = el('div', undefined, 'wsm-work-panel');
    const works = new Map();
    let workSignature;
    function renderWorks() {
        const closed = manager.closedWorks;
        const active = manager.settings.enabled;
        const hasChat = Boolean(manager.context().getCurrentChatId());
        const signature = JSON.stringify([active, hasChat, manager.busy, [...closed]]);
        if (signature === workSignature) return;
        workSignature = signature;
        const expandedBooks = new Set([...workPanel.querySelectorAll('details[open]')].map(d => d.dataset.world));
        workPanel.replaceChildren();
        for (const [world, counts] of works) {
            const names = [...counts.keys()];
            const enabled = name => !closed.has(workKey(world, name));
            const on = names.filter(enabled);
            if (names.length < 2 && on.length === names.length) continue;
            const card = el('details', undefined, 'wsm-card wsm-work-card');
            card.dataset.world = world;
            card.open = expandedBooks.has(world);
            const label = on.length === 1 ? '只开' + on[0] : '已开 ' + on.length + '/' + names.length;
            card.append(el('summary', '作品开关 · ' + (works.size > 1 ? world + ' · ' : '') + label + (active ? '' : '（管理已暂停，筛选不生效）')));
            const tools = el('div', undefined, 'wsm-actions');
            const apply = pairs => {
                if (!manager.setWorks(world, pairs)) render();
            };
            const bulk = predicate => apply(names.map(name => [name, predicate(name)]));
            tools.append(button('全部开启', () => bulk(() => true)), button('全部关闭', () => bulk(() => false)));
            card.append(el('small', '《' + world + '》' + (hasChat ? ' · 仅本聊天。开启后按原规则触发，关闭后不进确认弹窗。无作品前缀的条目保持原样。' : ' · 请先打开聊天。'), 'wsm-help'), tools);
            const grid = el('div', undefined, 'wsm-work-grid');
            for (const [name, count] of counts) {
                const row = el('div', undefined, 'wsm-work-row');
                const pick = checkbox(name + ' · ' + count, enabled(name), value => apply([[name, value]]));
                pick.input.dataset.wsmFocus = 'work:' + workKey(world, name);
                const only = button('只开此作', () => bulk(other => other === name));
                only.setAttribute('aria-label', '只开' + name);
                row.append(pick.wrap, only);
                grid.append(row);
            }
            card.append(grid);
            if (!hasChat || manager.busy) for (const node of card.querySelectorAll('button,input')) node.disabled = true;
            workPanel.append(card);
        }
        workPanel.hidden = !workPanel.childElementCount;
    }

    const columns = el('div', undefined, 'wsm-columns');
    columns.append(colMain, colSide);
    body.append(
        summary,
        quickNav,
        workPanel,
        storageNotice,
        notice,
        orphans,
        columns,
        versionNote,
    );

    let lastOrphansKey = '';
    function renderOrphans() {
        const known = manager.adapter.allBooks?.();
        const stale = known ? Object.keys(manager.settings.selection).filter(world => !known.includes(world)) : [];
        const key = stale.join('\0');
        orphans.hidden = !stale.length;
        if (!stale.length) {
            if (lastOrphansKey) { orphans.replaceChildren(); lastOrphansKey = ''; }
            return;
        }
        if (key === lastOrphansKey) return;
        lastOrphansKey = key;
        orphans.replaceChildren(
            el('p', `自动管理范围里有 ${stale.length} 本已不存在的世界书：${stale.join('、')}。它们不会生效，但会让“精细管理”保持开启。`),
            button('清理失效选择', () => {
                const selection = { ...manager.settings.selection };
                for (const world of stale) delete selection[world];
                manager.updateSettings({ selection });
            }),
        );
    }

    function renderControls() {
        enabled.input.checked = manager.settings.enabled;
        automatic.input.checked = manager.settings.automatic;
        includeConstant.input.checked = manager.settings.includeConstant;
        aiTurns.input.checked = manager.settings.aiTurns;
        showFloorDetail.input.checked = manager.settings.showFloorDetail !== false;
        userBypassCooldown.input.checked = manager.settings.userBypassCooldown !== false;
        keepAliveEnabled.input.checked = manager.settings.keepAliveEnabled !== false;
        keepAliveBox.dataset.active = String(Boolean(manager.settings.keepAliveEnabled !== false));
        if (document.activeElement !== keepAliveAiMinHits.input) keepAliveAiMinHits.input.value = manager.settings.keepAliveAiMinHits ?? 2;
        if (document.activeElement !== keepAliveExcludeTagsInput) keepAliveExcludeTagsInput.value = manager.settings.keepAliveExcludeTags ?? '';
        preSendConfirm.input.checked = Boolean(manager.settings.preSendConfirm);
        preSendConfirmOnlyGreen.input.checked = Boolean(manager.settings.preSendConfirmOnlyGreen);
        preSendConfirmSkipContinue.input.checked = manager.settings.preSendConfirmSkipContinue !== false;
        confirmBox.dataset.active = String(Boolean(manager.settings.preSendConfirm));
        if (document.activeElement !== confirmCancelCooldown.input) confirmCancelCooldown.input.value = manager.settings.confirmCancelCooldown ?? 1;
        listShowBlue.input.checked = manager.settings.listShowBlue !== false;
        listShowGreen.input.checked = manager.settings.listShowGreen !== false;
        capEnabled.input.checked = manager.settings.capEnabled;
        capRow.dataset.active = String(Boolean(manager.settings.capEnabled));
        if (document.activeElement !== capLimit.input) capLimit.input.value = manager.settings.capLimit;
        if (document.activeElement !== capAiMinHits.input) capAiMinHits.input.value = manager.settings.capAiMinHits;
        if (document.activeElement !== delay.input) delay.input.value = manager.settings.delay;
        if (document.activeElement !== cooldown.input) cooldown.input.value = manager.settings.cooldown;

        const confirmStatus = !manager.settings.preSendConfirm ? '关'
            : !manager.settings.enabled ? '已暂停'
            : manager.capWarning ? '不可用'
            : manager.settings.preSendConfirmOnlyGreen ? '仅绿灯或穿透' : '开';
        confirmHint.textContent = !manager.settings.preSendConfirm
            ? '确认已关闭。开启后，可在模型收到请求前取消勾选条目或中止本次发送。'
            : !manager.settings.enabled ? '自动开关已暂停，恢复后才会弹窗。'
            : manager.capWarning ? '当前酒馆无法提供世界书扫描结果，发送前确认不可用。'
            : (manager.settings.preSendConfirmOnlyGreen ? '只有绿灯或穿透冷却条目入选时才弹窗。' : '有世界书条目入选时，确认后才会请求模型。没有条目时直接发送。')
                + (manager.settings.preSendConfirmSkipContinue ? '续写时跳过。' : '');
        coreSummaryMeta.textContent = `${manager.settings.automatic ? '自动冷却 ' + manager.settings.cooldown + ' 回合' : '自动冷却关'} · 发送前确认：${confirmStatus}`;

        storageNotice.hidden = Boolean(manager.settings.storageNoticeSeen);
        versionNote.textContent = `版本 ${VERSION}` + (manager.hostVersion ? ` · 酒馆 ${manager.hostVersion}` : '') + (manager.hostVersion && !/^1\.19\./.test(manager.hostVersion) ? '（本版本主要在 1.19 上验证）' : '');
        clearButton.disabled = manager.busy || !manager.context().getCurrentChatId();
        renderOrphans();

        const pills = [
            pill(manager.settings.enabled ? '管理已启用' : '管理已暂停', manager.settings.enabled ? 'ok' : 'warn'),
            pill(hasSelection(manager.settings) ? '精细管理' : '全部管理', hasSelection(manager.settings) ? 'accent' : 'neutral'),
            pill(`下一回合：第 ${manager.view.round} 回合`, 'neutral'),
        ];
        if (manager.settings.capEnabled) {
            const minNote = manager.settings.capAiMinHits > 1 ? ` · AI≥${manager.settings.capAiMinHits}次` : '';
            pills.push(pill(`绿灯上限 ${manager.settings.capLimit} 条${minNote}${manager.lastCapSkipped > 0 ? `（上次跳过 ${manager.lastCapSkipped} 条）` : ''}`, 'accent'));
        }
        if (manager.view.draft) pills.push(pill('有待生效的手动冻结', 'manual'));
        summary.replaceChildren(...pills);

        notice.textContent = manager.error || (manager.settings.capEnabled && manager.capWarning) || manager.evidenceWarning || manager.notice || '';
        notice.hidden = !notice.textContent;

        scopeTab.setAttribute('aria-selected', String(mode === 'scope'));
        scopeTab.dataset.active = String(mode === 'scope');
        manualTab.setAttribute('aria-selected', String(mode === 'manual'));
        manualTab.dataset.active = String(mode === 'manual');
        hint.dataset.mode = mode;
        hint.textContent = mode === 'scope'
            ? '勾选范围只影响自动冷却和绿灯上限，未勾选的条目仍可触发。全部取消后恢复管理全部。'
            : '此处选择只用于临时操作，不会改变自动管理范围。手动冻结从下一次新回合起计时。';

        manualActions.hidden = mode !== 'manual';
        const keys = validManualKeys();
        selectedCount.textContent = `已选 ${keys.length} 项`;
        freezeButton.disabled = thawButton.disabled = !keys.length || !manager.context().getCurrentChatId() || manager.busy;

        for (const [id, btn] of filterButtons) btn.setAttribute('aria-pressed', String(filterMode === id));
    }

    function createBookRecord(world) {
        const book = el('details', undefined, 'wsm-book');
        const heading = el('summary', `${world} · 0 条`);
        const entire = checkbox('整本管理（含新增条目）', false, selected => {
            const all = grouped.get(world) ?? [];
            if (mode === 'scope') {
                if (selected) manager.settings.selection[world] = '*';
                else delete manager.settings.selection[world];
                manager.updateSettings({});
            } else {
                for (const e of all) {
                    const k = entryKey(e.world, e.uid);
                    if (selected) manualKeys.add(k); else manualKeys.delete(k);
                }
                render();
            }
        });
        entire.input.dataset.wsmFocus = `book:${world}`;
        const entriesHost = el('div', undefined, 'wsm-book-entries');
        const emptyNote = el('p', '这本世界书暂无条目。', 'wsm-help');
        emptyNote.hidden = true;
        book.append(heading, entire.wrap, entriesHost, emptyNote);

        const rec = {
            book,
            heading,
            entire,
            entriesHost,
            emptyNote,
            syncedOpen: null,
            lastVisible: [],
            wasOpen: false,
            sliceKey: '',
            rowData: [],
            moreBtn: null,
        };

        book.addEventListener('toggle', () => {
            // Native toggle fires asynchronously, after the render that opened search results.
            const synced = rec.syncedOpen === book.open;
            rec.syncedOpen = null;
            if (synced || !book.isConnected) return;
            const autoOpen = lastAutoOpen;
            if (book.open) {
                expanded.add(world);
                userCollapsedFiltered.delete(world);
            } else {
                expanded.delete(world);
                if (autoOpen) userCollapsedFiltered.add(world);
            }
            syncBookEntries(world, rec, rec.lastVisible);
        });

        bookCache.set(world, rec);
        return rec;
    }

    function syncBookEntries(world, rec, entries) {
        rec.lastVisible = entries;
        const limit = limits.get(world) ?? 100;
        const isOpen = rec.book.open;

        if (!isOpen) {
            if (rec.wasOpen || rec.rowData.length || rec.moreBtn) {
                rec.entriesHost.replaceChildren();
                rec.moreBtn = null;
                rec.rowData = [];
                rec.sliceKey = '';
            }
            rec.wasOpen = false;
            return;
        }

        const slice = entries.slice(0, limit);
        const nextSliceKey = `${slice.map(e => `${e.uid}:${e.comment ?? ''}:${(e.key ?? []).join(',')}`).join('\0')}#${entries.length}#${limit}`;
        const needsMore = entries.length > limit;

        if (rec.wasOpen && rec.sliceKey === nextSliceKey && rec.rowData.every((item, i) => item.entry === slice[i])) {
            for (const item of rec.rowData) {
                item.pick.input.checked = Boolean(isSelected(item.entry));
                const s = manager.entryStatus(item.entry);
                item.row.dataset.blocked = String(s.blocked);
                syncStatusBadges(item.statusEl, entryBadges(manager, item.entry, s));
            }
            if (rec.moreBtn) rec.moreBtn.textContent = `显示更多（已显示 ${limit} / ${entries.length} 条）`;
            return;
        }

        rec.wasOpen = true;
        rec.sliceKey = nextSliceKey;
        rec.rowData = [];
        const nodes = [];
        for (const e of slice) {
            const row = el('div', undefined, 'wsm-entry');
            const name = entryTitle(e);
            const pick = checkbox(name, Boolean(isSelected(e)), selected => selectEntry(e, selected));
            const dupNode = dupBadge(dupWorlds(manager, name));
            if (dupNode) pick.wrap.append(dupNode);
            pick.input.dataset.wsmFocus = entryKey(e.world, e.uid);
            const s = manager.entryStatus(e);
            const statusEl = el('div', undefined, 'wsm-entry-status');
            syncStatusBadges(statusEl, entryBadges(manager, e, s));
            row.dataset.blocked = String(s.blocked);
            row.append(pick.wrap, statusEl);
            nodes.push(row);
            rec.rowData.push({ entry: e, row, pick, statusEl });
        }
        if (needsMore) {
            const moreBtn = button(`显示更多（已显示 ${limit} / ${entries.length} 条）`, () => {
                limits.set(world, limit + 100);
                render();
            });
            rec.moreBtn = moreBtn;
            nodes.push(moreBtn);
        } else {
            rec.moreBtn = null;
        }
        rec.entriesHost.replaceChildren(...nodes);
    }

    function renderBooks() {
        const showBlue = manager.settings.listShowBlue !== false;
        const showGreen = manager.settings.listShowGreen !== false;
        const autoOpen = Boolean(search.value.trim()) || filterMode !== 'all' || !showBlue || !showGreen;
        if (!autoOpen && lastAutoOpen) userCollapsedFiltered.clear();
        lastAutoOpen = autoOpen;

        const visible = new Map();
        for (const e of visibleEntries()) {
            if (!visible.has(e.world)) visible.set(e.world, []);
            visible.get(e.world).push(e);
        }

        const displayWorlds = manager.bookNames.filter(world => !autoOpen || (visible.get(world)?.length ?? 0) > 0);
        const sig = !manager.bookNames.length
            ? 'empty:no-books'
            : (!showBlue && !showGreen)
                ? 'empty:no-light'
                : !displayWorlds.length
                    ? 'empty:no-match'
                    : `books:${displayWorlds.join('\0')}`;

        if (sig !== mountedSig) {
            mountedSig = sig;
            if (!manager.bookNames.length) {
                list.replaceChildren(el('p', '当前没有挂载世界书。请先选择角色或聊天，并挂载世界书。', 'wsm-help'));
                return;
            }
            if (!showBlue && !showGreen) {
                list.replaceChildren(el('p', '请至少勾选蓝灯或绿灯之一。', 'wsm-help'));
                return;
            }
            if (!displayWorlds.length) {
                list.replaceChildren(el('p', '没有匹配的条目。', 'wsm-help'));
                return;
            }
            const nodes = [];
            for (const world of displayWorlds) {
                const rec = bookCache.get(world) ?? createBookRecord(world);
                nodes.push(rec.book);
            }
            list.replaceChildren(...nodes);
        }

        const knownSet = new Set(manager.bookNames);
        for (const world of [...bookCache.keys()]) {
            if (!knownSet.has(world)) bookCache.delete(world);
        }

        for (const world of displayWorlds) {
            const rec = bookCache.get(world) ?? createBookRecord(world);
            const entries = visible.get(world) ?? [];
            const all = grouped.get(world) ?? [];

            const headingText = autoOpen && entries.length !== all.length
                ? `${world} · 匹配 ${entries.length} / ${all.length} 条`
                : `${world} · ${all.length} 条`;
            if (rec.heading.textContent !== headingText) rec.heading.textContent = headingText;

            const wholeLabel = mode === 'scope' ? '整本管理（含新增条目）' : '选择本书全部条目';
            if (rec.entire.text.textContent !== wholeLabel) rec.entire.text.textContent = wholeLabel;
            rec.entire.input.checked = mode === 'scope'
                ? selectionOf(manager.settings, world) === '*'
                : Boolean(all.length && all.every(isSelected));
            rec.entire.input.indeterminate = mode === 'scope' && Array.isArray(selectionOf(manager.settings, world));
            rec.emptyNote.hidden = all.length > 0;

            const shouldOpen = expanded.has(world) || (autoOpen && !userCollapsedFiltered.has(world));
            if (rec.book.open !== shouldOpen) {
                rec.syncedOpen = shouldOpen;
                rec.book.open = shouldOpen;
            }
            syncBookEntries(world, rec, entries);
        }
    }

    function render() {
        const focusToken = document.activeElement?.dataset?.wsmFocus;
        if (session !== manager.sessionRevision) {
            manualKeys.clear();
            expanded.clear();
            userCollapsedFiltered.clear();
            limits.clear();
            bookCache.clear();
            mountedSig = '';
            selectedInspectMesId = null;
            insightsRevision++;
            ftIncludeQuotes = false;
            ftSection.replaceChildren();
            wcSection.replaceChildren();
            previewOutput.replaceChildren();
            pickSearch.value = wcNameInp.value = wcAliasInp.value = search.value = '';
            pickCollapsed = false;
            renderPickResults();
            actionPickSel.value = 'priority';
            filterMode = 'all';
            const plan = manager.interventionService.getPlan(manager.chatIdentity);
            tempCapInput.value = plan?.overrideCapLimit ?? '';
            planRoundsField.input.value = plan?.remainingRounds || 1;
            session = manager.sessionRevision;
        }
        if (groupedSource !== manager.entries) {
            groupedSource = manager.entries;
            grouped = new Map();
            works.clear();
            workSignature = undefined;
            for (const e of manager.entries) {
                if (!grouped.has(e.world)) grouped.set(e.world, []);
                grouped.get(e.world).push(e);
                const name = workName(e);
                if (!name) continue;
                if (!works.has(e.world)) works.set(e.world, new Map());
                const counts = works.get(e.world);
                counts.set(name, (counts.get(name) ?? 0) + 1);
            }
        }
        renderWorks();
        renderControls();
        renderInspectionCard();
        renderInterventions();
        renderBooks();
        if (focusToken && document.activeElement?.dataset?.wsmFocus !== focusToken) {
            [...root.querySelectorAll('[data-wsm-focus]')].find(node => node.dataset.wsmFocus === focusToken)?.focus({ preventScroll: true });
        }
    }

    search.addEventListener('input', () => {
        limits.clear();
        userCollapsedFiltered.clear();
        renderBooks();
    });

    target.append(root);
    render();
    return { render, destroy: () => root.remove(), root, drawer };
}

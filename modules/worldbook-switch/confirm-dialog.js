/**
 * Native nested `<dialog>.showModal()` pre-send confirmation UI for `worldbook-switch`.
 * Uses top-layer modal rendering so it is never buried under SillyTavern or workbench dialogs.
 */

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function makeLight(kind) {
    const s = el('span', '', 'wbw-light');
    s.dataset.kind = kind;
    s.setAttribute('aria-hidden', 'true');
    return s;
}

export function openPreSendConfirmDialog(snapshot) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return Promise.resolve({ action: 'send', uncheckedKeys: [] });
    }
    const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
    const round = snapshot?.round ?? 1;
    const cancelCooldown = Number(snapshot?.cancelCooldown ?? 1);

    return new Promise((resolve) => {
        let settled = false;
        const checked = new Map(items.map(it => [it.key, true]));
        let showBlue = true;
        let showGreen = true;
        let onlyBypass = false;

        const dialog = document.createElement('dialog');
        dialog.className = 'wbw-wsm-confirm-dialog';
        dialog.setAttribute('aria-label', '发送前确认世界书条目');

        const finish = (result) => {
            if (settled) return;
            settled = true;
            try {
                if (dialog.open) dialog.close();
            } catch {}
            dialog.remove();
            resolve(result);
        };

        const head = el('div', undefined, 'wbw-wsm-confirm-head');
        const titleBox = el('div', undefined, 'wbw-wsm-confirm-titles');
        titleBox.append(
            el('h3', `第 ${round} 回合 · 发送前确认`),
            el('small', '', 'wsm-help wbw-wsm-confirm-stats'),
        );
        head.append(titleBox);

        const controls = el('div', undefined, 'wbw-wsm-confirm-controls');
        const lightRow = el('div', undefined, 'wbw-light-checks');
        lightRow.append(el('span', '显示：', 'wbw-light-checks-label'));

        const makeLightCheck = (labelText, initial, onChange) => {
            const lbl = el('label', undefined, 'checkbox_label wbw-light-check');
            const inp = document.createElement('input');
            inp.type = 'checkbox';
            inp.checked = initial;
            inp.addEventListener('change', () => onChange(inp.checked));
            lbl.append(inp, el('span', labelText));
            return { lbl, inp };
        };
        const blueCb = makeLightCheck('🔵 蓝灯（常驻）', showBlue, (v) => {
            showBlue = v;
            renderLists();
        });
        const greenCb = makeLightCheck('🟢 绿灯（触发）', showGreen, (v) => {
            showGreen = v;
            renderLists();
        });
        lightRow.append(blueCb.lbl, greenCb.lbl);

        const quickBtns = el('div', undefined, 'wbw-wsm-confirm-quick');
        const hasBypass = items.some(it => it.userBypassed);
        const bypassToggle = el('button', '⚡ 仅看穿透冷却', 'menu_button');
        bypassToggle.type = 'button';
        bypassToggle.hidden = !hasBypass;
        bypassToggle.addEventListener('click', () => {
            onlyBypass = !onlyBypass;
            bypassToggle.dataset.active = String(onlyBypass);
            renderLists();
        });

        const selectAllGreenBtn = el('button', '全选绿灯', 'menu_button');
        selectAllGreenBtn.type = 'button';
        selectAllGreenBtn.addEventListener('click', () => {
            for (const it of items) {
                if (!it.constant) checked.set(it.key, true);
            }
            renderLists();
        });

        const clearGreenBtn = el('button', '取消全部绿灯', 'menu_button');
        clearGreenBtn.type = 'button';
        clearGreenBtn.addEventListener('click', () => {
            for (const it of items) {
                if (!it.constant) checked.set(it.key, false);
            }
            renderLists();
        });
        quickBtns.append(bypassToggle, selectAllGreenBtn, clearGreenBtn);
        controls.append(lightRow, quickBtns);

        const hintText = cancelCooldown > 0
            ? `取消勾选的绿灯条目本轮不发送，回复成功后进入 ${cancelCooldown} 回合冷却；蓝灯取消仅本轮不发不冷却。已由递归引出的子条目不会自动连带取消，请一并核对勾选。`
            : '取消勾选的条目仅本轮不发送（当前设置取消不进冷却）。已由递归引出的子条目不会自动连带取消，请一并核对勾选。';
        const hint = el('small', hintText, 'wsm-help wbw-wsm-confirm-hint');

        const body = el('div', undefined, 'wbw-wsm-confirm-body');

        const foot = el('div', undefined, 'wbw-wsm-confirm-foot');
        const abortBtn = el('button', '取消本次发送', 'menu_button wbw-wsm-confirm-abort');
        abortBtn.type = 'button';
        abortBtn.addEventListener('click', () => finish({ action: 'abort', uncheckedKeys: [] }));

        const sendBtn = el('button', '确认发送', 'menu_button wbw-wsm-confirm-send');
        sendBtn.type = 'button';
        sendBtn.addEventListener('click', () => {
            const uncheckedKeys = items.filter(it => !checked.get(it.key)).map(it => it.key);
            finish({ action: 'send', uncheckedKeys });
        });
        foot.append(abortBtn, sendBtn);

        dialog.append(head, controls, hint, body, foot);

        const statsEl = titleBox.querySelector('.wbw-wsm-confirm-stats');
        const blueDetails = el('details', undefined, 'wbw-wsm-confirm-section');
        blueDetails.open = false; // Keep constant entries folded by default to keep triggered entries prominent.
        const blueSummary = el('summary', '🔵 蓝灯（常驻）');
        const blueList = el('div', undefined, 'wbw-wsm-confirm-list');
        blueDetails.append(blueSummary, blueList);

        const greenSection = el('section', undefined, 'wbw-wsm-confirm-section');
        const greenHeading = el('div', undefined, 'wbw-wsm-confirm-section-head');
        const greenList = el('div', undefined, 'wbw-wsm-confirm-list');
        greenSection.append(greenHeading, greenList);

        const emptyNote = el('p', '', 'wsm-help wbw-wsm-confirm-empty');

        function makeRow(it) {
            const isChecked = Boolean(checked.get(it.key));
            const row = el('label', undefined, 'wbw-wsm-confirm-row');
            row.dataset.constant = String(Boolean(it.constant));
            row.dataset.bypass = String(Boolean(it.userBypassed));
            row.dataset.checked = String(isChecked);

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = isChecked;
            cb.addEventListener('change', () => {
                checked.set(it.key, cb.checked);
                row.dataset.checked = String(cb.checked);
                updateSummary();
            });

            const main = el('div', undefined, 'wbw-wsm-confirm-row-main');
            const top = el('div', undefined, 'wbw-entry-top');
            top.append(
                makeLight(it.constant ? 'const' : 'inject'),
                el('strong', it.title || `条目 #${it.uid}`, 'wbw-entry-name'),
                el('span', `《${it.world}》`, 'wbw-book'),
                el('span', `#${it.uid}`, 'wbw-uid'),
            );
            const badges = el('div', undefined, 'wbw-wsm-confirm-badges');
            if (it.userBypassed) {
                const b = el('span', `⚡ 最新用户消息穿透冷却${it.userBypassKeys?.length ? `（命中：${it.userBypassKeys.join('、')}）` : ''}`, 'wsm-badge');
                b.dataset.tone = 'warn';
                badges.append(b);
            }
            if (it.forceAddedMode) {
                const b = el('span', it.forceAddedMode === 'guide_appear' ? '临时加入·补资料+登场引导' : '临时加入·仅补资料', 'wsm-badge');
                b.dataset.tone = 'accent';
                badges.append(b);
            }
            if (it.charLen > 0) {
                const b = el('span', `${it.charLen} 字`, 'wsm-badge');
                b.dataset.tone = 'muted';
                badges.append(b);
            }
            main.append(top);
            if (badges.childElementCount) main.append(badges);
            if (it.reason) main.append(el('small', it.reason, 'wsm-help'));
            row.append(cb, main);
            return row;
        }

        function updateSummary() {
            const selected = items.filter(it => checked.get(it.key));
            const greenSel = selected.filter(it => !it.constant).length;
            const blueSel = selected.filter(it => it.constant).length;
            const bypassSel = selected.filter(it => it.userBypassed).length;
            const totalChars = selected.reduce((sum, it) => sum + (Number(it.charLen) || 0), 0);
            statsEl.textContent = `将发送 ${selected.length} / ${items.length} 条（绿灯 ${greenSel}${bypassSel ? ` · 穿透 ${bypassSel}` : ''} · 蓝灯 ${blueSel}）· 约 ${totalChars} 字`;
            sendBtn.textContent = `确认发送（${selected.length} 条）`;
            const blueAll = items.filter(it => it.constant);
            blueSummary.textContent = `🔵 蓝灯（常驻 · 已选 ${blueSel} / ${blueAll.length} 条，点击展开）`;
        }

        function renderLists() {
            updateSummary();
            body.replaceChildren();
            if (!showBlue && !showGreen) {
                emptyNote.textContent = '请至少勾选蓝灯或绿灯之一。';
                body.append(emptyNote);
                return;
            }
            let greenItems = items.filter(it => !it.constant);
            if (onlyBypass) greenItems = greenItems.filter(it => it.userBypassed);
            // Pin user-bypassed items first so the user can spot accidental cooldown bypasses immediately.
            greenItems.sort((a, b) => (b.userBypassed ? 1 : 0) - (a.userBypassed ? 1 : 0));
            const blueItems = onlyBypass ? [] : items.filter(it => it.constant);

            let renderedAny = false;
            if (showGreen && greenItems.length) {
                renderedAny = true;
                greenHeading.textContent = `🟢 绿灯（触发 · ${greenItems.length} 条）`;
                greenList.replaceChildren(...greenItems.map(makeRow));
                body.append(greenSection);
            }
            if (showBlue && blueItems.length) {
                renderedAny = true;
                blueList.replaceChildren(...blueItems.map(makeRow));
                body.append(blueDetails);
            }
            if (!renderedAny) {
                emptyNote.textContent = onlyBypass ? '当前筛选下没有穿透冷却的条目。' : '当前筛选下没有待发送条目。';
                body.append(emptyNote);
            }
        }

        // Escape safely aborts rather than silently sending unwanted entries.
        dialog.addEventListener('cancel', (e) => {
            e.preventDefault();
            e.stopPropagation();
            finish({ action: 'abort', uncheckedKeys: [] });
        });
        dialog.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                finish({ action: 'abort', uncheckedKeys: [] });
            }
        });

        document.body.append(dialog);
        renderLists();
        if (typeof dialog.showModal === 'function') {
            dialog.showModal();
        } else {
            dialog.setAttribute('open', '');
        }
        sendBtn.focus?.({ preventScroll: true });
    });
}

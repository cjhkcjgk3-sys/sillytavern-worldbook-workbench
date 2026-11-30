import { createTemporaryMessages, requestTemporaryReply } from './request.js';

const ROW = '.mes[mesid]';
const TRIGGER = '.wbw-temp-floor-trigger';
const OPEN_LABEL = '插入临时楼层';

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function addTrigger(row) {
    if (!(row instanceof HTMLElement) || !row.matches(ROW)) return;
    const actions = row.querySelector(':scope > .mes_block > .ch_name > .mes_buttons > .extraMesButtons');
    if (!actions || actions.querySelector(TRIGGER)) return;
    const button = el('button', '', 'wbw-temp-floor-trigger mes_button fa-solid fa-plus');
    button.type = 'button';
    button.title = OPEN_LABEL;
    button.setAttribute('aria-label', OPEN_LABEL);
    actions.append(button);
}

async function copyReplyText(replyText) {
    try {
        if (navigator.clipboard) {
            await navigator.clipboard.writeText(replyText.textContent);
            return '已复制回复';
        }
    } catch { /* HTTP or WebView clipboard access can be unavailable. */ }
    const selection = document.getSelection();
    if (!replyText.isConnected || !selection) return '无法自动复制，请长按回复复制。';
    const range = document.createRange();
    range.selectNodeContents(replyText);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
        if (document.execCommand('copy')) {
            selection.removeAllRanges();
            return '已复制回复';
        }
    } catch { /* Leave the text selected for manual copying. */ }
    return '已选中回复，请使用系统菜单复制。';
}

function createFloor() {
    const form = el('form', '', 'wbw-temp-floor');
    const heading = el('div', '', 'wbw-temp-floor-heading');
    const title = el('strong');
    const remove = el('button', '删除', 'menu_button');
    remove.type = 'button';
    remove.setAttribute('aria-label', '删除临时楼层');
    heading.append(title, remove);
    const cutoff = el('small', '', 'wbw-temp-floor-cutoff');

    const promptDetails = el('details', '', 'wbw-temp-floor-prompt');
    const prompt = el('textarea', '', 'text_pole');
    prompt.rows = 2;
    prompt.setAttribute('aria-label', '临时提示词');
    prompt.placeholder = '例如：按角色口吻回答';
    promptDetails.append(el('summary', '提示词（选填）'), prompt);

    const input = el('textarea', '', 'text_pole');
    input.rows = 3;
    input.required = true;
    input.setAttribute('aria-label', '临时消息');
    input.placeholder = '输入临时消息';
    const actions = el('div', '', 'wbw-temp-floor-actions');
    const send = el('button', '发送', 'menu_button');
    send.type = 'submit';
    const status = el('small');
    status.setAttribute('role', 'status');
    actions.append(send, status);
    const reply = el('section', '', 'wbw-temp-floor-reply');
    reply.hidden = true;
    reply.setAttribute('aria-label', '临时回复');
    const replyHeading = el('div', '', 'wbw-temp-floor-heading');
    const copy = el('button', '复制回复', 'menu_button');
    copy.type = 'button';
    replyHeading.append(el('strong', '临时回复'), copy);
    const replyText = el('div', '', 'wbw-temp-floor-reply-text');
    replyText.setAttribute('aria-live', 'polite');
    reply.append(replyHeading, replyText);

    form.append(heading, cutoff, promptDetails, input, actions, reply);
    return { form, title, cutoff, remove, prompt, input, send, status, reply, replyText, copy };
}

export function mount(modCtx) {
    const chatNode = document.getElementById('chat');
    if (!chatNode) throw new Error('找不到酒馆聊天区域。');
    const ctx = modCtx.getHostContext;
    let floor;

    function removeFloor(restoreFocus = false) {
        if (!floor) return;
        const previous = floor;
        floor = undefined;
        previous.request?.abort();
        previous.form.remove();
        if (restoreFocus && previous.trigger.isConnected) previous.trigger.focus();
    }

    function findAnchor(current, target) {
        if (current.chatId !== target.chatId || current.characterId !== target.characterId || current.groupId) return -1;
        return current.chat.indexOf(target.anchor);
    }

    function positionFloor() {
        if (!floor) return;
        const current = ctx();
        const index = findAnchor(current, floor);
        const row = index < 0 ? null : chatNode.querySelector(`:scope > .mes[mesid="${index}"]`);
        if (!row) {
            removeFloor();
            return;
        }
        if (row.nextElementSibling !== floor.form) row.after(floor.form);
        floor.title.textContent = `临时楼层 · 接在 #${index} 后`;
        const laterFloors = current.chat.length - index - 1;
        floor.cutoff.hidden = laterFloors === 0;
        floor.cutoff.textContent = `已折叠下方 ${laterFloors} 楼，删除临时楼层后恢复显示。`;
    }

    async function sendTemporaryMessage(event, target) {
        event.preventDefault();
        if (floor !== target || target.request || !modCtx.isCurrent()) return;
        const input = target.input.value.trim();
        if (!input) {
            target.status.textContent = '请输入临时消息。';
            return;
        }

        const current = ctx();
        if (findAnchor(current, target) < 0) {
            removeFloor();
            return;
        }
        const controller = new AbortController();
        target.request = controller;
        target.input.readOnly = true;
        target.prompt.readOnly = true;
        target.send.disabled = true;
        target.status.textContent = '正在生成…';
        target.reply.hidden = true;
        try {
            const messages = createTemporaryMessages(current.chat, target.anchor, input, target.prompt.value);
            const content = await requestTemporaryReply(modCtx.hostApis, current, messages, controller.signal);
            if (controller.signal.aborted || !modCtx.isCurrent() || floor !== target) return;
            if (findAnchor(ctx(), target) < 0) {
                removeFloor();
                return;
            }
            target.replyText.textContent = content;
            target.reply.hidden = false;
            target.status.textContent = '已回复';
            modCtx.track('send');
        } catch (error) {
            if (!controller.signal.aborted && floor === target) {
                target.status.textContent = error.message || '发送失败，请重试。';
            }
        } finally {
            target.request = undefined;
            target.input.readOnly = false;
            target.prompt.readOnly = false;
            target.send.disabled = false;
        }
    }

    function openFloor(event) {
        const trigger = event.target.closest(TRIGGER);
        if (!trigger || !modCtx.isCurrent()) return;
        const row = trigger.closest(ROW);
        if (row?.parentElement !== chatNode) return;
        const current = ctx();
        const anchor = current.chat[Number(row.getAttribute('mesid'))];
        if (!anchor || !current.chatId || current.characterId == null || current.groupId) return;
        if (floor?.anchor === anchor) {
            floor.input.focus();
            return;
        }

        removeFloor();
        const target = floor = { ...createFloor(), anchor, trigger, chatId: current.chatId, characterId: current.characterId };
        target.remove.addEventListener('click', () => removeFloor(true));
        target.form.addEventListener('submit', event => void sendTemporaryMessage(event, target));
        target.copy.addEventListener('click', async () => {
            const outcome = await copyReplyText(target.replyText);
            if (floor === target && !target.request) target.status.textContent = outcome;
        });
        positionFloor();
        target.input.focus();
    }

    function refreshTriggers() {
        const current = ctx();
        if (current.chatId && current.characterId != null && !current.groupId) {
            chatNode.querySelectorAll(`:scope > ${ROW}`).forEach(addTrigger);
        } else {
            chatNode.querySelectorAll(TRIGGER).forEach(button => button.remove());
        }
    }

    const observer = new MutationObserver(records => {
        if (!modCtx.isCurrent()) return;
        const current = ctx();
        if (current.chatId && current.characterId != null && !current.groupId) {
            for (const record of records) record.addedNodes.forEach(addTrigger);
        }
        positionFloor();
    });
    observer.observe(chatNode, { childList: true });
    chatNode.addEventListener('click', openFloor, { signal: modCtx.signal });
    modCtx.onEvent(ctx().eventTypes.CHAT_CHANGED, () => {
        removeFloor();
        refreshTriggers();
    });
    modCtx.loadStyle(new URL('./style.css', import.meta.url).href);
    refreshTriggers();

    const element = el('div', '', 'wbw-module-panel');
    element.dataset.modulePanel = modCtx.id;
    element.classList.add('wbw-card');
    element.append(el('p', '回到单人聊天，打开目标楼层的「…」菜单，点「＋」插入临时楼层。'));
    element.append(el('p', '临时楼层可以编辑提示词和复制回复。下方楼层会暂时折叠，删除临时楼层后恢复显示。'));
    modCtx.mountPanel(element);

    return {
        element,
        unmount() {
            observer.disconnect();
            removeFloor();
            chatNode.querySelectorAll(TRIGGER).forEach(button => button.remove());
        },
    };
}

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

function createFloor() {
    const form = el('form', '', 'wbw-temp-floor');
    const heading = el('div', '', 'wbw-temp-floor-heading');
    const title = el('strong');
    const close = el('button', '关闭', 'menu_button');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭临时楼层');
    heading.append(title, close);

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
    const reply = el('div', '', 'wbw-temp-floor-reply');
    reply.hidden = true;
    reply.setAttribute('aria-label', '临时回复');
    reply.setAttribute('aria-live', 'polite');
    form.append(heading, input, actions, reply);
    return { form, title, close, input, send, status, reply };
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
        const index = findAnchor(ctx(), floor);
        const row = index < 0 ? null : chatNode.querySelector(`:scope > .mes[mesid="${index}"]`);
        if (!row) {
            removeFloor();
            return;
        }
        if (row.nextElementSibling !== floor.form) row.after(floor.form);
        floor.title.textContent = `临时楼层 · 接在 #${index} 后`;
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
        target.send.disabled = true;
        target.status.textContent = '正在生成…';
        target.reply.hidden = true;
        try {
            const messages = createTemporaryMessages(current.chat, target.anchor, input);
            const content = await requestTemporaryReply(modCtx.hostApis, current, messages, controller.signal);
            if (controller.signal.aborted || !modCtx.isCurrent() || floor !== target) return;
            if (findAnchor(ctx(), target) < 0) {
                removeFloor();
                return;
            }
            target.reply.textContent = content;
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
        target.close.addEventListener('click', () => removeFloor(true));
        target.form.addEventListener('submit', event => void sendTemporaryMessage(event, target));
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
    element.append(el('p', '临时发送使用截至该楼的可见文字历史，关闭临时楼层即可清除草稿和回复。'));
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

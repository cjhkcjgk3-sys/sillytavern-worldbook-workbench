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

function messageAction(icon, label) {
    const button = el('button', '', `mes_button wbw-temp-action fa-solid fa-${icon}`);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    return button;
}

function messageRow(speaker, role) {
    const row = el('section', '', 'wbw-temp-message');
    row.dataset.role = role;
    const avatarWrapper = el('div', '', 'mesAvatarWrapper');
    const avatar = el('div', '', 'avatar');
    const image = el('img');
    image.src = speaker.avatar;
    image.alt = '';
    avatar.append(image);
    avatarWrapper.append(avatar);

    const block = el('div', '', 'mes_block');
    const heading = el('div', '', 'ch_name flex-container justifySpaceBetween');
    const identity = el('div', '', 'wbw-temp-identity');
    identity.append(el('span', speaker.name, 'name_text'));
    const actions = el('div', '', 'mes_buttons');
    heading.append(identity, actions);
    const text = el('div', '', 'mes_text wbw-temp-message-text');
    block.append(heading, text);
    row.append(avatarWrapper, block);
    return { row, block, identity, actions, text };
}

function createFloor(speakers) {
    const form = el('form', '', 'wbw-temp-floor');
    form.setAttribute('aria-label', '临时楼层');
    const outgoing = messageRow(speakers.user, 'user');
    outgoing.row.setAttribute('aria-label', '临时发送');
    outgoing.text.hidden = true;
    const title = el('small', '临时', 'wbw-temp-tag');
    outgoing.identity.append(title);
    const edit = messageAction('pencil', '编辑临时消息和提示词');
    edit.hidden = true;
    const remove = messageAction('trash-can', '删除临时楼层');
    outgoing.actions.append(edit, remove);
    const cutoff = el('small', '', 'wbw-temp-floor-cutoff');
    outgoing.block.insertBefore(cutoff, outgoing.text);

    const editor = el('div', '', 'wbw-temp-editor');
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
    const cancel = el('button', '取消编辑', 'menu_button');
    cancel.type = 'button';
    cancel.hidden = true;
    actions.append(send, cancel);
    editor.append(promptDetails, input, actions);

    const status = el('small');
    status.setAttribute('role', 'status');
    outgoing.block.append(editor, status);
    const incoming = messageRow(speakers.assistant, 'assistant');
    incoming.row.hidden = true;
    incoming.row.setAttribute('aria-label', '临时回复');
    incoming.identity.append(el('small', '临时回复', 'wbw-temp-tag'));
    incoming.text.classList.add('wbw-temp-floor-reply-text');
    incoming.text.setAttribute('aria-live', 'polite');
    const copy = messageAction('copy', '复制回复');
    incoming.actions.append(copy);

    form.append(outgoing.row, incoming.row);
    return {
        form, title, cutoff, remove, edit, cancel, editor, prompt, input, send, status,
        sentText: outgoing.text,
        reply: incoming.row,
        replyText: incoming.text,
        copy,
    };
}

function setEditing(floor, editing) {
    floor.editor.hidden = !editing;
    floor.sentText.hidden = editing;
    floor.edit.hidden = editing || Boolean(floor.request);
}

function showEditor(floor) {
    if (floor.request) return;
    floor.cancel.hidden = floor.reply.hidden;
    setEditing(floor, true);
    floor.input.focus();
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
        floor.title.textContent = `临时 · #${index} 后`;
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
        const prompt = target.prompt.value;
        target.request = controller;
        target.send.disabled = true;
        target.cancel.hidden = true;
        target.sentText.textContent = input;
        setEditing(target, false);
        target.status.textContent = '正在生成…';
        target.reply.hidden = true;
        try {
            const messages = createTemporaryMessages(current.chat, target.anchor, input, prompt);
            const content = await requestTemporaryReply(modCtx.hostApis, current, messages, controller.signal);
            if (controller.signal.aborted || !modCtx.isCurrent() || floor !== target) return;
            if (findAnchor(ctx(), target) < 0) {
                removeFloor();
                return;
            }
            target.replyText.textContent = content;
            target.sentPrompt = prompt;
            target.reply.hidden = false;
            target.status.textContent = '已回复';
            modCtx.track('send');
        } catch (error) {
            if (!controller.signal.aborted && floor === target) {
                setEditing(target, true);
                target.status.textContent = error.message || '发送失败，请重试。';
            }
        } finally {
            target.request = undefined;
            target.send.disabled = false;
            target.edit.hidden = !target.editor.hidden;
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
            showEditor(floor);
            return;
        }

        removeFloor();
        const speakers = modCtx.hostApis.getChatSpeakers(current);
        const target = floor = { ...createFloor(speakers), anchor, trigger, chatId: current.chatId, characterId: current.characterId };
        target.remove.addEventListener('click', () => removeFloor(true));
        target.edit.addEventListener('click', () => showEditor(target));
        target.cancel.addEventListener('click', () => {
            target.input.value = target.sentText.textContent;
            target.prompt.value = target.sentPrompt;
            setEditing(target, false);
            target.edit.focus();
        });
        target.form.addEventListener('submit', event => void sendTemporaryMessage(event, target));
        target.form.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            // Keep Tavern's main-chat continue and regenerate shortcuts out of this editor.
            event.stopPropagation();
            if (event.target !== target.input || event.isComposing || event.shiftKey || event.altKey || event.metaKey) return;
            if (modCtx.hostApis.shouldSendOnEnter()) {
                event.preventDefault();
                target.send.click();
            }
        });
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

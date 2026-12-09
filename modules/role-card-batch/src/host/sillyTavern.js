import { abortableDelay } from '../core/requestPolicy.js';
import {
    LEGACY_ROLE_IMAGE_FOLDER,
    ROLE_BATCH_REQUEST,
    ROLE_IMAGE_FOLDER,
    getRoleReceipt,
    getRoleReceiptAt,
    planRoleImageMigration,
    rewriteRoleImageLibrary,
    writeRoleReceipt,
    writeRoleReceiptOn,
} from '../core/identity.js';
import { endsWithClosingMarker, estimateTokenCount, isRoleCardTruncated } from '../novel/tagFilters.js';
import { createRoleResultIsolation } from './resultIsolation.js';
import { hashRoleResult, RESULT_HASH_KEY } from './roleResultIntegrity.js';
import { countUnidentifiedRolePages, unidentifiedRolePageSignature } from '../novel/roleBatchState.js';
import { resolveRerollTarget, selectedRole } from './roleSelection.js';
import { newIdentity } from '../core/chunkIdentity.js';

export function getSillyTavernContext() {
    return globalThis.SillyTavern?.getContext?.() ?? globalThis.getContext?.() ?? null;
}

/** All host reads are live, so a chat switch is checked immediately before dispatch. */
export function createSillyTavernHost({
    getContext = getSillyTavernContext,
    getLegacyChat = () => globalThis.chat,
    getDocument = () => globalThis.document,
    getStyle = (element) => globalThis.getComputedStyle(element),
    jquery = (...args) => globalThis.jQuery(...args),
    extensionSettings = {},
    saveSettings = () => {},
    saveAndReadSettings = null,
    mediaApi = null,
    roleImageStorage = null,
    swipeReply = null,
    syncMesToSwipe = null,
    syncSwipeToMes = null,
    readSavedChat = null,
    parseYaml = null,
} = {}) {
    let roleGeneration = null;
    let roleIsolation = null;

    async function countTokens(text) {
        if (!text || typeof text !== 'string' || !text.trim()) return 0;
        const fn = getContext()?.getTokenCountAsync;
        if (typeof fn === 'function') {
            try {
                const count = await fn(text);
                if (Number.isFinite(count) && count >= 0) return count;
            } catch {
                /* Fall back to local estimate when host tokenizer fails. */
            }
        }
        return estimateTokenCount(text);
    }
    async function uploadRoleImage(blob, fileName, extension) {
        if (
            typeof roleImageStorage?.getBase64Async !== 'function' ||
            typeof roleImageStorage?.saveBase64AsFile !== 'function'
        )
            throw new Error('当前酒馆没有可用的图片保存接口');
        const dataUrl = await roleImageStorage.getBase64Async(blob);
        const separator = dataUrl.indexOf(',');
        if (separator < 0) throw new Error('酒馆无法读取图片文件');
        return roleImageStorage.saveBase64AsFile(dataUrl.slice(separator + 1), ROLE_IMAGE_FOLDER, fileName, extension);
    }
    async function loadRoleImageZip() {
        if (!globalThis.JSZip?.loadAsync) await import('/lib/jszip.min.js');
        return globalThis.JSZip;
    }
    async function deleteRoleImage(path) {
        if (typeof roleImageStorage?.getRequestHeaders !== 'function')
            throw new Error('当前酒馆没有可用的图片删除接口');
        const response = await fetch('/api/images/delete', {
            method: 'POST',
            headers: roleImageStorage.getRequestHeaders(),
            body: JSON.stringify({ path }),
        });
        if (response.status === 404) return;
        if (!response.ok) throw new Error('酒馆未能删除图片');
    }
    async function listRoleImageFiles(folder) {
        if (typeof roleImageStorage?.listRoleImageFiles === 'function')
            return roleImageStorage.listRoleImageFiles(folder);
        if (typeof roleImageStorage?.getRequestHeaders !== 'function')
            throw new Error('当前酒馆没有可用的图片目录接口');
        const response = await fetch('/api/images/list', {
            method: 'POST',
            headers: roleImageStorage.getRequestHeaders(),
            body: JSON.stringify({ folder }),
        });
        if (!response.ok) throw new Error('无法列出图库目录');
        const names = await response.json();
        return Array.isArray(names) ? names.map((name) => String(name)) : [];
    }
    async function copyLegacyRoleImage(fileName) {
        if (typeof roleImageStorage?.copyLegacyRoleImage === 'function')
            return roleImageStorage.copyLegacyRoleImage(fileName);
        const path = `user/images/${LEGACY_ROLE_IMAGE_FOLDER}/${fileName}`;
        const response = await fetch(`/${path}`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`无法读取旧图 ${fileName}`);
        const blob = await response.blob();
        const dot = fileName.lastIndexOf('.');
        const base = dot >= 0 ? fileName.slice(0, dot) : fileName;
        const extension = dot >= 0 ? fileName.slice(dot + 1) : 'png';
        return uploadRoleImage(blob, base, extension);
    }
    async function migrateRoleImageLibrary(library, { onNotice } = {}) {
        if (!library) return { library, migrated: false };
        let oldFiles = [];
        let newFiles = [];
        try {
            oldFiles = await listRoleImageFiles(LEGACY_ROLE_IMAGE_FOLDER);
            newFiles = await listRoleImageFiles(ROLE_IMAGE_FOLDER);
        } catch (error) {
            onNotice?.(error?.message || String(error));
            return { library, migrated: false, fallback: 'readonly-legacy', error };
        }
        const plan = planRoleImageMigration({ library, oldFiles, newFiles });
        if (plan.action === 'none') return { library, migrated: false };
        try {
            for (const fileName of plan.filesToCopy) await copyLegacyRoleImage(fileName);
            return {
                library: rewriteRoleImageLibrary(library, LEGACY_ROLE_IMAGE_FOLDER, ROLE_IMAGE_FOLDER),
                migrated: true,
            };
        } catch (error) {
            onNotice?.(error?.message || String(error));
            return { library, migrated: false, fallback: 'readonly-legacy', error };
        }
    }
    function getChat() {
        try {
            const chat = getContext()?.chat;
            if (Array.isArray(chat)) return chat;
        } catch {}
        const legacy = getLegacyChat();
        return Array.isArray(legacy) ? legacy : null;
    }
    function snapshot() {
        const context = getContext();
        const chat = getChat();
        const chatId = context?.chatId ?? context?.getCurrentChatId?.();
        const identity = chatId != null ? String(context?.groupId ?? context?.characterId ?? '') + ':' + chatId : chat;
        const document = getDocument();
        const stop = document.querySelector('#mes_stop');
        return {
            identity,
            connected: context?.onlineStatus == null ? null : context.onlineStatus !== 'no_connection',
            messages: (chat || []).filter(Boolean).map((message) => ({
                isUser: Boolean(message.is_user || message.is_human),
                isSystem: Boolean(message.is_system),
                text: String(message.mes || ''),
            })),
            generating: stop ? getStyle(stop).display !== 'none' : null,
            toast: Boolean(document.querySelector('#toast-container .toast')),
        };
    }
    async function send(text, { signal, assertCurrent }) {
        assertCurrent();
        const input = jquery('#send_textarea'),
            button = jquery('#send_but');
        if (!input.length || !button.length || button.prop('disabled'))
            throw Object.assign(new Error('发送控件尚未就绪，请稍后重试'), { dispatched: false });
        input.val(text);
        input[0].value = text;
        input.trigger('input').trigger('change');
        await abortableDelay(100, signal);
        assertCurrent();
        if (button.prop('disabled')) throw Object.assign(new Error('发送控件已禁用'), { dispatched: false });
        button.trigger('click');
    }

    function prepareRoleBatch() {
        if (roleGeneration) throw new Error('上一轮酒馆生成仍在退出，请稍后再开始');
        const context = getContext();
        if (context?.groupId != null) throw new Error('请在写卡助手的单角色聊天中使用批量模式');
        if (
            ![context?.generate, context?.saveChat, context?.updateMessageBlock, swipeReply].every(
                (fn) => typeof fn === 'function',
            )
        )
            throw new Error('当前酒馆缺少原生翻页、生成或消息更新接口，请提供酒馆版本以便适配');
        const chat = getChat();
        const promptFloor = chat?.findLastIndex((message) => message?.is_user) ?? -1;
        const tail = chat?.slice(promptFloor + 1) || [];
        if (promptFloor < 0 || tail.length > 1 || tail.some((message) => message.is_user || message.is_system))
            throw new Error('请将带占位符的用户消息放在聊天末尾，其后最多保留一条 AI 回复');
        return { promptFloor, resultFloor: tail.length ? promptFloor + 1 : null, template: chat[promptFloor].mes };
    }

    async function restoreRoleTemplate(batch, { force = false } = {}) {
        if (!batch || snapshot().identity !== batch.identity) return;
        if (roleGeneration) throw new Error('上一轮酒馆生成仍在退出，请稍后重置');
        if (snapshot().generating === true) throw new Error('请等待酒馆生成停止后再重置');
        const context = getContext(),
            prompt = getChat()?.[batch.promptFloor];
        if (!prompt?.is_user) return;
        // force is user-confirmed: the chat prompt was edited or lost the placeholder on purpose.
        if (!force && prompt.mes.includes('[[角色名]]') && prompt.mes !== batch.template) return;
        if (
            !force &&
            Array.isArray(batch.items) &&
            prompt.mes !== batch.template &&
            ![...batch.items, ...(batch.history || [])].some(
                (item) => item.name && batch.template.replaceAll('[[角色名]]', () => item.name) === prompt.mes,
            )
        )
            return;
        prompt.mes = batch.template;
        if (Array.isArray(prompt.swipes)) prompt.swipes[prompt.swipe_id ?? 0] = batch.template;
        delete prompt.extra?.display_text;
        context.updateMessageBlock(batch.promptFloor, prompt);
        await context.saveChat();
    }

    async function reconcileRoleBatch(batch, validationOptions = {}) {
        if (roleGeneration || snapshot().generating === true) throw new Error('酒馆仍在处理上一轮，请稍后继续');
        if (snapshot().identity !== batch.identity) throw new Error('请返回原聊天后继续任务');
        const messages = getChat();
        await roleIsolation?.verify();
        if (!messages?.[batch.promptFloor]?.is_user) throw new Error('任务对应的用户楼层已变化，请先恢复原聊天');
        if (messages.length === batch.promptFloor + 1) batch.resultFloor = null;
        else if (batch.resultFloor == null && messages.length === batch.promptFloor + 2 && !messages.at(-1)?.is_user)
            batch.resultFloor = batch.promptFloor + 1;
        const reply = batch.resultFloor == null ? null : messages[batch.resultFloor];
        if (
            messages.length !== (batch.resultFloor == null ? batch.promptFloor + 1 : batch.resultFloor + 1) ||
            reply?.is_user ||
            reply?.is_system
        )
            throw new Error('任务对应的回复楼层已变化，请先核对聊天');
        const swipes = reply?.swipes || (reply ? [reply.mes] : []);
        const needTokens = (validationOptions?.minTokens || 0) > 0;
        const swipeTokens = needTokens ? await Promise.all(swipes.map((text) => countTokens(text))) : null;
        const optionsForSwipe = (swipe) =>
            needTokens ? { ...validationOptions, tokenCount: swipeTokens[swipe] } : validationOptions;
        let changed = false;
        const updates = [];
        for (const item of [...batch.items, ...(batch.history || [])]) {
            const pendingAttempt =
                batch.pending && batch.dispatch?.itemId === item.id ? batch.dispatch.attemptId : null;
            // Clearing the task's swipe pointer is an explicit requeue (for example after
            // deleting a completed-name archive entry). Keep the old page, but don't let its
            // receipt immediately mark the task complete again. A receipt for the currently
            // pending attempt is still recoverable after a reload.
            const explicitlyRequeued = item.swipe === null && !item.archived && item.manualStatus == null;
            // 回执里的 status 是「生成那一刻」的快照：
            // - invalid：若正文后来补完或校验通过，可重新认领；
            // - partial（流被明确中断）：不能仅靠宽松校验洗白，只有正文以显式结束标记收尾且通过校验时才认领；
            // - pending（请求还没回来）：仍然不算，避免把上一页正文当结果。
            const matching = (text, swipe) => {
                const receipt = getRoleReceiptAt(reply, swipe);
                if (explicitlyRequeued && (!pendingAttempt || receipt?.attemptId !== pendingAttempt)) return false;
                if (receipt?.taskId !== batch.id || receipt.itemId !== item.id || receipt.previewId) return false;
                if (!text?.trim() || text.trim() === '...') return false;
                if (receipt.origin !== 'worldbook' && isRoleCardTruncated(text, optionsForSwipe(swipe))) return false;
                if (receipt.status === 'complete' || receipt.status === 'invalid') return true;
                return receipt.status === 'partial' && endsWithClosingMarker(text);
            };
            const completedAttempt = pendingAttempt
                ? swipes.findLastIndex(
                      (text, swipe) =>
                          matching(text, swipe) && getRoleReceiptAt(reply, swipe)?.attemptId === pendingAttempt,
                  )
                : -1;
            if (item.manualStatus === 'failed' && completedAttempt < 0) {
                updates.push([item, { processing: false, processed: true, failed: true }]);
                continue;
            }
            if (item.manualStatus === 'complete') {
                const bound = swipes.findLastIndex((text, swipe) => {
                    const receipt = getRoleReceiptAt(reply, swipe);
                    return (
                        receipt?.taskId === batch.id &&
                        receipt.itemId === item.id &&
                        !receipt.previewId &&
                        !!text?.trim() &&
                        text.trim() !== '...'
                    );
                });
                const legacy = item.legacy && Number.isInteger(item.swipe) && swipes[item.swipe]?.trim();
                updates.push([
                    item,
                    {
                        processing: false,
                        processed: true,
                        failed: false,
                        error: null,
                        swipe: bound >= 0 ? bound : legacy ? item.swipe : null,
                    },
                ]);
                continue;
            }
            let index =
                completedAttempt >= 0
                    ? completedAttempt
                    : Number.isInteger(item.swipe) && matching(swipes[item.swipe], item.swipe)
                      ? item.swipe
                      : swipes.findLastIndex(matching);
            if (
                index < 0 &&
                item.legacy &&
                item.processed &&
                !item.failed &&
                Number.isInteger(item.swipe) &&
                swipes[item.swipe]?.trim() &&
                !isRoleCardTruncated(swipes[item.swipe], optionsForSwipe(item.swipe))
            ) {
                index = item.swipe;
                reply.swipe_info ??= [];
                reply.swipe_info[index] ??= {};
                reply.swipe_info[index].extra ??= {};
                const receipt = { taskId: batch.id, itemId: item.id, status: 'complete' };
                writeRoleReceiptOn(reply.swipe_info[index], receipt);
                if ((reply.swipe_id ?? 0) === index) writeRoleReceiptOn(reply, receipt);
                changed = true;
            }
            if (index >= 0) {
                const accepted = getRoleReceiptAt(reply, index);
                if (accepted && accepted.status !== 'complete') {
                    // 正文重新校验通过了，把回执升级成 complete，之后各处判断都一致
                    accepted.status = 'complete';
                    writeRoleReceiptOn(reply.swipe_info[index], accepted);
                    changed = true;
                    if ((reply.swipe_id ?? 0) === index) writeRoleReceiptOn(reply, accepted);
                }
                if (!item.processed || item.failed || item.legacy) changed = true;
                updates.push([
                    item,
                    {
                        processing: false,
                        processed: true,
                        failed: false,
                        error: null,
                        swipe: index,
                        legacy: false,
                        ...(completedAttempt >= 0 ? { manualStatus: null } : {}),
                    },
                ]);
            } else
                updates.push([
                    item,
                    { processing: false, ...(item.processed && !item.failed ? { processed: false, swipe: null } : {}) },
                ]);
        }
        if (changed) await getContext().saveChat();
        for (const [item, update] of updates) Object.assign(item, update);
        batch.pending = false;
        batch.dispatch = null;
    }

    /** 扫描当前批次结果楼层中所有已绑定备选页的完整性，用于一键核对纠偏。 */
    async function auditRoleBatch(batch, validationOptions = {}) {
        if (!batch || snapshot().identity !== batch.identity) throw new Error('请回到原批次聊天后再核对备选页');
        if (roleGeneration || snapshot().generating === true) throw new Error('请等待酒馆当前生成结束');
        const messages = getChat();
        if (!messages?.[batch.promptFloor]?.is_user) throw new Error('任务对应的提示词楼层已变化，请先核对聊天');
        if (batch.resultFloor == null && messages.length === batch.promptFloor + 2 && !messages.at(-1)?.is_user)
            batch.resultFloor = batch.promptFloor + 1;
        const reply = batch.resultFloor == null ? null : messages[batch.resultFloor];
        if (!reply) return [];
        if (reply.is_user || reply.is_system || messages.length !== batch.resultFloor + 1)
            throw new Error('任务对应的回复楼层已变化，请先核对聊天');
        const swipes = Array.isArray(reply.swipes) && reply.swipes.length ? reply.swipes : [reply.mes];
        let changed = false;
        const results = [];
        for (const item of batch.items || []) {
            const matchesItem = (swipe) => {
                if (!Number.isInteger(swipe) || swipe < 0 || swipe >= swipes.length) return false;
                const receipt = getRoleReceiptAt(reply, swipe);
                if (receipt?.previewId) return false;
                if (receipt) return receipt.taskId === batch.id && receipt.itemId === item.id;
                return Boolean(item.legacy && item.swipe === swipe);
            };
            let swipe = matchesItem(item.swipe) ? item.swipe : -1;
            if (swipe < 0) {
                for (let index = swipes.length - 1; index >= 0; index--) {
                    if (matchesItem(index)) {
                        swipe = index;
                        break;
                    }
                }
            }
            if (swipe < 0) continue;
            const text = String(swipes[swipe] || '');
            const receipt = getRoleReceiptAt(reply, swipe);
            const empty = !text.trim() || text.trim() === '...';
            const tokenCount = !empty && (validationOptions?.minTokens || 0) > 0 ? await countTokens(text) : null;
            const checkOptions = tokenCount != null ? { ...validationOptions, tokenCount } : validationOptions;
            const truncated =
                empty ||
                (receipt?.origin !== 'worldbook' && isRoleCardTruncated(text, checkOptions)) ||
                (receipt?.status === 'partial' && !endsWithClosingMarker(text));
            if (truncated) {
                if (receipt && receipt.status === 'complete') {
                    receipt.status = 'invalid';
                    writeRoleReceiptOn(reply.swipe_info[swipe], receipt);
                    if ((reply.swipe_id ?? 0) === swipe) writeRoleReceiptOn(reply, receipt);
                    changed = true;
                }
            } else if (
                receipt &&
                (receipt.status === 'invalid' || (receipt.status === 'partial' && endsWithClosingMarker(text)))
            ) {
                receipt.status = 'complete';
                writeRoleReceiptOn(reply.swipe_info[swipe], receipt);
                if ((reply.swipe_id ?? 0) === swipe) writeRoleReceiptOn(reply, receipt);
                changed = true;
            }
            results.push({ item, swipe, text, truncated, tokenCount });
        }
        if (changed) await getContext().saveChat();
        return results;
    }

    /** 找出结果楼层中尚未绑定到当前批次且非预览候选的备选页，供核对时按正文角色名认领。 */
    async function scanUnboundRoleReplies(batch, validationOptions = {}) {
        if (!batch || snapshot().identity !== batch.identity) return [];
        const messages = getChat();
        const reply = batch.resultFloor == null ? null : messages?.[batch.resultFloor];
        if (!reply || reply.is_user || reply.is_system) return [];
        const swipes = Array.isArray(reply.swipes) && reply.swipes.length ? reply.swipes : [reply.mes];
        const knownIds = new Set([...(batch.items || []), ...(batch.history || [])].map((item) => item.id));
        const unbound = [];
        for (let swipe = 0; swipe < swipes.length; swipe++) {
            const text = String(swipes[swipe] || '');
            if (!text.trim() || text.trim() === '...') continue;
            const receipt = getRoleReceiptAt(reply, swipe);
            if (receipt?.previewId) continue;
            if (receipt?.taskId === batch.id && receipt.itemId && knownIds.has(receipt.itemId)) continue;
            if (!receipt && (batch.items || []).some((item) => item.legacy && item.swipe === swipe)) continue;
            const tokenCount = (validationOptions?.minTokens || 0) > 0 ? await countTokens(text) : null;
            const checkOptions = tokenCount != null ? { ...validationOptions, tokenCount } : validationOptions;
            const truncated = isRoleCardTruncated(text, checkOptions);
            unbound.push({ swipe, text, truncated, tokenCount });
        }
        return unbound;
    }

    /** 将结果楼层中的某个完整备选页绑定到指定批次项并持久化回执。 */
    async function bindRoleReply(batch, itemId, swipe) {
        if (!batch || snapshot().identity !== batch.identity) return false;
        const reply = batch.resultFloor == null ? null : getChat()?.[batch.resultFloor];
        if (!reply || !Array.isArray(reply.swipes) || swipe < 0 || swipe >= reply.swipes.length) return false;
        const receipt = { taskId: batch.id, itemId, status: 'complete' };
        reply.swipe_info ??= [];
        reply.swipe_info[swipe] ??= {};
        writeRoleReceiptOn(reply.swipe_info[swipe], receipt);
        if ((reply.swipe_id ?? 0) === swipe) writeRoleReceiptOn(reply, receipt);
        await getContext().saveChat();
        return true;
    }

    async function restoreRoleTemplateIfEquals(batch, expected) {
        if (!batch || snapshot().identity !== batch.identity || getChat()?.[batch.promptFloor]?.mes !== expected)
            return false;
        await restoreRoleTemplate(batch);
        return true;
    }

    function readRoleTemplate(batch) {
        if (!batch || snapshot().identity !== batch.identity) throw new Error('请返回原聊天后修改提示词');
        if (roleGeneration || snapshot().generating === true) throw new Error('请等待酒馆生成结束后修改提示词');
        const prompt = getChat()?.[batch.promptFloor];
        if (!prompt?.is_user || typeof prompt.mes !== 'string') throw new Error('任务对应的用户提示词楼层已变化');
        return prompt.mes;
    }

    function resolveCurrentRerollTarget(batch, options = {}) {
        return resolveRerollTarget(batch, getChat(), snapshot().identity, options);
    }

    async function promptRoleName(defaultName = '') {
        const popup = getContext()?.Popup?.show;
        if (typeof popup?.input === 'function') {
            const value = await popup.input(
                '重新生成此角色',
                '未能从当前备选页自动识别角色名，请输入要生成的角色名：',
                defaultName,
            );
            return typeof value === 'string' ? value.trim() : null;
        }
        if (typeof globalThis.prompt === 'function') {
            const value = globalThis.prompt('请输入要重新生成的角色名：', defaultName);
            return typeof value === 'string' ? value.trim() : null;
        }
        return null;
    }

    async function captureRoleReroll(batch, override = null) {
        if (roleGeneration || snapshot().generating === true) throw new Error('请先等待当前生成结束');
        if (![syncMesToSwipe, syncSwipeToMes, readSavedChat].every((fn) => typeof fn === 'function'))
            throw new Error('当前酒馆缺少安全核对备选回复所需的接口');
        if (snapshot().identity !== batch.identity) throw new Error('请回到原聊天后重试');
        const chat = getChat(),
            message = chat?.[batch.resultFloor];
        if (chat?.length !== batch.resultFloor + 1) throw new Error('回复楼层已经变化，无法安全重生成');
        if (!chat[batch.promptFloor]?.is_user || chat[batch.promptFloor].mes !== batch.template)
            throw new Error('原始提示词已变化，请先核对聊天和批次模板');
        const selected = override
            ? Number.isInteger(override.index) &&
              override.itemId &&
              override.name &&
              (message?.swipe_id ?? 0) === override.index &&
              typeof (message?.swipes?.[override.index] ?? message?.mes) === 'string'
                ? { index: override.index, item: { id: override.itemId, name: override.name } }
                : null
            : selectedRole(batch, message);
        if (!selected) throw new Error('当前备选页没有可靠的角色记录，无法安全重生成');
        if (!syncMesToSwipe(batch.resultFloor)) throw new Error('当前备选页无法同步，请先检查聊天');
        if (!Array.isArray(message.swipes) || !message.swipes.length) message.swipes = [message.mes];
        const assertSelection = () => {
            if (override) {
                if (
                    snapshot().identity !== batch.identity ||
                    getChat()?.[batch.resultFloor] !== message ||
                    (message.swipe_id ?? 0) !== selected.index ||
                    getChat()?.[batch.promptFloor]?.mes !== batch.template
                )
                    throw new Error('预备期间聊天、提示词或备选页已变化，未开始重生成');
                return;
            }
            const current = selectedRole(batch, message);
            if (
                snapshot().identity !== batch.identity ||
                getChat()?.[batch.resultFloor] !== message ||
                current?.index !== selected.index ||
                current?.item.id !== selected.item.id ||
                getChat()?.[batch.promptFloor]?.mes !== batch.template
            )
                throw new Error('预备期间聊天、提示词或备选页已变化，未开始重生成');
        };
        // Seal unhashed pages now, otherwise prepare() in generateRoleReply mutates swipe_info after the baseline.
        await roleIsolation?.prepare();
        assertSelection();
        // A reverted overswipe can leave a stale pending swipe_info entry past the last swipe.
        if (Array.isArray(message.swipe_info) && message.swipe_info.length > message.swipes.length)
            message.swipe_info.length = message.swipes.length;
        const baseline = structuredClone(message);
        await getContext().saveChat();
        const saved = await readSavedChat(getContext());
        assertSelection();
        if (
            JSON.stringify(message.swipes) !== JSON.stringify(baseline.swipes) ||
            JSON.stringify(message.swipe_info) !== JSON.stringify(baseline.swipe_info)
        )
            throw new Error('预备期间备选回复已变化，未开始重生成');
        if (
            JSON.stringify(saved[batch.resultFloor]?.swipes) !== JSON.stringify(baseline.swipes) ||
            JSON.stringify(saved[batch.resultFloor]?.swipe_info) !== JSON.stringify(baseline.swipe_info)
        )
            throw new Error('原有备选回复未能确认保存，请检查酒馆保存状态后重试');
        return {
            identity: batch.identity,
            floor: batch.resultFloor,
            itemId: selected.item.id,
            name: selected.item.name,
            index: selected.index,
            baseline,
        };
    }

    async function commitRoleReroll(batch, captured, generatedIndex) {
        const context = getContext(),
            message = getChat()?.[captured.floor];
        const previous = captured.baseline,
            count = previous.swipes.length;
        const fail = (reason) => {
            throw Object.assign(new Error(`${reason}，已保留原结果`), {
                code: 'ROLE_REROLL_CONFLICT',
                uncertain: true,
            });
        };
        if (snapshot().identity !== captured.identity || !message || roleGeneration || snapshot().generating === true)
            fail('聊天或生成状态已变化');
        if (getChat()?.[batch.promptFloor]?.mes !== batch.template.replaceAll('[[角色名]]', () => captured.name))
            fail('原提示词在生成期间已变化');
        if (generatedIndex !== count || message.swipe_id !== count || message.swipes?.length !== count + 1)
            fail('新备选页的位置或当前页已变化');
        if (previous.swipes.some((text, index) => message.swipes[index] !== text)) fail('已有备选页的正文已变化');
        if (
            previous.swipes.some(
                (_, index) =>
                    index !== captured.index &&
                    JSON.stringify(previous.swipe_info?.[index]) !== JSON.stringify(message.swipe_info?.[index]),
            )
        )
            fail('其他备选页的附加信息已变化');
        const generatedInfo = message.swipe_info?.[count],
            receipt = getRoleReceipt(generatedInfo?.extra);
        if (
            receipt?.taskId !== batch.id ||
            receipt.itemId !== captured.itemId ||
            !batch.dispatch?.attemptId ||
            receipt.attemptId !== batch.dispatch.attemptId ||
            receipt.status !== 'complete' ||
            typeof message.swipes[count] !== 'string' ||
            !message.swipes[count].trim()
        )
            fail('新备选页缺少可核对的完成回执');
        const next = structuredClone(previous);
        next.swipes[captured.index] = message.swipes[count];
        next.swipe_info ??= [];
        const info = structuredClone(generatedInfo);
        next.swipe_info[captured.index] = info;
        selectPage(next, captured.index);
        return persistReplacement(context, captured.floor, captured.identity, message, next, captured.index);
    }

    // ST <= 1.16 ignores syncSwipeToMes' third argument and would rewrite the live message instead of `next`,
    // leaving next.mes/extra on the old text. Select the page on `next` directly (same fields as core).
    function selectPage(next, index) {
        const page = next.swipe_info?.[index];
        Object.assign(next, {
            swipe_id: index,
            mes: next.swipes[index],
            send_date: page?.send_date,
            gen_started: page?.gen_started,
            gen_finished: page?.gen_finished,
            extra: structuredClone(page?.extra ?? {}),
        });
    }

    /** Swap the floor to `next`, confirm it on disk (rolling back on failure), then re-render it. */
    async function persistReplacement(context, floor, identity, message, next, index) {
        const chat = getChat();
        if (snapshot().identity !== identity || !chat || chat[floor] !== message)
            throw Object.assign(new Error('聊天或回复已变化，未写入候选版本'), { uncertain: true });
        chat[floor] = next;
        try {
            // ST's saveChatConditional() silently skips the save when another save holds isChatSaving for >1s
            // (large chats, slow disks, extensions saving after MESSAGE_RECEIVED). Retry before declaring failure.
            for (let attempt = 1; ; attempt++) {
                if (snapshot().identity !== identity || chat !== getChat() || chat[floor] !== next)
                    throw Object.assign(new Error('保存期间聊天已切换，请回原聊天核对结果'), { uncertain: true });
                await context.saveChat();
                const saved = await readSavedChat(context);
                if (snapshot().identity !== identity || chat !== getChat() || chat[floor] !== next)
                    throw Object.assign(new Error('保存期间聊天已切换，请回原聊天核对结果'), { uncertain: true });
                if (
                    JSON.stringify(saved[floor]?.swipes) === JSON.stringify(next.swipes) &&
                    JSON.stringify(saved[floor]?.swipe_info) === JSON.stringify(next.swipe_info)
                )
                    break;
                if (attempt >= 4)
                    throw Object.assign(new Error('新回复的保存结果无法确认，请保留页面并检查酒馆聊天'), {
                        uncertain: true,
                    });
                await abortableDelay(500 * attempt);
            }
        } catch (error) {
            if (snapshot().identity === identity && chat === getChat() && chat[floor] === next) chat[floor] = message;
            if (error && typeof error === 'object') error.uncertain = true;
            throw error;
        }
        try {
            context.addOneMessage(next, { type: 'swipe', forceId: floor, scroll: false });
            if (context.eventTypes?.MESSAGE_SWIPED)
                await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, floor);
            return { index, refreshFailed: false };
        } catch {
            return { index, refreshFailed: true };
        }
    }

    // ---- Preview before replace: trial candidates live at the tail with a previewId receipt. ----
    function rolePreview(batch) {
        const preview = batch?.preview;
        const message = preview ? getChat()?.[preview.floor] : null;
        const candidates =
            preview && message && Array.isArray(message.swipes)
                ? message.swipes
                      .map((_, index) => index)
                      .filter((index) => {
                          const receipt = getRoleReceiptAt(message, index);
                          return (
                              index >= preview.count && receipt?.taskId === batch.id && receipt.previewId === preview.id
                          );
                      })
                : [];
        const displayed = message?.swipe_id ?? 0;
        return { preview, message, candidates, displayed, onCandidate: candidates.includes(displayed) };
    }

    const hashPages = (swipes) => hashRoleResult(JSON.stringify(swipes));

    async function beginRolePreview(batch, captured) {
        return {
            id: newIdentity('preview'),
            itemId: captured.itemId,
            name: captured.name,
            index: captured.index,
            floor: captured.floor,
            identity: captured.identity,
            count: captured.baseline.swipes.length,
            pagesHash: await hashPages(captured.baseline.swipes),
            createdAt: Date.now(),
        };
    }

    /** Keep a verifiable auto-reroll reply as a draft without rewriting any existing page. */
    async function keepRoleRerollCandidate(batch, captured, { swipe, text }) {
        const context = getContext();
        const chat = getChat();
        const message = chat?.[captured.floor];
        const { swipes, swipe_info } = captured.baseline;
        const receipt = getRoleReceiptAt(message, swipe);
        if (
            roleGeneration ||
            snapshot().generating === true ||
            snapshot().identity !== captured.identity ||
            chat?.length !== captured.floor + 1 ||
            !message ||
            message.is_user ||
            swipe !== swipes.length ||
            message.swipes?.length !== swipe + 1 ||
            !text?.trim() ||
            message.swipes[swipe] !== text ||
            swipes.some((body, index) => message.swipes[index] !== body) ||
            JSON.stringify(getRoleReceipt(swipe_info?.[captured.index]?.extra)) !==
                JSON.stringify(getRoleReceiptAt(message, captured.index)) ||
            !receipt ||
            receipt.previewId ||
            receipt.taskId !== batch.id ||
            receipt.itemId !== captured.itemId ||
            !batch.dispatch?.attemptId ||
            receipt.attemptId !== batch.dispatch.attemptId ||
            !['complete', 'invalid'].includes(receipt.status)
        )
            return null;

        const livePages = () => JSON.stringify([message.swipe_id, message.mes, message.swipes, message.swipe_info]);
        const baseline = livePages();
        const preview = await beginRolePreview(batch, captured);
        assertPreviewFloor(batch, preview, message);
        if (getChat()?.[captured.floor] !== message || livePages() !== baseline) return null;
        const next = structuredClone(message);
        const previewExtra = (next.swipe_info[swipe].extra ??= {});
        writeRoleReceipt(previewExtra, { ...(getRoleReceipt(previewExtra) || {}), previewId: preview.id });
        selectPage(next, swipe);
        await persistReplacement(context, captured.floor, captured.identity, message, next, swipe);
        return preview;
    }

    function assertPreviewFloor(batch, preview, message) {
        if (snapshot().identity !== batch.identity || snapshot().identity !== preview.identity)
            throw new Error('请回到原聊天后再处理待确认的候选版本');
        if (roleGeneration || snapshot().generating === true) throw new Error('请先等待当前生成结束');
        const chat = getChat();
        if (!message || message.is_user || chat?.length !== preview.floor + 1)
            throw new Error('回复楼层已经变化，无法安全处理候选版本，请核对聊天');
    }

    async function assertOriginalPages(preview, message) {
        const swipes = message.swipes.slice(0, preview.count);
        if (swipes.length !== preview.count || (await hashPages(swipes)) !== preview.pagesHash)
            throw Object.assign(new Error('原有备选回复已被修改或删除，为避免替换错页已停止；请核对后选择“放弃”'), {
                code: 'PREVIEW_BASE_CHANGED',
            });
    }

    async function getRoleComparison(batch) {
        const { preview, message, candidates, displayed, onCandidate } = rolePreview(batch);
        if (!preview) throw new Error('没有待确认的候选版本');
        assertPreviewFloor(batch, preview, message);
        if (!candidates.length) throw new Error('没有可比较的候选版本');
        const candidateIndex = onCandidate ? displayed : candidates.at(-1);
        const originalBefore = message.swipes[preview.index],
            candidateBefore = message.swipes[candidateIndex];
        const metadataBefore = JSON.stringify([
            message.swipe_info?.[preview.index],
            message.swipe_info?.[candidateIndex],
        ]);
        const displayedBefore = message.mes;
        await assertOriginalPages(preview, message);
        assertPreviewFloor(batch, preview, message);
        if (
            getChat()?.[preview.floor] !== message ||
            message.swipe_id !== displayed ||
            message.swipes[preview.index] !== originalBefore ||
            message.swipes[candidateIndex] !== candidateBefore ||
            message.mes !== displayedBefore ||
            JSON.stringify([message.swipe_info?.[preview.index], message.swipe_info?.[candidateIndex]]) !==
                metadataBefore
        )
            throw new Error('聊天或备选页已变化，请重新打开对比');
        const read = (index) => (index === displayed ? message.mes : message.swipes[index]);
        const original = read(preview.index),
            candidate = read(candidateIndex);
        if (typeof original !== 'string' || typeof candidate !== 'string') throw new Error('原版或候选内容不存在');
        return {
            name: preview.name,
            original,
            candidate,
            originalIndex: preview.index,
            candidateIndex,
            previewId: preview.id,
        };
    }

    /** Append a user-merged version as another candidate; the old pages remain untouched. */
    async function saveMergedRolePreview(batch, comparison, text, validationOptions = {}) {
        const context = getContext();
        const { preview, message, candidates } = rolePreview(batch);
        if (!preview || preview.id !== comparison?.previewId) throw new Error('待确认的角色已变化，请重新打开对比');
        assertPreviewFloor(batch, preview, message);
        if (!candidates.includes(comparison.candidateIndex) || preview.index !== comparison.originalIndex)
            throw new Error('原版或候选页已变化，请重新打开对比');
        if (
            message.swipes[preview.index] !== comparison.original ||
            message.swipes[comparison.candidateIndex] !== comparison.candidate
        )
            throw new Error('原版或候选内容已变化，请重新打开对比');
        if (message.swipe_id < message.swipes.length && message.mes !== message.swipes[message.swipe_id])
            throw new Error('当前页面有未同步的编辑，请先保存并重新打开对比');
        if (typeof text !== 'string' || !text.trim()) throw new Error('合并内容为空');
        const candidateInfo = message.swipe_info?.[comparison.candidateIndex];
        const receipt = getRoleReceipt(candidateInfo?.extra);
        if (!['complete', 'invalid'].includes(receipt?.status)) throw new Error('候选版本未正常结束，不能合并');
        const snapshotPages = JSON.stringify({
            swipes: message.swipes,
            swipe_info: message.swipe_info,
            selected: message.swipe_id,
            mes: message.mes,
        });
        const assertStable = () => {
            assertPreviewFloor(batch, preview, message);
            if (
                getChat()?.[preview.floor] !== message ||
                JSON.stringify({
                    swipes: message.swipes,
                    swipe_info: message.swipe_info,
                    selected: message.swipe_id,
                    mes: message.mes,
                }) !== snapshotPages
            )
                throw new Error('聊天或备选回复已变化，请重新打开对比');
        };
        await assertOriginalPages(preview, message);
        assertStable();
        const info = structuredClone(candidateInfo);
        info.extra ??= {};
        writeRoleReceipt(info.extra, {
            ...receipt,
            attemptId: newIdentity('merge'),
            status: isRoleCardTruncated(text, validationOptions) ? 'invalid' : 'complete',
        });
        info.extra[RESULT_HASH_KEY] = await hashRoleResult(text);
        assertStable();
        const next = structuredClone(message),
            index = next.swipes.length;
        next.swipe_info ??= [];
        next.swipes.push(text);
        next.swipe_info[index] = info;
        selectPage(next, index);
        return persistReplacement(context, preview.floor, preview.identity, message, next, index);
    }

    /** Checks before generating another candidate; returns the template the prompt must still hold. */
    async function prepareRolePreviewReroll(batch) {
        const { preview, message } = rolePreview(batch);
        if (!preview) throw new Error('没有待确认的候选版本');
        assertPreviewFloor(batch, preview, message);
        if (!getChat()[batch.promptFloor]?.is_user || getChat()[batch.promptFloor].mes !== batch.template)
            throw new Error('原始提示词已变化，请先核对聊天和批次模板');
        if (message.swipe_id < message.swipes.length) syncMesToSwipe(preview.floor);
        await assertOriginalPages(preview, message);
        assertPreviewFloor(batch, preview, message);
        if (getChat()?.[preview.floor] !== message) throw new Error('聊天或回复已变化，请重新确认');
        await roleIsolation?.prepare();
        assertPreviewFloor(batch, preview, message);
        if (getChat()?.[preview.floor] !== message) throw new Error('聊天或回复已变化，请重新确认');
        await getContext().saveChat();
        return preview;
    }

    async function acceptRolePreview(batch) {
        const context = getContext();
        const { preview, message, candidates, displayed, onCandidate } = rolePreview(batch);
        if (!preview) throw new Error('没有待确认的候选版本');
        assertPreviewFloor(batch, preview, message);
        if (!candidates.length) throw new Error('候选页已被删除，请选择“放弃”结束待确认状态');
        if (!onCandidate) throw new Error('请先切换到要采用的候选页，再点击“用这版替换”');
        if (message.swipe_id < message.swipes.length) syncMesToSwipe(preview.floor);
        const previousPages = JSON.stringify({ swipes: message.swipes, swipe_info: message.swipe_info });
        const assertUnchanged = () => {
            if (
                snapshot().identity !== preview.identity ||
                getChat()?.[preview.floor] !== message ||
                message.swipe_id !== displayed ||
                JSON.stringify({ swipes: message.swipes, swipe_info: message.swipe_info }) !== previousPages
            )
                throw new Error('聊天或备选回复已变化，请重新确认');
        };
        await assertOriginalPages(preview, message);
        assertPreviewFloor(batch, preview, message);
        assertUnchanged();
        const text = message.swipes[displayed];
        const generatedInfo = message.swipe_info[displayed];
        const status = getRoleReceipt(generatedInfo?.extra)?.status;
        if (typeof text !== 'string' || !text.trim() || text.trim() === '...')
            throw new Error('这一版没有正文，请换一版或再生成');
        if (!['complete', 'invalid'].includes(status))
            throw new Error('这一版生成未正常结束（已停止或中断），请换一版或再生成');
        const next = structuredClone(message);
        const info = structuredClone(generatedInfo);
        info.extra ??= {};
        const receipt = { ...getRoleReceipt(info.extra) };
        delete receipt.previewId;
        writeRoleReceipt(info.extra, receipt);
        // The candidate may have been edited by hand; keep the isolation checksum in step with the accepted text.
        if (info.extra[RESULT_HASH_KEY] || roleIsolation?.active())
            info.extra[RESULT_HASH_KEY] = await hashRoleResult(text);
        assertUnchanged();
        next.swipes[preview.index] = text;
        next.swipe_info[preview.index] = info;
        const drop = new Set(candidates);
        next.swipes = next.swipes.filter((_, index) => !drop.has(index));
        next.swipe_info = next.swipe_info.filter((_, index) => !drop.has(index));
        selectPage(next, preview.index);
        const result = await persistReplacement(context, preview.floor, preview.identity, message, next, preview.index);
        return { ...result, status, text };
    }

    async function discardRolePreview(batch) {
        const context = getContext();
        const { preview, message, candidates } = rolePreview(batch);
        if (!preview) return { index: null, refreshFailed: false };
        if (
            snapshot().identity === preview.identity &&
            !roleGeneration &&
            snapshot().generating !== true &&
            (!message || message.is_user || getChat()?.length !== preview.floor + 1)
        )
            return { index: null, refreshFailed: false, skipped: true };
        assertPreviewFloor(batch, preview, message);
        if (message.swipe_id < message.swipes.length) syncMesToSwipe(preview.floor);
        const drop = new Set(candidates);
        const next = structuredClone(message);
        next.swipes = next.swipes.filter((_, index) => !drop.has(index));
        next.swipe_info = (next.swipe_info || []).filter((_, index) => !drop.has(index));
        const keepView = drop.has(message.swipe_id) || message.swipe_id === preview.index;
        const index = Math.min(keepView ? preview.index : message.swipe_id, next.swipes.length - 1);
        if (!drop.size && message.swipe_id === index) return { index, refreshFailed: false };
        selectPage(next, Math.max(0, index));
        return persistReplacement(context, preview.floor, preview.identity, message, next, index);
    }

    /** Show one page of the result floor (used to land on the newest candidate after a trial generation). */
    async function showRolePage(floor, index, identity) {
        if (roleGeneration || snapshot().generating === true || snapshot().identity !== identity) return false;
        const context = getContext(),
            message = getChat()?.[floor];
        if (!message || !Array.isArray(message.swipes) || index < 0 || index >= message.swipes.length) return false;
        if (message.swipe_id === index) return true;
        if (message.swipe_id < message.swipes.length) syncMesToSwipe(floor);
        if (!syncSwipeToMes(floor, index, message)) return false;
        context.addOneMessage(message, { type: 'swipe', forceId: floor, scroll: false });
        if (context.eventTypes?.MESSAGE_SWIPED)
            await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, floor);
        await context.saveChat();
        return true;
    }

    async function restoreRoleRerollView(captured) {
        if (!captured || roleGeneration || snapshot().generating === true || snapshot().identity !== captured.identity)
            return false;
        const context = getContext(),
            message = getChat()?.[captured.floor];
        const previous = captured.baseline.swipes;
        if (
            !message ||
            !Array.isArray(message.swipes) ||
            message.swipes.length < previous.length ||
            previous.some((text, index) => message.swipes[index] !== text)
        )
            return false;
        if (message.swipe_id !== captured.index) {
            if (message.swipe_id < message.swipes.length) syncMesToSwipe(captured.floor);
            if (!syncSwipeToMes(captured.floor, captured.index, message)) return false;
            context.addOneMessage(message, { type: 'swipe', forceId: captured.floor, scroll: false });
            if (context.eventTypes?.MESSAGE_SWIPED)
                await context.eventSource.emit(context.eventTypes.MESSAGE_SWIPED, captured.floor);
            await context.saveChat();
        }
        return true;
    }

    async function generateRoleReply(
        batch,
        text,
        { signal, assertCurrent, timeoutMs = 600000, validationOptions = {}, expectedPrompt },
    ) {
        assertCurrent();
        await roleIsolation?.prepare();
        assertCurrent();
        const identity = snapshot().identity;
        const context = getContext(),
            messages = getChat();
        if (context?.onlineStatus === 'no_connection')
            throw Object.assign(new Error('酒馆 API 尚未连接，请连接后继续任务'), {
                code: 'NOT_CONNECTED',
                phase: 'dispatch',
            });
        const prompt = messages?.[batch.promptFloor];
        const expectedLength = batch.resultFloor == null ? batch.promptFloor + 1 : batch.resultFloor + 1;
        if (roleGeneration || !prompt?.is_user || messages.length !== expectedLength || snapshot().generating === true)
            throw Object.assign(new Error('聊天结构或生成状态已变化，批量任务已停止'), { uncertain: true });
        if (expectedPrompt !== undefined && prompt.mes !== expectedPrompt)
            throw Object.assign(new Error('原始提示词已变化，未发送重生成请求'), { uncertain: true });
        prompt.mes = text;
        if (Array.isArray(prompt.swipes)) prompt.swipes[prompt.swipe_id ?? 0] = text;
        delete prompt.extra?.display_text;
        context.updateMessageBlock(batch.promptFloor, prompt);
        await context.saveChat();
        assertCurrent();
        let reply = batch.resultFloor == null ? null : messages[batch.resultFloor];
        const previousReply = reply ? structuredClone(reply) : null;
        const expectedSwipe = reply ? Math.max(1, reply.swipes?.length || 0) : 0;
        const operation = batch.id && batch.dispatch ? { taskId: batch.id, ...batch.dispatch } : null;
        const existingErrorNotices = new Set(getDocument()?.querySelectorAll?.('#toast-container .toast-error') || []);
        function markReceipt(status, textHash) {
            if (!operation || snapshot().identity !== identity || signal?.aborted) return;
            const message = messages[batch.resultFloor ?? batch.promptFloor + 1];
            if (!message || message.is_user || (message.swipe_id ?? 0) !== expectedSwipe) return;
            const receipt = { ...operation, status };
            message.swipe_info ??= [];
            message.swipe_info[expectedSwipe] ??= {};
            writeRoleReceiptOn(message, receipt);
            writeRoleReceiptOn(message.swipe_info[expectedSwipe], receipt);
            if (textHash) {
                message.extra[RESULT_HASH_KEY] = textHash;
                message.swipe_info[expectedSwipe].extra[RESULT_HASH_KEY] = textHash;
            } else if (status === 'pending') {
                delete message.extra[RESULT_HASH_KEY];
                delete message.swipe_info[expectedSwipe].extra[RESULT_HASH_KEY];
            }
        }
        async function discardEmptyReply() {
            if (!previousReply) return;
            for (const key of Object.keys(reply)) delete reply[key];
            Object.assign(reply, previousReply);
            context.updateMessageBlock(batch.resultFloor, reply);
            await context.saveChat();
        }
        const controller = new AbortController();
        const abort = () => {
            controller.abort();
            if (snapshot().identity === identity) context.stopGeneration?.();
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        let timeout, watch;
        let failure;
        let rejectStopped;
        const onUserStop = () => {
            if (failure) return;
            failure = Object.assign(new Error('酒馆生成已手动停止，批量任务已结束；重置后可重新开始'), {
                uncertain: true,
                code: 'USER_STOPPED',
            });
            controller.abort();
            rejectStopped?.(failure);
        };
        const stopped = new Promise((_, reject) => {
            rejectStopped = reject;
            const fail = (error) => {
                failure = error;
                controller.abort();
                if (snapshot().identity === identity) context.stopGeneration?.();
                reject(error);
            };
            timeout = setTimeout(
                () =>
                    fail(
                        Object.assign(new Error('生成超时，请确认酒馆已停止后再处理'), {
                            uncertain: true,
                            code: 'GENERATION_TIMEOUT',
                        }),
                    ),
                timeoutMs,
            );
            watch = setInterval(() => {
                try {
                    assertCurrent();
                } catch (error) {
                    fail(error);
                }
            }, 100);
        });
        const stopEvent = context.eventTypes?.GENERATION_STOPPED;
        const startEvent = context.eventTypes?.GENERATION_STARTED;
        let started = !startEvent;
        const onStarted = (type) => {
            if (type === (reply ? 'swipe' : 'regenerate')) {
                started = true;
                markReceipt('pending');
            }
        };
        const receivedEvent = context.eventTypes?.MESSAGE_RECEIVED;
        const onReceived = async (floor) => {
            if (failure || floor !== (batch.resultFloor ?? batch.promptFloor + 1)) return;
            const processor = getContext()?.streamingProcessor;
            const text = String(messages[floor]?.mes || '');
            if (
                text.trim() &&
                text.trim() !== '...' &&
                (!processor || (processor.isFinished && !processor.isStopped))
            ) {
                const tokenCount = (validationOptions?.minTokens || 0) > 0 ? await countTokens(text) : null;
                const checkOptions = tokenCount != null ? { ...validationOptions, tokenCount } : validationOptions;
                markReceipt(
                    isRoleCardTruncated(text, checkOptions) ? 'invalid' : 'complete',
                    roleIsolation?.active() ? await hashRoleResult(text) : undefined,
                );
            }
        };
        if (stopEvent) context.eventSource?.on(stopEvent, onUserStop);
        if (startEvent) context.eventSource?.on(startEvent, onStarted);
        if (receivedEvent) context.eventSource?.on(receivedEvent, onReceived);
        const requestMarker = operation ? { ...operation } : null;
        const originalPromptExtra = prompt.extra;
        const createdPromptExtra = !originalPromptExtra || typeof originalPromptExtra !== 'object';
        if (requestMarker) {
            prompt.extra ??= {};
            prompt.extra[ROLE_BATCH_REQUEST] = requestMarker;
        }
        try {
            // regenerate on a user tail neither adds a user message nor consumes the input draft.
            // swipe excludes the result floor while retaining presets, card fields and worldbook rules.
            const generation = (async () => {
                assertCurrent();
                // Native swipe owns page selection, UI updates and MESSAGE_SWIPED notifications.
                // Do not pass our signal: core uses its presence to reuse an older abort controller.
                if (reply) await swipeReply(batch.resultFloor, expectedSwipe);
                else await context.generate('regenerate');
                // Some host integrations return before their streaming task has settled.
                while (snapshot().generating === true) {
                    assertCurrent();
                    await abortableDelay(100, controller.signal);
                }
            })();
            roleGeneration = generation;
            const release = () => {
                if (roleGeneration === generation) roleGeneration = null;
            };
            generation.then(release, release);
            await Promise.race([generation, stopped]);
            if (failure) throw failure;
            assertCurrent();
            if (!started)
                throw Object.assign(new Error('酒馆没有启动本轮生成，请下载错误日志'), {
                    code: 'NOT_STARTED',
                    phase: 'dispatch',
                    expectedSwipe,
                    actualSwipe: reply?.swipe_id,
                });
            if (batch.resultFloor == null && messages.length === batch.promptFloor + 2)
                batch.resultFloor = batch.promptFloor + 1;
            reply = messages[batch.resultFloor];
            if (!reply || reply.is_user) return { text: '', swipe: null, truncated: false };
            if (messages.length !== batch.resultFloor + 1 || reply.swipe_id !== expectedSwipe) {
                // The host reverted the overswipe: drop the pending receipt markReceipt() left past the last swipe.
                if (
                    Array.isArray(reply.swipe_info) &&
                    Array.isArray(reply.swipes) &&
                    reply.swipe_info.length > reply.swipes.length
                ) {
                    reply.swipe_info.length = reply.swipes.length;
                    await context.saveChat();
                }
                const notices = getDocument()?.querySelectorAll?.('#toast-container .toast-error') || [];
                const hostErrorNotice = [...notices].some((notice) => !existingErrorNotices.has(notice));
                throw Object.assign(
                    new Error(
                        hostErrorNotice
                            ? '酒馆生成后退回旧候选页，检测到酒馆错误提示；请查看酒馆的 API 错误信息，原结果已保留'
                            : '酒馆生成后退回旧候选页，原因尚未确认；请查看酒馆错误提示并保留原结果',
                    ),
                    {
                        uncertain: true,
                        phase: 'select-swipe',
                        hostErrorNotice,
                        expectedSwipe,
                        actualSwipe: reply.swipe_id,
                    },
                );
            }
            // Core streaming failures can resolve normally and leave the initial "..." in chat.
            await roleIsolation?.verify();
            const text = String(reply.mes || '');
            if (!text.trim() || text.trim() === '...') {
                const notice = getDocument().querySelector('#toast-container .toast-error .toast-message')?.textContent;
                const error = Object.assign(new Error(notice || '酒馆没有返回正文'), {
                    code: 'EMPTY_REPLY',
                    phase: 'read-reply',
                    expectedSwipe,
                    actualSwipe: reply.swipe_id,
                });
                await discardEmptyReply();
                return { text: '', swipe: null, truncated: false, error };
            }
            const processor = getContext()?.streamingProcessor;
            const isStreamInterrupted = Boolean(processor && (!processor.isFinished || processor.isStopped));
            const tokenCount = (validationOptions?.minTokens || 0) > 0 ? await countTokens(text) : null;
            const checkOptions = tokenCount != null ? { ...validationOptions, tokenCount } : validationOptions;
            markReceipt(
                isStreamInterrupted ? 'partial' : isRoleCardTruncated(text, checkOptions) ? 'invalid' : 'complete',
                roleIsolation?.active() ? await hashRoleResult(text) : undefined,
            );
            await context.saveChat();
            return { text, swipe: reply.swipe_id, truncated: isStreamInterrupted, tokenCount };
        } catch (error) {
            if (failure) throw failure;
            if (batch.resultFloor == null && messages.length === batch.promptFloor + 2 && !messages.at(-1)?.is_user)
                batch.resultFloor = batch.promptFloor + 1;
            reply = messages[batch.resultFloor];
            if (error.code === 'TOKEN_LIMIT') return { text: reply?.mes || '', swipe: expectedSwipe, truncated: true };
            if (
                !error.uncertain &&
                !signal?.aborted &&
                snapshot().identity === identity &&
                snapshot().generating !== true &&
                messages === getChat() &&
                reply?.swipe_id === expectedSwipe
            )
                await discardEmptyReply();
            throw error;
        } finally {
            clearTimeout(timeout);
            clearInterval(watch);
            signal?.removeEventListener('abort', abort);
            if (stopEvent) context.eventSource?.removeListener(stopEvent, onUserStop);
            if (startEvent) context.eventSource?.removeListener(startEvent, onStarted);
            if (receivedEvent) context.eventSource?.removeListener(receivedEvent, onReceived);
            // Let core finish its swipe cleanup before reset can dispatch another generation.
            if (roleGeneration) await Promise.race([roleGeneration.catch(() => {}), abortableDelay(1000)]);
            if (requestMarker && prompt.extra?.[ROLE_BATCH_REQUEST] === requestMarker) {
                delete prompt.extra[ROLE_BATCH_REQUEST];
                if (createdPromptExtra && Reflect.ownKeys(prompt.extra).length === 0) {
                    if (originalPromptExtra == null) delete prompt.extra;
                    else prompt.extra = originalPromptExtra;
                }
            }
        }
    }
    return {
        getContext,
        getChat,
        parseYaml,
        resolveCurrentRerollTarget,
        promptRoleName,
        captureRoleReroll,
        readRoleTemplate,
        restoreRoleTemplateIfEquals,
        commitRoleReroll,
        restoreRoleRerollView,
        rolePreview,
        getRoleComparison,
        saveMergedRolePreview,
        beginRolePreview,
        keepRoleRerollCandidate,
        prepareRolePreviewReroll,
        acceptRolePreview,
        discardRolePreview,
        showRolePage,
        async restoreLegacyVisibility() {
            let changed = false;
            for (const message of getChat() || []) {
                if (message?._nag_hidden) {
                    delete message.is_hidden;
                    delete message._nag_hidden;
                    changed = true;
                }
            }
            if (changed) await getContext().saveChat();
        },
        createRoleResultIsolation(options) {
            roleIsolation?.dispose();
            roleIsolation = createRoleResultIsolation({
                getContext,
                getChat,
                snapshot,
                getDocument,
                mediaApi,
                ...options,
            });
            return roleIsolation;
        },
        snapshot,
        send,
        prepareRoleBatch,
        async confirmUnidentifiedRolePages(batch) {
            if (snapshot().identity !== batch.identity) throw new Error('请返回原聊天后核对角色');
            const message = getChat()?.[batch.resultFloor];
            const count = countUnidentifiedRolePages(batch, message);
            if (!count) return true;
            const signature = unidentifiedRolePageSignature(batch, message);
            // The user already reviewed exactly these pages; do not gate every resume on them again.
            if (signature && batch.unidentifiedSignature === signature) return true;
            // “从头生成” was just confirmed and said existing pages are kept: do not ask a second time.
            if (batch.restartReviewed) {
                batch.unidentifiedSignature = signature;
                return true;
            }
            if (typeof getContext()?.Popup?.show?.confirm !== 'function')
                throw new Error(`有 ${count} 条备选回复无法识别角色名称，请先核对后再继续`);
            const confirmed = !!(await getContext().Popup.show.confirm(
                '存在无法识别的已有角色',
                `有 ${count} 条已有备选回复缺少当前批次的角色记录，无法判断是否与名单同名。请先核对；确认后本轮不再重复询问，仍要继续生成吗？`,
            ));
            if (confirmed) batch.unidentifiedSignature = signature;
            return confirmed;
        },
        generateRoleReply,
        uploadRoleImage,
        loadRoleImageZip,
        deleteRoleImage,
        migrateRoleImageLibrary,
        restoreRoleTemplate,
        reconcileRoleBatch,
        auditRoleBatch,
        scanUnboundRoleReplies,
        bindRoleReply,
        async confirmRoleRestart() {
            return !!(await getContext().Popup.show.confirm(
                '从头生成全部角色',
                '将清除完成进度并从名单第一项重新生成；已有候选回复仍然保留。名录中的名字仍会跳过，需要重新生成请先在“已完成角色名录”中删除。是否继续？',
            ));
        },
        readSettings(name) {
            return extensionSettings[name] || {};
        },
        writeSettings(name, value) {
            extensionSettings[name] ??= {};
            Object.assign(extensionSettings[name], value);
            saveSettings();
        },
        async writeSettingsVerified(name, value) {
            if (typeof saveAndReadSettings !== 'function') throw new Error('当前酒馆无法核对设置落盘');
            extensionSettings[name] ??= {};
            Object.assign(extensionSettings[name], value);
            const saved = await saveAndReadSettings(name);
            for (const key of Object.keys(value)) {
                if (JSON.stringify(saved?.[key]) !== JSON.stringify(value[key])) {
                    throw new Error('酒馆保存结果与更新数据不一致');
                }
            }
        },
    };
}

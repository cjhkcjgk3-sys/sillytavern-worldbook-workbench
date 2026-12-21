import { ROLE_BATCH_REQUEST, ROLE_RESULT_INTERCEPTOR, getRoleReceipt } from '../core/identity.js';
import { clearRoleResultHashes, verifyRoleResults } from './roleResultIntegrity.js';

export { ROLE_BATCH_REQUEST, ROLE_RESULT_INTERCEPTOR };

/** Keep native swipe rendering, add marked role images to request copies, and verify stored results. */
export function createRoleResultIsolation({
    getContext,
    getChat,
    snapshot,
    getDocument,
    getBatch,
    getRoleImage = () => null,
    mediaApi = null,
    onImageSkipped = () => {},
    onError = () => {},
    restoreLegacyVisibility = async () => {},
    registerInterceptor = null,
}) {
    let preparing = null;
    let disposed = false;
    const context = getContext();
    const source = context?.eventSource;
    const subscriptions = [];

    function target() {
        const batch = getBatch();
        if (!batch || snapshot().identity !== batch.identity) return null;
        const floor = batch.resultFloor ?? batch.promptFloor + 1;
        const message = getChat()?.[floor];
        if (!message || message.is_user || message.is_system) return null;
        return { batch, floor, message, identity: batch.identity };
    }

    function assertTarget(current) {
        if (disposed || target()?.message !== current.message || snapshot().identity !== current.identity)
            throw Object.assign(new Error('聊天或隔离目标已切换，已停止本次操作'), {
                code: 'ABORTED',
                uncertain: true,
            });
    }

    function previewWindow() {
        const current = target();
        if (!current) return [];
        const selected = current.message.swipe_id ?? 0;
        // Native overswipe selects the new page before its first token is stored.
        const last = Math.max(selected, (current.message.swipes?.length || 1) - 1);
        return [selected - 1, selected, selected + 1].filter((index) => index >= 0 && index <= last);
    }

    function refresh() {
        if (disposed) return;
        const hint = getDocument()?.querySelector('#rcb-result-preview-window');
        if (!hint) return;
        const pages = previewWindow();
        hint.hidden = !pages.length;
        hint.textContent = pages.length
            ? `正常预览：第 ${pages.map((index) => index + 1).join('、')} 页`
            : '当前页及前后各一页正常预览';
        // Core mounts only the selected swipe; inactive bodies remain native data.
        // Do not rewrite .mes_text, intercept innerHTML, or remount helper frontends.
    }

    async function prepare() {
        const current = target();
        if (!current) return;
        if (!preparing) {
            preparing = (async () => {
                if (
                    await verifyRoleResults(current.message, { seal: true, assertCurrent: () => assertTarget(current) })
                ) {
                    assertTarget(current);
                    await getContext().saveChat();
                }
            })().finally(() => {
                preparing = null;
            });
        }
        await preparing;
        assertTarget(current);
        refresh();
    }

    async function verify() {
        const current = target();
        if (current) await verifyRoleResults(current.message, { assertCurrent: () => assertTarget(current) });
    }

    /** Why the host would silently drop a matched image ('' when it will be sent). */
    async function imageSkipReason(image) {
        if (!mediaApi) return '当前酒馆版本没有发送图片的接口（需要 1.14 及以上）';
        if (mediaApi.canInlineImages?.() === false)
            return '酒馆不会为当前接口/模型发送图片：请确认使用 Chat Completion 接口、已打开「发送内嵌图片」，且酒馆把当前模型识别为支持识图（酒馆 1.19 的 Google AI Studio、Vertex AI 来源按型号名单判断，还不认识 gemini-4；兼容 OpenAI 的自定义来源会照常发图）';
        if (!image?.skipImageExists && mediaApi.imageExists && !(await mediaApi.imageExists(image.path).catch(() => true)))
            return '图片文件不存在，可能已被删除；请清空图片库后重新导入作品 ZIP';
        return '';
    }

    async function intercept(messages, _size, abort) {
        const request = messages.findLast((message) => message.is_user && message.extra?.[ROLE_BATCH_REQUEST]);
        if (request) {
            try {
                const marker = request.extra[ROLE_BATCH_REQUEST];
                const image = await getRoleImage(marker);
                const skipped = image?.path ? await imageSkipReason(image) : '';
                if (skipped) onImageSkipped({ ...marker, image, reason: skipped });
                else if (image?.path) {
                    if (!mediaApi) throw new Error('当前酒馆没有可用的媒体请求接口');
                    const originalExtra = request.extra || {};
                    const originalMedia = Array.isArray(originalExtra.media) ? originalExtra.media : [];
                    const displayMedia =
                        mediaApi.getMediaDisplay(request) === mediaApi.MEDIA_DISPLAY.GALLERY
                            ? [originalMedia[mediaApi.getMediaIndex(request)]].filter(Boolean)
                            : [...originalMedia];
                    const requestExtra = { ...originalExtra };
                    delete requestExtra[ROLE_BATCH_REQUEST];
                    request.extra = {
                        ...requestExtra,
                        media: [
                            ...displayMedia,
                            {
                                url: image.path,
                                type: mediaApi.MEDIA_TYPE.IMAGE,
                                title: image.fileName || image.name || '角色图片',
                                source: mediaApi.MEDIA_SOURCE.UPLOAD,
                            },
                        ],
                        media_display: mediaApi.MEDIA_DISPLAY.LIST,
                        media_index: displayMedia.length,
                    };
                }
            } catch (error) {
                // Image preparation is optional: keep the existing text-only generation path.
                console.warn('[NovelGen] Could not attach the matched role image; continuing without it.', error);
            }
        }

        const current = target();
        if (!current) return;
        try {
            // Native swipe replaces message.extra; bind the request copy before awaiting verification.
            const extra = current.message.extra;
            const receipt = getRoleReceipt(extra);
            await verify();
            for (let index = messages.length - 1; index >= 0; index--) {
                const message = messages[index];
                const other = getRoleReceipt(message.extra);
                if (
                    !message.is_user &&
                    ((extra && message.extra === extra) ||
                        (receipt?.attemptId &&
                            other?.taskId === receipt.taskId &&
                            other?.itemId === receipt.itemId &&
                            other?.attemptId === receipt.attemptId))
                )
                    messages.splice(index, 1);
            }
        } catch (error) {
            abort(true);
            onError(error, { phase: 'result-integrity' });
        }
    }

    const events = new Set([
        ...['MESSAGE_SWIPED', 'MESSAGE_RECEIVED', 'CHAT_CHANGED', 'MESSAGE_DELETED']
            .map((key) => context?.eventTypes?.[key])
            .filter(Boolean),
        'chatLoaded',
    ]);
    const reload = () => {
        void restoreLegacyVisibility().catch((error) => onError(error, { phase: 'restore-legacy-visibility' }));
        refresh();
    };
    for (const event of events) {
        if (typeof source?.on === 'function') {
            const listener = event === 'chatLoaded' || event === context.eventTypes?.CHAT_CHANGED ? reload : refresh;
            source.on(event, listener);
            subscriptions.push([event, listener]);
        }
    }
    if (typeof registerInterceptor === 'function') {
        registerInterceptor(intercept);
    } else {
        globalThis[ROLE_RESULT_INTERCEPTOR] = intercept;
    }
    return {
        refresh,
        previewWindow,
        prepare,
        verify,
        active: () => !!target(),
        async resetProtection() {
            const current = target();
            if (current) {
                clearRoleResultHashes(current.message);
                await getContext().saveChat();
            }
        },
        dispose() {
            disposed = true;
            for (const [event, listener] of subscriptions) source.removeListener(event, listener);
            if (!registerInterceptor && globalThis[ROLE_RESULT_INTERCEPTOR] === intercept) delete globalThis[ROLE_RESULT_INTERCEPTOR];
            const hint = getDocument()?.querySelector('#rcb-result-preview-window');
            if (hint) {
                hint.hidden = true;
                hint.textContent = '';
            }
        },
    };
}

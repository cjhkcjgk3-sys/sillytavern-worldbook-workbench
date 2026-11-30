export function createTemporaryMessages(chat, anchor, input, prompt = '') {
    const index = chat.indexOf(anchor);
    if (index < 0) throw new Error('原楼层已移除，请重新选择楼层。');

    const messages = chat.slice(0, index + 1)
        .filter(message => !message.is_system && typeof message.mes === 'string' && message.mes.trim())
        .map(message => ({
            role: message.is_user ? 'user' : 'assistant',
            content: message.mes,
        }));
    if (prompt.trim()) messages.unshift({ role: 'system', content: prompt });
    messages.push({ role: 'user', content: input });
    return messages;
}

// Some chat extensions wrap fetch and inject material from the full chat. This
// request uses the same Tavern endpoint without passing through those wrappers.
function postTemporaryRequest(url, { method, headers, body, signal }) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        const abort = () => request.abort();
        request.open(method, url);
        for (const [key, value] of Object.entries(headers)) request.setRequestHeader(key, value);
        request.addEventListener('load', () => resolve({
            ok: request.status >= 200 && request.status < 300,
            status: request.status,
            json: async () => JSON.parse(request.responseText),
        }));
        request.addEventListener('error', () => reject(new Error('连接模型接口失败。')));
        request.addEventListener('abort', () => reject(signal.reason ?? new DOMException('Request aborted', 'AbortError')));
        request.addEventListener('loadend', () => signal.removeEventListener('abort', abort));
        signal.addEventListener('abort', abort, { once: true });
        try {
            request.send(body);
        } catch (error) {
            signal.removeEventListener('abort', abort);
            reject(error);
        }
    });
}

export async function requestTemporaryReply(apis, context, messages, signal) {
    signal.throwIfAborted();
    const settings = apis.getOpenAIApi();
    if (context.mainApi !== 'openai' || !apis.isChatCompletionSourceSupported(settings.chat_completion_source)) {
        throw new Error('请切换到酒馆的 OpenAI 或自定义（OpenAI 兼容）聊天补全连接。');
    }
    const powerUser = context.powerUserSettings;
    if (powerUser?.custom_stopping_strings_macro && powerUser.custom_stopping_strings) {
        let stops;
        try {
            stops = JSON.parse(powerUser.custom_stopping_strings);
        } catch {
            stops = null; // Tavern ignores invalid stopping-string JSON.
        }
        if (Array.isArray(stops) && stops.some(stop => typeof stop === 'string' && stop.includes('{{'))) {
            throw new Error('临时发送会避开主聊天里的宏。请关闭酒馆停止字符串的宏替换后再发送。');
        }
    }
    // Custom YAML can replace messages, and stopping strings can expand macros
    // against the full chat. Keep these settings out of the temporary request.
    settings.function_calling = false;
    settings.custom_include_body = '';
    settings.custom_exclude_body = '';
    settings.custom_include_headers = '';
    const model = apis.getChatCompletionModel(settings);
    const { generate_data } = await apis.createGenerationParameters(settings, model, 'normal', messages);
    delete generate_data.stop;
    signal.throwIfAborted();

    const reply = await apis.fetchChatCompletions(generate_data, signal, postTemporaryRequest);
    if (typeof reply.content !== 'string' || !reply.content.trim()) {
        throw new Error('模型没有返回文字回复。');
    }
    return reply.content;
}

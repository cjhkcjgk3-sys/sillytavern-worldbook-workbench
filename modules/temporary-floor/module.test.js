import assert from 'node:assert/strict';
import test from 'node:test';
import { createTemporaryMessages, requestTemporaryReply } from './request.js';

test('临时请求只包含目标及其上方的可用文字，保留原聊天内容和编号', () => {
    const anchor = { mes: '选中的回答', swipes: ['其他版本', '选中的回答'], extra: { summary: '摘要' } };
    const chat = [
        { mes: '开头', is_user: true },
        { mes: '排除的楼层', is_system: true },
        { mes: ' ', extra: { media: [{ url: '附件' }] } },
        anchor,
        { mes: '下方正文', is_user: true },
    ];
    const original = structuredClone(chat);
    assert.deepEqual(createTemporaryMessages(chat, anchor, '临时输入'), [
        { role: 'user', content: '开头' },
        { role: 'assistant', content: '选中的回答' },
        { role: 'user', content: '临时输入' },
    ]);
    assert.deepEqual(chat, original);
    assert.throws(() => createTemporaryMessages(chat, structuredClone(anchor), '临时输入'), /原楼层已移除/);
});

test('用当前编辑的提示词作为系统消息，保留原文并跳过空白提示词', () => {
    const anchor = { mes: '锚点' };
    const chat = [anchor, { mes: '下方正文', extra: { memory: '下方摘要' } }];
    const prompt = '  保留缩进\n{{lastMessage}}';
    assert.deepEqual(createTemporaryMessages(chat, anchor, '临时输入', prompt), [
        { role: 'system', content: prompt },
        { role: 'assistant', content: '锚点' },
        { role: 'user', content: '临时输入' },
    ]);
    assert.equal(createTemporaryMessages(chat, anchor, '临时输入', ' \n ').length, 2);
});

const context = { mainApi: 'openai' };

test('沿用模型连接，隔离可覆盖请求的配置和工具', async () => {
    const original = {
        chat_completion_source: 'custom',
        custom_url: 'https://example.test/v1',
        custom_include_body: 'messages: [...]',
        custom_exclude_body: 'messages',
        custom_include_headers: 'test: "{{lastMessage}}"',
        function_calling: true,
    };
    const signal = new AbortController().signal;
    const messages = [{ role: 'user', content: '临时输入' }];
    const api = {
        getOpenAIApi: () => ({ ...original }),
        isChatCompletionSourceSupported: source => source === 'custom',
        getChatCompletionModel: () => 'mock-model',
        createGenerationParameters: (settings, model, type, input) => {
            assert.equal(settings.custom_url, original.custom_url);
            assert.equal(settings.custom_include_body, '');
            assert.equal(settings.custom_exclude_body, '');
            assert.equal(settings.custom_include_headers, '');
            assert.equal(settings.function_calling, false);
            assert.equal(type, 'normal');
            return { generate_data: { model, messages: input, stop: ['停止词'] } };
        },
        fetchChatCompletions: (data, actualSignal, transport) => {
            assert.deepEqual(data, { model: 'mock-model', messages });
            assert.equal(actualSignal, signal);
            assert.equal(typeof transport, 'function');
            return { content: '临时回复' };
        },
    };
    assert.equal(await requestTemporaryReply(api, context, messages, signal), '临时回复');
    assert.equal(original.function_calling, true);
    assert.equal(original.custom_include_body, 'messages: [...]');
});

test('准备请求时关闭楼层会取消发送', async () => {
    const controller = new AbortController();
    const api = {
        getOpenAIApi: () => ({ chat_completion_source: 'openai' }),
        isChatCompletionSourceSupported: () => true,
        getChatCompletionModel: () => 'mock-model',
        createGenerationParameters: async () => {
            controller.abort();
            return { generate_data: {} };
        },
        fetchChatCompletions: () => assert.fail('请求已取消'),
    };
    await assert.rejects(requestTemporaryReply(api, context, [], controller.signal), { name: 'AbortError' });
});

test('不运行可能改写主聊天的停止词宏', async () => {
    const api = {
        getOpenAIApi: () => ({ chat_completion_source: 'openai' }),
        isChatCompletionSourceSupported: () => true,
        getChatCompletionModel: () => assert.fail('不应继续构建请求'),
    };
    const powerUserSettings = {
        custom_stopping_strings_macro: true,
        custom_stopping_strings: JSON.stringify(['{{setvar::test::value}}']),
    };
    await assert.rejects(
        requestTemporaryReply(api, { ...context, powerUserSettings }, [], new AbortController().signal),
        /停止字符串的宏替换/,
    );
});

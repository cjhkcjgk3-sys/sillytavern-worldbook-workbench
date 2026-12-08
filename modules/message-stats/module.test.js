import test from 'node:test';
import assert from 'node:assert/strict';
import { readTexts, sameSnapshot, formatCount, tokenizerIdentity, countText } from './index.js';

test('saved content, draft, clear and cancel are distinct', () => {
    const m = { mes: '正文', extra: { reasoning: '思考' } };
    assert.deepEqual(readTexts(m), { body: '正文', reason: '思考' });
    assert.deepEqual(readTexts(m, '', ''), { body: '', reason: '' });
    assert.deepEqual(readTexts(m, '改写'), { body: '改写', reason: '思考' });
    assert.deepEqual(readTexts(m), { body: '正文', reason: '思考' });
    assert.deepEqual(readTexts({ mes: '用户' }), { body: '用户', reason: '' });
});
test('four modes, empty body and missing reasoning', () => {
    assert.equal(formatCount('body', 8000, 4000, true), '8000t');
    assert.equal(formatCount('total', 8000, 4000, true), '12000t');
    assert.equal(formatCount('split', 8000, 4000, true), '正 8000t\n思 4000t');
    assert.equal(formatCount('all', 0, 4000, true), '正 0t\n思 4000t\n总 4000t');
    assert.equal(formatCount('all', 0, 0, false), '0t');
    assert.equal(formatCount('total', 1, null, true), '…');
    assert.equal(formatCount('body', 12, 0, false, true), '≈12t');
});
test('stale result identity includes chat, swipe, tokenizer, edit and content', () => {
    const s = { scope: 'a', id: 1, message: {}, swipe: 0, tokenizer: 'gemini', body: 'a', reason: 'b', draft: false };
    assert.equal(sameSnapshot(s, { ...s }), true);
    for (const change of [{scope:'b'}, {id:2}, {message:{}}, {swipe:1}, {tokenizer:'gpt'}, {body:''}, {reason:''}, {draft:true}]) {
        assert.equal(sameSnapshot(s, { ...s, ...change }), false);
    }
});
test('empty text never calls tokenizer; no padding; invalid result rejects', async () => {
    const calls = [];
    const count = async (text, pad) => { calls.push([text, pad]); return 5; };
    assert.equal(await countText('', count), 0);
    assert.equal(await countText('abc', count), 5);
    assert.deepEqual(calls, [['abc', 0]]);
    await assert.rejects(countText('abc', async () => NaN));
    await assert.rejects(countText('abc', async () => -1));
});
test('tokenizer selection changes invalidate cached counts', () => {
    const c = { mainApi: 'openai', powerUserSettings: {tokenizer: 1}, getTokenizerModel: () => 'gemini', chatCompletionSettings: {chat_completion_source:'custom'} };
    const a = tokenizerIdentity(c);
    assert.notEqual(a, tokenizerIdentity({...c, getTokenizerModel: () => 'gpt'}));
    assert.notEqual(a, tokenizerIdentity({...c, powerUserSettings: {tokenizer: 2}}));
});

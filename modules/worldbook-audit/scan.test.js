import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from './scan.js';

test('counts eligible entries and emits groups in kind/first-seen order', () => {
    const entries = {
        a: { uid: 0, comment: ' Alpha ', key: [' X ', 'x', 7], content: 'secret', disable: false },
        skip: null,
        arr: [],
        b: { uid: null, comment: 'alpha', key: ['y', 'X'], content: 'ok', disable: false },
        c: { comment: ' Beta ', key: ['Y'], content: ' ', disable: true },
        d: { comment: 'beta', key: [], content: '', disable: false },
        e: { comment: 3, key: 'x', disable: false },
    };
    assert.deepEqual(scan(entries), {
        count: 4,
        issues: [
            {
                kind: 'title',
                value: 'Alpha',
                items: [
                    { uid: '0', title: 'Alpha' },
                    { uid: 'b', title: 'alpha' },
                ],
            },
            {
                kind: 'key',
                value: 'X',
                items: [
                    { uid: '0', title: 'Alpha' },
                    { uid: 'b', title: 'alpha' },
                ],
            },
            { kind: 'empty', value: '', items: [{ uid: 'd', title: 'beta' }] },
        ],
    });
    assert.deepEqual(
        scan(entries, true).issues.map((x) => [x.kind, x.value]),
        [
            ['title', 'Alpha'],
            ['title', 'Beta'],
            ['key', 'X'],
            ['key', 'y'],
            ['empty', ''],
            ['empty', ''],
        ],
    );
    assert.equal(scan(entries, true).count, 5);
});

test('identity, not uid, defines membership; keys deduplicate per entry', () => {
    const entries = {
        a: { uid: 'same', comment: ' ', key: ['k', 'K', ' k '], content: null },
        b: { uid: 'same', comment: '', key: ['K'], content: 0 },
        c: { uid: 'other', comment: '', key: ['z'], content: '\n' },
    };
    const out = scan(entries);
    assert.equal(out.count, 3);
    assert.deepEqual(out.issues, [
        {
            kind: 'key',
            value: 'k',
            items: [
                { uid: 'same', title: '' },
                { uid: 'same', title: '' },
            ],
        },
        { kind: 'empty', value: '', items: [{ uid: 'other', title: '' }] },
    ]);
});

test('disabled filtering and malformed fields', () => {
    const entries = {
        a: { comment: ' A ', key: ['q'], content: '', disable: true },
        b: { comment: 'a', key: ['Q'], content: 'x', disable: false },
        c: { comment: ' ', key: [null, 2], content: 'x' },
        d: { comment: '', key: [], disable: false },
    };
    assert.deepEqual(scan(entries), { count: 3, issues: [] });
    assert.deepEqual(scan(entries, true).issues, [
        {
            kind: 'title',
            value: 'A',
            items: [
                { uid: 'a', title: 'A' },
                { uid: 'b', title: 'a' },
            ],
        },
        {
            kind: 'key',
            value: 'q',
            items: [
                { uid: 'a', title: 'A' },
                { uid: 'b', title: 'a' },
            ],
        },
        { kind: 'empty', value: '', items: [{ uid: 'a', title: 'A' }] },
    ]);
});

test('does not mutate inputs or expose content', () => {
    const entry = { uid: 1, comment: ' C ', key: ['m', 'M'], content: 'TOP SECRET', disable: false };
    const entries = { one: entry, two: { uid: 2, comment: 'c', key: ['M'], content: 'ok' } };
    const before = structuredClone(entries);
    const result = scan(entries);
    assert.deepEqual(entries, before);
    assert.equal(JSON.stringify(result).includes('TOP SECRET'), false);
    assert.deepEqual(result.issues[0].items, [
        { uid: '1', title: 'C' },
        { uid: '2', title: 'c' },
    ]);
});

test('分片空占位只检查标题和主关键词，禁用分片不计入跳过数', () => {
    let skipped = 0;
    const shard = { comment: '同名', key: ['港口'], content: '', extensions: { wbwShard: { bookId: 'a' } } };
    const result = scan(
        [shard, { ...shard, disable: true }, { comment: '同名', key: ['港口'], content: '' }],
        false,
        () => skipped++,
    );
    assert.equal(skipped, 1);
    assert.deepEqual(
        result.issues.map((i) => i.kind),
        ['title', 'key', 'empty'],
    );
    assert.equal(result.issues[2].items[0].uid, '2');
});

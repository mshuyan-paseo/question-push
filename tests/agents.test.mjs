import assert from 'node:assert/strict';
import test from 'node:test';

import { collectAllAgentPages } from '../server/agents.ts';

const page = (entries, hasMore, nextCursor) => ({ entries, pageInfo: { hasMore, nextCursor } });

test('collects every page and passes the cursor back to the list call', async () => {
  const calls = [];
  const list = async (options) => {
    calls.push(options);
    if (!options?.page?.cursor) return page([{ id: 'a' }, { id: 'b' }], true, 'cursor-2');
    if (options.page.cursor === 'cursor-2') return page([{ id: 'c' }], true, 'cursor-3');
    return page([{ id: 'd' }], false, null);
  };
  const all = await collectAllAgentPages(list);
  assert.deepEqual(all.map((entry) => entry.id), ['a', 'b', 'c', 'd']);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].page.limit, 200);
  assert.equal(calls[0].page.cursor, undefined);
  assert.equal(calls[1].page.cursor, 'cursor-2');
  assert.equal(calls[2].page.cursor, 'cursor-3');
});

test('stops when hasMore is false even if a cursor is present', async () => {
  let calls = 0;
  const list = async () => { calls += 1; return page([{ id: 'a' }], false, 'leftover'); };
  const all = await collectAllAgentPages(list);
  assert.equal(all.length, 1);
  assert.equal(calls, 1);
});

test('stops when hasMore is true but the cursor is missing', async () => {
  let calls = 0;
  const list = async () => { calls += 1; return page([{ id: 'a' }], true, null); };
  const all = await collectAllAgentPages(list);
  assert.equal(all.length, 1);
  assert.equal(calls, 1);
});

test('a repeated cursor stops the walk at the first repeat instead of looping', async () => {
  let calls = 0;
  const cursors = [];
  const list = async (options) => {
    calls += 1;
    cursors.push(options?.page?.cursor);
    return page([{ id: `a${calls}` }], true, 'same-cursor');
  };
  const all = await collectAllAgentPages(list, 50);
  assert.equal(calls, 2);
  assert.deepEqual(cursors, [undefined, 'same-cursor']);
  assert.deepEqual(all.map((entry) => entry.id), ['a1', 'a2']);
});

test('a two-cursor cycle stops at the first already-requested cursor', async () => {
  let calls = 0;
  const list = async (options) => {
    calls += 1;
    const cursor = options?.page?.cursor;
    if (!cursor) return page([{ id: 'a' }], true, 'cursor-x');
    if (cursor === 'cursor-x') return page([{ id: 'b' }], true, 'cursor-y');
    return page([{ id: 'c' }], true, 'cursor-x');
  };
  const all = await collectAllAgentPages(list, 50);
  assert.equal(calls, 3);
  assert.deepEqual(all.map((entry) => entry.id), ['a', 'b', 'c']);
});

test('the page cap still bounds a walk with ever-new cursors', async () => {
  let calls = 0;
  const list = async () => { calls += 1; return page([{ id: `p${calls}` }], true, `cursor-${calls}`); };
  const all = await collectAllAgentPages(list, 3);
  assert.equal(calls, 3);
  assert.equal(all.length, 3);
});

test('an empty first page returns no entries', async () => {
  const all = await collectAllAgentPages(async () => page([], false, null));
  assert.deepEqual(all, []);
});

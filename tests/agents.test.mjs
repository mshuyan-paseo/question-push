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

test('a broken cursor cannot loop forever', async () => {
  let calls = 0;
  const list = async () => { calls += 1; return page([{ id: 'a' }], true, 'same-cursor'); };
  const all = await collectAllAgentPages(list, 3);
  assert.equal(calls, 3);
  assert.equal(all.length, 3);
});

test('an empty first page returns no entries', async () => {
  const all = await collectAllAgentPages(async () => page([], false, null));
  assert.deepEqual(all, []);
});

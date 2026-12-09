import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import contribute from '../index.server.ts';
import { DEFAULT_PREFERENCES } from '../shared/preferences.ts';
import { hasActiveLocalChildAgent, hasPendingDelegations, readPendingDelegationIds } from '../server/delegations.ts';

const HOOKS = [
  'agent.turn.before',
  'agent.permission.before',
  'agent.permission.after',
  'agent.close.after',
  'agent.turn.after',
];

const readySettings = () => ({ status: 'ready', values: { ...DEFAULT_PREFERENCES } });

function harness(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'question-push-hooks-'));
  // Without options.tokens there is no push-tokens.json and notifications stay disabled: nothing can reach Expo.
  writeFileSync(join(home, 'server-id'), 'test-server\n');
  if (options.tokens) {
    writeFileSync(join(home, 'push-tokens.json'), JSON.stringify({
      subscriptions: [{ token: 'ExponentPushToken[test]', expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    }));
  }
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;

  const hooks = new Map();
  const subscriptions = [];
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  const fetchCalls = [];
  const originalFetch = globalThis.fetch;
  if (options.tokens) {
    // Stub Expo so delivery tests never touch the network; record every batch instead.
    globalThis.fetch = async (url, init) => {
      const batch = JSON.parse(init.body);
      fetchCalls.push({ url: String(url), batch });
      return { ok: true, status: 200, json: async () => ({ data: batch.map(() => ({ status: 'ok' })) }) };
    };
  }
  const settingsState = options.settings ?? { status: 'unavailable' };
  const server = {
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: () => () => {},
    }),
    addHook(name, handler) {
      assert.ok(!hooks.has(name), `hook ${name} registered twice`);
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    on(name) {
      throw new Error(`deprecated server.on(${name}) must not be used`);
    },
  };
  const refs = options.refs ?? {};
  const context = {
    paseo: {
      agents: {
        list: options.listAgents ?? (async () => ({ entries: [] })),
        ref: (id) => {
          const behavior = refs[id] ?? {};
          const handle = {
            current: behavior.current ?? (() => ({ labels: {}, pendingPermissions: [] })),
            timeline: {
              subscribe() {
                const record = { id, active: true };
                subscriptions.push(record);
                const unsubscribe = () => { record.active = false; };
                unsubscribe.ready = Promise.resolve();
                return unsubscribe;
              },
              refetch: async () => ({ entries: [] }),
            },
          };
          // Some hosts/tests provide refresh(), others do not; both paths must work.
          if (behavior.refresh) handle.refresh = behavior.refresh;
          return handle;
        },
      },
    },
  };
  const dispose = contribute(server);
  return {
    hooks,
    subscriptions,
    context,
    home,
    logs,
    fetchCalls,
    async fire(name, payload) {
      const result = hooks.get(name)(payload, context);
      assert.ok(result instanceof Promise, `${name} handler must return a Promise`);
      await result;
    },
    cleanup() {
      dispose();
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const agent = (id, parentAgentId = null) => ({
  id,
  workspaceId: 'workspace-1',
  parentAgentId,
  provider: 'claude',
  cwd: '/tmp/project',
  title: 'Task',
  background: false,
  metadata: {},
});

test('registers every lifecycle listener through addHook only', () => {
  const h = harness();
  try {
    assert.deepEqual([...h.hooks.keys()].sort(), [...HOOKS].sort());
  } finally {
    h.cleanup();
  }
});

test('watches a main agent for the turn and stops when the turn ends', async () => {
  const h = harness();
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 'turn-1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);

    await h.fire('agent.turn.after', {
      agent: agent('main-1'),
      turnId: 'turn-1',
      outcome: { kind: 'canceled', reason: 'user' },
    });
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

test('ignores child agents and stops watching closed agents', async () => {
  const h = harness();
  try {
    await h.fire('agent.turn.before', { agent: agent('child-1', 'main-1'), turnId: 't' });
    assert.equal(h.subscriptions.length, 0);

    await h.fire('agent.permission.before', {
      agent: agent('main-2'),
      request: { id: 'perm-1', kind: 'tool', name: 'Bash' },
    });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-2' && s.active).length, 1);

    await h.fire('agent.permission.after', {
      agent: agent('main-2'),
      requestId: 'perm-1',
      resolution: { behavior: 'allow' },
    });
    await h.fire('agent.close.after', { agent: agent('main-2') });
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

test('completed turn is suppressed while a finish-subscription delegation is pending, then delivers once removed', async () => {
  const h = harness({ tokens: true, settings: readySettings() });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote' },
      { callerAgentId: 'other-main', childAgentId: 'child-x' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=finish-subscription; agent=main-1; request=turn:')));

    rmSync(join(h.home, 'finish-subscriptions.json'));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.fetchCalls[0].batch[0].data.reason, 'finished');
    assert.ok(h.logs.some((l) => l.includes('Delivered finished notification; agent=main-1')));
  } finally {
    h.cleanup();
  }
});

test('failed turn still delivers while finish-subscription delegations are pending', async () => {
  const h = harness({ tokens: true, settings: readySettings() });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', {
      agent: agent('main-1'),
      turnId: 't1',
      outcome: { kind: 'failed', error: { message: 'provider crashed' } },
    });
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.fetchCalls[0].batch[0].data.reason, 'error');
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification')));
  } finally {
    h.cleanup();
  }
});

test('completed turn is suppressed while a local child agent is running, but not when it is archived or idle', async () => {
  let entries = [
    { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const h = harness({ tokens: true, settings: readySettings(), listAgents: async () => ({ entries }) });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=local-child; agent=main-1')));

    entries = [
      { agent: { id: 'child-local', archivedAt: '2026-12-09T00:00:00.000Z', status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
      { agent: { id: 'child-idle', archivedAt: null, status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ];
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('missing or corrupt finish-subscriptions.json fails open and still delivers', async () => {
  const h = harness({ tokens: true, settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 1);

    writeFileSync(join(h.home, 'finish-subscriptions.json'), '{ this is not valid JSON');
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 2);
    assert.ok(h.logs.some((l) => l.includes('finish-subscriptions parse failed')));
  } finally {
    h.cleanup();
  }
});

test('cache-miss child agent is identified through refresh() and never watched or notified', async () => {
  const h = harness({
    tokens: true,
    settings: readySettings(),
    refs: {
      'child-1': {
        current: () => null,
        refresh: async () => ({ agent: { labels: { 'paseo.parent-agent-id': 'main-1' }, background: false, pendingPermissions: [] } }),
      },
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('child-1'), turnId: 't1' });
    assert.equal(h.subscriptions.length, 0);
    await h.fire('agent.turn.after', { agent: agent('child-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 0);
    assert.ok(!h.logs.some((l) => l.includes('Delivered')));
  } finally {
    h.cleanup();
  }
});

test('cache-miss main agent without refresh() support stays observable and delivers', async () => {
  const h = harness({ tokens: true, settings: readySettings(), refs: { 'main-1': { current: () => null } } });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('cache-miss main agent whose refresh() rejects fails open and delivers', async () => {
  const h = harness({
    tokens: true,
    settings: readySettings(),
    refs: { 'main-1': { current: () => null, refresh: async () => { throw new Error('daemon offline'); } } },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.fetchCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('permission requests still deliver while delegations are pending', async () => {
  const h = harness({ tokens: true, settings: readySettings() });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote' },
    ]));
    await h.fire('agent.permission.before', {
      agent: agent('main-1'),
      request: { id: 'perm-1', kind: 'tool', name: 'Bash' },
    });
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.fetchCalls[0].batch[0].data.reason, 'permission');
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification')));
  } finally {
    h.cleanup();
  }
});

test('readPendingDelegationIds filters by caller, deduplicates, and skips invalid records', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  try {
    assert.deepEqual(await readPendingDelegationIds(home, 'main-1'), []);
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'c1' },
      { callerAgentId: 'main-1', childAgentId: 'c1' },
      { callerAgentId: 'main-1', childAgentId: 'c2' },
      { callerAgentId: 'main-2', childAgentId: 'c3' },
      { callerAgentId: 'main-1', childAgentId: '   ' },
      { callerAgentId: '   ', childAgentId: 'c4' },
      { callerAgentId: 'main-1' },
      { childAgentId: 'c5' },
      null,
      'not-an-object',
    ]));
    assert.deepEqual(await readPendingDelegationIds(home, 'main-1'), ['c1', 'c2']);
    assert.deepEqual(await readPendingDelegationIds(home, 'main-2'), ['c3']);
    assert.deepEqual(await readPendingDelegationIds(home, 'main-3'), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('readPendingDelegationIds fails open on corrupt or non-array files and logs without content', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), '{ corrupt');
    assert.deepEqual(await readPendingDelegationIds(home, 'main-1', (m) => messages.push(m)), []);
    assert.equal(messages.length, 1);
    assert.ok(!messages[0].includes('corrupt'));
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify({ callerAgentId: 'main-1' }));
    assert.deepEqual(await readPendingDelegationIds(home, 'main-1', (m) => messages.push(m)), []);
    assert.equal(messages.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('hasActiveLocalChildAgent matches only non-archived running or initializing children', () => {
  const child = (overrides) => ({ agent: { id: 'c', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' }, ...overrides } });
  assert.equal(hasActiveLocalChildAgent([child({})], 'main-1'), true);
  assert.equal(hasActiveLocalChildAgent([child({ status: 'initializing' })], 'main-1'), true);
  assert.equal(hasActiveLocalChildAgent([child({ labels: { 'paseo.parent-agent-id': ' main-1 ' } })], 'main-1'), true);
  assert.equal(hasActiveLocalChildAgent([child({ status: 'idle' })], 'main-1'), false);
  assert.equal(hasActiveLocalChildAgent([child({ status: 'closed' })], 'main-1'), false);
  assert.equal(hasActiveLocalChildAgent([child({ archivedAt: '2026-12-09T00:00:00.000Z' })], 'main-1'), false);
  assert.equal(hasActiveLocalChildAgent([child({ labels: { 'paseo.parent-agent-id': 'other' } })], 'main-1'), false);
  assert.equal(hasActiveLocalChildAgent([child({ labels: null })], 'main-1'), false);
  assert.equal(hasActiveLocalChildAgent([], 'main-1'), false);
});

test('hasPendingDelegations prefers finish-subscriptions and never calls listAgents when it matches', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote' },
    ]));
    const result = await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: async () => { throw new Error('listAgents must not be called'); },
    });
    assert.deepEqual(result, { pending: true, source: 'finish-subscription', childIds: ['child-remote'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('hasPendingDelegations falls back to local children and fails open when listAgents rejects', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  try {
    const local = await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: async () => ({ entries: [
        { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
      ] }),
      log: (m) => messages.push(m),
    });
    assert.deepEqual(local, { pending: true, source: 'local-child', childIds: ['child-local'] });

    const failed = await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: async () => { throw new Error('daemon offline'); },
      log: (m) => messages.push(m),
    });
    assert.deepEqual(failed, { pending: false, source: 'none', childIds: [] });
    assert.equal(messages.length, 1);

    const none = await hasPendingDelegations({ paseoHome: home, callerAgentId: 'main-1' });
    assert.deepEqual(none, { pending: false, source: 'none', childIds: [] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

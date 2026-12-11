import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import contribute from '../index.server.ts';
import { DEFAULT_PREFERENCES } from '../shared/preferences.ts';
import {
  DelegationFirstSeen, UNKNOWN_CHILD_GRACE_MS, hasActiveLocalChildAgent, hasPendingDelegations, readDelegationRecords,
} from '../server/delegations.ts';

const HOOKS = [
  'agent.turn.before',
  'agent.permission.before',
  'agent.permission.after',
  'agent.close.after',
  'agent.turn.after',
];

const MINUTE = 60000;
const readySettings = () => ({ status: 'ready', revision: 'r1', values: { ...DEFAULT_PREFERENCES } });
const emptyPage = { entries: [], pageInfo: { hasMore: false, nextCursor: null } };

// Manually settled promises and a microtask flush let stop/refresh interleavings be enumerated
// deterministically instead of racing wall-clock timers.
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
// A main agent whose synchronous snapshot has no labels forces resolveIdentity to await refresh().
const cacheMissRefs = (id, gate) => ({
  [id]: { current: () => ({ labels: null, pendingPermissions: [] }), refresh: () => gate.promise },
});
// Sorted relative paths of every file under a directory, to assert "zero file writes" by snapshot.
const treeSnapshot = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
  .sort();

// Mirrors the daemon's real discovery contract (fetch_agents_request): archived and background
// agents are hidden unless the request explicitly asks for them via filter.includeArchived /
// filter.includeBackground (or top-level includeBackground). A stub that always returns them
// would let tests pass on a branch production can never reach.
const daemonLikeList = (entriesOrGetter) => async (options) => {
  const all = typeof entriesOrGetter === 'function' ? entriesOrGetter() : entriesOrGetter;
  const includeArchived = options?.filter?.includeArchived === true;
  const includeBackground = options?.filter?.includeBackground === true || options?.includeBackground === true;
  const entries = all.filter(({ agent }) =>
    (includeArchived || !agent.archivedAt) && (includeBackground || agent.background !== true));
  return { entries, pageInfo: { hasMore: false, nextCursor: null } };
};

function harness(options = {}) {
  // A test that needs a plugin instance to see an earlier instance's files passes that directory as `home`.
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'question-push-hooks-'));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;

  // Controllable clock so stall thresholds can be crossed without waiting.
  let now = 1_700_000_000_000;
  const originalDateNow = Date.now;
  Date.now = () => now;

  // Capture the observation timer instead of letting it run on wall time.
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let timerCallback = null;
  let timerCleared = false;
  const timerHandle = { unref() {} };
  globalThis.setInterval = (callback) => { timerCallback = callback; return timerHandle; };
  globalThis.clearInterval = (handle) => { if (handle === timerHandle) timerCleared = true; };

  const hooks = new Map();
  const removedHooks = [];
  const subscriptions = [];
  const refetchCalls = [];
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  const sendCalls = [];
  const settingsState = options.settings ?? { status: 'invalid', revision: 'r0', error: 'settings unavailable' };
  const server = {
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: () => () => {},
    }),
    addHook(name, handler) {
      assert.ok(!hooks.has(name), `hook ${name} registered twice`);
      hooks.set(name, handler);
      return () => { hooks.delete(name); removedHooks.push(name); };
    },
    on(name) {
      throw new Error(`deprecated server.on(${name}) must not be used`);
    },
    notifications: {
      send: async (input) => {
        sendCalls.push(input);
        if (options.sendThrows) throw new Error('notification channel offline');
        return options.sendResult ?? { status: 'sent', notificationId: `n-${sendCalls.length}` };
      },
    },
  };
  const refs = options.refs ?? {};
  // A host other than the daemon answers `hosts.client(serverId)` when the test provides one.
  const hostClients = [];
  const hosts = options.hosts === undefined ? undefined : {
    client: async (serverId) => {
      const client = { serverId, disposed: false, agents: { ref: (id) => ({ refresh: (requestId) => options.hosts(serverId, id, requestId) }) } };
      client.dispose = async () => { client.disposed = true; };
      hostClients.push(client);
      return client;
    },
  };
  const context = {
    paseo: {
      hosts,
      agents: {
        list: options.listAgents ?? (async () => emptyPage),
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
              refetch: async (opts) => {
                refetchCalls.push({ id, opts });
                return behavior.refetch ? behavior.refetch(opts) : { entries: [] };
              },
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
  let disposed = false;
  const disposeOnce = () => { if (!disposed) { disposed = true; dispose(); } };
  return {
    hooks,
    removedHooks,
    subscriptions,
    refetchCalls,
    hostClients,
    context,
    home,
    logs,
    sendCalls,
    advance(ms) { now += ms; },
    async tick() {
      assert.ok(timerCallback, 'observation timer must exist');
      await timerCallback();
    },
    timerCleared: () => timerCleared,
    dispose: disposeOnce,
    async fire(name, payload) {
      const result = hooks.get(name)(payload, context);
      assert.ok(result instanceof Promise, `${name} handler must return a Promise`);
      await result;
    },
    cleanup() {
      disposeOnce();
      console.log = originalLog;
      Date.now = originalDateNow;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
      if (!options.home) rmSync(home, { recursive: true, force: true });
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

const listEntry = (id, overrides = {}) => ({
  agent: {
    id, status: 'running', workspaceId: 'workspace-1', provider: 'claude', cwd: '/tmp/project',
    title: 'Task', background: false, metadata: {}, labels: {}, archivedAt: null, pendingPermissions: [],
    ...overrides,
  },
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
    assert.equal(h.sendCalls.length, 0);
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
    // Native agentPermission notifications cover approvals; the plugin must not push them.
    assert.equal(h.sendCalls.length, 0);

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

test('completed turn is suppressed while a subscribed child is still running, then delivers once the record is removed', async () => {
  const h = harness({ settings: readySettings() });
  try {
    // The daemon lists the child as running, so the parent is really waiting on it.
    const running = { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: {} } };
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-local' },
      { callerAgentId: 'other-main', childAgentId: 'child-x' },
    ]));
    h.context.paseo.agents.list = daemonLikeList([running]);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=finish-subscription; agent=main-1; request=turn:') && l.includes('children=child-lo')));

    rmSync(join(h.home, 'finish-subscriptions.json'));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].open.agentId, 'main-1');
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(h.logs.some((l) => l.includes('Delivered finished notification; agent=main-1')));
  } finally {
    h.cleanup();
  }
});

test('a leftover record whose local child has already ended no longer suppresses the parent', async () => {
  const h = harness({ settings: readySettings() });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-idle' },
    ]));
    h.context.paseo.agents.list = daemonLikeList([
      { agent: { id: 'child-idle', archivedAt: null, status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ]);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(h.logs.some((l) => l.includes('Stale finish-subscription ignored; child=child-id; state=ended')));
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification')));
    // The record is not rewritten: it belongs to the daemon.
    assert.deepEqual(JSON.parse(readFileSync(join(h.home, 'finish-subscriptions.json'), 'utf8')), [
      { callerAgentId: 'main-1', childAgentId: 'child-idle' },
    ]);
  } finally {
    h.cleanup();
  }
});

test('a cross-host child is asked about on its own host and suppresses only while it is still running', async () => {
  let remote = { agent: { id: 'child-remote', archivedAt: null, status: 'running', labels: {} } };
  const h = harness({ settings: readySettings(), hosts: async () => remote });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote', serverId: 'srv_cage' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.equal(h.hostClients.length, 1);
    assert.equal(h.hostClients[0].disposed, true);

    remote = { agent: { id: 'child-remote', archivedAt: null, status: 'idle', labels: {} } };
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(h.logs.some((l) => l.includes('Stale finish-subscription ignored; child=child-re; state=ended')));
    assert.ok(h.hostClients.every((client) => client.disposed));
  } finally {
    h.cleanup();
  }
});

test('a record whose child cannot be checked stops suppressing the parent after the grace period', async () => {
  const h = harness({ settings: readySettings(), hosts: async () => { throw Object.assign(new Error('host offline'), { code: 'host_offline' }); } });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote', serverId: 'srv_cage' },
    ]));
    // The other host is offline, so the child's state is unknown: the parent keeps waiting for now.
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('remote child lookup failed; child=child-re; code=host_offline')));

    // The plugin remembers when it first saw the record, even across a new plugin instance.
    h.dispose();
    const again = harness({ settings: readySettings(), home: h.home });
    try {
      again.advance(UNKNOWN_CHILD_GRACE_MS + MINUTE);
      await again.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
      await again.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
      assert.equal(again.sendCalls.length, 1);
      assert.equal(again.sendCalls[0].data.kind, 'finished');
      assert.ok(again.logs.some((l) => l.includes('Stale finish-subscription ignored; child=child-re; state=overdue')));
    } finally {
      again.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test('failed turn still delivers while finish-subscription delegations are pending, with the real error text', async () => {
  const h = harness({ settings: readySettings() });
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
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'error');
    assert.ok(h.sendCalls[0].body.includes('provider crashed'));
    assert.ok(h.sendCalls[0].key.includes(':error:'));
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification')));
  } finally {
    h.cleanup();
  }
});

test('long error bodies are truncated but keep the real error text', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', {
      agent: agent('main-1'),
      turnId: 't1',
      outcome: { kind: 'failed', error: { message: `provider crashed: ${'错误细节'.repeat(300)}` } },
    });
    assert.equal(h.sendCalls.length, 1);
    const body = h.sendCalls[0].body;
    assert.ok(body.length <= 360);
    assert.ok(body.includes('provider crashed'));
  } finally {
    h.cleanup();
  }
});

test('completed turn is suppressed while a local child agent is running, but not when it is archived or idle', async () => {
  let entries = [
    { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const h = harness({
    settings: readySettings(),
    listAgents: daemonLikeList(() => entries),
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=local-child; agent=main-1')));

    entries = [
      { agent: { id: 'child-local', archivedAt: '2026-12-09T00:00:00.000Z', status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
      { agent: { id: 'child-idle', archivedAt: null, status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ];
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('a running local child on the second list page still suppresses the parent completion', async () => {
  const h = harness({
    settings: readySettings(),
    listAgents: async (options) => options?.page?.cursor
      ? {
        entries: [{ agent: { id: 'child-page2', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }
      : {
        entries: [{ agent: { id: 'unrelated', archivedAt: null, status: 'idle', labels: {} } }],
        pageInfo: { hasMore: true, nextCursor: 'page-2' },
      },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('reason=local-child')));
  } finally {
    h.cleanup();
  }
});

test('missing or corrupt finish-subscriptions.json fails open and still delivers', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);

    writeFileSync(join(h.home, 'finish-subscriptions.json'), '{ this is not valid JSON');
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 2);
    assert.ok(h.logs.some((l) => l.includes('finish-subscriptions parse failed')));
  } finally {
    h.cleanup();
  }
});

test('cache-miss child agent is identified through refresh() and never watched or notified', async () => {
  const h = harness({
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
    assert.equal(h.sendCalls.length, 0);
    assert.ok(!h.logs.some((l) => l.includes('Delivered')));
  } finally {
    h.cleanup();
  }
});

test('cache-miss main agent without refresh() support stays observable and delivers', async () => {
  const h = harness({ settings: readySettings(), refs: { 'main-1': { current: () => null } } });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('cache-miss main agent whose refresh() rejects fails open and delivers', async () => {
  const h = harness({
    settings: readySettings(),
    refs: { 'main-1': { current: () => null, refresh: async () => { throw new Error('daemon offline'); } } },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('permission requests pause the watchdog but never push through the plugin', async () => {
  const h = harness({ settings: readySettings() });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote' },
    ]));
    await h.fire('agent.permission.before', {
      agent: agent('main-1'),
      request: { id: 'perm-1', kind: 'tool', name: 'Bash' },
    });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification')));
  } finally {
    h.cleanup();
  }
});

test('turn completion reads the newest whole turn and keeps only the matching turnId', async () => {
  const h = harness({
    settings: readySettings(),
    refs: {
      'main-1': {
        refetch: async () => ({
          entries: [
            { item: { type: 'user_message', text: '问题' }, turnId: 't1' },
            { item: { type: 'assistant_message', text: '本轮回复内容' }, turnId: 't1' },
          ],
        }),
      },
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.ok(h.refetchCalls.some((c) => c.opts.direction === 'tail' && c.opts.limit === 1 && c.opts.wholeTurns === true));
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.sendCalls[0].body.includes('本轮回复内容'));
  } finally {
    h.cleanup();
  }
});

test('a newer turn started before the read never supplies its reply to the old completion', async () => {
  const h = harness({
    settings: readySettings(),
    refs: {
      'main-1': {
        refetch: async () => ({
          entries: [
            { item: { type: 'user_message', text: '新问题' }, turnId: 't2' },
            { item: { type: 'assistant_message', text: '别的轮次的回复' }, turnId: 't2' },
          ],
        }),
      },
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.ok(!h.sendCalls[0].body.includes('别的轮次的回复'));
    assert.ok(h.sendCalls[0].body.includes('本轮回答已结束'));
  } finally {
    h.cleanup();
  }
});

test('a null turnId falls back to the newest whole turn preview', async () => {
  const h = harness({
    settings: readySettings(),
    refs: {
      'main-1': {
        refetch: async () => ({
          entries: [{ item: { type: 'assistant_message', text: '无轮次标识的回复' } }],
        }),
      },
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: null });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: null, outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.sendCalls[0].body.includes('无轮次标识的回复'));
  } finally {
    h.cleanup();
  }
});

test('rate_limited channel result is logged once without retry', async () => {
  const h = harness({ settings: readySettings(), sendResult: { status: 'rate_limited' } });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.logs.some((l) => l.includes('Notification rate_limited')));
  } finally {
    h.cleanup();
  }
});

test('bootstrap walks every list page and watches running main agents on later pages', async () => {
  const h = harness({
    settings: readySettings(),
    listAgents: async (options) => options?.page?.cursor
      ? { entries: [listEntry('main-2')], pageInfo: { hasMore: false, nextCursor: null } }
      : { entries: [listEntry('idle-1', { status: 'idle' })], pageInfo: { hasMore: true, nextCursor: 'page-2' } },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    // bootstrap is async; let its list pages settle.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-2' && s.active).length, 1);
    assert.equal(h.subscriptions.filter((s) => s.id === 'idle-1').length, 0);
  } finally {
    h.cleanup();
  }
});

test('stall alert fires after the threshold, does not repeat, pauses for permissions and resets after an answer', async () => {
  let pending = [];
  const h = harness({
    settings: readySettings(),
    refs: { 'main-1': { current: () => ({ labels: {}, pendingPermissions: pending }) } },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
    assert.ok(h.sendCalls[0].body.includes('20 分钟没有新输出'));
    assert.equal(h.sendCalls[0].open.agentId, 'main-1');

    // Still stalled: no repeat alert.
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);

    // Waiting for a human is not a stall.
    pending = [{ id: 'perm-1' }];
    await h.fire('agent.permission.before', { agent: agent('main-1'), request: { id: 'perm-1', kind: 'tool', name: 'Bash' } });
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);

    // The answer resets the watchdog; the next stall is a new incident with a new key.
    pending = [];
    await h.fire('agent.permission.after', { agent: agent('main-1'), requestId: 'perm-1', resolution: { behavior: 'allow' } });
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 2);
    assert.equal(h.sendCalls[1].data.kind, 'stalled');
    assert.notEqual(h.sendCalls[1].key, h.sendCalls[0].key);
  } finally {
    h.cleanup();
  }
});

test('stall alerts stay suppressed while a delegation is pending, but not once its record is over the grace period', async () => {
  const h = harness({ settings: readySettings() });
  try {
    // No list entry and no reachable host: the child's state is unknown, so the parent keeps waiting for now.
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-remote', serverId: 'srv_cage' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    await h.tick();
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent stall alert; reason=finish-subscription; agent=main-1; children=child-re')));

    h.advance(UNKNOWN_CHILD_GRACE_MS);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
    assert.ok(h.logs.some((l) => l.includes('Stale finish-subscription ignored; child=child-re; state=overdue')));
  } finally {
    h.cleanup();
  }
});

test('cleanup releases hooks, subscriptions and the timer; nothing delivers after stop', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.active).length, 1);
    const turnAfter = h.hooks.get('agent.turn.after');

    h.dispose();
    assert.equal(h.hooks.size, 0);
    assert.deepEqual([...h.removedHooks].sort(), [...HOOKS].sort());
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
    assert.equal(h.timerCleared(), true);

    // A late hook invocation or observation tick after stop must not deliver anything.
    await turnAfter({ agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } }, h.context);
    await h.tick();
    assert.equal(h.sendCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

// S1-D1 (C3): a hook continuation whose identity refresh lands after plugin stop must not create
// a timeline subscription, write plugin state or touch any host resource. Stop is final: the
// guard belongs at the resource-acquisition point (watch) and after every hook's identity await.

test('control: an identity refresh that lands before stop establishes one subscription removed by stop', async () => {
  const gate = deferred();
  const h = harness({ settings: readySettings(), refs: cacheMissRefs('main-1', gate) });
  try {
    const pending = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't1' }, h.context);
    await flush();
    assert.equal(h.subscriptions.length, 0); // the hook is still waiting on the refresh
    gate.resolve({ agent: { labels: {}, background: false } });
    await pending;
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    h.dispose();
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

for (const [name, payload] of [
  ['agent.turn.before', { agent: agent('main-1'), turnId: 't1' }],
  ['agent.permission.before', { agent: agent('main-1'), request: { id: 'perm-1', kind: 'tool', name: 'Bash' } }],
  ['agent.permission.after', { agent: agent('main-1'), requestId: 'perm-1', resolution: { behavior: 'allow' } }],
]) {
  test(`a late identity refresh after stop creates no subscription (${name})`, async () => {
    const gate = deferred();
    const h = harness({ settings: readySettings(), refs: cacheMissRefs('main-1', gate) });
    try {
      const handler = h.hooks.get(name);
      const pending = handler(payload, h.context);
      await flush();
      assert.equal(h.subscriptions.length, 0); // still waiting on the refresh
      h.dispose();
      gate.resolve({ agent: { labels: {}, background: false } });
      await pending;
      await flush();
      // Invariants: no subscription is ever created after stop, the late continuation performs
      // no host read, and nothing is delivered.
      assert.equal(h.subscriptions.length, 0);
      assert.equal(h.refetchCalls.length, 0);
      assert.equal(h.sendCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });
}

test('a late identity refresh failure after stop creates no subscription', async () => {
  const gate = deferred();
  const h = harness({ settings: readySettings(), refs: cacheMissRefs('main-1', gate) });
  try {
    const pending = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't1' }, h.context);
    await flush();
    h.dispose();
    // resolveIdentity fails open on a rejected refresh; the stopped continuation must still discard.
    gate.reject(new Error('daemon offline'));
    await pending;
    await flush();
    assert.equal(h.subscriptions.length, 0);
    assert.equal(h.refetchCalls.length, 0);
    assert.equal(h.sendCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('two hook continuations waiting on the same in-flight refresh both discard after stop', async () => {
  const gate = deferred();
  const h = harness({ settings: readySettings(), refs: cacheMissRefs('main-1', gate) });
  try {
    const handler = h.hooks.get('agent.turn.before');
    const first = handler({ agent: agent('main-1'), turnId: 't1' }, h.context);
    const second = handler({ agent: agent('main-1'), turnId: 't2' }, h.context);
    await flush();
    assert.equal(h.subscriptions.length, 0);
    h.dispose();
    gate.resolve({ agent: { labels: {}, background: false } });
    await Promise.all([first, second]);
    await flush();
    // Neither waiter may subscribe, and no replacement may leave a live subscription behind.
    assert.equal(h.subscriptions.length, 0);
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

test('stop removes every existing subscription and a late refresh adds none', async () => {
  const gate = deferred();
  const h = harness({ settings: readySettings(), refs: cacheMissRefs('main-2', gate) });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    const pending = h.hooks.get('agent.turn.before')({ agent: agent('main-2'), turnId: 't1' }, h.context);
    await flush();
    h.dispose();
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0); // the existing subscription is removed
    gate.resolve({ agent: { labels: {}, background: false } });
    await pending;
    await flush();
    assert.equal(h.subscriptions.length, 1); // only the pre-stop subscription ever existed
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
    assert.equal(h.sendCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('a turn-end continuation whose identity refresh lands after stop performs no host read and delivers nothing', async () => {
  const gate = deferred();
  const h = harness({ settings: readySettings(), refs: cacheMissRefs('main-1', gate) });
  try {
    const pending = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } },
      h.context,
    );
    await flush();
    h.dispose();
    gate.resolve({ agent: { labels: {}, background: false } });
    await pending;
    await flush();
    assert.equal(h.refetchCalls.length, 0);
    assert.equal(h.subscriptions.length, 0);
    assert.equal(h.sendCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

// Review finding 2 (C3): stop can also land during agent.turn.after's own waits — the final
// reconcile, the completion read, the delegation check — after the identity guard already passed.
// Each continuation must re-check stopped so a stopped plugin never starts another host read,
// file write, log line or notification. Waits are gated with deferreds; the real fs read inside
// the delegation check is awaited with a bounded condition flush, never a fixed sleep.

test('stop during the turn-end final reconcile wait performs no host read, file write or notification', async () => {
  let gate = null;
  const listCalls = [];
  const h = harness({
    settings: readySettings(),
    listAgents: async (options) => { listCalls.push(options); return emptyPage; },
    refs: { 'main-1': { refetch: () => (gate ? gate.promise : Promise.resolve({ entries: [] })) } },
  });
  try {
    // A record whose child cannot be checked makes the delegation check write first-seen and log.
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-local' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await flush(); // the subscription-ready reconcile settles (refetch #1)
    assert.equal(h.refetchCalls.length, 1);
    gate = deferred(); // only turn.after's final reconcile waits on this gate
    const pending = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } },
      h.context,
    );
    for (let i = 0; i < 100 && h.refetchCalls.length < 2; i += 1) await flush();
    assert.equal(h.refetchCalls.length, 2); // the hook is waiting inside the final reconcile
    const delegationLists = () => listCalls.filter((o) => o?.filter?.includeArchived === true).length;
    const before = { refetch: h.refetchCalls.length, lists: delegationLists(), logs: h.logs.length, files: treeSnapshot(h.home) };
    h.dispose();
    gate.resolve({ entries: [] });
    await pending;
    await flush();
    assert.equal(h.refetchCalls.length, before.refetch); // no completion read after stop
    assert.equal(delegationLists(), before.lists); // no delegation list after stop
    assert.deepEqual(treeSnapshot(h.home), before.files); // no first-seen file write
    assert.equal(h.logs.length, before.logs); // no Skipped log
    assert.equal(h.sendCalls.length, 0);
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

for (const [mode, settle] of [
  ['success', (gate) => gate.resolve({ entries: [] })],
  ['failure', (gate) => gate.reject(new Error('history offline'))],
]) {
  test(`stop during the turn-end completion read (${mode}) performs no delegation check, file write or notification`, async () => {
    const gate = deferred();
    let refetchCount = 0;
    const listCalls = [];
    const h = harness({
      settings: readySettings(),
      listAgents: async (options) => { listCalls.push(options); return emptyPage; },
      refs: {
        'main-1': {
          // #1 subscription-ready reconcile, #2 final reconcile, #3 the completion read.
          refetch: () => { refetchCount += 1; return refetchCount === 3 ? gate.promise : Promise.resolve({ entries: [] }); },
        },
      },
    });
    try {
      writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
        { callerAgentId: 'main-1', childAgentId: 'child-local' },
      ]));
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
      await flush();
      const pending = h.hooks.get('agent.turn.after')(
        { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } },
        h.context,
      );
      for (let i = 0; i < 100 && h.refetchCalls.length < 3; i += 1) await flush();
      assert.equal(h.refetchCalls.length, 3); // the hook is waiting inside the completion read
      const delegationLists = () => listCalls.filter((o) => o?.filter?.includeArchived === true).length;
      const before = { lists: delegationLists(), logs: h.logs.length, files: treeSnapshot(h.home) };
      h.dispose();
      settle(gate);
      await pending;
      await flush();
      assert.equal(h.refetchCalls.length, 3); // no further host read
      assert.equal(delegationLists(), before.lists); // the delegation check never starts
      assert.deepEqual(treeSnapshot(h.home), before.files); // no first-seen file write
      assert.equal(h.logs.length, before.logs); // no Skipped log
      assert.equal(h.sendCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });
}

test('stop during the turn-end delegation check logs nothing and delivers nothing', async () => {
  const gate = deferred();
  const listCalls = [];
  const h = harness({
    settings: readySettings(),
    listAgents: async (options) => {
      listCalls.push(options);
      // Bootstrap discovery resolves; the delegation check (includeArchived) waits on the gate.
      return options?.filter?.includeArchived === true ? gate.promise : emptyPage;
    },
  });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-local' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await flush();
    const pending = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } },
      h.context,
    );
    // The check reads finish-subscriptions.json from the real fs before listing; flush until the
    // gated list call is observed (bounded condition wait, not a fixed sleep). The budget is
    // generous because the real fs read competes with the parallel gate-test processes under
    // `node --test`; a tight budget made this wait flaky under full-suite load (phase 2). The
    // assertion below is unchanged: the gated list call must still be reached.
    const delegationListed = () => listCalls.some((o) => o?.filter?.includeArchived === true);
    for (let i = 0; i < 2000 && !delegationListed(); i += 1) await flush();
    assert.ok(delegationListed(), 'the delegation check must reach its gated list call');
    const before = { logs: h.logs.length, refetch: h.refetchCalls.length, lists: listCalls.length };
    h.dispose();
    gate.resolve(emptyPage);
    await pending;
    await flush();
    // The in-flight check finishes its own internal first-seen write (it cannot observe stop);
    // the continuation after it must add no log, no host read and no notification.
    assert.equal(h.logs.length, before.logs);
    assert.equal(h.sendCalls.length, 0);
    assert.equal(h.refetchCalls.length, before.refetch);
    assert.equal(listCalls.length, before.lists);
  } finally {
    h.cleanup();
  }
});

test('readDelegationRecords filters by caller, deduplicates, keeps the host and skips invalid records', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  try {
    assert.deepEqual(await readDelegationRecords(home, 'main-1'), []);
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'c1' },
      { callerAgentId: 'main-1', childAgentId: 'c1' },
      { callerAgentId: 'main-1', childAgentId: 'c2', serverId: 'srv_cage' },
      { callerAgentId: 'main-2', childAgentId: 'c3' },
      { callerAgentId: 'main-1', childAgentId: '   ' },
      { callerAgentId: '   ', childAgentId: 'c4' },
      { callerAgentId: 'main-1' },
      { childAgentId: 'c5' },
      null,
      'not-an-object',
    ]));
    assert.deepEqual(await readDelegationRecords(home, 'main-1'), [
      { callerAgentId: 'main-1', childAgentId: 'c1' },
      { callerAgentId: 'main-1', childAgentId: 'c1' },
      { callerAgentId: 'main-1', childAgentId: 'c2', serverId: 'srv_cage' },
    ]);
    assert.deepEqual(await readDelegationRecords(home, 'main-2'), [{ callerAgentId: 'main-2', childAgentId: 'c3' }]);
    assert.deepEqual(await readDelegationRecords(home, 'main-3'), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('record reading fails open on corrupt or non-array files and warns without content when no record is readable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  const log = (m) => messages.push(m);
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), '{ corrupt');
    assert.deepEqual(await readDelegationRecords(home, 'main-1', log), []);
    assert.equal(messages.length, 1);
    assert.ok(!messages[0].includes('corrupt'));
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify({ callerAgentId: 'main-1' }));
    assert.deepEqual(await readDelegationRecords(home, 'main-1', log), []);
    assert.equal(messages.length, 2);

    // A renamed field would otherwise make every parent look free of delegations without a trace.
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { parent: 'main-1', delegate: 'child-secret-name' },
      { parent: 'main-2', delegate: 'child-other' },
    ]));
    assert.deepEqual(await readDelegationRecords(home, 'main-1', log), []);
    assert.equal(messages.length, 3);
    assert.ok(messages[2].includes('2 records but none names callerAgentId and childAgentId'));
    assert.ok(!messages[2].includes('child-secret-name'));

    // Records another caller can still be read are a valid layout, so nothing is warned.
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-2', childAgentId: 'c3' },
      { parent: 'main-1', delegate: 'child-secret-name' },
    ]));
    assert.deepEqual(await readDelegationRecords(home, 'main-1', log), []);
    assert.equal(messages.length, 3);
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

test('a record counts as waiting only while its local child is listed as running or initializing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  const log = (m) => messages.push(m);
  const record = { callerAgentId: 'main-1', childAgentId: 'child-local' };
  const listed = (overrides) => daemonLikeList([{ agent: { id: 'child-local', archivedAt: null, status: 'running', ...overrides } }]);
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([record]));
    for (const status of ['running', 'initializing']) {
      assert.deepEqual(await hasPendingDelegations({ paseoHome: home, callerAgentId: 'main-1', listAgents: listed({ status }), log }),
        { pending: true, source: 'finish-subscription', childIds: ['child-local'] });
    }
    messages.length = 0;
    for (const overrides of [{ status: 'idle' }, { status: 'closed' }, { status: 'error' }, { archivedAt: '2026-12-09T00:00:00.000Z' }]) {
      assert.deepEqual(await hasPendingDelegations({ paseoHome: home, callerAgentId: 'main-1', listAgents: listed(overrides), log }),
        { pending: false, source: 'none', childIds: [] }, JSON.stringify(overrides));
      assert.ok(messages.at(-1).includes('Stale finish-subscription ignored; child=child-lo; state=ended'));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a local child missing from the list, or any record while the list fails, waits within the grace period only', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  const log = (m) => messages.push(m);
  let now = 1_700_000_000_000;
  const firstSeen = new DelegationFirstSeen(join(home, 'plugin-data', 'question-push', 'delegation-first-seen.json'), log);
  const empty = async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } });
  const failing = async () => { throw Object.assign(new Error('daemon offline'), { code: 'ECONNRESET' }); };
  const check = (listAgents, extra = {}) => hasPendingDelegations({ paseoHome: home, callerAgentId: 'main-1', listAgents, firstSeen, now: () => now, log, ...extra });
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-local' },
      { callerAgentId: 'main-1', childAgentId: 'child-remote', serverId: 'srv_cage' },
    ]));
    // Neither child can be checked: the local one is not listed and the other host cannot be asked.
    const waiting = { pending: true, source: 'finish-subscription', childIds: ['child-local', 'child-remote'] };
    assert.deepEqual(await check(empty), waiting);
    assert.deepEqual(await check(failing), waiting);
    assert.ok(messages.includes('agents.list failed during delegation check; code=ECONNRESET'));

    // The grace period counts from the first sighting, not from the latest check.
    now += UNKNOWN_CHILD_GRACE_MS - 1;
    assert.deepEqual(await check(empty), waiting);
    now += 1;
    assert.deepEqual(await check(failing), { pending: false, source: 'none', childIds: [] });
    assert.equal(messages.filter((m) => m.includes('state=overdue')).length, 2);

    // A record that disappears is forgotten, so the same child registered again gets a new grace period.
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([{ callerAgentId: 'main-1', childAgentId: 'child-remote', serverId: 'srv_cage' }]));
    assert.deepEqual(await check(empty), { pending: false, source: 'none', childIds: [] });
    const stored = JSON.parse(readFileSync(join(home, 'plugin-data', 'question-push', 'delegation-first-seen.json'), 'utf8'));
    assert.deepEqual(Object.keys(stored.seen), ['["main-1","srv_cage","child-remote"]']);
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([{ callerAgentId: 'main-1', childAgentId: 'child-local' }]));
    assert.deepEqual(await check(empty), { pending: true, source: 'finish-subscription', childIds: ['child-local'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a cross-host child is judged by its own host when that host can be asked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  const log = (m) => messages.push(m);
  const asked = [];
  const record = { callerAgentId: 'main-1', childAgentId: 'child-remote', serverId: 'srv_cage' };
  const remoteChild = async (serverId, childId) => { asked.push([serverId, childId]); return answers.shift(); };
  let answers;
  const check = () => hasPendingDelegations({ paseoHome: home, callerAgentId: 'main-1', remoteChild, log });
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([record]));
    answers = [{ status: 'running', archivedAt: null }];
    assert.deepEqual(await check(), { pending: true, source: 'finish-subscription', childIds: ['child-remote'] });
    answers = [{ status: 'idle', archivedAt: null }, null, { status: 'running', archivedAt: '2026-12-01T00:00:00.000Z' }];
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await check(), { pending: false, source: 'none', childIds: [] });
    }
    assert.deepEqual(asked, Array.from({ length: 4 }, () => ['srv_cage', 'child-remote']));
    assert.equal(messages.filter((m) => m.includes('state=ended')).length, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a child created without a record is still caught by the local list, and a failing list fails open', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const messages = [];
  const log = (m) => messages.push(m);
  try {
    const local = await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: daemonLikeList([
        { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
      ]),
      log,
    });
    assert.deepEqual(local, { pending: true, source: 'local-child', childIds: ['child-local'] });

    const failed = await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: async () => { throw new Error('daemon offline'); },
      log,
    });
    assert.deepEqual(failed, { pending: false, source: 'none', childIds: [] });
    assert.equal(messages.length, 1);

    const none = await hasPendingDelegations({ paseoHome: home, callerAgentId: 'main-1' });
    assert.deepEqual(none, { pending: false, source: 'none', childIds: [] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('hasPendingDelegations finds a running child on a later list page', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  try {
    const result = await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: async (options) => options?.page?.cursor
        ? {
          entries: [{ agent: { id: 'child-page2', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }
        : { entries: [], pageInfo: { hasMore: true, nextCursor: 'page-2' } },
    });
    assert.deepEqual(result, { pending: true, source: 'local-child', childIds: ['child-page2'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an archived local child is judged ended and no longer suppresses the parent', async () => {
  const h = harness({
    settings: readySettings(),
    // The daemon hides archived agents from the default list; only an explicit includeArchived
    // request brings this child back, and then its archivedAt marks it ended.
    listAgents: daemonLikeList([
      { agent: { id: 'child-archived', archivedAt: '2026-12-09T00:00:00.000Z', status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ]),
  });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-archived' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(h.logs.some((l) => l.includes('Stale finish-subscription ignored; child=child-ar; state=ended')));
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification')));
  } finally {
    h.cleanup();
  }
});

test('a running background child with a record keeps suppressing the parent even past the grace period', async () => {
  const h = harness({
    settings: readySettings(),
    // Background agents are hidden from the default list; the delegation check must ask for them
    // explicitly and then judge this child active, not "unknown within the grace period".
    listAgents: daemonLikeList([
      { agent: { id: 'child-bg', archivedAt: null, background: true, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ]),
  });
  try {
    writeFileSync(join(h.home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-bg' },
    ]));
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=finish-subscription; agent=main-1')));

    // An active child suppresses indefinitely; only unverifiable records expire with the grace period.
    h.advance(UNKNOWN_CHILD_GRACE_MS + MINUTE);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(!h.logs.some((l) => l.includes('state=overdue')));
  } finally {
    h.cleanup();
  }
});

test('a running background child without a record still suppresses the parent completion', async () => {
  const h = harness({
    settings: readySettings(),
    listAgents: daemonLikeList([
      { agent: { id: 'child-bg', archivedAt: null, background: true, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ]),
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=local-child; agent=main-1')));
  } finally {
    h.cleanup();
  }
});

test('the delegation check asks for archived and background agents on every list page', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-delegations-'));
  const requests = [];
  try {
    writeFileSync(join(home, 'finish-subscriptions.json'), JSON.stringify([
      { callerAgentId: 'main-1', childAgentId: 'child-local' },
    ]));
    await hasPendingDelegations({
      paseoHome: home,
      callerAgentId: 'main-1',
      listAgents: async (options) => {
        requests.push(options);
        return options?.page?.cursor
          ? { entries: [], pageInfo: { hasMore: false, nextCursor: null } }
          : { entries: [], pageInfo: { hasMore: true, nextCursor: 'page-2' } };
      },
    });
    assert.equal(requests.length, 2);
    for (const options of requests) {
      assert.equal(options.filter?.includeArchived, true);
      assert.equal(options.filter?.includeBackground, true);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('concurrent first-seen saves for different callers keep every key and log no save errors', async () => {
  const home = mkdtempSync(join(tmpdir(), 'question-push-first-seen-'));
  const messages = [];
  const file = join(home, 'plugin-data', 'question-push', 'delegation-first-seen.json');
  const firstSeen = new DelegationFirstSeen(file, (m) => messages.push(m));
  try {
    // Turn-end hooks and the observation tick can first see records of different parents at the
    // same moment; every save must land a complete snapshot instead of racing on one temp file.
    const callers = Array.from({ length: 12 }, (_, i) => `main-${i}`);
    await Promise.all(callers.map((caller, i) => firstSeen.sync(
      JSON.stringify([caller]).slice(0, -1),
      [JSON.stringify([caller, '', `child-${i}`])],
      1_700_000_000_000 + i,
    )));
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(Object.keys(stored.seen).length, callers.length);
    for (let i = 0; i < callers.length; i += 1) {
      const key = JSON.stringify([`main-${i}`, '', `child-${i}`]);
      assert.equal(stored.seen[key], 1_700_000_000_000 + i);
    }
    assert.deepEqual(messages, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A4-F1 (deep-audit-r6 group4 §4, C3): the daemon dispatches notification hooks
// fire-and-forget and every main-session hook awaits its own unordered fetchAgent
// RPC, so an old turn's continuation can land AFTER a newer turn event already
// replaced the watched state. The fix is a per-agent synchronous turn epoch:
// turn.before / turn.after / close.after bump it at entry (before any await),
// permission hooks capture it, and every continuation re-checks it afterwards.
// These tests drive the RPC landing order with manual deferreds — never sleeps.

// `gated=false`: identity resolves from the cached snapshot (labels {}), no refresh.
// `gated=true`: every resolveIdentity must await the next deferred pushed to `gates`,
// so the test settles each identity RPC in exactly the chosen order.
const identityControl = (id, behavior = {}) => {
  const state = { gated: false, gates: [] };
  const refs = {
    [id]: {
      current: () => ({ labels: state.gated ? null : {}, pendingPermissions: [] }),
      refresh: () => { const gate = deferred(); state.gates.push(gate); return gate.promise; },
      ...behavior,
    },
  };
  return { state, refs };
};
const identitySnapshot = { agent: { labels: {}, background: false } };

test('turn epoch ①: a late canceled turn.after cannot kill the new turn watch or its stall alert', async () => {
  const { state, refs } = identityControl('main-1');
  const h = harness({ settings: readySettings(), refs });
  try {
    // The old turn is watched in order.
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't-old' });
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    // interrupt replacement: canceled(old) and started(new) are dispatched concurrently
    // and both identity refreshes are in flight with no ordering guarantee.
    state.gated = true;
    const oldCanceled = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't-old', outcome: { kind: 'canceled', reason: 'interrupt' } },
      h.context,
    );
    const newBefore = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't-new' }, h.context);
    await flush();
    assert.equal(state.gates.length, 2);
    assert.equal(h.subscriptions.filter((s) => s.active).length, 1); // both continuations still waiting
    // The NEW turn's identity RPC lands first and establishes its watch.
    state.gates[1].resolve(identitySnapshot);
    await newBefore;
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    // The OLD canceled RPC lands late: it must not stop the new watch nor mark the agent ended.
    state.gates[0].resolve(identitySnapshot);
    await oldCanceled;
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    // The new turn's stall observation must still deliver.
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
  } finally {
    h.cleanup();
  }
});

test('turn epoch ②: a stale turn.before landing after its own canceled turn.after creates no zombie watch', async () => {
  const { state, refs } = identityControl('main-1');
  state.gated = true;
  const h = harness({ settings: readySettings(), refs });
  try {
    // turn.before is issued first, but its identity RPC is still in flight when the
    // turn is canceled; turn.after is issued later and its RPC lands first.
    const before = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't-old' }, h.context);
    const canceled = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't-old', outcome: { kind: 'canceled', reason: 'user' } },
      h.context,
    );
    await flush();
    assert.equal(state.gates.length, 2);
    state.gates[1].resolve(identitySnapshot);
    await canceled;
    await flush();
    assert.equal(h.subscriptions.length, 0);
    // The earlier-issued turn.before lands last: the turn already ended, so it must
    // neither delete endedAgents nor start a zombie watch.
    state.gates[0].resolve(identitySnapshot);
    await before;
    await flush();
    assert.equal(h.subscriptions.length, 0);
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('turn epoch ③: a late close.after cannot kill the watch of a reopened turn', async () => {
  const { state, refs } = identityControl('main-1');
  state.gated = true;
  const h = harness({ settings: readySettings(), refs });
  try {
    const close = h.hooks.get('agent.close.after')({ agent: agent('main-1') }, h.context);
    const reopen = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't-new' }, h.context);
    await flush();
    assert.equal(state.gates.length, 2);
    // The reopened turn's identity RPC lands first.
    state.gates[1].resolve(identitySnapshot);
    await reopen;
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    // The close RPC lands late: it must not end/stop/turnKey-delete the new turn's state.
    state.gates[0].resolve(identitySnapshot);
    await close;
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
  } finally {
    h.cleanup();
  }
});

test('turn epoch ④: a late completed turn.after still notifies without killing the new turn watch', async () => {
  const { state, refs } = identityControl('main-1', {
    refetch: async () => ({ entries: [{ turnId: 't-old', item: { type: 'assistant_message', text: '旧回合的回复' } }] }),
  });
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't-old' });
    await flush();
    state.gated = true;
    const oldCompleted = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't-old', outcome: { kind: 'completed' } },
      h.context,
    );
    const newBefore = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't-new' }, h.context);
    await flush();
    assert.equal(state.gates.length, 2);
    state.gates[1].resolve(identitySnapshot);
    await newBefore;
    await flush();
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    state.gates[0].resolve(identitySnapshot);
    await oldCompleted;
    await flush();
    // The OLD turn's completion alert is still delivered with its turnId-filtered preview...
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(h.sendCalls[0].body.includes('旧回合的回复'));
    // ...but the NEW turn's watch and endedAgents stay untouched.
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 2);
    assert.equal(h.sendCalls[1].data.kind, 'stalled');
  } finally {
    h.cleanup();
  }
});

for (const [name, payload] of [
  ['agent.permission.before', { agent: agent('main-1'), request: { id: 'perm-old', kind: 'tool', name: 'Bash' } }],
  ['agent.permission.after', { agent: agent('main-1'), requestId: 'perm-old', resolution: { behavior: 'allow' } }],
]) {
  test(`turn epoch ⑤: a stale ${name} landing across the turn boundary creates no zombie watch`, async () => {
    const { state, refs } = identityControl('main-1');
    state.gated = true;
    const h = harness({ settings: readySettings(), refs });
    try {
      // The permission hook is issued before any turn event (epoch 0 captured) and
      // lands after the turn already started and ended (epoch 2).
      const stale = h.hooks.get(name)(payload, h.context);
      const before = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't1' }, h.context);
      const canceled = h.hooks.get('agent.turn.after')(
        { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'canceled', reason: 'user' } },
        h.context,
      );
      await flush();
      assert.equal(state.gates.length, 3);
      state.gates[1].resolve(identitySnapshot);
      await before;
      state.gates[2].resolve(identitySnapshot);
      await canceled;
      await flush();
      assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
      state.gates[0].resolve(identitySnapshot);
      await stale;
      await flush();
      // Subscription records persist after unsubscribe; only a LIVE watch is a zombie.
      assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
      h.advance(21 * MINUTE);
      await h.tick();
      assert.equal(h.sendCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });
}

test('turn epoch control: in-order canceled then started keeps the new watch and stall alert', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't-old' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't-old', outcome: { kind: 'canceled', reason: 'interrupt' } });
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
    assert.equal(h.sendCalls.length, 0);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't-new' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
  } finally {
    h.cleanup();
  }
});

// A4-F1 rework (main-control approved derivation rule): the notification dedup key is derived at
// the synchronous hook entry from the turn.after event's own turnId (the host's turn identity,
// lifecycle.d.ts:164-168), falling back to the last started turnId for null terminals (matching
// the daemon's own attribution, agent-manager.js:228-236), then to an instance-unique untracked
// key (prefer over-push to swallowing). Reading turnKeys after the identity await let one turn's
// completion steal another turn's dedup key (plugin handled set + host 60s dedup), swallowing the
// other turn's notification. All interleavings below are driven by manual deferreds, never sleeps.

test('turn key ①: completion landing before its turn.before continuation keeps its own dedup key', async () => {
  const { state, refs } = identityControl('main-1');
  const h = harness({ settings: readySettings(), refs });
  try {
    // Turn t1 completes in order and owns its notification key.
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    // Turn t2: turn.before's identity RPC is still in flight (its watch/turnKeys not yet written)
    // when t2's own completion RPC lands first.
    state.gated = true;
    const before = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't2' }, h.context);
    const completed = h.hooks.get('agent.turn.after')({ agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } }, h.context);
    await flush();
    assert.equal(state.gates.length, 2);
    state.gates[1].resolve(identitySnapshot);
    await completed;
    await flush();
    // t2's completion must be delivered with its OWN key, not deduped against t1's.
    assert.equal(h.sendCalls.length, 2);
    assert.equal(h.sendCalls[1].data.kind, 'finished');
    assert.notEqual(h.sendCalls[1].key, h.sendCalls[0].key);
    state.gates[0].resolve(identitySnapshot);
    await before;
    await flush();
  } finally {
    h.cleanup();
  }
});

test('turn key ②: a late completion must not steal the new turn dedup key', async () => {
  const { state, refs } = identityControl('main-1');
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await flush();
    state.gated = true;
    const lateCompleted = h.hooks.get('agent.turn.after')({ agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } }, h.context);
    const newBefore = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't2' }, h.context);
    await flush();
    assert.equal(state.gates.length, 2);
    // The new turn lands first and owns the watch/turnKeys.
    state.gates[1].resolve(identitySnapshot);
    await newBefore;
    await flush();
    // The old completion lands late: delivered, but under t1's identity, never t2's key.
    state.gates[0].resolve(identitySnapshot);
    await lateCompleted;
    await flush();
    assert.equal(h.sendCalls.length, 1);
    // The new turn's own completion must still be delivered afterwards.
    state.gated = false;
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 2);
    assert.equal(h.sendCalls[1].data.kind, 'finished');
    assert.notEqual(h.sendCalls[1].key, h.sendCalls[0].key);
  } finally {
    h.cleanup();
  }
});

test('turn key ③: a null terminal after the same turn completed is deduped to one push', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    // A late duplicate terminal carrying no turnId attributes to the last started turn (t1),
    // so it is correctly deduped instead of pushing twice.
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: null, outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('turn key ④: two distinct turns each deliver their own completion', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 2);
    assert.notEqual(h.sendCalls[0].key, h.sendCalls[1].key);
  } finally {
    h.cleanup();
  }
});

test('turn key ⑤: a first-event null terminal pushes once and never collides with later turns', async () => {
  const h = harness({ settings: readySettings() });
  try {
    // No turn.before ever landed: the untracked fallback must still deliver exactly once.
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: null, outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 2);
    assert.notEqual(h.sendCalls[0].key, h.sendCalls[1].key);
  } finally {
    h.cleanup();
  }
});

test('turn key ⑥: two untracked null terminals prefer over-push to swallowing', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: null, outcome: { kind: 'completed' } });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: null, outcome: { kind: 'completed' } });
    // Distinct untracked events get instance-unique keys (epoch differs); neither is swallowed.
    assert.equal(h.sendCalls.length, 2);
    assert.notEqual(h.sendCalls[0].key, h.sendCalls[1].key);
  } finally {
    h.cleanup();
  }
});

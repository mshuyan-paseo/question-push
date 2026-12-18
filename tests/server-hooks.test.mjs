import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import contribute from '../index.server.ts';
import { DEFAULT_PREFERENCES } from '../shared/preferences.ts';
import {
  hasActiveLocalChildAgent, hasPendingDelegations, readParentWaitingOn,
} from '../server/delegations.ts';
import { pruneMissingAgentState } from '../server/state-prune.ts';

const HOOKS = [
  'agent.turn.before',
  'agent.permission.before',
  'agent.permission.after',
  'agent.close.after',
  'agent.archive.after',
  'agent.turn.after',
];

// v2.1.2: the delegation check no longer requests archived agents; `filter.includeBackground`
// is the marker that distinguishes its list calls from the filter-less bootstrap discovery.
// Arch-1 B1: the directory-subscription call also carries filter.includeBackground but is a
// subscribe call, not a delegation check — exclude it from the marker.
const isDelegationList = (options) => options?.filter?.includeBackground === true && !options?.subscribe;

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
// v2.3.0: the notify path now includes a real libuv fs read (the direct-push store fallback
// reads PASEO_HOME/server-id), whose completion is processed in the poll phase. Two nested
// setImmediates span a full event-loop turn (check → timers → poll → check), so the fs hop
// and its microtask continuation always land before assertions — still no wall-clock sleeps.
const flush = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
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
// Arch-1 A1: the daemon also applies filter.labels (exact equality) and filter.statuses
// server-side; the stub mirrors both so targeted-query tests exercise the real contract.
const daemonLikeList = (entriesOrGetter) => async (options) => {
  const all = typeof entriesOrGetter === 'function' ? entriesOrGetter() : entriesOrGetter;
  const includeArchived = options?.filter?.includeArchived === true;
  const includeBackground = options?.filter?.includeBackground === true || options?.includeBackground === true;
  const labels = options?.filter?.labels;
  const statuses = options?.filter?.statuses;
  const entries = all.filter(({ agent }) =>
    (includeArchived || !agent.archivedAt)
    && (includeBackground || agent.background !== true)
    && (!labels || Object.entries(labels).every(([key, value]) => agent.labels?.[key] === value))
    && (!statuses || statuses.length === 0 || statuses.includes(agent.status)));
  return { entries, pageInfo: { hasMore: false, nextCursor: null } };
};

function harness(options = {}) {
  // A scratch directory the no-file-write assertions snapshot; the plugin must not use it.
  const home = mkdtempSync(join(tmpdir(), 'question-push-hooks-'));
  // v2.3.0: isolate the direct-push module from the real host ~/.paseo. The scratch home holds
  // no push-tokens.json/server-id unless a test writes synthetic ones, so direct push falls back
  // to the official channel and every existing assertion keeps its meaning. cleanup() restores
  // the previous PASEO_HOME exactly (including deleting it when it was unset).
  const originalPaseoHome = process.env.PASEO_HOME;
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
  // v2.3.0: the direct-push store read inside notify is real libuv fs I/O whose completion can
  // land many event-loop turns after dispatch (measured 1-11 turns on Windows). Every notify
  // that reaches that read ends in a captured log line. Each settle round awaits a REAL fs
  // barrier on the same scratch home: libuv's threadpool queue is FIFO, so the barrier (queued
  // after the plugin's reads, same ENOENT cost class) completes only after them; a following
  // setImmediate turn drains the microtask continuations. Rounds repeat until logs+sendCalls
  // stay stable — bounded, never a wall-clock sleep.
  const settle = async () => {
    let lastSig = -1; let stable = 0;
    for (let i = 0; i < 60 && stable < 3; i += 1) {
      await readFile(join(home, 'server-id'), 'utf8').catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      const sig = logs.length * 10000 + sendCalls.length;
      if (sig === lastSig) stable += 1; else { stable = 0; lastSig = sig; }
    }
  };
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
  // Arch-1 B1: when a directory stub is injected, subscribe calls return its controllable
  // OwnedSubscription stand-in; every other list call goes to the normal page stub. Without a
  // stub the host "does not support" directory subscriptions and the 30s tick keeps the fallback.
  const baseListAgents = options.listAgents ?? (async () => emptyPage);
  const listAgents = options.directory
    ? async (opts) => {
      if (opts?.subscribe) {
        options.directory.requests.push(opts);
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 'dir-sub-1', subscription: options.directory.subscription };
      }
      return baseListAgents(opts);
    }
    : baseListAgents;
  const context = {
    paseo: {
      agents: {
        list: listAgents,
        ref: (id) => {
          const behavior = refs[id] ?? {};
          const handle = {
            current: behavior.current ?? (() => ({ labels: {}, pendingPermissions: [] })),
            timeline: {
              subscribe(observer) {
                const record = { id, active: true, observer: observer ?? null };
                subscriptions.push(record);
                const unsubscribe = () => { record.active = false; };
                // v2.1.2 subscription health: a failing subscription never becomes ready.
                unsubscribe.ready = behavior.subscribeFails
                  ? Promise.reject(new Error('subscription unavailable'))
                  : Promise.resolve();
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
    context,
    home,
    logs,
    sendCalls,
    advance(ms) { now += ms; },
    async tick() {
      assert.ok(timerCallback, 'observation timer must exist');
      await timerCallback();
      // Stall alerts notify fire-and-forget; drain the direct-push fs hop before asserting.
      await settle();
    },
    settle,
    timerCleared: () => timerCleared,
    dispose: disposeOnce,
    async fire(name, payload) {
      const result = hooks.get(name)(payload, context);
      assert.ok(result instanceof Promise, `${name} handler must return a Promise`);
      await result;
    },
    /** Deliver one timeline event to the live subscription of `id` (v2.1.2 health tracking). */
    emitTimeline(id, event) {
      const record = subscriptions.find((s) => s.id === id && s.active);
      assert.ok(record?.observer, `no live subscription for ${id}`);
      record.observer({ event });
    },
    cleanup() {
      disposeOnce();
      console.log = originalLog;
      Date.now = originalDateNow;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = originalPaseoHome;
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

const listEntry = (id, overrides = {}) => ({
  agent: {
    id, status: 'running', workspaceId: 'workspace-1', provider: 'claude', cwd: '/tmp/project',
    title: 'Task', background: false, metadata: {}, labels: {}, archivedAt: null, pendingPermissions: [],
    ...overrides,
  },
});

// A main-agent handle whose live refresh() answers the official waitingOn count. current() mirrors
// the same snapshot so the cached fallback path is observable too. `state.refreshError` makes the
// live read throw without changing the cached value.
const waitingOnRefs = (id, waitingOn = 0) => {
  const state = { waitingOn, refreshError: null };
  const snapshot = () => ({ labels: {}, pendingPermissions: [], waitingOn: state.waitingOn });
  return {
    state,
    refs: {
      [id]: {
        current: snapshot,
        refresh: async () => {
          if (state.refreshError) throw state.refreshError;
          return { agent: snapshot() };
        },
      },
    },
  };
};
const errorWithCode = (message, code) => Object.assign(new Error(message), { code });

// ---- Arch-1 B1: controllable OwnedSubscription stand-in for the agent directory ----
// Mirrors the SDK contract: subscribe(observer) with snapshot/update/error, release();
// the harness returns it for agents.list({ subscribe: {} }) calls and records their options.
const createDirectoryStub = () => {
  const observers = new Set();
  const state = {
    requests: [],
    released: 0,
    subscription: {
      subscriptionId: 'dir-sub-1',
      subscribe(observer) { observers.add(observer); return () => observers.delete(observer); },
      release() { state.released += 1; observers.clear(); return Promise.resolve(); },
    },
    emitUpdate(payload) { for (const observer of [...observers]) observer.update({ type: 'agent_update', payload }); },
    emitSnapshot(entries = []) {
      for (const observer of [...observers]) observer.snapshot({ entries, pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 'dir-sub-1' });
    },
    emitError(error = new Error('directory subscription lost')) { for (const observer of [...observers]) observer.error?.(error); },
    observerCount() { return observers.size; },
  };
  return state;
};
const upsertFrame = (id, overrides = {}) => ({ kind: 'upsert', agent: { id, labels: {}, status: 'idle', waitingOn: 0, ...overrides } });
const removeFrame = (agentId) => ({ kind: 'remove', agentId });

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

test('completed turn is suppressed by the host waitingOn count and delivers once it clears', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const listCalls = [];
  const h = harness({
    settings: readySettings(),
    refs,
    listAgents: async (options) => { listCalls.push(options); return emptyPage; },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=waiting-on; agent=main-1; request=turn:t1; waitingOn=1')));
    // A positive host count is authoritative; the local list fallback must not be consulted.
    assert.equal(listCalls.filter(isDelegationList).length, 0);

    state.waitingOn = 0;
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

test('waitingOn === 0 falls back to a running local child, then delivers after the child ends', async () => {
  let entries = [
    { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const { refs } = waitingOnRefs('main-1', 0);
  const h = harness({ settings: readySettings(), refs, listAgents: daemonLikeList(() => entries) });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=local-child; agent=main-1; request=turn:t1; children=child-lo')));

    entries = [
      { agent: { id: 'child-local', archivedAt: null, status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ];
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent notification; reason=local-child; agent=main-1; request=turn:t2')));
  } finally {
    h.cleanup();
  }
});

test('a failed waitingOn refresh logs debug info and falls back to the cached snapshot', async () => {
  const { state, refs } = waitingOnRefs('main-1', 0);
  const h = harness({ settings: readySettings(), refs });
  try {
    state.refreshError = errorWithCode('daemon offline', 'offline');
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    // Cached 0 plus an empty list fails open: the completion alert is not lost to the RPC error.
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.logs.some((l) => l.includes('parent waitingOn refresh failed; agent=main-1; code=offline; using cached snapshot')));

    // A cached positive count still suppresses, so the fallback preserves the wait decision.
    state.waitingOn = 2;
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.logs.some((l) => l.includes('reason=waiting-on; agent=main-1; request=turn:t2; waitingOn=2')));
  } finally {
    h.cleanup();
  }
});

test('failed turn still delivers even while the host waitingOn count is positive, with the real error text', async () => {
  const { refs } = waitingOnRefs('main-1', 1);
  const h = harness({ settings: readySettings(), refs });
  try {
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

test('Arch-1 A1: a running local child is found by ONE targeted labels+statuses query, no page walk', async () => {
  const requests = [];
  const h = harness({
    settings: readySettings(),
    // Daemon-like: 1000 unrelated sessions exist, but the server-side filter returns only the
    // caller's active children. The old implementation paged through everything; the new one
    // must ask exactly once with the targeted filter.
    listAgents: async (options) => {
      requests.push(options);
      return daemonLikeList([
        { agent: { id: 'unrelated', archivedAt: null, status: 'running', labels: {} } },
        { agent: { id: 'child-targeted', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
      ])(options);
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('reason=local-child')));
    const delegationRequests = requests.filter(isDelegationList);
    assert.equal(delegationRequests.length, 1, 'exactly one targeted query, no pagination');
    assert.deepEqual(delegationRequests[0].filter.labels, { 'paseo.parent-agent-id': 'main-1' });
    assert.deepEqual(delegationRequests[0].filter.statuses, ['running', 'initializing']);
    assert.equal(delegationRequests[0].filter.includeBackground, true);
    assert.equal(delegationRequests[0].page, undefined);
  } finally {
    h.cleanup();
  }
});

test('server sources read no daemon-private delegation files and open no cross-host client', () => {
  const files = [
    new URL('../index.server.ts', import.meta.url),
    ...readdirSync(new URL('../server/', import.meta.url))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => new URL(`../server/${name}`, import.meta.url)),
  ];
  const forbidden = ['finish-subscriptions', 'delegation-first-seen', 'DelegationFirstSeen', 'readDelegationRecords', 'hosts.client', 'hosts?.client'];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const token of forbidden) {
      assert.ok(!source.includes(token), `${file.pathname} still references ${token}`);
    }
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

test('completion title never guesses a task type from the reply text', async () => {
  const reply = '部署完成，测试通过，release 已发布。';
  const h = harness({
    settings: readySettings(),
    refs: {
      'main-1': {
        refetch: async () => ({
          entries: [
            { item: { type: 'user_message', text: '发布一下' }, turnId: 't1' },
            { item: { type: 'assistant_message', text: reply }, turnId: 't1' },
          ],
        }),
      },
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].title, 'Paseo：会话已结束');
    assert.ok(h.sendCalls[0].body.includes(reply));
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

test('stall alerts stay suppressed while the host waitingOn count is positive and resume once it clears', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    await h.tick();
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent stall alert; reason=waiting-on; agent=main-1; waitingOn=1')));

    state.waitingOn = 0;
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
  } finally {
    h.cleanup();
  }
});

test('stall alerts use the local child fallback when waitingOn is zero, then resume after the child ends', async () => {
  let entries = [
    { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const { refs } = waitingOnRefs('main-1', 0);
  const h = harness({ settings: readySettings(), refs, listAgents: daemonLikeList(() => entries) });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('Skipped waiting-parent stall alert; reason=local-child; agent=main-1; children=child-lo')));

    entries = [
      { agent: { id: 'child-local', archivedAt: null, status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ];
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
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
// file write, log line or notification. Waits are gated with deferreds and the delegation list
// call is awaited with a bounded condition flush, never a fixed sleep.

test('v2.1.2: a completed turn performs no final reconcile before its completion read', async () => {
  // The old turn-end `await reconcile(id, true)` fed a watch that was stopped right
  // afterwards, so its host read was consumed by nobody. Now the only reads are the
  // subscription-ready reconcile (#1) and the completion's own newest-whole-turn page (#2).
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await flush();
    assert.equal(h.refetchCalls.length, 1);
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(h.refetchCalls.length, 2);
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

test('v2.1.2: the timer reconciles only watches whose live subscription is not healthy', async () => {
  const h = harness({
    settings: readySettings(),
    refs: {
      // healthy-1: a normal subscription (ready resolves); unhealthy-1: never becomes ready.
      'unhealthy-1': { subscribeFails: true },
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('healthy-1'), turnId: 't1' });
    await h.fire('agent.turn.before', { agent: agent('unhealthy-1'), turnId: 't2' });
    await flush();
    // The healthy watch reconciles once when its subscription becomes ready; the degraded
    // one never does (ready rejected), so the timer is its only fallback.
    const count = (id) => h.refetchCalls.filter((c) => c.id === id).length;
    assert.ok(count('healthy-1') >= 1);
    assert.equal(count('unhealthy-1'), 0);
    const before = { healthy: count('healthy-1'), unhealthy: count('unhealthy-1') };
    await h.tick();
    assert.equal(count('healthy-1'), before.healthy); // healthy: no timer reconcile
    assert.equal(count('unhealthy-1'), before.unhealthy + 1); // degraded: fallback reconcile

    // A live subscription error degrades a healthy watch until subscription_restored.
    h.emitTimeline('healthy-1', { type: 'error' });
    await h.tick();
    assert.equal(count('healthy-1'), before.healthy + 1);
    h.emitTimeline('healthy-1', { type: 'subscription_restored' }); // triggers one reconcile
    await flush();
    const restored = count('healthy-1');
    await h.tick();
    assert.equal(count('healthy-1'), restored); // healthy again: no timer reconcile
  } finally {
    h.cleanup();
  }
});

test('v2.1.2: stop during the stall-alert delegation check logs nothing and pushes nothing', async () => {
  const gate = deferred();
  const h = harness({
    settings: readySettings(),
    listAgents: async (options) => (isDelegationList(options) ? gate.promise : emptyPage),
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    const tick = h.tick();
    for (let i = 0; i < 10; i += 1) await flush(); // the tick is now parked on the gated list
    const logsBefore = h.logs.length;
    h.dispose();
    gate.resolve(emptyPage);
    await tick;
    assert.equal(h.sendCalls.length, 0);
    assert.equal(h.logs.length, logsBefore);
  } finally {
    h.cleanup();
  }
});

test('v2.1.2: agent.archive.after releases the watch and the per-agent maps', async () => {
  const h = harness({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    await h.fire('agent.archive.after', { agent: agent('main-1'), archivedAt: '2026-11-05T00:00:00.000Z' });
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
    // A later turn on the same (reopened) session starts clean: exactly one watch.
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
  } finally {
    h.cleanup();
  }
});

// v2.1.3: the archive hook is synchronous at entry — no identity await, no host RPC.
test('v2.1.3: agent.archive.after issues no identity refresh, for observed and never-observed sessions alike', async () => {
  const refreshCalls = [];
  const refresh = async () => { refreshCalls.push('refresh'); return { agent: { labels: {} } }; };
  const h = harness({ settings: readySettings(), refs: {
    'main-1': { current: () => ({ labels: null, pendingPermissions: [] }), refresh },
    'main-unobserved': { current: () => ({ labels: null, pendingPermissions: [] }), refresh },
  } });
  try {
    // The watch itself needs one refresh (labels unknown synchronously); the archive needs none.
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    assert.equal(refreshCalls.length, 1);
    await h.fire('agent.archive.after', { agent: agent('main-1'), archivedAt: '2026-11-05T00:00:00.000Z' });
    assert.equal(refreshCalls.length, 1);
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
    // A batch archive of sessions the plugin never observed is free of host reads.
    await h.fire('agent.archive.after', { agent: agent('main-unobserved'), archivedAt: '2026-11-05T00:00:00.000Z' });
    await h.fire('agent.archive.after', { agent: agent('child-1', 'main-1'), archivedAt: '2026-11-05T00:00:00.000Z' });
    assert.equal(refreshCalls.length, 1);
    assert.equal(h.sendCalls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('v2.1.3: an archive whose old identity refresh would still be in flight cannot kill the watch of a reopened turn', async () => {
  // The daemon answers the FIRST refresh slowly (the one the v2.1.2 archive hook used to await)
  // and the reopened turn's refresh at once.
  const slow = deferred();
  let calls = 0;
  const h = harness({ settings: readySettings(), refs: {
    'main-1': {
      current: () => ({ labels: null, pendingPermissions: [] }),
      refresh: async () => { calls += 1; if (calls === 1) await slow.promise; return { agent: { labels: {} } }; },
    },
  } });
  try {
    const archived = h.hooks.get('agent.archive.after')({ agent: agent('main-1'), archivedAt: '2026-11-05T00:00:00.000Z' }, h.context);
    assert.ok(archived instanceof Promise);
    // The archive settles without waiting for any host answer: a hook that parked on an identity
    // refresh would lose this race.
    await Promise.race([archived, flush().then(() => { throw new Error('agent.archive.after waited for a host answer'); })]);
    assert.equal(calls, 0);
    slow.resolve();
    // The session is reopened right after: its new turn is watched.
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    assert.equal(calls, 1);
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    await flush();
    // Nothing from the archive lands later to remove the reopened turn's watch.
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 1);
    // A stale turn.before continuation from before the archive creates no zombie watch.
    const stale = h.hooks.get('agent.turn.before')({ agent: agent('main-1'), turnId: 't3' }, h.context);
    await h.fire('agent.archive.after', { agent: agent('main-1'), archivedAt: '2026-11-05T00:00:00.000Z' });
    await stale;
    assert.equal(h.subscriptions.filter((s) => s.id === 'main-1' && s.active).length, 0);
  } finally {
    h.cleanup();
  }
});

// v2.1.3: the stall watchdog pages through the agent list before pushing; a turn that ended,
// was cancelled or got archived meanwhile must not receive a stale "no progress" alert.
for (const [name, endTurn] of [
  ['completed', (h) => h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } })],
  ['cancelled', (h) => h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'canceled' } })],
  ['archived', (h) => h.fire('agent.archive.after', { agent: agent('main-1'), archivedAt: '2026-11-05T00:00:00.000Z' })],
]) {
  test(`v2.1.3: no stall alert for a turn that was ${name} while the watchdog's delegation check was in flight`, async () => {
    const { refs } = waitingOnRefs('main-1', 0);
    // The watchdog's own waitingOn read (the first refresh) stays pending until released; every
    // later refresh — the turn-end or the reopened turn — answers at once.
    const gate = deferred();
    let calls = 0;
    refs['main-1'].refresh = async () => { calls += 1; if (calls === 1) await gate.promise; return { agent: refs['main-1'].current() }; };
    const h = harness({ settings: readySettings(), refs });
    try {
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
      h.advance(21 * MINUTE);
      // The tick reaches the delegation check and parks there on the gate.
      const ticking = h.tick();
      await flush();
      assert.equal(calls, 1);
      await endTurn(h);
      gate.resolve();
      await ticking;
      await flush();
      // Only the turn's own outcome was pushed (a completion alert for a completed turn), never a stall alert.
      assert.deepEqual(h.sendCalls.map((c) => c.data.kind).filter((kind) => kind === 'stalled'), []);
      assert.ok(!h.logs.some((l) => l.includes('Skipped waiting-parent stall alert; agent=main-1')));
    } finally {
      h.cleanup();
    }
  });
}

test('v2.1.3: a turn that is still running when the delegation check answers still gets its stall alert', async () => {
  const { refs } = waitingOnRefs('main-1', 0);
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'stalled');
    assert.equal(h.sendCalls[0].open.agentId, 'main-1');
  } finally {
    h.cleanup();
  }
});

test('v2.1.2: close.after keeps the closed marker that blocks a stale bootstrap snapshot', async () => {
  // bootstrap's list is in flight while close lands; the stale `running` snapshot must
  // not re-watch the just-closed agent (the endedAgents/revisions race guard).
  const gate = deferred();
  const h = harness({
    settings: readySettings(),
    listAgents: async () => gate.promise,
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.close.after', { agent: agent('main-1') });
    assert.equal(h.subscriptions.filter((s) => s.active).length, 0);
    gate.resolve({ entries: [listEntry('main-1', { status: 'running' })], pageInfo: { hasMore: false, nextCursor: null } });
    for (let i = 0; i < 10; i += 1) await flush();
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
          refetch: () => { refetchCount += 1; return refetchCount === 2 ? gate.promise : Promise.resolve({ entries: [] }); },
        },
      },
    });
    try {
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
      await flush();
      const pending = h.hooks.get('agent.turn.after')(
        { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } },
        h.context,
      );
      for (let i = 0; i < 100 && h.refetchCalls.length < 2; i += 1) await flush();
      assert.equal(h.refetchCalls.length, 2); // the hook is waiting inside the completion read (no final reconcile any more)
      const delegationLists = () => listCalls.filter(isDelegationList).length;
      const before = { lists: delegationLists(), logs: h.logs.length, files: treeSnapshot(h.home) };
      h.dispose();
      settle(gate);
      await pending;
      await flush();
      assert.equal(h.refetchCalls.length, 2); // no further host read
      assert.equal(delegationLists(), before.lists); // the delegation check never starts
      assert.deepEqual(treeSnapshot(h.home), before.files); // no file write at all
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
      // Bootstrap discovery resolves; the delegation check (includeBackground) waits on the gate.
      return isDelegationList(options) ? gate.promise : emptyPage;
    },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await flush();
    const pending = h.hooks.get('agent.turn.after')(
      { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } },
      h.context,
    );
    // The cached snapshot has no waitingOn, so the check reaches its local list fallback; flush
    // until that gated call is observed (bounded condition wait, not a fixed sleep).
    const delegationListed = () => listCalls.some(isDelegationList);
    for (let i = 0; i < 2000 && !delegationListed(); i += 1) await flush();
    assert.ok(delegationListed(), 'the delegation check must reach its gated list call');
    const before = { logs: h.logs.length, refetch: h.refetchCalls.length, lists: listCalls.length };
    h.dispose();
    gate.resolve(emptyPage);
    await pending;
    await flush();
    // The in-flight list read cannot observe stop; the continuation after it must add no log,
    // no host read and no notification.
    assert.equal(h.logs.length, before.logs);
    assert.equal(h.sendCalls.length, 0);
    assert.equal(h.refetchCalls.length, before.refetch);
    assert.equal(listCalls.length, before.lists);
  } finally {
    h.cleanup();
  }
});

test('readParentWaitingOn prefers the live refresh snapshot and falls back to current()', async () => {
  const messages = [];
  const log = (message) => messages.push(message);
  const handle = {
    current: () => ({ waitingOn: 1 }),
    refresh: async () => ({ agent: { waitingOn: 3 } }),
  };
  assert.deepEqual(await readParentWaitingOn(handle, { agentId: 'main-1', log }), { waitingOn: 3, from: 'refresh' });

  // A live snapshot without a numeric count is still authoritative; the cached value is not mixed in.
  handle.refresh = async () => ({ agent: { waitingOn: null } });
  assert.deepEqual(await readParentWaitingOn(handle, { agentId: 'main-1', log }), { waitingOn: undefined, from: 'refresh' });

  // A null refresh result falls back to current() without pretending a live read happened.
  handle.refresh = async () => null;
  assert.deepEqual(await readParentWaitingOn(handle, { agentId: 'main-1', log }), { waitingOn: 1, from: 'cached' });

  handle.refresh = async () => { throw errorWithCode('daemon offline', 'offline'); };
  assert.deepEqual(await readParentWaitingOn(handle, { agentId: 'main-1', log }), { waitingOn: 1, from: 'cached' });
  assert.deepEqual(messages, ['parent waitingOn refresh failed; agent=main-1; code=offline; using cached snapshot']);

  // Older hosts without refresh(), plus non-numeric values, use the cached snapshot only.
  assert.deepEqual(await readParentWaitingOn({ current: () => ({ waitingOn: 0 }) }, { agentId: 'main-1', log }), { waitingOn: 0, from: 'cached' });
  assert.deepEqual(await readParentWaitingOn({ current: () => ({ waitingOn: Number.NaN }) }, { agentId: 'main-1', log }), { waitingOn: undefined, from: 'cached' });
});

test('hasPendingDelegations prefers a positive waitingOn count and skips the list', async () => {
  const messages = [];
  let lists = 0;
  const result = await hasPendingDelegations({
    callerAgentId: 'main-1',
    handle: { current: () => ({ waitingOn: 0 }), refresh: async () => ({ agent: { waitingOn: 2 } }) },
    listAgents: async () => { lists += 1; return emptyPage; },
    log: (message) => messages.push(message),
  });
  assert.deepEqual(result, { pending: true, source: 'waiting-on', childIds: [], waitingOn: 2 });
  assert.equal(lists, 0);
  assert.deepEqual(messages, []);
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

test('hasPendingDelegations falls back to the local list only when waitingOn is zero or absent', async () => {
  const entries = [
    { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const list = daemonLikeList(entries);
  const zero = { current: () => ({ waitingOn: 0 }), refresh: async () => ({ agent: { waitingOn: 0 } }) };
  assert.deepEqual(await hasPendingDelegations({ callerAgentId: 'main-1', handle: zero, listAgents: list }),
    { pending: true, source: 'local-child', childIds: ['child-local'], waitingOn: 0 });

  const absent = { current: () => ({}), refresh: async () => ({ agent: {} }) };
  assert.deepEqual(await hasPendingDelegations({ callerAgentId: 'main-1', handle: absent, listAgents: list }),
    { pending: true, source: 'local-child', childIds: ['child-local'] });

  // The child's listed state decides whether it still suppresses: running/initializing only.
  for (const status of ['running', 'initializing']) {
    const active = daemonLikeList([{ agent: { id: 'child-local', archivedAt: null, status, labels: { 'paseo.parent-agent-id': 'main-1' } } }]);
    assert.deepEqual(await hasPendingDelegations({ callerAgentId: 'main-1', listAgents: active }),
      { pending: true, source: 'local-child', childIds: ['child-local'] }, status);
  }
  for (const overrides of [{ status: 'idle' }, { status: 'closed' }, { status: 'error' }, { archivedAt: '2026-12-09T00:00:00.000Z' }]) {
    const ended = daemonLikeList([{ agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' }, ...overrides } }]);
    assert.deepEqual(await hasPendingDelegations({ callerAgentId: 'main-1', listAgents: ended }),
      { pending: false, source: 'none', childIds: [] }, JSON.stringify(overrides));
  }
});

test('hasPendingDelegations fails open when the local list is unavailable', async () => {
  const messages = [];
  const failed = await hasPendingDelegations({
    callerAgentId: 'main-1',
    handle: { current: () => ({ waitingOn: 0 }) },
    listAgents: async () => { throw errorWithCode('daemon offline', 'ECONNRESET'); },
    log: (message) => messages.push(message),
  });
  assert.deepEqual(failed, { pending: false, source: 'none', childIds: [], waitingOn: 0 });
  assert.deepEqual(messages, ['agents.list failed during delegation check; code=ECONNRESET']);
});

test('a locally running child is caught by the list fallback without any private record, and a failing list fails open', async () => {
  const messages = [];
  const log = (m) => messages.push(m);
  const local = await hasPendingDelegations({
    callerAgentId: 'main-1',
    listAgents: daemonLikeList([
      { agent: { id: 'child-local', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
    ]),
    log,
  });
  assert.deepEqual(local, { pending: true, source: 'local-child', childIds: ['child-local'] });

  const failed = await hasPendingDelegations({
    callerAgentId: 'main-1',
    listAgents: async () => { throw new Error('daemon offline'); },
    log,
  });
  assert.deepEqual(failed, { pending: false, source: 'none', childIds: [] });
  assert.equal(messages.length, 1);

  const none = await hasPendingDelegations({ callerAgentId: 'main-1' });
  assert.deepEqual(none, { pending: false, source: 'none', childIds: [] });
});

test('Arch-1 A1: hasPendingDelegations finds a running child through the targeted filter without paging', async () => {
  const requests = [];
  const result = await hasPendingDelegations({
    callerAgentId: 'main-1',
    listAgents: async (options) => {
      requests.push(options);
      // The daemon applies labels+statuses server-side: only the matching child comes back,
      // even though thousands of other sessions exist.
      return daemonLikeList([
        { agent: { id: 'other-child', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-2' } } },
        { agent: { id: 'child-targeted', archivedAt: null, status: 'initializing', labels: { 'paseo.parent-agent-id': 'main-1' } } },
      ])(options);
    },
  });
  assert.deepEqual(result, { pending: true, source: 'local-child', childIds: ['child-targeted'] });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].filter, {
    labels: { 'paseo.parent-agent-id': 'main-1' },
    statuses: ['running', 'initializing'],
    includeBackground: true,
  });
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

test('Arch-1 A1: the delegation check asks for background agents but never archived ones, in one targeted query', async () => {
  const requests = [];
  await hasPendingDelegations({
    callerAgentId: 'main-1',
    listAgents: async (options) => {
      requests.push(options);
      // A host that still reports hasMore must not trigger a page walk: the targeted filter
      // already bounds the result to this parent's active children.
      return { entries: [], pageInfo: { hasMore: true, nextCursor: 'page-2' } };
    },
  });
  assert.equal(requests.length, 1, 'no pagination even when the host reports more pages');
  // v2.1.2: archived children are never active local children, so requesting them
  // (up to 10,000 records per check) only to discard them was pure overhead.
  assert.equal(requests[0].filter?.includeArchived, undefined);
  assert.equal(requests[0].filter?.includeBackground, true);
  assert.deepEqual(requests[0].filter?.labels, { 'paseo.parent-agent-id': 'main-1' });
  assert.deepEqual(requests[0].filter?.statuses, ['running', 'initializing']);
});

test('v2.1.2: an archived local child never suppresses the parent even when a stale snapshot lists it', async () => {
  // The daemon honours the filter, so this models a host that returns the archived
  // record anyway: the isActiveLocalChild guard must still reject it.
  const pending = await hasPendingDelegations({
    callerAgentId: 'main-1',
    listAgents: async () => ({
      entries: [listEntry('child-archived', { archivedAt: '2026-11-05T00:00:00.000Z', status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } })],
      pageInfo: { hasMore: false, nextCursor: null },
    }),
  });
  assert.equal(pending.pending, false);
});

// A4-F1 (deep-audit-r6 group4 §4, C3): the daemon dispatches notification hooks
// fire-and-forget and every main-session hook awaits its own unordered fetchAgent
// RPC, so an old turn's continuation can land AFTER a newer turn event already
// replaced the watched state. The fix is a per-agent synchronous turn epoch:
// turn.before / turn.after / close.after bump it at entry (before any await),
// permission hooks capture it, and every continuation re-checks it afterwards.
// These tests drive the RPC landing order with manual deferreds — never sleeps.

// `gated=false`: identity resolves from the cached snapshot (labels {}), no refresh.
// `gated=true`: the first `gateLimit` refreshes await their own deferred pushed to `gates`, so the
// test settles each identity RPC in exactly the chosen order. Later refreshes (the completion and
// stall checks read the parent waitingOn snapshot) answer immediately from `state.waitingOn`;
// otherwise a gated waitingOn read would hang a test that is waiting for the hook to finish.
const identityControl = (id, behavior = {}) => {
  const state = { gated: false, gates: [], gateLimit: Infinity, waitingOn: undefined };
  const snapshot = () => ({ labels: state.gated ? null : {}, pendingPermissions: [], waitingOn: state.waitingOn });
  const refs = {
    [id]: {
      current: snapshot,
      refresh: () => {
        if (state.gated && state.gates.length < state.gateLimit) {
          const gate = deferred();
          state.gates.push(gate);
          return gate.promise;
        }
        return Promise.resolve({ agent: snapshot() });
      },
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
    state.gateLimit = 2;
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
  state.gateLimit = 2;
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
  state.gateLimit = 2;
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
    state.gateLimit = 2;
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
    state.gateLimit = 3;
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
    state.gateLimit = 2;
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
    state.gateLimit = 2;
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

// ---- v2.1.4 QP-1/QP-2: deferred completion of a session that waits after its turn ended ----

const deferredLog = (h, turn) => h.logs.some((l) => l.includes(`Deferred waiting-parent notification; reason=waiting-on; agent=main-1; request=turn:${turn}`));
const turnKey = (turn) => `qp:finished:main-1:turn:${turn}`;

test('v2.1.4: a completion suppressed by waitingOn is delivered once by the tick after the wait ends, with no new turn', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const h = harness({
    settings: readySettings(),
    refs,
    listAgents: async () => { assert.fail('a positive host count is authoritative; the list fallback must not run'); },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0, 'nothing is pushed while the session waits');
    assert.ok(deferredLog(h, 't1'), 'the suppressed completion is recorded as deferred');

    // Still waiting: the tick keeps the entry and pushes nothing.
    await h.tick();
    assert.equal(h.sendCalls.length, 0);
    assert.ok(deferredLog(h, 't1'));

    // The wait ends without any new turn: the next tick delivers t1 exactly once.
    state.waitingOn = 0;
    await h.tick();
    assert.equal(h.sendCalls.length, 1, 'the deferred completion is delivered once');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.equal(h.sendCalls[0].open.agentId, 'main-1');
    // The entry is gone: later ticks never repeat it.
    await h.tick();
    await h.tick();
    assert.equal(h.sendCalls.length, 1, 'never pushed twice');
    assert.equal(h.logs.filter((l) => l.includes('Delivered finished notification; agent=main-1; request=turn:t1')).length, 1);
  } finally {
    h.cleanup();
  }
});

test('v2.1.4: the deferred completion carries the turn reply summary computed at turn end', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  refs['main-1'].refetch = async () => ({ entries: [{ turnId: 't1', item: { type: 'assistant_message', text: '后台任务全部完成，结果已汇总' } }] });
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    state.waitingOn = 0;
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.sendCalls[0].body.includes('后台任务全部完成，结果已汇总'), 'the deferred push keeps the reply preview');
  } finally {
    h.cleanup();
  }
});

test('v2.1.4: a new turn cancels the deferred completion at once; only the new turn is ever pushed', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(deferredLog(h, 't1'));

    // The wait ends and a new turn starts: the old completion is obsolete the moment t2 begins.
    state.waitingOn = 0;
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.tick();
    assert.equal(h.sendCalls.length, 0, 't1 is not pushed once t2 started');

    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].key, turnKey('t2'), 'only t2 is delivered');
    await h.tick();
    await h.tick();
    assert.equal(h.sendCalls.length, 1, 't1 is never re-pushed in addition to t2');
    assert.ok(!h.sendCalls.some((c) => c.key === turnKey('t1')));
  } finally {
    h.cleanup();
  }
});

test('v2.1.4: a newer turn end that is deferred again replaces the previous deferred entry', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(deferredLog(h, 't2'));
    // Both turns waited; once the wait ends only the newest one is delivered, exactly once.
    state.waitingOn = 0;
    await h.tick();
    assert.deepEqual(h.sendCalls.map((c) => c.key), [turnKey('t2')]);
  } finally {
    h.cleanup();
  }
});

test('v2.1.4: a turn whose epoch moved during the delegation check is never enqueued', async () => {
  const gate = deferred();
  const snapshot = () => ({ labels: {}, pendingPermissions: [], waitingOn: 1 });
  const h = harness({
    settings: readySettings(),
    refs: { 'main-1': { current: snapshot, refresh: () => gate.promise } },
  });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    // turn.after t1 parks inside its delegation check (the refresh gate).
    const ending = h.hooks.get('agent.turn.after')({ agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } }, h.context);
    await flush();
    // A new turn starts while t1's check is in flight, then the check answers "still waiting".
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    gate.resolve({ agent: snapshot() });
    await ending;
    assert.equal(h.sendCalls.length, 0);
    assert.ok(!deferredLog(h, 't1'), 'a completion that is no longer the current turn is not deferred');
    await h.tick();
    assert.equal(h.sendCalls.length, 0, 'and is therefore never pushed later');
  } finally {
    h.cleanup();
  }
});

test('v2.1.4: archive, close and stop discard the deferred completion; nothing is pushed afterwards', async () => {
  for (const action of ['agent.archive.after', 'agent.close.after', 'stop']) {
    const { state, refs } = waitingOnRefs('main-1', 1);
    const h = harness({ settings: readySettings(), refs });
    try {
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
      await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
      assert.equal(h.sendCalls.length, 0);
      assert.ok(deferredLog(h, 't1'), `${action}: precondition, t1 is deferred`);
      if (action === 'stop') h.dispose();
      else await h.fire(action, { agent: agent('main-1'), archivedAt: '2026-12-14T00:00:00.000Z' });
      state.waitingOn = 0;
      await h.tick();
      await h.tick();
      assert.equal(h.sendCalls.length, 0, `${action}: the deferred completion is never pushed`);
    } finally {
      h.cleanup();
    }
  }
});

test('v2.1.4: a deferred session whose snapshot turns archived or closed is dropped by the tick', async () => {
  for (const marker of [{ archivedAt: '2026-12-14T00:00:00.000Z' }, { status: 'closed' }]) {
    const snapshot = { labels: {}, pendingPermissions: [], waitingOn: 1, ...marker };
    const h = harness({
      settings: readySettings(),
      refs: { 'main-1': { current: () => snapshot, refresh: async () => ({ agent: snapshot }) } },
    });
    try {
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
      await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
      assert.equal(h.sendCalls.length, 0);
      assert.ok(deferredLog(h, 't1'));
      // Only the live refresh reports the archive/closure; the cached current() still says waiting.
      const live = { ...snapshot, waitingOn: 0, archivedAt: marker.archivedAt ?? null, status: marker.status ?? 'idle' };
      h.context.paseo.agents.ref = () => ({ current: () => ({ ...snapshot, waitingOn: 0 }), refresh: async () => ({ agent: live }) });
      await h.tick();
      assert.equal(h.sendCalls.length, 0, `${JSON.stringify(marker)}: never notified`);
    } finally {
      h.cleanup();
    }
  }
});

test('v2.1.4: a deferred session that is running again without a new turn event is left for a later tick', async () => {
  const waiting = { labels: {}, pendingPermissions: [], waitingOn: 1 };
  const h = harness({ settings: readySettings(), refs: { 'main-1': { current: () => waiting, refresh: async () => ({ agent: waiting }) } } });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0);
    assert.ok(deferredLog(h, 't1'));
    // The tick sees the wait over but the session running again (no turn.before seen yet).
    const running = { labels: {}, pendingPermissions: [], waitingOn: 0, status: 'running' };
    h.context.paseo.agents.ref = () => ({ current: () => running, refresh: async () => ({ agent: running }) });
    await h.tick();
    assert.equal(h.sendCalls.length, 0, 'a running session gets no completion push yet');
    // It settles: the kept entry is delivered once.
    const idle = { ...running, status: 'idle' };
    h.context.paseo.agents.ref = () => ({ current: () => idle, refresh: async () => ({ agent: idle }) });
    await h.tick();
    assert.equal(h.sendCalls.length, 1, 'the entry was kept and delivered once the session settled');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
  } finally {
    h.cleanup();
  }
});

test('v2.1.4: the deferred queue holds at most 200 sessions and evicts the oldest first', async () => {
  const refs = {};
  const states = new Map();
  for (let i = 1; i <= 201; i += 1) {
    const id = `main-${i}`;
    const { state, refs: r } = waitingOnRefs(id, 1);
    states.set(id, state);
    Object.assign(refs, r);
  }
  const h = harness({ settings: readySettings(), refs });
  try {
    for (let i = 1; i <= 201; i += 1) {
      const id = `main-${i}`;
      await h.fire('agent.turn.before', { agent: agent(id), turnId: 't1' });
      await h.fire('agent.turn.after', { agent: agent(id), turnId: 't1', outcome: { kind: 'completed' } });
    }
    assert.equal(h.sendCalls.length, 0);
    assert.equal(h.logs.filter((l) => l.includes('Deferred waiting-parent notification')).length, 201, 'every completion was deferred');
    for (const state of states.values()) state.waitingOn = 0;
    await h.tick();
    assert.equal(h.sendCalls.length, 200, 'exactly the cap is delivered');
    assert.ok(!h.sendCalls.some((c) => c.open.agentId === 'main-1'), 'the oldest entry (main-1) was evicted');
    assert.ok(h.sendCalls.some((c) => c.open.agentId === 'main-201'), 'the newest entry survives');
    assert.equal(new Set(h.sendCalls.map((c) => c.open.agentId)).size, 200, 'one push per surviving session');
  } finally {
    h.cleanup();
  }
});

// ---- v2.1.4 QP-4: periodic release of state for sessions that no longer exist ----

test('pruneMissingAgentState releases only the entries absent from the authoritative id set', () => {
  const endedAgents = new Set(['gone-1', 'kept-1']);
  const revisions = new Map([['gone-1', 3], ['kept-2', 1]]);
  const pendingCompletions = new Map([['gone-2', {}], ['kept-1', {}]]);
  const turnEpochs = new Map([['gone-3', 2], ['kept-1', 1]]);
  const lastStartedTurnId = new Map([['gone-3', 't9'], ['kept-2', 't8']]);
  const containers = { endedAgents, revisions, pendingCompletions, turnEpochs, lastStartedTurnId };
  const removed = pruneMissingAgentState(containers, new Set(['kept-1', 'kept-2']));
  assert.deepEqual([...endedAgents], ['kept-1']);
  assert.deepEqual([...revisions.keys()], ['kept-2']);
  assert.deepEqual([...pendingCompletions.keys()], ['kept-1']);
  assert.deepEqual([...turnEpochs.keys()], ['kept-1']);
  assert.deepEqual([...lastStartedTurnId.keys()], ['kept-2']);
  assert.deepEqual(removed.sort(), ['gone-1', 'gone-1', 'gone-2', 'gone-3', 'gone-3']);
  // An empty daemon releases everything; an unchanged set releases nothing.
  assert.deepEqual(pruneMissingAgentState(containers, new Set()), ['kept-1', 'kept-2', 'kept-1', 'kept-1', 'kept-2']);
  assert.deepEqual(pruneMissingAgentState({ endedAgents: new Set(), revisions: new Map(), pendingCompletions: new Map(), turnEpochs: new Map(), lastStartedTurnId: new Map() }, new Set()), []);
});

test('v2.1.4: every 20th tick releases the state of deleted sessions and their deferred completions', async () => {
  for (const vanished of [true, false]) {
    const { state, refs } = waitingOnRefs('main-1', 1);
    const listCalls = [];
    const listAgents = async (options) => {
      listCalls.push(options);
      // The prune walk includes background agents (A-P1-2 turn-state coverage); the daemon
      // still knows main-1 in the control run and has lost it in the vanished run.
      return { entries: vanished ? [] : [listEntry('main-1', { status: 'idle' })], pageInfo: { hasMore: false, nextCursor: null } };
    };
    const h = harness({ settings: readySettings(), refs, listAgents });
    try {
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
      await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
      assert.equal(h.sendCalls.length, 0);
      const listBefore = listCalls.length;
      // 19 ticks: the prune counter has not wrapped yet, so no prune list walk happened.
      for (let i = 0; i < 19; i += 1) await h.tick();
      assert.equal(listCalls.length, listBefore, 'no list walk before the 20th tick');
      // 20th tick: the periodic prune walks the agent list once.
      await h.tick();
      assert.equal(listCalls.length, listBefore + 1, 'exactly one prune walk on the 20th tick');
      assert.equal(h.sendCalls.length, 0);
      if (vanished) assert.ok(h.logs.some((l) => l.includes('Released state of vanished sessions; count=')), 'the vanished session state is released');
      // The wait ends: a kept entry is delivered, a pruned one is gone.
      state.waitingOn = 0;
      await h.tick();
      assert.equal(h.sendCalls.length, vanished ? 0 : 1, vanished ? 'a pruned deferred completion is never pushed' : 'the deferred completion survives the prune');
    } finally {
      h.cleanup();
    }
  }
});

test('v2.1.4: a failed prune list walk is retried on the next cycle and never stops the tick', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  let fail = true;
  const listCalls = [];
  const listAgents = async (options) => {
    listCalls.push(options);
    if (fail) throw new Error('daemon offline');
    return emptyPage;
  };
  const h = harness({ settings: readySettings(), refs, listAgents });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    for (let i = 0; i < 20; i += 1) await h.tick();
    assert.ok(listCalls.length >= 2, 'the 20th tick attempted the prune walk despite the failing list');
    assert.ok(!h.logs.some((l) => l.includes('Released state of vanished sessions')), 'nothing is released when the list fails');
    // The failed cycle left the deferred entry intact: it is still deliverable.
    state.waitingOn = 0;
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
  } finally {
    h.cleanup();
  }
});

// ---- A-P1-2: closed-but-never-archived child sessions must not retain turn state ----

// turnEpochs/lastStartedTurnId live in the contribute() closure. Track every Map created while
// the plugin initializes (the same observation technique as the audit's leak repro), then
// identify the two turn maps by their child-id keys and assert their exact sizes.
function harnessWithTrackedMaps(options = {}) {
  const OriginalMap = globalThis.Map;
  const tracked = [];
  class TrackedMap extends OriginalMap {
    constructor(...args) { super(...args); tracked.push(this); }
  }
  globalThis.Map = TrackedMap;
  let h;
  try { h = harness(options); } finally { globalThis.Map = OriginalMap; }
  return { h, tracked };
}

test('A-P1-2: 500 child sessions closed without archive leave zero turnEpochs/lastStartedTurnId entries', async () => {
  const { h, tracked } = harnessWithTrackedMaps({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('child-0', 'main-1'), turnId: 't0' });
    const turnMaps = tracked.filter((m) => m.has('child-0'));
    assert.equal(turnMaps.length, 2, 'exactly turnEpochs and lastStartedTurnId hold the child turn state');
    await h.fire('agent.close.after', { agent: agent('child-0', 'main-1') });
    for (let i = 1; i < 500; i += 1) {
      const id = `child-${i}`;
      await h.fire('agent.turn.before', { agent: agent(id, 'main-1'), turnId: `t${i}` });
      await h.fire('agent.close.after', { agent: agent(id, 'main-1') });
    }
    for (const m of turnMaps) assert.equal(m.size, 0, 'no closed child retains turn state without an archive event');
    assert.equal(h.sendCalls.length, 0, 'child sessions never notify');
  } finally {
    h.cleanup();
  }
});

test('A-P1-2: a stale child close.after does not wipe the state of a turn reopened during its identity await', async () => {
  const { h, tracked } = harnessWithTrackedMaps({ settings: readySettings() });
  try {
    await h.fire('agent.turn.before', { agent: agent('child-1', 'main-1'), turnId: 't1' });
    const turnMaps = tracked.filter((m) => m.has('child-1'));
    assert.equal(turnMaps.length, 2);
    // close.after bumps the epoch synchronously, then suspends on the identity await.
    const closing = h.hooks.get('agent.close.after')({ agent: agent('child-1', 'main-1') }, h.context);
    // A new turn re-enters before the close continuation lands: it owns the state now.
    await h.fire('agent.turn.before', { agent: agent('child-1', 'main-1'), turnId: 't2' });
    await closing;
    const epochs = turnMaps.find((m) => typeof m.get('child-1') === 'number');
    const turnIds = turnMaps.find((m) => typeof m.get('child-1') === 'string');
    assert.ok(epochs && turnIds, 'both turn maps still hold the reopened child state');
    assert.equal(turnIds.get('child-1'), 't2', 'the reopened turn keeps its own turnId attribution');
    assert.ok(epochs.get('child-1') >= 3, 'the reopened turn epoch survived the stale close');
    // A later close without re-entry releases the state again (symmetric with the main path).
    await h.fire('agent.close.after', { agent: agent('child-1', 'main-1') });
    for (const m of turnMaps) assert.equal(m.size, 0);
  } finally {
    h.cleanup();
  }
});

test('A-P1-2: the periodic prune releases vanished child turn state and keeps live background children', async () => {
  for (const vanished of [true, false]) {
    const listCalls = [];
    const listAgents = async (options) => {
      listCalls.push(options);
      if (vanished) return emptyPage;
      // Daemon-like: the background child is hidden unless the walk explicitly includes it.
      const entries = [listEntry('main-1', { status: 'idle' })];
      if (options?.filter?.includeBackground === true) {
        entries.push(listEntry('child-1', { background: true, status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } }));
      }
      return { entries, pageInfo: { hasMore: false, nextCursor: null } };
    };
    const { h, tracked } = harnessWithTrackedMaps({ settings: readySettings(), listAgents });
    try {
      // The parent main turn establishes the prune context (bootstrap) as in the real fleet.
      await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't-main' });
      await h.fire('agent.turn.before', { agent: agent('child-1', 'main-1'), turnId: 't1' });
      const turnMaps = tracked.filter((m) => m.has('child-1'));
      assert.equal(turnMaps.length, 2);
      for (let i = 0; i < 20; i += 1) await h.tick();
      const pruneCall = listCalls.at(-1);
      assert.equal(pruneCall?.filter?.includeBackground, true, 'the prune walk includes background agents');
      for (const m of turnMaps) {
        // Live run: both the parent main-1 and the background child-1 exist, so both entries
        // survive; vanished run: the complete walk returns nothing and every entry is released.
        assert.equal(m.size, vanished ? 0 : 2, vanished ? 'vanished child turn state is released' : 'live background child turn state survives');
      }
    } finally {
      h.cleanup();
    }
  }
});

// ---- Arch-1 B1: event-driven deferred completion via the official directory subscription ----

test('B1: the directory subscription is opened once with subscribe:{} + includeBackground, distinct from delegation checks', async () => {
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await flush();
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await flush();
    assert.equal(directory.requests.length, 1, 'one subscription per plugin run, not per turn');
    assert.deepEqual(directory.requests[0].subscribe, {});
    assert.equal(directory.requests[0].filter?.includeBackground, true);
    assert.equal(directory.observerCount(), 1);
    assert.ok(!directory.requests.some(isDelegationList), 'the subscribe call is not a delegation check');
  } finally {
    h.cleanup();
  }
});

test('B1: waitingOn reaching zero delivers the deferred completion immediately on the directory event, without any tick', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(h.sendCalls.length, 0);
    assert.ok(deferredLog(h, 't1'));

    // The wait ends: the host dispatches the parent's agent_update (waitingOn change). Delivery
    // is immediate — no 30s tick involved.
    state.waitingOn = 0;
    directory.emitUpdate(upsertFrame('main-1', { waitingOn: 0 }));
    await h.settle();
    assert.equal(h.sendCalls.length, 1, 'delivered by the event, not by a tick');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.equal(h.sendCalls[0].open.agentId, 'main-1');
    // Later ticks never repeat it.
    await h.tick();
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('B1: while the directory subscription is healthy, the tick does not re-refresh pending sessions', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.ok(deferredLog(h, 't1'));
    const refreshCalls = [];
    const originalRefresh = refs['main-1'].refresh;
    refs['main-1'].refresh = async () => { refreshCalls.push('main-1'); return originalRefresh(); };
    // Still waiting: ticks must not poll the pending session while events cover delivery.
    await h.tick();
    await h.tick();
    assert.equal(refreshCalls.length, 0, 'no repeated refresh() polling of the pending session');
    assert.equal(h.sendCalls.length, 0);
    // The event still delivers instantly.
    state.waitingOn = 0;
    directory.emitUpdate(upsertFrame('main-1', { waitingOn: 0 }));
    await h.settle();
    assert.equal(h.sendCalls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('B1: a child agent_update ending its run triggers the deferred parent pass (local-child fallback case)', async () => {
  let entries = [
    { agent: { id: 'child-1', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const { refs } = waitingOnRefs('main-1', 0);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory, listAgents: daemonLikeList(() => entries) });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(h.sendCalls.length, 0);
    assert.ok(h.logs.some((l) => l.includes('reason=local-child')));

    // The child ends (not counted in waitingOn): its agent_update carries the parent label.
    entries = [];
    directory.emitUpdate(upsertFrame('child-1', { status: 'idle', labels: { 'paseo.parent-agent-id': 'main-1' } }));
    await h.settle();
    assert.equal(h.sendCalls.length, 1, 'the child event immediately re-checked and delivered the parent');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
  } finally {
    h.cleanup();
  }
});

test('B1: a remove frame for the deferred parent drops the entry (archived/deleted sessions never notify)', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.ok(deferredLog(h, 't1'));
    directory.emitUpdate(removeFrame('main-1'));
    await flush();
    state.waitingOn = 0;
    await h.tick();
    await h.tick();
    assert.equal(h.sendCalls.length, 0, 'the archived/deleted parent is never pushed');
  } finally {
    h.cleanup();
  }
});

test('B1: a remove frame for a blocking child reconciles the deferred parent (remove carries no labels)', async () => {
  let entries = [
    { agent: { id: 'child-1', archivedAt: null, status: 'running', labels: { 'paseo.parent-agent-id': 'main-1' } } },
  ];
  const { refs } = waitingOnRefs('main-1', 0);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory, listAgents: daemonLikeList(() => entries) });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(h.sendCalls.length, 0);
    // The child is archived/deleted: only a remove frame arrives (no labels on it).
    entries = [];
    directory.emitUpdate(removeFrame('child-1'));
    await h.settle();
    assert.equal(h.sendCalls.length, 1, 'the full reconciliation pass delivered the parent');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
  } finally {
    h.cleanup();
  }
});

test('B1: reconnect snapshot replay reconciles waitingOn changes missed while disconnected', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(h.sendCalls.length, 0);
    // The wait ends while the transport is down: no update frame arrives. On reconnect the SDK
    // re-issues the query and replays the FULL snapshot — the reconciliation must catch it.
    state.waitingOn = 0;
    directory.emitSnapshot();
    await h.settle();
    assert.equal(h.sendCalls.length, 1, 'the reconnect snapshot delivered the missed completion');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
    await h.tick();
    assert.equal(h.sendCalls.length, 1, 'never pushed twice');
  } finally {
    h.cleanup();
  }
});

test('B1: a subscription error falls back to the tick and a later bootstrap re-establishes it', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(directory.requests.length, 1);
    directory.emitError();
    await flush();
    assert.ok(h.logs.some((l) => l.includes('Agent directory subscription failed; falling back to the observation tick')));
    // The tick is the fallback again: the wait ends and the next tick delivers.
    state.waitingOn = 0;
    await h.tick();
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
    // A later main-session turn re-establishes the subscription (bounded retry, no tight loop).
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    await flush();
    assert.equal(directory.requests.length, 2);
    assert.equal(directory.observerCount(), 1);
  } finally {
    h.cleanup();
  }
});

test('B1: a new turn still cancels the deferred completion before any directory event can push it', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.ok(deferredLog(h, 't1'));
    state.waitingOn = 0;
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't2' });
    directory.emitUpdate(upsertFrame('main-1', { waitingOn: 0 }));
    await h.settle();
    assert.equal(h.sendCalls.length, 0, 't1 is obsolete the moment t2 started');
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't2', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].key, turnKey('t2'));
  } finally {
    h.cleanup();
  }
});

test('B1: cleanup releases the directory subscription and observer; nothing delivers after stop', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  const directory = createDirectoryStub();
  const h = harness({ settings: readySettings(), refs, directory });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.equal(directory.observerCount(), 1);
    h.dispose();
    assert.equal(directory.released, 1, 'the OwnedSubscription is released on stop');
    assert.equal(directory.observerCount(), 0, 'the observer is removed on stop');
    state.waitingOn = 0;
    directory.emitUpdate(upsertFrame('main-1', { waitingOn: 0 }));
    directory.emitSnapshot();
    await h.settle();
    await h.tick();
    assert.equal(h.sendCalls.length, 0, 'a stopped plugin delivers nothing');
  } finally {
    h.cleanup();
  }
});

test('B1: hosts without directory subscription support keep the 30s tick fallback (no regression)', async () => {
  const { state, refs } = waitingOnRefs('main-1', 1);
  // No directory stub: the default list stub answers subscribe calls without a subscription.
  const h = harness({ settings: readySettings(), refs });
  try {
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    await flush();
    assert.ok(deferredLog(h, 't1'));
    state.waitingOn = 0;
    await h.tick();
    assert.equal(h.sendCalls.length, 1, 'the tick still delivers when the host lacks the subscription');
    assert.equal(h.sendCalls[0].key, turnKey('t1'));
  } finally {
    h.cleanup();
  }
});

// ---- v2.3.0: direct mobile push end-to-end through the real lifecycle hooks ----
// Synthetic push-tokens.json + server-id in the isolated PASEO_HOME scratch dir, and a
// temporary globalThis.fetch replacement restored in finally. No real token, no real network.

const EXPO_URL = 'https://exp.host/--/api/v2/push/send';
const writePushFixture = (home, subscriptions, serverId = 'srv_fixture') => {
  writeFileSync(join(home, 'server-id'), serverId);
  writeFileSync(join(home, 'push-tokens.json'), JSON.stringify({ subscriptions }, null, 2) + '\n');
};
const expoSubscription = (token, overrides = {}) => ({ token, expiresAt: '2030-01-01T00:00:00.000Z', ...overrides });
const okExpoResponse = (init) => ({ ok: true, status: 200, json: async () => ({ data: JSON.parse(init.body).map(() => ({ status: 'ok' })) }) });

test('v2.3.0: a completed turn with alwaysPushMobile=true pushes the native payload directly and skips the official channel', async () => {
  const h = harness({ settings: readySettings() });
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return okExpoResponse(init);
  };
  try {
    writePushFixture(h.home, [expoSubscription('ExponentPushToken[fixture-hooks-A]')]);
    const before = treeSnapshot(h.home);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(h.sendCalls.length, 0, 'direct success never doubles through server.notifications.send');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, EXPO_URL);
    assert.equal(fetchCalls[0].headers.Authorization, undefined);
    const msg = fetchCalls[0].body[0];
    assert.equal(msg.to, 'ExponentPushToken[fixture-hooks-A]');
    assert.equal(msg.sound, 'default');
    assert.equal(msg.priority, 'high');
    assert.equal(msg.data.kind, 'plugin');
    assert.equal(msg.data.serverId, 'srv_fixture');
    assert.equal(msg.data.pluginId, 'question-push');
    assert.ok(typeof msg.data.notificationId === 'string' && msg.data.notificationId.length > 0);
    assert.deepEqual(msg.data.open, { type: 'agent', agentId: 'main-1' });
    assert.deepEqual(msg.data.data, { kind: 'finished' });
    assert.ok(h.logs.some((l) => l.includes('Delivered finished notification via direct mobile push; delivered=1; failed=0; agent=main-1')));
    assert.deepEqual(treeSnapshot(h.home), before, 'zero file writes into the paseo home');
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

test('v2.3.0: a failed turn pushes the real error body directly with data.kind=error', async () => {
  const h = harness({ settings: readySettings() });
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return okExpoResponse(init);
  };
  try {
    writePushFixture(h.home, [expoSubscription('ExponentPushToken[fixture-hooks-A]')]);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'failed', error: { message: 'provider crashed' } } });
    assert.equal(h.sendCalls.length, 0);
    assert.equal(fetchCalls.length, 1);
    const msg = fetchCalls[0].body[0];
    assert.equal(msg.data.data.kind, 'error');
    assert.equal(msg.data.pluginId, 'question-push');
    assert.ok(msg.body.includes('provider crashed'));
    assert.ok(h.logs.some((l) => l.includes('Delivered error notification via direct mobile push')));
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

test('v2.3.0: a stall alert from the observation tick pushes directly with data.kind=stalled', async () => {
  const h = harness({ settings: readySettings() });
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return okExpoResponse(init);
  };
  try {
    writePushFixture(h.home, [expoSubscription('ExponentPushToken[fixture-hooks-A]')]);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    h.advance(21 * MINUTE);
    await h.tick();
    for (let i = 0; i < 200 && fetchCalls.length === 0; i += 1) await flush();
    assert.equal(h.sendCalls.length, 0);
    assert.equal(fetchCalls.length, 1);
    const msg = fetchCalls[0].body[0];
    assert.equal(msg.data.data.kind, 'stalled');
    assert.deepEqual(msg.data.open, { type: 'agent', agentId: 'main-1' });
    assert.ok(msg.body.includes('20 分钟没有新输出'));
    assert.ok(h.logs.some((l) => l.includes('Delivered stalled notification via direct mobile push')));
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

test('v2.3.0: alwaysPushMobile=false keeps the official channel and never fetches Expo', async () => {
  const h = harness({ settings: { status: 'ready', revision: 'r1', values: { ...DEFAULT_PREFERENCES, alwaysPushMobile: false } } });
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return okExpoResponse(init);
  };
  try {
    writePushFixture(h.home, [expoSubscription('ExponentPushToken[fixture-hooks-A]')]);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(fetchCalls.length, 0, 'the direct channel stays untouched when the toggle is off');
    assert.equal(h.sendCalls.length, 1);
    assert.equal(h.sendCalls[0].data.kind, 'finished');
    assert.ok(h.logs.some((l) => l.includes('Delivered finished notification; agent=main-1')));
    assert.ok(!h.logs.some((l) => l.includes('direct mobile push')));
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

test('v2.3.0: without a token file the hooks fall back to the official channel with zero file writes', async () => {
  const h = harness({ settings: readySettings() });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('must not fetch without tokens'); };
  try {
    // A valid server-id but no push-tokens.json: the store fallback reason is no-token-file.
    writeFileSync(join(h.home, 'server-id'), 'srv_fixture');
    const before = treeSnapshot(h.home);
    await h.fire('agent.turn.before', { agent: agent('main-1'), turnId: 't1' });
    await h.fire('agent.turn.after', { agent: agent('main-1'), turnId: 't1', outcome: { kind: 'completed' } });
    assert.equal(fetchCalls, 0, 'the store fallback happens before any network I/O');
    assert.equal(h.sendCalls.length, 1);
    assert.ok(h.logs.some((l) => l.includes('Direct mobile push fallback (no-token-file); using host channel; kind=finished; agent=main-1')));
    assert.ok(h.logs.some((l) => l.includes('Delivered finished notification; agent=main-1')));
    assert.deepEqual(treeSnapshot(h.home), before, 'the fallback path writes nothing');
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import contribute from '../index.server.ts';

const HOOKS = [
  'agent.turn.before',
  'agent.permission.before',
  'agent.permission.after',
  'agent.close.after',
  'agent.turn.after',
];

function harness() {
  const home = mkdtempSync(join(tmpdir(), 'question-push-hooks-'));
  // No push-tokens.json and notifications disabled: nothing can reach Expo.
  writeFileSync(join(home, 'server-id'), 'test-server\n');
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;

  const hooks = new Map();
  const subscriptions = [];
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: 'unavailable' }),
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
  const context = {
    paseo: {
      agents: {
        list: async () => ({ entries: [] }),
        ref: (id) => ({
          current: () => ({ labels: {}, pendingPermissions: [] }),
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
        }),
      },
    },
  };
  const dispose = contribute(server);
  return {
    hooks,
    subscriptions,
    context,
    async fire(name, payload) {
      const result = hooks.get(name)(payload, context);
      assert.ok(result instanceof Promise, `${name} handler must return a Promise`);
      await result;
    },
    cleanup() {
      dispose();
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

import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuestionNotifier } from '../server/push.ts';
import { DEFAULT_PREFERENCES, notificationAllowed } from '../shared/preferences.ts';
import { migrateNotifications } from '../shared/settings.ts';

function notifierProbe() {
  const delivered = [];
  let tokenLoads = 0;
  const notifier = createQuestionNotifier({
    serverId: 'test-server',
    loadTokens: async () => {
      tokenLoads += 1;
      return ['ExponentPushToken[test]'];
    },
    deliver: async (messages) => {
      delivered.push(...messages);
    },
    log: () => {},
    isEnabled: async () => true,
  });
  return {
    notifier,
    delivered,
    tokenLoads: () => tokenLoads,
  };
}

test('child agent events are never delivered', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: {
      id: 'child-agent',
      workspaceId: 'workspace',
      title: 'Child',
      parentAgentId: 'parent-agent',
    },
    request: { id: 'question-1', kind: 'question', preview: 'child question' },
  });

  assert.equal(probe.delivered.length, 0);
  assert.equal(probe.tokenLoads(), 0);
});

test('label-only delegated agents are never delivered', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: {
      id: 'label-child-agent',
      workspaceId: 'workspace',
      title: 'Label Child',
      parentAgentId: null,
      labels: { 'paseo.parent-agent-id': 'parent-agent' },
    },
    request: { id: 'question-label-child', kind: 'question', preview: 'delegated question' },
  });

  assert.equal(probe.delivered.length, 0);
  assert.equal(probe.tokenLoads(), 0);
});

test('provider subagent requests routed through a main agent are suppressed', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: {
      id: 'main-agent',
      workspaceId: 'workspace',
      title: 'Main',
      parentAgentId: null,
    },
    request: {
      id: 'subagent-permission',
      kind: 'tool',
      preview: 'child approval',
      metadata: { subagentId: 'provider-child' },
    },
  });

  assert.equal(probe.delivered.length, 0);
  assert.equal(probe.tokenLoads(), 0);
});

test('main agent events still deliver', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: {
      id: 'main-agent',
      workspaceId: 'workspace',
      title: 'Main',
      parentAgentId: null,
    },
    request: { id: 'question-1', kind: 'question', preview: 'main question' },
  });

  assert.equal(probe.delivered.length, 1);
  assert.equal(probe.delivered[0].data.agentId, 'main-agent');
  assert.equal(probe.tokenLoads(), 1);
});

test('removed operation and recovery notifications are never delivered', async () => {
  for (const kind of ['operation-success', 'operation-failed', 'recovered']) {
    const probe = notifierProbe();
    await probe.notifier.notify({
      agent: {
        id: 'main-agent',
        workspaceId: 'workspace',
        title: 'Main',
        parentAgentId: null,
      },
      request: { id: kind, kind, preview: 'removed notification type' },
    });

    assert.equal(probe.delivered.length, 0);
    assert.equal(probe.tokenLoads(), 0);
  }
});

test('stale settings cannot re-enable removed notification categories', () => {
  const staleValues = {
    ...DEFAULT_PREFERENCES,
    tests: true,
    builds: true,
    deployments: true,
    releases: true,
    recovered: true,
  };

  for (const kind of ['operation-success', 'operation-failed', 'recovered']) {
    assert.equal(notificationAllowed(staleValues, { kind }), false);
  }
  assert.equal(notificationAllowed(staleValues, { kind: 'question' }), true);
});

test('settings migration drops unsupported stored fields', () => {
  const migrated = migrateNotifications({
    enabled: true,
    questions: false,
    approvals: true,
    completed: true,
    failed: false,
    tests: true,
    builds: true,
    deployments: true,
    releases: true,
    stalled: true,
    recovered: true,
    stallMinutes: 30,
  });

  assert.deepEqual(migrated, {
    enabled: true,
    questions: false,
    approvals: true,
    completed: true,
    failed: false,
    stalled: true,
    stallMinutes: 30,
  });
});

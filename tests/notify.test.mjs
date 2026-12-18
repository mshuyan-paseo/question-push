import assert from 'node:assert/strict';
import test from 'node:test';

import { createNotifier, errorFingerprint, isMainAgent, notificationKey } from '../server/notify.ts';
import { DEFAULT_PREFERENCES, notificationAllowed } from '../shared/preferences.ts';
import { migrateNotifications, notificationPreferences } from '../shared/settings.ts';

const mainAgent = (overrides = {}) => ({
  id: 'main-agent', workspaceId: 'workspace', title: 'Main', parentAgentId: null, ...overrides,
});

function notifierProbe(options = {}) {
  const sent = [];
  const logs = [];
  let result = options.result ?? { status: 'sent', notificationId: 'n-1' };
  const notifier = createNotifier({
    send: async (input) => {
      sent.push(input);
      if (typeof options.throwOnSend === 'function' ? options.throwOnSend(sent.length) : options.throwOnSend) throw new Error('daemon offline');
      return typeof result === 'function' ? result(sent.length) : result;
    },
    log: (message) => logs.push(message),
    isEnabled: options.isEnabled ?? (async () => true),
    retryDelayMs: options.retryDelayMs ?? 0,
  });
  return { notifier, sent, logs, setResult: (value) => { result = value; } };
}

test('main agent finished event goes through the official notification channel', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: mainAgent(),
    request: { id: 'turn:1000:1', kind: 'finished', preview: '部署完成，测试通过，release 已发布。' },
  });

  assert.equal(probe.sent.length, 1);
  const input = probe.sent[0];
  assert.equal(input.open.type, 'agent');
  assert.equal(input.open.agentId, 'main-agent');
  assert.equal(input.data.kind, 'finished');
  assert.equal(input.key, notificationKey('finished', 'main-agent', 'turn:1000:1'));
  assert.equal(input.title, 'Paseo：会话已结束');
  assert.ok(input.body.includes('部署完成'));
  assert.ok(probe.logs.some((l) => l.includes('Delivered finished notification; agent=main-agent')));
});

test('removed question and approval kinds are never delivered', async () => {
  for (const kind of ['question', 'tool', 'plan', 'mode', 'permission', 'operation-success', 'operation-failed', 'recovered']) {
    const probe = notifierProbe();
    await probe.notifier.notify({
      agent: mainAgent(),
      request: { id: `${kind}-1`, kind, preview: 'removed notification type' },
    });
    assert.equal(probe.sent.length, 0, kind);
  }
});

test('child agent events are never delivered', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: mainAgent({ id: 'child-agent', parentAgentId: 'parent-agent' }),
    request: { id: 'turn:1', kind: 'finished', preview: 'child finish' },
  });
  assert.equal(probe.sent.length, 0);
  assert.ok(probe.logs.some((l) => l.includes('reason=delegated-agent')));
});

test('label-only delegated agents are never delivered', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: mainAgent({ id: 'label-child', labels: { 'paseo.parent-agent-id': 'parent-agent' } }),
    request: { id: 'turn:1', kind: 'finished', preview: 'delegated finish' },
  });
  assert.equal(probe.sent.length, 0);
});

test('background agent notifications are never delivered', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: mainAgent({ id: 'background-helper', background: true }),
    request: { id: 'turn:1', kind: 'finished', preview: 'helper finish' },
  });
  assert.equal(probe.sent.length, 0);
});

test('orchestrator worker label notifications are never delivered', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({
    agent: mainAgent({ id: 'worker-agent', labels: { 'dsh-orchestrator.role': 'worker' } }),
    request: { id: 'turn:1', kind: 'finished', preview: 'worker finish' },
  });
  assert.equal(probe.sent.length, 0);
});

test('the same event is delivered only once', async () => {
  const probe = notifierProbe();
  const event = { agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'finished', preview: 'done' } };
  await probe.notifier.notify(event);
  await probe.notifier.notify(event);
  assert.equal(probe.sent.length, 1);
});

test('distinct events keep distinct keys and both deliver', async () => {
  const probe = notifierProbe();
  await probe.notifier.notify({ agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'finished', preview: 'first' } });
  await probe.notifier.notify({ agent: mainAgent(), request: { id: 'turn:1000:2', kind: 'finished', preview: 'second' } });
  assert.equal(probe.sent.length, 2);
  assert.notEqual(probe.sent[0].key, probe.sent[1].key);
});

test('deduplicated result is logged without retry and the event stays handled', async () => {
  const probe = notifierProbe({ result: { status: 'deduplicated' } });
  const event = { agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'finished', preview: 'done' } };
  await probe.notifier.notify(event);
  await probe.notifier.notify(event);
  assert.equal(probe.sent.length, 1);
  assert.ok(probe.logs.some((l) => l.includes('Notification deduplicated')));
});

test('rate_limited result is logged without retry bombardment', async () => {
  const probe = notifierProbe({ result: { status: 'rate_limited' } });
  const event = { agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'finished', preview: 'done' } };
  await probe.notifier.notify(event);
  await probe.notifier.notify(event);
  assert.equal(probe.sent.length, 1);
  assert.ok(probe.logs.some((l) => l.includes('Notification rate_limited')));
});

test('focused suppression is logged with its reason and the event is not retried later', async () => {
  const probe = notifierProbe({ result: { status: 'suppressed', reason: 'focused' } });
  const event = { agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'finished', preview: 'done' } };
  await probe.notifier.notify(event);
  // The host leaves its dedup key free for a suppression, but the plugin's own single-event
  // dedup has already handled this turn: a second delivery must not reach send().
  await probe.notifier.notify(event);
  assert.equal(probe.sent.length, 1);
  assert.ok(probe.logs.some((l) => l.includes('Notification suppressed; reason=focused; kind=finished; agent=main-agent; request=turn:1000:1')));
});

test('a send that throws is repeated once after a pause and then delivered exactly once', async () => {
  // The first attempt hits a channel that is reconnecting; the single repeat goes through.
  const probe = notifierProbe({ throwOnSend: (count) => count === 1 });
  const event = { agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'finished', preview: 'done' } };
  await probe.notifier.notify(event);
  await probe.notifier.notify(event);
  assert.equal(probe.sent.length, 2);
  assert.deepEqual(probe.sent[1], probe.sent[0]);
  assert.ok(probe.logs.some((l) => l.includes('Delivery failed; repeating once; agent=main-agent')));
  assert.ok(probe.logs.some((l) => l.includes('Delivered finished notification; agent=main-agent')));
  assert.ok(!probe.logs.some((l) => l.startsWith('Delivery failed; agent=')));
});

test('a send that throws again after its one repeat ends the event, which is never attempted a third time', async () => {
  const probe = notifierProbe({ throwOnSend: true });
  const event = { agent: mainAgent(), request: { id: 'turn:1000:1', kind: 'error', preview: 'boom' } };
  await probe.notifier.notify(event);
  await probe.notifier.notify(event);
  assert.equal(probe.sent.length, 2);
  assert.equal(probe.logs.filter((l) => l.includes('repeating once')).length, 1);
  assert.ok(probe.logs.some((l) => l.includes('Delivery failed; agent=main-agent')));
});

test('stopping during the repeat pause sends nothing more', async () => {
  const probe = notifierProbe({ throwOnSend: true, retryDelayMs: 50 });
  const pending = probe.notifier.notify({ agent: mainAgent(), request: { id: 'turn:1', kind: 'finished', preview: 'done' } });
  // The first attempt has thrown and the repeat is waiting for its pause to end.
  await new Promise((resolve) => setTimeout(resolve, 10));
  probe.notifier.stop();
  await pending;
  assert.equal(probe.sent.length, 1);
});

test('disabled preferences suppress delivery', async () => {
  const probe = notifierProbe({ isEnabled: async () => false });
  await probe.notifier.notify({ agent: mainAgent(), request: { id: 'turn:1', kind: 'finished', preview: 'done' } });
  assert.equal(probe.sent.length, 0);
});

test('stopped notifier delivers nothing', async () => {
  const probe = notifierProbe();
  probe.notifier.stop();
  await probe.notifier.notify({ agent: mainAgent(), request: { id: 'turn:1', kind: 'finished', preview: 'done' } });
  assert.equal(probe.sent.length, 0);
});

test('notification keys stay within the 128-character host limit', () => {
  const short = notificationKey('finished', 'main-agent', 'turn:1000:1');
  assert.ok(short.length <= 128);
  assert.ok(short.includes('finished'));
  assert.ok(short.includes('main-agent'));
  assert.ok(short.includes('turn:1000:1'));

  const longId = 'a'.repeat(300);
  const longKey = notificationKey('error', longId, `turn:1000:1:e${'f'.repeat(12)}`);
  assert.ok(longKey.length <= 128);
  assert.equal(longKey, notificationKey('error', longId, `turn:1000:1:e${'f'.repeat(12)}`));
  assert.notEqual(longKey, notificationKey('error', longId, 'turn:1000:2'));
  assert.notEqual(longKey, notificationKey('finished', longId, `turn:1000:1:e${'f'.repeat(12)}`));
});

test('error fingerprints are stable and distinguish different failures', () => {
  assert.equal(errorFingerprint('provider crashed'), errorFingerprint('provider crashed'));
  assert.notEqual(errorFingerprint('provider crashed'), errorFingerprint('network timeout'));
  assert.equal(errorFingerprint('provider crashed').length, 12);
});

test('isMainAgent rejects background helper agents', () => {
  assert.equal(isMainAgent({ parentAgentId: null, labels: {}, background: true }), false);
  assert.equal(isMainAgent({ parentAgentId: null, labels: {}, background: false }), true);
  assert.equal(isMainAgent({ parentAgentId: null, labels: {} }), true);
  assert.equal(isMainAgent({ parentAgentId: '  ', labels: { 'paseo.parent-agent-id': '  ' } }), true);
});

test('isMainAgent rejects cross-host parent-server labels', () => {
  assert.equal(isMainAgent({ parentAgentId: null, labels: { 'paseo.parent-server-id': 'srv_remote' } }), false);
  assert.equal(isMainAgent({ parentAgentId: null, labels: { 'paseo.parent-server-id': '   ' } }), true);
  assert.equal(isMainAgent({ parentAgentId: null, labels: { 'paseo.parent-agent-id': 'main-1', 'paseo.parent-server-id': 'srv_remote' } }), false);
});

test('isMainAgent rejects the defensive role labels', () => {
  // `dsh-orchestrator.role` is written by dsh-orchestrator; `role` is a legacy defensive
  // key and `orchestrator.role` a reserved defensive key with no current writer
  // (cross-host-orchestrator only reads it, never writes it). No plugin writes
  // `cross-host-orchestrator.role`.
  for (const key of ['dsh-orchestrator.role', 'role', 'orchestrator.role']) {
    for (const role of ['worker', 'subagent', 'sub-agent', 'child', 'Worker', ' CHILD ']) {
      assert.equal(isMainAgent({ parentAgentId: null, labels: { [key]: role } }), false, `${key}=${role}`);
    }
  }
  assert.equal(isMainAgent({ parentAgentId: null, labels: { role: 'orchestrator' } }), true);
  assert.equal(isMainAgent({ parentAgentId: null, labels: { 'dsh-orchestrator.role': 'planner' } }), true);
  assert.equal(isMainAgent({ parentAgentId: null, labels: { 'orchestrator.role': 'orchestrator' } }), true);
  assert.equal(isMainAgent({ parentAgentId: null, labels: { role: 42 } }), true);
  // A label no plugin writes is not treated as a role, so a session carrying it stays a main session.
  assert.equal(isMainAgent({ parentAgentId: null, labels: { 'cross-host-orchestrator.role': 'worker' } }), true);
});

test('stale settings cannot re-enable removed notification categories', () => {
  const staleValues = {
    ...DEFAULT_PREFERENCES,
    questions: true,
    approvals: true,
    tests: true,
    builds: true,
    deployments: true,
    releases: true,
    recovered: true,
  };
  for (const kind of ['question', 'tool', 'plan', 'mode', 'permission', 'operation-success', 'operation-failed', 'recovered']) {
    assert.equal(notificationAllowed(staleValues, { kind }), false, kind);
  }
  assert.equal(notificationAllowed(staleValues, { kind: 'finished' }), true);
  assert.equal(notificationAllowed(staleValues, { kind: 'error' }), true);
  assert.equal(notificationAllowed(staleValues, { kind: 'stalled' }), true);
});

test('settings migration drops question/approval toggles and unsupported stored fields', () => {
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
    completed: true,
    failed: false,
    stalled: true,
    stallMinutes: 30,
  });
});

// ---- v2.3.0: directMobile integration into createNotifier ----

function directNotifierProbe(options = {}) {
  const sent = [];
  const logs = [];
  const directCalls = [];
  let results = options.directResults ?? [{ status: 'sent', deliveredCount: 1, failedCount: 0 }];
  let enabled = options.directEnabled ?? true;
  const notifier = createNotifier({
    send: async (input) => {
      sent.push(input);
      if (options.throwOnHostSend) throw new Error('daemon offline');
      return options.hostResult ?? { status: 'sent', notificationId: 'n-1' };
    },
    log: (message) => logs.push(message),
    isEnabled: options.isEnabled ?? (async () => true),
    retryDelayMs: options.retryDelayMs ?? 0,
    directMobile: {
      isEnabled: async () => enabled,
      send: async (input, signal) => {
        directCalls.push({ input, signal });
        const list = Array.isArray(results) ? results : [results];
        return list[Math.min(directCalls.length - 1, list.length - 1)];
      },
    },
  });
  return { notifier, sent, logs, directCalls, setEnabled: (value) => { enabled = value; } };
}

const directEvent = { agent: mainAgent(), request: { id: 'turn:1', kind: 'finished', preview: 'done' } };

test('direct mobile success skips the official channel and remember blocks a second push', async () => {
  const probe = directNotifierProbe();
  await probe.notifier.notify(directEvent);
  await probe.notifier.notify(directEvent);
  assert.equal(probe.directCalls.length, 1);
  assert.equal(probe.sent.length, 0, 'a delivered direct push never doubles through the host channel');
  assert.ok(probe.logs.some((l) => l.includes('Delivered finished notification via direct mobile push; delivered=1; failed=0; agent=main-agent; request=turn:1')));
  const call = probe.directCalls[0];
  assert.equal(call.input.open.agentId, 'main-agent');
  assert.equal(call.input.data.kind, 'finished');
  assert.equal(call.input.key, notificationKey('finished', 'main-agent', 'turn:1'));
  assert.ok(call.signal instanceof AbortSignal);
});

test('alwaysPushMobile=false never touches the direct channel', async () => {
  const probe = directNotifierProbe({ directEnabled: false });
  await probe.notifier.notify(directEvent);
  assert.equal(probe.directCalls.length, 0);
  assert.equal(probe.sent.length, 1);
  assert.ok(probe.logs.some((l) => l.includes('Delivered finished notification; agent=main-agent')));
});

test('a retryable direct failure repeats once and a successful repeat still skips the official channel', async () => {
  const probe = directNotifierProbe({ directResults: [
    { status: 'fallback', reason: 'network-error', retryable: true },
    { status: 'sent', deliveredCount: 1, failedCount: 0 },
  ] });
  await probe.notifier.notify(directEvent);
  assert.equal(probe.directCalls.length, 2);
  assert.equal(probe.sent.length, 0);
  assert.ok(probe.logs.some((l) => l.includes('Direct mobile push failed (network-error); repeating once; agent=main-agent; request=turn:1')));
  assert.ok(probe.logs.some((l) => l.includes('Delivered finished notification via direct mobile push')));
});

test('a retryable direct failure that fails again falls back to the official channel', async () => {
  const probe = directNotifierProbe({ directResults: [
    { status: 'fallback', reason: 'timeout', retryable: true },
    { status: 'fallback', reason: 'timeout', retryable: true },
  ] });
  await probe.notifier.notify(directEvent);
  assert.equal(probe.directCalls.length, 2);
  assert.equal(probe.sent.length, 1);
  assert.ok(probe.logs.some((l) => l.includes('Direct mobile push fallback (timeout); using host channel; kind=finished; agent=main-agent; request=turn:1')));
  assert.ok(probe.logs.some((l) => l.includes('Delivered finished notification; agent=main-agent')));
});

test('a non-retryable direct fallback goes straight to the official channel without waiting', async () => {
  const probe = directNotifierProbe({ directResults: [{ status: 'fallback', reason: 'no-token-file', retryable: false }], retryDelayMs: 5000 });
  const startedAt = Date.now();
  await probe.notifier.notify(directEvent);
  assert.ok(Date.now() - startedAt < 1000, 'a non-retryable fallback must not burn the retry delay');
  assert.equal(probe.directCalls.length, 1);
  assert.equal(probe.sent.length, 1);
  assert.ok(!probe.logs.some((l) => l.includes('repeating once')));
  assert.ok(probe.logs.some((l) => l.includes('Direct mobile push fallback (no-token-file); using host channel')));
});

test('stop during the direct repeat pause sends nothing more', async () => {
  const probe = directNotifierProbe({ directResults: [{ status: 'fallback', reason: 'network-error', retryable: true }], retryDelayMs: 50 });
  const pending = probe.notifier.notify(directEvent);
  // The first attempt returned a retryable fallback and the repeat is waiting for its pause.
  await new Promise((resolve) => setTimeout(resolve, 10));
  probe.notifier.stop();
  await pending;
  assert.equal(probe.directCalls.length, 1);
  assert.equal(probe.sent.length, 0);
});

test('stop aborts the in-flight direct request signal and delivers nothing', async () => {
  const sent = [];
  let capturedSignal = null;
  const notifier = createNotifier({
    send: async (input) => { sent.push(input); return { status: 'sent', notificationId: 'n-1' }; },
    log: () => {},
    retryDelayMs: 0,
    directMobile: {
      isEnabled: async () => true,
      send: (input, signal) => new Promise((resolve) => {
        capturedSignal = signal;
        signal.addEventListener('abort', () => resolve({ status: 'fallback', reason: 'network-error', retryable: false }));
      }),
    },
  });
  const pending = notifier.notify(directEvent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(capturedSignal instanceof AbortSignal);
  assert.equal(capturedSignal.aborted, false);
  notifier.stop();
  await pending;
  assert.equal(capturedSignal.aborted, true);
  assert.equal(sent.length, 0);
});

test('after a direct fallback the official channel keeps its own one-repeat retry semantics', async () => {
  let hostCalls = 0;
  const logs = [];
  const notifier = createNotifier({
    send: async () => {
      hostCalls += 1;
      if (hostCalls === 1) throw new Error('channel reconnecting');
      return { status: 'sent', notificationId: 'n-1' };
    },
    log: (message) => logs.push(message),
    retryDelayMs: 0,
    directMobile: {
      isEnabled: async () => true,
      send: async () => ({ status: 'fallback', reason: 'no-token-file', retryable: false }),
    },
  });
  await notifier.notify(directEvent);
  assert.equal(hostCalls, 2);
  assert.ok(logs.some((l) => l.includes('Direct mobile push fallback (no-token-file); using host channel')));
  assert.ok(logs.some((l) => l.includes('Delivery failed; repeating once; agent=main-agent')));
  assert.ok(logs.some((l) => l.includes('Delivered finished notification; agent=main-agent')));
});

test('alwaysPushMobile defaults to true; v3 schema completes old stores and migration stays compatible', () => {
  assert.equal(DEFAULT_PREFERENCES.alwaysPushMobile, true);
  // A stored v3 config without the additive key is completed to true by the schema default.
  const legacyV3 = notificationPreferences.schema.parse({ enabled: true, completed: true, failed: true, stalled: true, stallMinutes: 20 });
  assert.equal(legacyV3.alwaysPushMobile, true);
  assert.equal(notificationPreferences.schema.parse({}).alwaysPushMobile, true);
  assert.equal(notificationPreferences.schema.parse({ alwaysPushMobile: false }).alwaysPushMobile, false);
  // v1/v2 migration keeps the supported keys (now including alwaysPushMobile) and drops the rest.
  const migrated = migrateNotifications({ enabled: true, questions: false, approvals: true, completed: true, failed: false, stalled: true, stallMinutes: 30, alwaysPushMobile: false, recovered: true });
  assert.deepEqual(migrated, { enabled: true, completed: true, failed: false, stalled: true, stallMinutes: 30, alwaysPushMobile: false });
  // The historical v1/v2 fixture without the new key migrates exactly as before (zero breakage).
  assert.deepEqual(
    migrateNotifications({ enabled: true, questions: false, completed: true, failed: false, stalled: true, stallMinutes: 30 }),
    { enabled: true, completed: true, failed: false, stalled: true, stallMinutes: 30 },
  );
});

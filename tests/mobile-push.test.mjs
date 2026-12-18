/**
 * v2.3.0 direct mobile push unit coverage — 100% offline and deterministic.
 * Every scenario uses mkdtempSync synthetic fixtures and a mock fetchImpl: the real ~/.paseo
 * is never read and no network is ever touched. Fixture tokens are synthetic, never real.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import {
  createDirectMobilePush, resolvePaseoHome,
  EXPO_PUSH_URL, EXPO_MAX_BATCH_SIZE, MAX_TITLE_CHARS, MAX_BODY_CHARS, PLUGIN_ID,
} from '../server/mobile-push.ts';

const TOKEN_A = 'ExponentPushToken[fixture-A]';
const TOKEN_B = 'ExponentPushToken[fixture-B]';
const FIXED_NOW = Date.parse('2026-12-18T00:00:00.000Z');
const fixedNow = () => FIXED_NOW;

const input = {
  title: 'Paseo：会话已结束',
  body: '任务：部署完成，测试通过。',
  key: 'qp:finished:agent-1:turn:t1',
  open: { type: 'agent', agentId: 'agent-1' },
  data: { kind: 'finished' },
};

const sub = (token, overrides = {}) => ({ token, expiresAt: '2030-01-01T00:00:00.000Z', ...overrides });

function fixture(t, { serverId = 'srv_fixture', subscriptions = null, tokens = null, raw = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'qp-mobile-push-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  if (serverId !== null) writeFileSync(join(home, 'server-id'), serverId);
  if (raw !== null) writeFileSync(join(home, 'push-tokens.json'), raw);
  else if (subscriptions !== null || tokens !== null) {
    const doc = {};
    if (subscriptions !== null) doc.subscriptions = subscriptions;
    if (tokens !== null) doc.tokens = tokens;
    writeFileSync(join(home, 'push-tokens.json'), JSON.stringify(doc, null, 2) + '\n');
  }
  return home;
}

function fetchRecorder(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init, calls.length);
  };
  return { calls, impl };
}
const okResponse = (tickets) => ({ ok: true, status: 200, json: async () => ({ data: tickets }) });

/** Sorted per-file size/mtime/sha256 snapshot proving zero writes. */
const snapshot = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => {
    const full = join(entry.parentPath, entry.name);
    const st = statSync(full);
    return { path: relative(dir, full), size: st.size, mtimeMs: st.mtimeMs, sha256: createHash('sha256').update(readFileSync(full)).digest('hex') };
  })
  .sort((a, b) => a.path.localeCompare(b.path));

test('direct push posts the exact native plugin payload to Expo without any auth header', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok', id: 'ticket-1' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow, createId: () => 'nid-fixture-1' });
  const res = await push.send(input);
  assert.deepEqual(res, { status: 'sent', deliveredCount: 1, failedCount: 0 });
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.equal(call.url, EXPO_PUSH_URL);
  assert.equal(call.url, 'https://exp.host/--/api/v2/push/send');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(call.init.headers, { 'Content-Type': 'application/json', Accept: 'application/json' });
  assert.equal(call.init.headers.Authorization, undefined);
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.equal(call.body.length, 1);
  const msg = call.body[0];
  assert.equal(msg.to, TOKEN_A);
  assert.equal(msg.title, input.title);
  assert.equal(msg.body, input.body);
  assert.equal(msg.sound, 'default');
  assert.equal(msg.priority, 'high');
  assert.deepEqual(msg.data, {
    kind: 'plugin',
    serverId: 'srv_fixture',
    pluginId: PLUGIN_ID,
    notificationId: 'nid-fixture-1',
    open: { type: 'agent', agentId: 'agent-1' },
    data: { kind: 'finished' },
  });
  // The host-channel dedup key is never part of the Expo payload.
  assert.equal('key' in msg, false);
});

test('optional open/data are omitted from the payload when absent', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow, createId: () => 'nid-2' });
  const res = await push.send({ title: 't', body: 'b' });
  assert.equal(res.status, 'sent');
  assert.deepEqual(rec.calls[0].body[0].data, { kind: 'plugin', serverId: 'srv_fixture', pluginId: PLUGIN_ID, notificationId: 'nid-2' });
});

test('multiple devices are sent and more than 100 tokens are batched at the Expo limit', async (t) => {
  const subscriptions = Array.from({ length: 250 }, (_, i) => sub(`ExponentPushToken[fixture-${i}]`));
  const home = fixture(t, { subscriptions });
  const rec = fetchRecorder((url, init) => okResponse(JSON.parse(init.body).map(() => ({ status: 'ok' }))));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow, createId: () => 'nid-batch' });
  const res = await push.send(input);
  assert.deepEqual(res, { status: 'sent', deliveredCount: 250, failedCount: 0 });
  assert.equal(rec.calls.length, 3);
  assert.deepEqual(rec.calls.map((c) => c.body.length), [EXPO_MAX_BATCH_SIZE, EXPO_MAX_BATCH_SIZE, 50]);
  const ids = new Set(rec.calls.flatMap((c) => c.body.map((m) => m.data.notificationId)));
  assert.equal(ids.size, 1, 'one notificationId shared by every batch of the same event');
  const recipients = rec.calls.flatMap((c) => c.body.map((m) => m.to));
  assert.equal(new Set(recipients).size, 250);
});

test('titles over 160 and bodies over 500 chars are trimmed and truncated exactly like the host', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
  await push.send({ ...input, title: `  ${'标'.repeat(300)}  `, body: `\n${'文'.repeat(800)}\n` });
  const msg = rec.calls[0].body[0];
  assert.equal(msg.title.length, MAX_TITLE_CHARS);
  assert.equal(msg.title, `${'标'.repeat(MAX_TITLE_CHARS - 3)}...`);
  assert.equal(msg.body.length, MAX_BODY_CHARS);
  assert.equal(msg.body, `${'文'.repeat(MAX_BODY_CHARS - 3)}...`);
  // Short values pass through trimmed, never padded.
  await push.send({ ...input, title: '  短标题  ', body: '  短正文  ' });
  assert.equal(rec.calls[1].body[0].title, '短标题');
  assert.equal(rec.calls[1].body[0].body, '短正文');
});

test('resolvePaseoHome honors PASEO_HOME, expands ~ forms and defaults to <home>/.paseo', () => {
  const homeDir = join(tmpdir(), 'qp-fake-home');
  assert.equal(resolvePaseoHome({}, homeDir), join(homeDir, '.paseo'));
  assert.equal(resolvePaseoHome({ PASEO_HOME: '   ' }, homeDir), join(homeDir, '.paseo'));
  assert.equal(resolvePaseoHome({ PASEO_HOME: '~' }, homeDir), homeDir);
  assert.equal(resolvePaseoHome({ PASEO_HOME: '~/.paseo-alt' }, homeDir), join(homeDir, '.paseo-alt'));
  assert.equal(resolvePaseoHome({ PASEO_HOME: '~\\.paseo-alt' }, homeDir), join(homeDir, '.paseo-alt'));
  assert.equal(resolvePaseoHome({ PASEO_HOME: `  ${join(homeDir, 'custom')}  ` }, homeDir), join(homeDir, 'custom'));
});

test('createDirectMobilePush reads PASEO_HOME from the injected env', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ env: { PASEO_HOME: home }, fetchImpl: rec.impl, now: fixedNow });
  assert.equal((await push.send(input)).status, 'sent');
  assert.equal(rec.calls.length, 1);
});

test('missing or blank server-id falls back with no-server-id and never fetches', async (t) => {
  for (const serverId of [null, '', '   \n']) {
    const home = fixture(t, { serverId, subscriptions: [sub(TOKEN_A)] });
    const rec = fetchRecorder(() => { throw new Error('must not fetch without a server id'); });
    const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
    assert.deepEqual(await push.send(input), { status: 'fallback', reason: 'no-server-id', retryable: false }, JSON.stringify(serverId));
    assert.equal(rec.calls.length, 0);
  }
});

test('missing token file, invalid JSON, non-object and all-expired stores fall back without retry', async (t) => {
  const cases = [
    { options: {}, reason: 'no-token-file' },
    { options: { raw: '{broken json' }, reason: 'invalid-token-file' },
    { options: { raw: '[1,2,3]' }, reason: 'invalid-token-file' },
    { options: { raw: '"a string"' }, reason: 'invalid-token-file' },
    { options: { raw: 'null' }, reason: 'invalid-token-file' },
    { options: { subscriptions: [] }, reason: 'no-active-tokens' },
    { options: { subscriptions: [sub(TOKEN_A, { expiresAt: '2020-01-01T00:00:00.000Z' })] }, reason: 'no-active-tokens' },
    { options: { subscriptions: [sub(TOKEN_A, { expiresAt: 'not-a-date' })] }, reason: 'no-active-tokens' },
    { options: { subscriptions: [sub(TOKEN_A, { expiresAt: '2026-12-17T23:59:59.999Z' })] }, reason: 'no-active-tokens' },
  ];
  for (const c of cases) {
    const home = fixture(t, c.options);
    const rec = fetchRecorder(() => { throw new Error('must not fetch on a store fallback'); });
    const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
    assert.deepEqual(await push.send(input), { status: 'fallback', reason: c.reason, retryable: false }, c.reason);
    assert.equal(rec.calls.length, 0);
  }
});

test('invalid subscription entries are skipped while valid ones still deliver', async (t) => {
  const home = fixture(t, { subscriptions: [null, 42, { token: '' }, { token: '  ' }, { token: 'x', expiresAt: 12345 }, { expiresAt: '2030-01-01T00:00:00.000Z' }, sub(TOKEN_A)] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
  assert.deepEqual(await push.send(input), { status: 'sent', deliveredCount: 1, failedCount: 0 });
  assert.equal(rec.calls[0].body.length, 1);
  assert.equal(rec.calls[0].body[0].to, TOKEN_A);
});

test('preference filtering mirrors the protocol plugin semantics', async (t) => {
  const cases = [
    { preferences: { enabled: false }, allowed: false },
    { preferences: { plugins: { enabled: false } }, allowed: false },
    { preferences: { plugins: { muted: ['question-push'] } }, allowed: false },
    { preferences: { plugins: { muted: [' question-push '] } }, allowed: false },
    { preferences: { enabled: true, plugins: { enabled: true, muted: ['question-push', 'other'] } }, allowed: false },
    { preferences: { plugins: { muted: ['other'] } }, allowed: true },
    { preferences: { enabled: true, plugins: { enabled: true, muted: [] } }, allowed: true },
    { preferences: {}, allowed: true },
    { preferences: undefined, allowed: true },
  ];
  for (const c of cases) {
    const overrides = c.preferences === undefined ? {} : { preferences: c.preferences };
    const home = fixture(t, { subscriptions: [sub(TOKEN_A, overrides)] });
    const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
    const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
    const res = await push.send(input);
    if (c.allowed) {
      assert.deepEqual(res, { status: 'sent', deliveredCount: 1, failedCount: 0 }, JSON.stringify(c.preferences));
    } else {
      assert.deepEqual(res, { status: 'fallback', reason: 'all-tokens-muted', retryable: false }, JSON.stringify(c.preferences));
      assert.equal(rec.calls.length, 0, 'a deliberately muted phone is never bypassed');
    }
  }
});

test('muted tokens are excluded while allowed tokens still receive the payload', async (t) => {
  const home = fixture(t, { subscriptions: [
    sub(TOKEN_A, { preferences: { plugins: { muted: ['question-push'] } } }),
    sub(TOKEN_B),
  ] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
  assert.deepEqual(await push.send(input), { status: 'sent', deliveredCount: 1, failedCount: 0 });
  assert.equal(rec.calls[0].body.length, 1);
  assert.equal(rec.calls[0].body[0].to, TOKEN_B);
});

test('all tokens muted returns all-tokens-muted so the official channel stays authoritative', async (t) => {
  const home = fixture(t, { subscriptions: [
    sub(TOKEN_A, { preferences: { enabled: false } }),
    sub(TOKEN_B, { preferences: { plugins: { muted: ['question-push'] } } }),
  ] });
  const rec = fetchRecorder(() => { throw new Error('must not bypass mute'); });
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
  assert.deepEqual(await push.send(input), { status: 'fallback', reason: 'all-tokens-muted', retryable: false });
  assert.equal(rec.calls.length, 0);
});

test('the legacy tokens array is supported, deduplicated and never overrides subscriptions entries', async (t) => {
  // TOKEN_A already exists as a muted subscription: the legacy array must not resurrect it.
  const home = fixture(t, { subscriptions: [sub(TOKEN_A, { preferences: { enabled: false } })], tokens: [TOKEN_A, TOKEN_B, TOKEN_B, '   ', 42] });
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
  assert.deepEqual(await push.send(input), { status: 'sent', deliveredCount: 1, failedCount: 0 });
  assert.equal(rec.calls[0].body.length, 1);
  assert.equal(rec.calls[0].body[0].to, TOKEN_B);
  // A legacy-only store delivers too (legacy tokens carry no persisted expiry).
  const legacyHome = fixture(t, { tokens: [TOKEN_A] });
  const rec2 = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push2 = createDirectMobilePush({ paseoHome: legacyHome, fetchImpl: rec2.impl, now: fixedNow });
  assert.deepEqual(await push2.send(input), { status: 'sent', deliveredCount: 1, failedCount: 0 });
});

test('network errors, timeouts, HTTP 5xx and 429 are retryable fallbacks', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const cases = [
    { handler: () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }, reason: 'network-error' },
    { handler: () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, reason: 'timeout' },
    { handler: () => ({ ok: false, status: 500, json: async () => ({}) }), reason: 'http-5xx' },
    { handler: () => ({ ok: false, status: 503, json: async () => ({}) }), reason: 'http-5xx' },
    { handler: () => ({ ok: false, status: 429, json: async () => ({}) }), reason: 'http-5xx' },
  ];
  for (const c of cases) {
    const push = createDirectMobilePush({ paseoHome: home, fetchImpl: c.handler, now: fixedNow });
    assert.deepEqual(await push.send(input), { status: 'fallback', reason: c.reason, retryable: true }, c.reason);
  }
});

test('a hung request is cancelled by AbortSignal.timeout and reported as a retryable timeout', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const impl = (url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) { reject(init.signal.reason); return; }
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: impl, timeoutMs: 30, now: fixedNow });
  assert.deepEqual(await push.send(input), { status: 'fallback', reason: 'timeout', retryable: true });
});

test('an external abort (plugin stop) cancels the in-flight request without a retry', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const controller = new AbortController();
  const impl = (url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) { reject(init.signal.reason); return; }
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: impl, now: fixedNow });
  const pending = push.send(input, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { status: 'fallback', reason: 'network-error', retryable: false });
});

test('HTTP 4xx, malformed responses and all-rejected tickets are non-retryable fallbacks', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A)] });
  const cases = [
    { handler: () => ({ ok: false, status: 400, json: async () => ({}) }), reason: 'http-4xx' },
    { handler: () => ({ ok: false, status: 401, json: async () => ({}) }), reason: 'http-4xx' },
    { handler: () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }), reason: 'invalid-response' },
    { handler: () => okResponse('not-an-array'), reason: 'invalid-response' },
    { handler: () => okResponse([]), reason: 'invalid-response' },
    { handler: () => okResponse([{ status: 'error', message: 'Device not registered', details: { error: 'DeviceNotRegistered' } }]), reason: 'all-tickets-rejected' },
    { handler: () => okResponse([{ status: 'weird' }]), reason: 'invalid-response' },
  ];
  for (const c of cases) {
    const push = createDirectMobilePush({ paseoHome: home, fetchImpl: c.handler, now: fixedNow });
    assert.deepEqual(await push.send(input), { status: 'fallback', reason: c.reason, retryable: false }, c.reason);
  }
});

test('partial success (1 ok + 1 DeviceNotRegistered) is sent with redacted diagnostics only', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A), sub(TOKEN_B)] });
  const logs = [];
  const rec = fetchRecorder(() => okResponse([
    { status: 'ok', id: 'receipt-1' },
    { status: 'error', message: 'Device not registered', details: { error: 'DeviceNotRegistered' } },
  ]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow, log: (m) => logs.push(m) });
  const res = await push.send(input);
  assert.deepEqual(res, { status: 'sent', deliveredCount: 1, failedCount: 1 });
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes('failed=1'));
  assert.ok(logs[0].includes('DeviceNotRegistered'));
  for (const line of logs) {
    assert.ok(!line.includes(TOKEN_A), 'no token plaintext in logs');
    assert.ok(!line.includes(TOKEN_B), 'no token plaintext in logs');
    assert.ok(!line.includes('ExponentPushToken['), 'no token prefix in logs');
  }
});

test('the module never writes push-tokens.json, server-id or anything else in the paseo home', async (t) => {
  const home = fixture(t, { subscriptions: [sub(TOKEN_A), sub(TOKEN_B, { preferences: { plugins: { muted: ['question-push'] } } })] });
  writeFileSync(join(home, 'unrelated.txt'), 'keep me');
  const before = snapshot(home);
  const rec = fetchRecorder(() => okResponse([{ status: 'ok' }]));
  const push = createDirectMobilePush({ paseoHome: home, fetchImpl: rec.impl, now: fixedNow });
  assert.equal((await push.send(input)).status, 'sent');
  // Drive the fallback paths too: missing home, missing files.
  const missing = createDirectMobilePush({ paseoHome: join(home, 'does-not-exist'), fetchImpl: rec.impl, now: fixedNow });
  assert.equal((await missing.send(input)).status, 'fallback');
  assert.deepEqual(snapshot(home), before, 'mtime/content/directory snapshot fully unchanged');
});

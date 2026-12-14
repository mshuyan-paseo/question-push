import assert from 'node:assert/strict';
import test from 'node:test';

import { ActivityTracker } from '../server/activity.ts';

const MINUTE = 60000;

test('stall alert fires once after the threshold and repeats only after a reset', () => {
  const tracker = new ActivityTracker(20 * MINUTE);
  tracker.start('a', 0);
  assert.deepEqual(tracker.check(19 * MINUTE), []);

  const alerts = tracker.check(21 * MINUTE);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].agentId, 'a');
  assert.equal(alerts[0].kind, 'stalled');

  // Already stalled: no repeat alert while nothing changes.
  assert.deepEqual(tracker.check(40 * MINUTE), []);

  // New output resets the watchdog; the next stall is a new incident with a new key.
  tracker.observe('a', 41 * MINUTE);
  assert.deepEqual(tracker.check(50 * MINUTE), []);
  const second = tracker.check(62 * MINUTE);
  assert.equal(second.length, 1);
  assert.notEqual(second[0].key, alerts[0].key);
});

test('waiting for a human is not a stall; answering resumes the watchdog', () => {
  const tracker = new ActivityTracker(20 * MINUTE);
  tracker.start('a', 0);
  tracker.pause('a', 'perm-1');
  assert.deepEqual(tracker.check(60 * MINUTE), []);

  tracker.resume('a', 'perm-1', 61 * MINUTE);
  assert.deepEqual(tracker.check(70 * MINUTE), []);
  assert.equal(tracker.check(82 * MINUTE).length, 1);
});

test('syncPending drops resolved requests and resets when the last one resolves', () => {
  const tracker = new ActivityTracker(20 * MINUTE);
  tracker.start('a', 0);
  tracker.syncPending('a', ['perm-1', 'perm-2'], 1 * MINUTE);
  assert.deepEqual(tracker.check(60 * MINUTE), []);

  tracker.syncPending('a', ['perm-2'], 61 * MINUTE);
  assert.deepEqual(tracker.check(90 * MINUTE), []);

  tracker.syncPending('a', [], 91 * MINUTE);
  assert.equal(tracker.check(112 * MINUTE).length, 1);
});

test('observation outage pauses the watchdog and recovery resumes it', () => {
  const tracker = new ActivityTracker(20 * MINUTE);
  tracker.start('a', 0);
  tracker.pause('a', '@observation');
  assert.deepEqual(tracker.check(60 * MINUTE), []);
  tracker.resume('a', '@observation', 61 * MINUTE);
  assert.equal(tracker.check(82 * MINUTE).length, 1);
});

test('disabled check produces no alerts and end removes the state', () => {
  const tracker = new ActivityTracker(20 * MINUTE);
  tracker.start('a', 0);
  assert.deepEqual(tracker.check(60 * MINUTE, false), []);
  tracker.end('a');
  assert.equal(tracker.has('a'), false);
  assert.deepEqual(tracker.check(60 * MINUTE), []);
});

test('setThreshold ignores invalid values and start gives each turn a fresh generation', () => {
  const tracker = new ActivityTracker(20 * MINUTE);
  tracker.setThreshold(Number.NaN);
  tracker.setThreshold(-5);
  const first = tracker.start('a', 0);
  const second = tracker.start('a', 0);
  assert.notEqual(first, second);
  // v2.1.2: the unused `key()` accessor was removed; the generation still reaches
  // callers through start()'s return value and keys every stall alert.
  assert.equal('key' in tracker, false);
  const alert = tracker.check(21 * MINUTE);
  assert.equal(alert.length, 1);
  assert.ok(alert[0].key.includes(second));
});

/**
 * Direct mobile push (v2.3.0) — the single authoritative native-push module of question-push.
 *
 * When "always push to mobile" is enabled, this module read-only reads
 * `$PASEO_HOME/server-id` and `$PASEO_HOME/push-tokens.json` (the same two files the Paseo
 * 0.21.5 daemon's PushTokenStore persists) and POSTs the exact native plugin payload the host
 * itself sends (websocket-server.js sendPluginNotification + push/push-service.js) to the Expo
 * push API. It NEVER writes, creates or modifies any file, and never logs token plaintext.
 *
 * Every missing/invalid precondition and every send failure returns a `fallback` result so the
 * caller repeats once for retryable transport failures and then falls back to the official
 * `server.notifications.send` channel. A muted phone (preferences disabled / plugins disabled /
 * question-push muted) is a deliberate user choice: it also falls back to the official channel
 * instead of bypassing the mute.
 *
 * Zero third-party dependencies: node:crypto, node:fs/promises, node:os, node:path and global
 * fetch only. All injectable (paseoHome / env / fetchImpl / now / createId / timeoutMs / log)
 * for 100% offline deterministic unit tests.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PluginNotificationSendInput } from '@getpaseo/plugin/server';

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_MAX_BATCH_SIZE = 100;
export const EXPO_REQUEST_TIMEOUT_MS = 10_000;
/** Strictly equal to the host plugins/notifications.js truncation limits. */
export const MAX_TITLE_CHARS = 160;
export const MAX_BODY_CHARS = 500;
export const PLUGIN_ID = 'question-push';

// The repo-wide tsc program also loads react-native's globals, whose `class AbortSignal`
// shadows Node's static helpers in the type system only. This module runs on the server
// (Node >= 20), where AbortSignal.timeout / AbortSignal.any exist; alias them with their
// real Node signatures instead of weakening the runtime contract.
const AbortSignalCompat = AbortSignal as unknown as {
  timeout(milliseconds: number): AbortSignal;
  any(signals: AbortSignal[]): AbortSignal;
};

export type DirectMobileFallbackReason =
  | 'no-server-id'
  | 'no-token-file'
  | 'invalid-token-file'
  | 'no-active-tokens'
  | 'all-tokens-muted'
  | 'network-error'
  | 'timeout'
  | 'http-5xx'
  | 'http-4xx'
  | 'invalid-response'
  | 'all-tickets-rejected';

export type DirectMobilePushResult =
  | { status: 'sent'; deliveredCount: number; failedCount: number }
  | { status: 'fallback'; reason: DirectMobileFallbackReason; retryable: boolean };

/**
 * Same resolution as the host paseo-home.js: an explicit PASEO_HOME wins (leading `~/`, `~\`
 * or a bare `~` expands to the home directory); otherwise `<home>/.paseo`.
 */
export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env, homeDir: string = homedir()): string {
  const raw = env.PASEO_HOME?.trim();
  if (!raw) return join(homeDir, '.paseo');
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homeDir, raw.slice(2));
  return raw;
}

/** Byte-for-byte the host plugins/notifications.js truncateText semantics. */
function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const trimmed = text.slice(0, Math.max(0, maxChars - 3)).trimEnd();
  return trimmed.length > 0 ? `${trimmed}...` : text.slice(0, maxChars);
}

type ParsedSubscription = { token: string; expiresAt: number; preferences?: unknown };

/**
 * Mirrors PushTokenStore.loadFromDisk parsing: `subscriptions` entries need a non-empty string
 * token and a string expiresAt with a finite Date.parse; the legacy `tokens` string array is
 * deduplicated and never overrides an existing subscriptions entry (legacy tokens carry no
 * persisted expiry, so the host treats them as freshly renewed — modelled as never-expiring).
 */
function parseTokenFile(parsed: unknown): { subscriptions: ParsedSubscription[] } | { error: 'invalid-token-file' } {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'invalid-token-file' };
  const doc = parsed as Record<string, unknown>;
  const subscriptions: ParsedSubscription[] = [];
  const seen = new Set<string>();
  if (Array.isArray(doc.subscriptions)) {
    for (const value of doc.subscriptions) {
      if (value === null || typeof value !== 'object') continue;
      const candidate = value as Record<string, unknown>;
      if (typeof candidate.token !== 'string' || typeof candidate.expiresAt !== 'string') continue;
      const token = candidate.token.trim();
      const expiresAt = Date.parse(candidate.expiresAt);
      if (!token || !Number.isFinite(expiresAt) || seen.has(token)) continue;
      seen.add(token);
      subscriptions.push({
        token,
        expiresAt,
        preferences: candidate.preferences !== null && typeof candidate.preferences === 'object' ? candidate.preferences : undefined,
      });
    }
  }
  if (Array.isArray(doc.tokens)) {
    for (const value of doc.tokens) {
      if (typeof value !== 'string') continue;
      const token = value.trim();
      if (!token || seen.has(token)) continue;
      seen.add(token);
      subscriptions.push({ token, expiresAt: Number.POSITIVE_INFINITY, preferences: undefined });
    }
  }
  return { subscriptions };
}

/**
 * Plugin-kind delivery semantics of @getpaseo/protocol/notification-preferences
 * (normalizeNotificationPreferences + shouldDeliverNotification): absent preferences use the
 * legacy allow defaults; explicit `enabled: false`, `plugins.enabled: false` or a muted list
 * containing question-push (entries trimmed like the protocol normalizer) exclude the token.
 */
function allowsQuestionPush(preferences: unknown): boolean {
  if (preferences === null || typeof preferences !== 'object') return true;
  const prefs = preferences as Record<string, unknown>;
  if (prefs.enabled === false) return false;
  const plugins = prefs.plugins !== null && typeof prefs.plugins === 'object' ? prefs.plugins as Record<string, unknown> : undefined;
  if (plugins?.enabled === false) return false;
  if (plugins && Array.isArray(plugins.muted)) {
    const muted = plugins.muted.filter((item): item is string => typeof item === 'string').map((item) => item.trim());
    if (muted.includes(PLUGIN_ID)) return false;
  }
  return true;
}

export type DirectMobilePushOptions = {
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  createId?: () => string;
  timeoutMs?: number;
  log?: (message: string) => void;
};

export function createDirectMobilePush(options: DirectMobilePushOptions = {}) {
  const paseoHome = options.paseoHome ?? resolvePaseoHome(options.env ?? process.env);
  // Resolve the global fetch lazily so tests can swap globalThis.fetch after construction.
  const doFetch: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const createId = options.createId ?? randomUUID;
  const timeoutMs = options.timeoutMs ?? EXPO_REQUEST_TIMEOUT_MS;
  const log = options.log ?? (() => {});

  return {
    async send(input: PluginNotificationSendInput, signal?: AbortSignal): Promise<DirectMobilePushResult> {
      // stop() may have landed before this call even starts reading files.
      if (signal?.aborted) return { status: 'fallback', reason: 'network-error', retryable: false };
      let serverId: string;
      try {
        serverId = (await readFile(join(paseoHome, 'server-id'), 'utf8')).trim();
      } catch {
        return { status: 'fallback', reason: 'no-server-id', retryable: false };
      }
      if (!serverId) return { status: 'fallback', reason: 'no-server-id', retryable: false };

      let raw: string;
      try {
        raw = await readFile(join(paseoHome, 'push-tokens.json'), 'utf8');
      } catch {
        return { status: 'fallback', reason: 'no-token-file', retryable: false };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { status: 'fallback', reason: 'invalid-token-file', retryable: false };
      }
      const file = parseTokenFile(parsed);
      if ('error' in file) return { status: 'fallback', reason: 'invalid-token-file', retryable: false };
      const current = now();
      const active = file.subscriptions.filter((entry) => entry.expiresAt > current);
      if (active.length === 0) return { status: 'fallback', reason: 'no-active-tokens', retryable: false };
      const allowed = active.filter((entry) => allowsQuestionPush(entry.preferences));
      // Every phone deliberately muted question-push: respect the user choice and fall back to
      // the official channel (which applies the same preferences plus desktop routing).
      if (allowed.length === 0) return { status: 'fallback', reason: 'all-tokens-muted', retryable: false };

      const notificationId = createId();
      const title = truncateText(input.title.trim(), MAX_TITLE_CHARS);
      const body = truncateText(input.body.trim(), MAX_BODY_CHARS);
      // Field-for-field the host payload: websocket-server.js sendPluginNotification data block
      // + push-service.js message envelope (sound default, priority high).
      const messages = allowed.map(({ token }) => ({
        to: token,
        title,
        body,
        data: {
          kind: 'plugin',
          serverId,
          pluginId: PLUGIN_ID,
          notificationId,
          ...(input.open ? { open: input.open } : {}),
          ...(input.data ? { data: input.data } : {}),
        },
        sound: 'default',
        priority: 'high',
      }));

      let deliveredCount = 0;
      let failedCount = 0;
      const errorCodes = new Set<string>();
      let retryableReason: 'network-error' | 'timeout' | 'http-5xx' | null = null;
      let nonRetryableReason: 'http-4xx' | 'invalid-response' | null = null;

      for (let i = 0; i < messages.length; i += EXPO_MAX_BATCH_SIZE) {
        const batch = messages.slice(i, i + EXPO_MAX_BATCH_SIZE);
        const timeoutSignal = AbortSignalCompat.timeout(timeoutMs);
        const batchSignal = signal ? AbortSignalCompat.any([signal, timeoutSignal]) : timeoutSignal;
        let response: Response;
        try {
          response = await doFetch(EXPO_PUSH_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(batch),
            signal: batchSignal,
          });
        } catch (error) {
          if (signal?.aborted) {
            // stop() cancelled the in-flight request: the caller is stopped and sends nothing.
            return { status: 'fallback', reason: 'network-error', retryable: false };
          }
          const name = error instanceof Error ? error.name : '';
          retryableReason ??= name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network-error';
          continue;
        }
        if (response.status === 429 || response.status >= 500) {
          retryableReason ??= 'http-5xx';
          continue;
        }
        if (!response.ok) {
          nonRetryableReason ??= 'http-4xx';
          continue;
        }
        let result: unknown;
        try {
          result = await response.json();
        } catch {
          nonRetryableReason ??= 'invalid-response';
          continue;
        }
        const tickets = (result as { data?: unknown } | null)?.data;
        if (!Array.isArray(tickets) || tickets.length !== batch.length) {
          nonRetryableReason ??= 'invalid-response';
          if (!Array.isArray(tickets)) continue;
        }
        for (const ticket of tickets) {
          if (ticket !== null && typeof ticket === 'object' && (ticket as { status?: unknown }).status === 'ok') {
            deliveredCount += 1;
          } else if (ticket !== null && typeof ticket === 'object' && (ticket as { status?: unknown }).status === 'error') {
            failedCount += 1;
            const code = (ticket as { details?: { error?: unknown } }).details?.error;
            // Redacted diagnostics only: never any token plaintext.
            if (typeof code === 'string') errorCodes.add(code);
          } else {
            nonRetryableReason ??= 'invalid-response';
          }
        }
      }

      if (deliveredCount > 0) {
        if (failedCount > 0) {
          log(`Direct mobile push partial failure; failed=${failedCount}; codes=${[...errorCodes].join(',') || 'unknown'}`);
        }
        return { status: 'sent', deliveredCount, failedCount };
      }
      if (failedCount > 0) return { status: 'fallback', reason: 'all-tickets-rejected', retryable: false };
      if (nonRetryableReason) return { status: 'fallback', reason: nonRetryableReason, retryable: false };
      if (retryableReason) return { status: 'fallback', reason: retryableReason, retryable: true };
      return { status: 'fallback', reason: 'invalid-response', retryable: false };
    },
  };
}

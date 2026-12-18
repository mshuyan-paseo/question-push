import { createHash } from 'node:crypto';
import type { PluginNotificationSendInput, PluginNotificationSendResult } from '@getpaseo/plugin/server';
import { notificationBody, plainPreview, type NotificationRequest } from './content.ts';
import { isSupportedNotificationKind } from '../shared/preferences.ts';
import type { DirectMobilePushResult } from './mobile-push.ts';

export type NotifyAgent = {
  id: string; workspaceId: string | null; title: string | null;
  parentAgentId?: string | null; background?: boolean;
  labels?: Readonly<Record<string, unknown>> | null;
};
export type NotifyEvent = { agent: NotifyAgent; request: NotificationRequest };

/**
 * Label keys that mark a worker session. `dsh-orchestrator.role` is written by
 * dsh-orchestrator on its worker sessions; `role` is a legacy defensive key.
 * `orchestrator.role` is a RESERVED defensive key with no current writer:
 * cross-host-orchestrator only reads it, never writes it. Child-session exclusion is
 * authoritative via the parent labels (`paseo.parent-agent-id` / `paseo.parent-server-id`)
 * checked above; the role keys are an extra defensive layer only.
 */
const CHILD_ROLE_LABEL_KEYS = ['dsh-orchestrator.role', 'role', 'orchestrator.role'] as const;
const CHILD_ROLE_VALUE = /^(worker|subagent|sub-agent|child)$/i;

export function isMainAgent(agent: Pick<NotifyAgent, 'parentAgentId' | 'labels' | 'background'>): boolean {
  if (agent.background === true) return false;
  const directParent = typeof agent.parentAgentId === 'string' ? agent.parentAgentId.trim() : '';
  if (directParent) return false;
  const labelParent = agent.labels?.['paseo.parent-agent-id'];
  if (typeof labelParent === 'string' && labelParent.trim()) return false;
  const labelServer = agent.labels?.['paseo.parent-server-id'];
  if (typeof labelServer === 'string' && labelServer.trim()) return false;
  for (const key of CHILD_ROLE_LABEL_KEYS) {
    const role = agent.labels?.[key];
    if (typeof role === 'string' && CHILD_ROLE_VALUE.test(role.trim())) return false;
  }
  return true;
}

/** The host rejects keys longer than 128 characters (plugin notification runtime contract). */
const MAX_KEY_CHARS = 128;

/**
 * Dedup key = event kind + agent id + turn/incident fingerprint. The host drops identical
 * keys within 60 s per agent, so distinct turns, errors and stall incidents keep distinct
 * keys while a repeated delivery of the same event is absorbed. Overlong ids collapse to a
 * stable hash so the key always satisfies the host limit.
 */
export function notificationKey(kind: string, agentId: string, requestId: string): string {
  const key = `qp:${kind}:${agentId}:${requestId}`;
  if (key.length <= MAX_KEY_CHARS) return key;
  return `qp:${kind}:${createHash('sha1').update(`${agentId}:${requestId}`).digest('hex').slice(0, 32)}`;
}

/** Short stable fingerprint of an error body, so different failures never share a key. */
export function errorFingerprint(message: string): string {
  return createHash('sha1').update(message).digest('hex').slice(0, 12);
}

/** How long to wait before the single repeat of a send that threw, which is typically a channel reconnecting. */
export const SEND_RETRY_DELAY_MS = 3000;

export function createNotifier(options: {
  send: (input: PluginNotificationSendInput) => Promise<PluginNotificationSendResult>;
  log: (message: string) => void;
  isEnabled?: (event: NotifyEvent) => Promise<boolean>;
  retryDelayMs?: number;
  /** v2.3.0 optional direct-to-phone channel; absent keeps the original contract 100%. */
  directMobile?: {
    isEnabled: (event: NotifyEvent) => Promise<boolean>;
    send: (input: PluginNotificationSendInput, signal?: AbortSignal) => Promise<DirectMobilePushResult>;
  };
}) {
  const handled = new Set<string>();
  const inFlight = new Set<string>();
  const skipped = new Set<string>();
  // In-flight direct-push requests, aborted at once by stop().
  const directControllers = new Set<AbortController>();
  let stopped = false;
  const remember = (key: string) => {
    handled.add(key);
    if (handled.size > 2000) handled.delete(handled.values().next().value!);
  };
  const skip = (key: string, reason: 'delegated-agent') => {
    if (skipped.has(key)) return;
    skipped.add(key);
    if (skipped.size > 2000) skipped.delete(skipped.values().next().value!);
    options.log(`Skipped subagent notification; reason=${reason}; agent=${key.split(':', 1)[0]}; request=${key.slice(key.indexOf(':') + 1)}`);
  };
  return {
    async notify(event: NotifyEvent) {
      // The plugin's own single-event dedup, independent of the host's per-agent 60-second `key`
      // window. Any final outcome, including a focused suppression (which leaves the host key
      // unused), marks the event handled: the same turn must not be pushed later just because the
      // user stopped looking at the session. `remember` below runs for every final outcome.
      const dedupKey = `${event.agent.id}:${event.request.id}`;
      if (stopped || !event.agent.workspaceId || handled.has(dedupKey) || inFlight.has(dedupKey)) return;
      if (!isMainAgent(event.agent)) {
        skip(dedupKey, 'delegated-agent');
        return;
      }
      if (!isSupportedNotificationKind(event.request.kind)) return;
      inFlight.add(dedupKey);
      try {
        if (options.isEnabled && !(await options.isEnabled(event))) return;
        if (stopped) return;
        const kind = event.request.kind;
        const title = kind === 'error' ? 'Paseo：会话执行失败'
          : kind === 'stalled' ? `Paseo：${event.request.label || '20 分钟'}无进展`
          : 'Paseo：会话已结束';
        const input: PluginNotificationSendInput = {
          title: plainPreview(title, 100),
          body: notificationBody(event.agent.title, event.request),
          key: notificationKey(kind, event.agent.id, event.request.id),
          open: { type: 'agent', agentId: event.agent.id },
          data: { kind },
        };
        // v2.3.0 direct mobile push: when enabled, deliver the native plugin payload straight to
        // the phone (the module read-only reads the host token files). A successful direct
        // delivery is final — the official channel is skipped so the phone never gets a
        // duplicate. A retryable transport failure repeats once; any final fallback continues
        // into the official channel below with its full original retry/logging/dedup semantics.
        if (options.directMobile && !stopped && await options.directMobile.isEnabled(event)) {
          if (stopped) return;
          const controller = new AbortController();
          directControllers.add(controller);
          let res: DirectMobilePushResult;
          try {
            res = await options.directMobile.send(input, controller.signal);
          } finally {
            directControllers.delete(controller);
          }
          if (res.status === 'fallback' && res.retryable && !stopped) {
            options.log(`Direct mobile push failed (${res.reason}); repeating once; agent=${event.agent.id}; request=${event.request.id}`);
            await new Promise<void>((resolve) => setTimeout(resolve, options.retryDelayMs ?? SEND_RETRY_DELAY_MS));
            if (!stopped) {
              const retryController = new AbortController();
              directControllers.add(retryController);
              try {
                res = await options.directMobile.send(input, retryController.signal);
              } finally {
                directControllers.delete(retryController);
              }
            }
          }
          if (stopped) return;
          if (res.status === 'sent') {
            remember(dedupKey);
            options.log(`Delivered ${kind} notification via direct mobile push; delivered=${res.deliveredCount}; failed=${res.failedCount}; agent=${event.agent.id}; request=${event.request.id}`);
            return;
          }
          options.log(`Direct mobile push fallback (${res.reason}); using host channel; kind=${kind}; agent=${event.agent.id}; request=${event.request.id}`);
        }
        // A send that throws is given one quiet repeat, since the channel may be reconnecting. A result
        // such as deduplicated or rate_limited is the host's final answer and is never retried, and a
        // repeat that fails again ends the event, so no event can bombard the phone.
        const result = await options.send(input).catch(async (error: unknown) => {
          if (stopped) throw error;
          options.log(`Delivery failed; repeating once; agent=${event.agent.id}; request=${event.request.id}`);
          await new Promise<void>((resolve) => setTimeout(resolve, options.retryDelayMs ?? SEND_RETRY_DELAY_MS));
          if (stopped) throw error;
          return options.send(input);
        });
        // Every outcome is final: deduplicated/rate_limited are logged, never retried, and a
        // failed repeat is not attempted again either. A focused suppression is final for this
        // event too, even though it consumes no host dedup key.
        remember(dedupKey);
        if (result.status === 'sent') {
          options.log(`Delivered ${kind} notification; agent=${event.agent.id}; request=${event.request.id}`);
        } else if (result.status === 'suppressed') {
          options.log(`Notification suppressed; reason=${result.reason}; kind=${kind}; agent=${event.agent.id}; request=${event.request.id}`);
        } else {
          options.log(`Notification ${result.status}; kind=${kind}; agent=${event.agent.id}; request=${event.request.id}`);
        }
      } catch {
        remember(dedupKey);
        options.log(`Delivery failed; agent=${event.agent.id}; request=${event.request.id}`);
      } finally {
        inFlight.delete(dedupKey);
      }
    },
    stop() {
      stopped = true;
      for (const controller of directControllers) controller.abort();
      directControllers.clear();
    },
  };
}

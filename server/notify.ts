import { createHash } from 'node:crypto';
import type { PluginNotificationSendInput, PluginNotificationSendResult } from '@getpaseo/plugin/server';
import { notificationBody, plainPreview, type NotificationRequest } from './content.ts';
import { isSupportedNotificationKind } from '../shared/preferences.ts';

export type NotifyAgent = {
  id: string; workspaceId: string | null; title: string | null;
  parentAgentId?: string | null; background?: boolean;
  labels?: Readonly<Record<string, unknown>> | null;
};
export type NotifyEvent = { agent: NotifyAgent; request: NotificationRequest };

const CHILD_ROLE_LABEL_KEYS = ['dsh-orchestrator.role', 'cross-host-orchestrator.role', 'role'] as const;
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

export function createNotifier(options: {
  send: (input: PluginNotificationSendInput) => Promise<PluginNotificationSendResult>;
  log: (message: string) => void;
  isEnabled?: (event: NotifyEvent) => Promise<boolean>;
}) {
  const handled = new Set<string>();
  const inFlight = new Set<string>();
  const skipped = new Set<string>();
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
          : `Paseo：${event.request.label || '会话'}已结束`;
        const result = await options.send({
          title: plainPreview(title, 100),
          body: notificationBody(event.agent.title, event.request),
          key: notificationKey(kind, event.agent.id, event.request.id),
          open: { type: 'agent', agentId: event.agent.id },
          data: { kind },
        });
        // Every outcome is final: deduplicated/rate_limited are logged, never retried, and a
        // failed send is not re-attempted either, so no event can bombard the phone.
        remember(dedupKey);
        if (result.status === 'sent') {
          options.log(`Delivered ${kind} notification; agent=${event.agent.id}; request=${event.request.id}`);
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
    stop() { stopped = true; },
  };
}

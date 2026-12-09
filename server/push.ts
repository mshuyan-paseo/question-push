import { notificationBody, plainPreview, type NotificationRequest } from './content.ts';
import { isSupportedNotificationKind } from '../shared/preferences.ts';

type QuestionEvent = {
  agent: { id: string; workspaceId: string | null; title: string | null; parentAgentId?: string | null; background?: boolean; labels?: Readonly<Record<string, unknown>> | null };
  request: NotificationRequest;
};
type PushMessage = {
  to: string; title: string; body: string; sound: 'default';
  data: { serverId: string; workspaceId: string; agentId: string; reason: 'permission' | 'finished' | 'error' };
};

const CHILD_ROLE_LABEL_KEYS = ['dsh-orchestrator.role', 'cross-host-orchestrator.role', 'role'] as const;
const CHILD_ROLE_VALUE = /^(worker|subagent|sub-agent|child)$/i;

export function isMainAgent(agent: Pick<QuestionEvent['agent'], 'parentAgentId' | 'labels' | 'background'>): boolean {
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

const SUBAGENT_KEYS = new Set([
  'subagent',
  'subagentid',
  'subagenttype',
  'parentagentid',
  'parentsessionid',
]);

/** Provider subagents can ask through their parent session; structured markers identify those requests. */
export function isSubagentRequest(request: NotificationRequest): boolean {
  const seen = new Set<object>();
  const inspect = (value: unknown, depth: number): boolean => {
    if (depth > 6 || value === null || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(item => inspect(item, depth + 1));
    return Object.entries(value).some(([key, child]) => {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (SUBAGENT_KEYS.has(normalized) && child !== null && child !== undefined && child !== '') return true;
      if (normalized === 'role' && typeof child === 'string' && /^(subagent|sub-agent|child)$/i.test(child.trim())) return true;
      return inspect(child, depth + 1);
    });
  };
  return inspect(request.metadata, 0) || inspect(request.input, 0) || inspect(request.detail, 0);
}

export function activeTokens(data: unknown, now: number): string[] {
  if (!data || typeof data !== 'object' || !('subscriptions' in data) || !Array.isArray(data.subscriptions)) return [];
  return [...new Set(data.subscriptions.filter((s: unknown): s is { token: string; expiresAt: string } => {
    if (!s || typeof s !== 'object' || !('token' in s) || !('expiresAt' in s)) return false;
    return typeof s.token === 'string' && s.token.length > 0 && typeof s.expiresAt === 'string' && Date.parse(s.expiresAt) > now;
  }).map(s => s.token))];
}

export async function deliverExpo(messages: PushMessage[], options: {
  fetcher?: typeof fetch;
  pause?: (ms: number) => Promise<void>;
} = {}): Promise<void> {
  const fetcher = options.fetcher || fetch;
  const pause = options.pause || ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let i = 0; i < messages.length; i += 100) {
    let batch = messages.slice(i, i + 100);
    for (let attempt = 0; attempt < 3; attempt++) {
      let permanent = false;
      try {
        const response = await fetcher('https://exp.host/--/api/v2/push/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(batch), signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
          permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
          throw new Error(`Expo HTTP ${response.status}`);
        }
        const result = await response.json() as { data?: { status: string; details?: { error?: string } }[] };
        if (!Array.isArray(result.data) || result.data.length !== batch.length) throw new Error('Invalid Expo response');
        const rejected = result.data.filter(ticket => ticket.status !== 'ok');
        const isPermanent = (ticket: { details?: { error?: string } }) => ['DeviceNotRegistered', 'InvalidCredentials', 'MessageTooBig'].includes(ticket.details?.error || '');
        const failures = batch.filter((_, index) => result.data![index].status !== 'ok' && !isPermanent(result.data![index]));
        if (!rejected.length) break;
        if (!failures.length) { permanent = true; throw new Error(`Expo rejected ${rejected.length} notification(s)`); }
        batch = failures;
        throw new Error(`Expo rejected ${failures.length} notification(s)`);
      } catch (error) {
        if (permanent || attempt === 2) throw error;
        await pause((attempt + 1) * 1000);
      }
    }
  }
}

export function createQuestionNotifier(options: {
  serverId: string;
  loadTokens: () => Promise<string[]>;
  deliver: (messages: PushMessage[]) => Promise<void>;
  log: (message: string) => void;
  isEnabled?: (event: QuestionEvent) => Promise<boolean>;
}) {
  const sent = new Set<string>();
  const inFlight = new Set<string>();
  const skipped = new Set<string>();
  let stopped = false;
  const skip = (key: string, reason: 'delegated-agent' | 'subagent-request') => {
    if (skipped.has(key)) return;
    skipped.add(key);
    if (skipped.size > 2000) skipped.delete(skipped.values().next().value!);
    options.log(`Skipped subagent notification; reason=${reason}; agent=${key.split(':', 1)[0]}; request=${key.slice(key.indexOf(':') + 1)}`);
  };
  return {
    async notify(event: QuestionEvent) {
      const key = `${event.agent.id}:${event.request.id}`;
      if (stopped || !event.agent.workspaceId || sent.has(key) || inFlight.has(key)) return;
      if (!isMainAgent(event.agent)) {
        skip(key, 'delegated-agent');
        return;
      }
      if (isSubagentRequest(event.request)) {
        skip(key, 'subagent-request');
        return;
      }
      if (!isSupportedNotificationKind(event.request.kind)) return;
      inFlight.add(key);
      try {
        if (options.isEnabled && !(await options.isEnabled(event))) return;
        const tokens = await options.loadTokens();
        if (stopped || !tokens.length) return;
        const isQuestion = event.request.kind === 'question';
        const isFinished = event.request.kind === 'finished';
        const kind = event.request.kind;
        const title = kind === 'error' ? 'Paseo：会话执行失败'
          : kind === 'stalled' ? `Paseo：${event.request.label || '20 分钟'}无进展`
          : isFinished ? `Paseo：${event.request.label || '会话'}已结束`
          : isQuestion ? 'Paseo：有问题等你回答' : 'Paseo：会话等待你确认';
        const body = notificationBody(event.agent.title, event.request);
        const reason = isFinished ? 'finished' : kind === 'error' || kind === 'stalled' ? 'error' : 'permission';
        await options.deliver(tokens.map(to => ({
          to, title: plainPreview(title, 100), body, sound: 'default',
          data: { serverId: options.serverId, workspaceId: event.agent.workspaceId!, agentId: event.agent.id, reason },
        })));
        sent.add(key);
        if (sent.size > 2000) sent.delete(sent.values().next().value!);
        options.log(`Delivered ${kind} notification; agent=${event.agent.id}; request=${event.request.id}`);
      } catch {
        // Never log Expo response bodies or token-store contents.
        options.log(`Delivery failed; agent=${event.agent.id}; request=${event.request.id}`);
      } finally {
        inFlight.delete(key);
      }
    },
    stop() { stopped = true; },
  };
}

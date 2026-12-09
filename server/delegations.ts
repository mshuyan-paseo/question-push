import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collectAllAgentPages, type AgentListFn } from './agents.ts';

/** Minimal agent shape needed to spot a running local child; a subset of `paseo.agents.list()` entries. */
export type DelegationAgentEntry = {
  agent: {
    id?: string;
    archivedAt?: string | null;
    status: string;
    labels?: Readonly<Record<string, string>> | null;
  };
};

export type PendingDelegations = {
  pending: boolean;
  source: 'none' | 'finish-subscription' | 'local-child';
  childIds: string[];
};

const errorCode = (error: unknown): string => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'unknown';
};

const isActiveLocalChild = (agent: DelegationAgentEntry['agent'], callerAgentId: string): boolean =>
  !agent.archivedAt
  && agent.labels?.['paseo.parent-agent-id']?.trim() === callerAgentId
  && (agent.status === 'running' || agent.status === 'initializing');

/**
 * Reads the daemon's finish-subscriptions.json and returns the deduplicated child agent ids
 * whose completion callback is owed to `callerAgentId`. Covers cross-host children and local
 * children created with notifyOnFinish. Any read/parse problem fails open to [] so a transient
 * file error can never silence a normal main session.
 */
export async function readPendingDelegationIds(
  paseoHome: string,
  callerAgentId: string,
  log?: (msg: string) => void,
): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(join(paseoHome, 'finish-subscriptions.json'), 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') log?.(`finish-subscriptions read failed; code=${errorCode(error)}`);
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.('finish-subscriptions parse failed; ignoring file');
    return [];
  }
  if (!Array.isArray(parsed)) {
    log?.('finish-subscriptions is not an array; ignoring file');
    return [];
  }
  const childIds = new Set<string>();
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const caller = (item as Record<string, unknown>).callerAgentId;
    const child = (item as Record<string, unknown>).childAgentId;
    if (typeof caller !== 'string' || caller.trim() === '') continue;
    if (typeof child !== 'string' || child.trim() === '') continue;
    if (caller === callerAgentId) childIds.add(child);
  }
  return [...childIds];
}

/** True when `entries` contains a non-archived local child of `callerAgentId` that is still running or initializing. */
export function hasActiveLocalChildAgent(entries: readonly DelegationAgentEntry[], callerAgentId: string): boolean {
  return entries.some(({ agent }) => isActiveLocalChild(agent, callerAgentId));
}

/**
 * Detects whether a main session is still waiting for delegated children.
 * The on-disk finish-subscriptions check is O(1) and already covers every cross-host child and
 * every local child with notifyOnFinish; only when it is empty do we fall back to agents.list()
 * to catch local running children created with notifyOnFinish: false. A failing list() fails open.
 */
export async function hasPendingDelegations(options: {
  paseoHome: string;
  callerAgentId: string;
  listAgents?: AgentListFn<DelegationAgentEntry>;
  log?: (msg: string) => void;
}): Promise<PendingDelegations> {
  const childIds = await readPendingDelegationIds(options.paseoHome, options.callerAgentId, options.log);
  if (childIds.length > 0) return { pending: true, source: 'finish-subscription', childIds };
  if (options.listAgents) {
    try {
      const entries = await collectAllAgentPages(options.listAgents);
      if (hasActiveLocalChildAgent(entries, options.callerAgentId)) {
        const localIds = [...new Set(entries
          .filter(({ agent }) => isActiveLocalChild(agent, options.callerAgentId) && typeof agent.id === 'string' && agent.id.trim() !== '')
          .map(({ agent }) => agent.id as string))];
        return { pending: true, source: 'local-child', childIds: localIds };
      }
    } catch (error) {
      options.log?.(`agents.list failed during delegation check; code=${errorCode(error)}`);
      return { pending: false, source: 'none', childIds: [] };
    }
  }
  return { pending: false, source: 'none', childIds: [] };
}
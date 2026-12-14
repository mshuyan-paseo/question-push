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

/** The only part of the parent snapshot this check needs: the host's official waiting count. */
export type ParentAgentSnapshot = { waitingOn?: number | null } | null;

/** Minimal parent-agent handle: current() reads the cached snapshot, refresh() asks the daemon. */
export type ParentAgentHandle = {
  current(): ParentAgentSnapshot;
  refresh?(): Promise<{ agent: ParentAgentSnapshot } | null>;
};

export type PendingDelegations = {
  pending: boolean;
  source: 'none' | 'waiting-on' | 'local-child';
  /** Running local children found by the list fallback; empty for a host waiting-on count. */
  childIds: string[];
  /** The host's numeric waitingOn count, when the snapshot carried one. */
  waitingOn?: number;
};

export type WaitingOnReading = {
  waitingOn?: number;
  /** `refresh` is a live daemon snapshot; `cached` is the handle.current() fallback. */
  from: 'refresh' | 'cached';
};

const ACTIVE_STATUSES = new Set(['running', 'initializing']);

const errorCode = (error: unknown): string => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'unknown';
};

const numericWaitingOn = (snapshot: ParentAgentSnapshot): number | undefined =>
  typeof snapshot?.waitingOn === 'number' && Number.isFinite(snapshot.waitingOn) ? snapshot.waitingOn : undefined;

const isActiveLocalChild = (agent: DelegationAgentEntry['agent'], callerAgentId: string): boolean =>
  !agent.archivedAt
  && agent.labels?.['paseo.parent-agent-id']?.trim() === callerAgentId
  && ACTIVE_STATUSES.has(agent.status);

/**
 * Reads the host's official `waitingOn` count for a main session. The live `refresh()` snapshot
 * wins because it includes background tasks, PR monitors and both local and cross-host child
 * sessions. When the refresh throws, the cached `current()` snapshot is used instead: a transient
 * RPC failure must never prevent a normal completion alert (fail-open). The failure is logged
 * without any message content.
 */
export async function readParentWaitingOn(
  handle: ParentAgentHandle,
  options: { agentId: string; log?: (msg: string) => void },
): Promise<WaitingOnReading> {
  if (typeof handle.refresh === 'function') {
    try {
      const refreshed = await handle.refresh();
      if (refreshed?.agent) return { waitingOn: numericWaitingOn(refreshed.agent), from: 'refresh' };
    } catch (error) {
      options.log?.(`parent waitingOn refresh failed; agent=${options.agentId}; code=${errorCode(error)}; using cached snapshot`);
    }
  }
  return { waitingOn: numericWaitingOn(handle.current()), from: 'cached' };
}

/** True when `entries` contains a non-archived local child of `callerAgentId` that is still running or initializing. */
export function hasActiveLocalChildAgent(entries: readonly DelegationAgentEntry[], callerAgentId: string): boolean {
  return entries.some(({ agent }) => isActiveLocalChild(agent, callerAgentId));
}

/**
 * Detects whether a main session is still waiting for work it started. The host's official
 * `waitingOn` count is authoritative: a positive count covers background tasks, PR monitors and
 * pending local and cross-host child sessions. Only when it is absent or zero does the plugin
 * fall back to every page of `paseo.agents.list()`; that catches a locally running child the host
 * count does not expose (a local child that is not counted in the host's `waitingOn`). Both reads fail
 * open: a failed snapshot read falls back to the cached snapshot, and a failed list simply stops
 * the fallback from suppressing the parent.
 */
export async function hasPendingDelegations(options: {
  callerAgentId: string;
  handle?: ParentAgentHandle;
  listAgents?: AgentListFn<DelegationAgentEntry>;
  log?: (msg: string) => void;
}): Promise<PendingDelegations> {
  const { log } = options;
  let waitingOn: number | undefined;
  if (options.handle) {
    const reading = await readParentWaitingOn(options.handle, { agentId: options.callerAgentId, log });
    waitingOn = reading.waitingOn;
  }
  if (waitingOn !== undefined && waitingOn > 0) {
    return { pending: true, source: 'waiting-on', childIds: [], waitingOn };
  }

  let entries: readonly DelegationAgentEntry[] | undefined;
  if (options.listAgents) {
    const listAgents = options.listAgents;
    // The daemon's default discovery hides background agents; a running background
    // child would otherwise be missed. Ask for background agents explicitly on every
    // page (fetch_agents_request filter) and rely on status to judge whether each
    // child has ended. Archived children are NOT requested: an archived child is never
    // an active local child (isActiveLocalChild rejects archivedAt), so pulling up to
    // 10,000 archived records per check only to discard them was pure overhead.
    const listAllStates: AgentListFn<DelegationAgentEntry> = (pageOptions) => listAgents({
      ...pageOptions,
      filter: { ...pageOptions?.filter, includeBackground: true },
    });
    try {
      entries = await collectAllAgentPages(listAllStates);
    } catch (error) {
      log?.(`agents.list failed during delegation check; code=${errorCode(error)}`);
    }
  }
  if (entries) {
    const localIds = [...new Set(entries
      .filter(({ agent }) => isActiveLocalChild(agent, options.callerAgentId) && typeof agent.id === 'string' && agent.id.trim() !== '')
      .map(({ agent }) => agent.id as string))];
    if (localIds.length > 0) {
      return { pending: true, source: 'local-child', childIds: localIds, ...(waitingOn !== undefined ? { waitingOn } : {}) };
    }
  }
  return { pending: false, source: 'none', childIds: [], ...(waitingOn !== undefined ? { waitingOn } : {}) };
}

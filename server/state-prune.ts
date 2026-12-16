/**
 * Per-agent bookkeeping containers. endedAgents/revisions/pendingCompletions only ever hold
 * MAIN sessions (child sessions return before any of them is written). turnEpochs and
 * lastStartedTurnId are written synchronously for EVERY agent (main, child and background),
 * so the caller must supply an authoritative set that includes background agents
 * (`filter.includeBackground`); only ids absent from that set are dead keys (A-P1-2).
 */
export type AgentStateContainers = {
  endedAgents: Set<string>;
  revisions: Map<string, number>;
  pendingCompletions: Map<string, unknown>;
  turnEpochs: Map<string, number>;
  lastStartedTurnId: Map<string, string>;
};

/**
 * Releases the entries of every container whose agent id is not in `existing`, the
 * authoritative set of sessions the daemon still has (a complete `paseo.agents.list()` walk
 * including background agents). Returns the removed ids. Pure: no host reads, no logging —
 * the caller decides both.
 */
export function pruneMissingAgentState(containers: AgentStateContainers, existing: ReadonlySet<string>): string[] {
  const removed: string[] = [];
  for (const id of [...containers.endedAgents]) if (!existing.has(id)) { containers.endedAgents.delete(id); removed.push(id); }
  for (const id of [...containers.revisions.keys()]) if (!existing.has(id)) { containers.revisions.delete(id); removed.push(id); }
  for (const id of [...containers.pendingCompletions.keys()]) if (!existing.has(id)) { containers.pendingCompletions.delete(id); removed.push(id); }
  for (const id of [...containers.turnEpochs.keys()]) if (!existing.has(id)) { containers.turnEpochs.delete(id); removed.push(id); }
  for (const id of [...containers.lastStartedTurnId.keys()]) if (!existing.has(id)) { containers.lastStartedTurnId.delete(id); removed.push(id); }
  return removed;
}

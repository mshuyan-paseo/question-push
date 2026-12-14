/**
 * Per-agent bookkeeping containers that only ever hold MAIN sessions (child sessions return
 * before any of them is written), so a default `paseo.agents.list()` walk — which hides
 * background agents but never main ones — is an authoritative "still exists" set for them.
 */
export type AgentStateContainers = {
  endedAgents: Set<string>;
  revisions: Map<string, number>;
  pendingCompletions: Map<string, unknown>;
};

/**
 * Releases the entries of every container whose agent id is not in `existing`, the
 * authoritative set of sessions the daemon still has (a complete `paseo.agents.list()` walk).
 * Returns the removed ids. Pure: no host reads, no logging — the caller decides both.
 */
export function pruneMissingAgentState(containers: AgentStateContainers, existing: ReadonlySet<string>): string[] {
  const removed: string[] = [];
  for (const id of [...containers.endedAgents]) if (!existing.has(id)) { containers.endedAgents.delete(id); removed.push(id); }
  for (const id of [...containers.revisions.keys()]) if (!existing.has(id)) { containers.revisions.delete(id); removed.push(id); }
  for (const id of [...containers.pendingCompletions.keys()]) if (!existing.has(id)) { containers.pendingCompletions.delete(id); removed.push(id); }
  return removed;
}

type Attention = { agentId: string; kind: 'stalled'; key: string };
type Activity = { generation: number; lastOutput: number; pending: Set<string>; stalled: boolean; incidents: number };

/** Output-based watchdog. Waiting for a human is not considered a stall. */
export class ActivityTracker {
  private states = new Map<string, Activity>();
  private generation = 0;
  private threshold: number;
  constructor(threshold: number) { this.threshold = threshold; }
  setThreshold(threshold: number) { if (Number.isFinite(threshold) && threshold > 0) this.threshold = threshold; }
  start(agentId: string, now: number): string {
    const generation = ++this.generation;
    this.states.set(agentId, { generation, lastOutput: now, pending: new Set(), stalled: false, incidents: 0 });
    return String(generation);
  }
  key(agentId: string) { return this.states.get(agentId)?.generation.toString(); }
  has(agentId: string) { return this.states.has(agentId); }
  pause(agentId: string, requestId: string) { this.states.get(agentId)?.pending.add(requestId); }
  resume(agentId: string, requestId: string, now: number) {
    const state = this.states.get(agentId);
    if (!state) return;
    if (state.pending.delete(requestId)) {
      state.lastOutput = now;
      state.stalled = false;
    }
  }
  syncPending(agentId: string, requestIds: string[], now: number) {
    const state = this.states.get(agentId);
    if (!state) return;
    const previous = [...state.pending].filter(id => id !== '@observation');
    for (const id of previous) if (!requestIds.includes(id)) state.pending.delete(id);
    for (const id of requestIds) state.pending.add(id);
    if (previous.length && !requestIds.length) {
      state.lastOutput = now;
      state.stalled = false;
    }
  }
  observe(agentId: string, now: number) {
    const state = this.states.get(agentId);
    if (!state) return;
    state.lastOutput = now;
    state.stalled = false;
  }
  end(agentId: string) { this.states.delete(agentId); }
  check(now: number, enabled = true): Attention[] {
    const result: Attention[] = [];
    if (!enabled) return result;
    for (const [agentId, state] of this.states) {
      if (state.pending.size || state.stalled || now - state.lastOutput < this.threshold) continue;
      state.stalled = true;
      state.incidents++;
      result.push({ agentId, kind: 'stalled', key: `${state.generation}:stalled:${state.incidents}` });
    }
    return result;
  }
}

import type { PluginServerContext, PluginHookAgent, PluginHookContext } from '@getpaseo/plugin/server';
import { randomUUID } from 'node:crypto';
import { createNotifier, errorFingerprint, isMainAgent, type NotifyAgent } from './server/notify.ts';
import { hasPendingDelegations, type PendingDelegations } from './server/delegations.ts';
import { collectAllAgentPages } from './server/agents.ts';
import { pruneMissingAgentState } from './server/state-prune.ts';
import { ActivityTracker } from './server/activity.ts';
import { currentTurnItems } from './server/operations.ts';
import { latestReply, latestOutput, plainPreview } from './server/content.ts';
import { notificationPreferences } from './shared/settings.ts';
import { notificationAllowed } from './shared/preferences.ts';

export default function contribute(server: PluginServerContext) {
  // Delegation suppression reads the official agent snapshot (`waitingOn`) and the public agent
  // list; no daemon-private files are read. Push delivery goes through server.notifications; no
  // push tokens or server id are read.
  const preferences = server.registerSettings(notificationPreferences);
  const log = (message: string) => console.log(`[question-push] ${message}`);
  // One suppression log shape for both call sites: the host count when it decided, otherwise the
  // running local child ids that kept the parent suppressed.
  const delegationDetail = (delegations: PendingDelegations): string => delegations.source === 'waiting-on'
    ? `waitingOn=${delegations.waitingOn}`
    : `children=${delegations.childIds.map((id) => id.slice(0, 8)).join(',')}`;
  const notifier = createNotifier({
    send: (input) => server.notifications.send(input),
    log,
    isEnabled: async (event) => {
      const state = await preferences.read();
      return state.status === 'ready' && notificationAllowed(state.values, event.request);
    },
  });
  const tracker = new ActivityTracker(20 * 60 * 1000);
  const updateThreshold = (state: Awaited<ReturnType<typeof preferences.read>>) => {
    if (state.status === 'ready') tracker.setThreshold(state.values.stallMinutes * 60000);
  };
  const removePreferencesListener = preferences.subscribe(updateThreshold);
  void preferences.read().then(updateThreshold).catch(() => {});
  type WatchedState = { agent: NotifyAgent; context: PluginHookContext; unsubscribe: () => void; lastOutput: string; preview: string; historySignature: string; polling: boolean; subscriptionHealthy: boolean };
  const watched = new Map<string, WatchedState>();
  // Notification dedup keys align with the host's turn identity instead of any shared state
  // written by other hooks (A4-F1 rework, main-control approved rule):
  // - a non-null event.turnId IS the host's turn identity (lifecycle.d.ts:164-168 reads turns by
  //   turnId; the daemon guarantees turn_started always carries one, agent-manager.js:228-231);
  // - a null terminal only happens when no turn is active (agent-manager.js:232-236), i.e. a
  //   late/duplicate terminal of the just-settled turn, so it attributes to the last started
  //   turnId and is correctly deduped against that turn's own notification;
  // - with neither available, an instance-unique key (nonce + synchronous epoch) prefers
  //   over-push to swallowing. The plugin does not promise stronger uniqueness than the host.
  // INSTANCE_NONCE is generated once per contribute(). Release paths (A-P1-2 fix):
  // - turnEpochs / lastStartedTurnId are written synchronously for EVERY agent (main and child).
  //   agent.close.after releases them via forgetClosedTurnState() for main AND child sessions,
  //   guarded by the turn epoch so a turn reopened during the identity await keeps its state;
  //   agent.archive.after releases them via forgetAgent() for every agent.
  // - endedAgents / revisions deliberately survive close.after (they block a stale bootstrap
  //   re-watch) and are released by the next turn.before, by archive.after (forgetAgent), or by
  //   the periodic prune; pendingCompletions is dropped on close/archive and by forgetAgent.
  // - sessions deleted without a close event are released by the periodic prune of the 30s tick
  //   (v2.1.4; A-P1-2 extends it to turnEpochs/lastStartedTurnId as a defense-in-depth safety net).
  // A null terminal that lands AFTER its close loses the turnId attribution and falls back to
  // the nonce key (over-push, never swallowing) — the accepted trade-off.
  const INSTANCE_NONCE = randomUUID();
  const lastStartedTurnId = new Map<string, string>();
  const endedAgents = new Set<string>();
  const revisions = new Map<string, number>();
  const changed = (id: string) => revisions.set(id, (revisions.get(id) || 0) + 1);
  // A4-F1 (C3): the daemon dispatches notification hooks fire-and-forget and every main-session
  // hook awaits its own unordered fetchAgent RPC, so an old turn's continuation can land after a
  // newer turn event already replaced the state. Each turn-lifecycle event bumps a per-agent
  // epoch synchronously at entry (before any await); permission events capture the current epoch;
  // every continuation re-checks it after the identity await so a stale landing never kills,
  // resurrects or pollutes the state owned by a newer turn. A continuation that raced with
  // forgetAgent() sees epoch 0 (never its own), i.e. it is treated as stale — the safe direction.
  const turnEpochs = new Map<string, number>();
  const bumpTurnEpoch = (id: string): number => {
    const epoch = (turnEpochs.get(id) ?? 0) + 1;
    turnEpochs.set(id, epoch);
    return epoch;
  };
  const currentTurnEpoch = (id: string): number => turnEpochs.get(id) ?? 0;
  // v2.1.4 QP-1/QP-2: completions deferred while the session was still waiting on work it started.
  // A completed turn whose `waitingOn` (or running local child) check says "waiting" used to be
  // dropped outright. That is right when the session then starts a new turn (the new turn's own
  // completion supersedes it), but under the 0.21.4 unified `waitingOn` model a session that waits
  // on a background task / standalone process and never opens a new turn lost its summary forever
  // (the user turned the native "agent finished" notification off). Such a completion is kept here
  // and re-delivered by the 30s tick once the wait is over.
  //
  // Anti-double-push rule — the queue is cleared from FOUR synchronous entries, so an entry can
  // only ever be pushed when no newer turn/close/archive happened since it was deferred:
  //   agent.turn.before (a new turn makes the old completion obsolete at once),
  //   agent.turn.after (any newer turn end replaces/cancels the previous deferred one),
  //   agent.close.after (after the epoch is confirmed) and agent.archive.after (forgetAgent);
  //   stop() clears everything. The tick also drops entries whose epoch moved, that became watched
  //   again, or whose session is archived/closed/vanished.
  const MAX_PENDING_COMPLETIONS = 200;
  type PendingCompletion = { agent: NotifyAgent; requestId: string; preview: string; epoch: number; context: PluginHookContext };
  const pendingCompletions = new Map<string, PendingCompletion>();
  const deferCompletion = (entry: PendingCompletion) => {
    // One entry per session (the newest completion wins) and a hard cap: the oldest entry is
    // evicted first, so a daemon with thousands of waiting sessions cannot grow this without bound.
    pendingCompletions.delete(entry.agent.id);
    if (pendingCompletions.size >= MAX_PENDING_COMPLETIONS) {
      const oldest = pendingCompletions.keys().next().value;
      if (oldest !== undefined) pendingCompletions.delete(oldest);
    }
    pendingCompletions.set(entry.agent.id, entry);
  };
  // v2.1.4 QP-4: endedAgents/revisions are otherwise only released by the FIRST bootstrap list
  // (once per plugin run) or by a session's next turn/archive, so on a long-running daemon they
  // grow with every session that ends and is later deleted. The 30s tick counts up to
  // PRUNE_EVERY_TICKS (~10 minutes) and then walks the full agent list once to release the
  // entries of sessions that no longer exist (deferred completions of vanished sessions too).
  // `lastBootstrapContext` is the most recent hook context that can issue that list read.
  const PRUNE_EVERY_TICKS = 20;
  let pruneTickCounter = 0;
  let lastBootstrapContext: PluginHookContext | null = null;
  const forgetAgent = (id: string) => {
    lastStartedTurnId.delete(id);
    endedAgents.delete(id);
    revisions.delete(id);
    turnEpochs.delete(id);
    // v2.1.4: an archived session is never notified again, deferred completion included.
    pendingCompletions.delete(id);
  };
  // close.after is NOT terminal (a session may reopen), so its endedAgents marker and
  // revision bump must survive a bootstrap list that is still in flight: both are the
  // guards that stop a stale `running` snapshot from re-watching a just-closed agent.
  // They are released by the next turn.before, by archive.after (forgetAgent), and by
  // the pruning below after every successful bootstrap list, so they stay bounded by the
  // set of sessions that currently exist on the daemon.
  const forgetClosedTurnState = (id: string) => {
    lastStartedTurnId.delete(id);
    turnEpochs.delete(id);
  };
  const resolveIdentity = async (agent: PluginHookAgent, context: PluginHookContext): Promise<NotifyAgent> => {
    const handle = context.paseo.agents.ref(agent.id);
    const sync: NotifyAgent = { ...agent, labels: handle.current()?.labels ?? null };
    if (!isMainAgent(sync)) return sync;
    if (sync.labels === null && typeof handle.refresh === 'function') {
      try {
        const refreshed = await handle.refresh();
        const snapshot = refreshed?.agent ?? handle.current();
        if (snapshot) return { ...sync, labels: snapshot.labels ?? null, background: sync.background || snapshot.background === true };
      } catch {
        // A failed refresh must not silence a real main session; keep the synchronous identity.
      }
    }
    return sync;
  };
  let stopped = false;
  const stopWatching = (id: string) => {
    watched.get(id)?.unsubscribe();
    watched.delete(id);
    tracker.end(id);
  };
  const reconcile = async (id: string, final = false) => {
    const state = watched.get(id);
    if (!state || (state.polling && !final)) return;
    state.polling = true;
    const revision = revisions.get(id);
    try {
      const handle = state.context.paseo.agents.ref(id);
      // wholeTurns extends the tail page to the start of the newest turn, so long turns keep
      // their user-message boundary and the preview always belongs to the current turn.
      const page = await handle.timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
      if (stopped || watched.get(id) !== state) return;
      const items = currentTurnItems(page.entries.map(({ item }) => item));
      state.preview = latestOutput(items) || state.preview;
      const signature = JSON.stringify(items);
      tracker.resume(id, '@observation', Date.now());
      const snapshot = handle.current();
      if (snapshot && revisions.get(id) === revision) {
        // Pending permissions pause the stall watchdog; native notifications cover the requests.
        tracker.syncPending(id, snapshot.pendingPermissions.map(request => request.id), Date.now());
      }
      if (signature !== state.historySignature) {
        state.historySignature = signature;
        tracker.observe(id, Date.now());
      }
    } catch {
      // Polling resumes next tick even when a live subscription has failed.
      tracker.pause(id, '@observation');
    } finally { state.polling = false; }
  };
  const watch = (input: NotifyAgent, context: PluginHookContext) => {
    // Defense in depth at the resource-acquisition point: every current caller already passes a
    // stop check on a synchronous path before reaching watch (no await between check and call),
    // so this layer is unreachable today and protects future callers. If a future caller adds an
    // await between its stop check and watch, this layer becomes load-bearing and needs a test.
    if (stopped) return;
    const cached = context.paseo.agents.ref(input.id).current();
    const agent: NotifyAgent = {
      ...input,
      labels: input.labels ?? cached?.labels ?? null,
      background: input.background === true || cached?.background === true,
    };
    if (!isMainAgent(agent)) return;
    stopWatching(agent.id);
    // The stall watchdog still needs its per-turn generation; notification keys no longer use it.
    tracker.start(agent.id, Date.now());
    // v2.1.2 subscription health: the 30s timer only performs its full reconcile for a watch
    // whose live timeline subscription is NOT healthy (never became ready, errored, or is
    // waiting for subscription_restored). A healthy subscription delivers every item itself,
    // so re-reading the timeline for it on each tick was pure host load.
    const state: WatchedState = { agent, context, unsubscribe: null as unknown as () => void, lastOutput: '', preview: '', historySignature: '', polling: false, subscriptionHealthy: false };
    const unsubscribe = context.paseo.agents.ref(agent.id).timeline.subscribe(({ event }) => {
      const current = watched.get(agent.id);
      if (event.type === 'error') { if (current) current.subscriptionHealthy = false; tracker.pause(agent.id, '@observation'); return; }
      if (event.type === 'subscription_restored') {
        if (watched.get(agent.id) === current && current) current.subscriptionHealthy = true;
        void reconcile(agent.id); return;
      }
      if (!current || event.type !== 'timeline' || event.item.type === 'plugin') return;
      const signature = JSON.stringify(event.item);
      if (signature === current.lastOutput) return;
      current.lastOutput = signature;
      current.preview = latestOutput([event.item]) || current.preview;
      tracker.observe(agent.id, Date.now());
    });
    state.unsubscribe = unsubscribe;
    watched.set(agent.id, state);
    void unsubscribe.ready.then(() => {
      if (watched.get(agent.id) !== state) return;
      state.subscriptionHealthy = true;
      return reconcile(agent.id);
    }).catch(() => {
      if (watched.get(agent.id) === state) tracker.pause(agent.id, '@observation');
      log(`Output observation unavailable; agent=${agent.id}`);
    });
  };
  let initialized = false;
  const bootstrap = (context: PluginHookContext) => {
    // v2.1.4: remembered for the periodic prune below, which needs a context able to list agents.
    lastBootstrapContext = context;
    if (initialized) return;
    initialized = true;
    const before = new Map(revisions);
    void collectAllAgentPages((options) => context.paseo.agents.list(options)).then((entries) => {
      if (stopped) return;
      for (const { agent } of entries) {
        if (!isMainAgent({ parentAgentId: agent.labels?.['paseo.parent-agent-id'] ?? null, background: agent.background === true, labels: agent.labels }) || agent.status !== 'running' || watched.has(agent.id) || endedAgents.has(agent.id) || !agent.workspaceId || (before.get(agent.id) || 0) !== (revisions.get(agent.id) || 0)) continue;
        const descriptor: NotifyAgent = { id: agent.id, workspaceId: agent.workspaceId, parentAgentId: null, title: agent.title, background: agent.background === true, labels: agent.labels };
        watch(descriptor, context);
        for (const request of agent.pendingPermissions) tracker.pause(agent.id, request.id);
      }
      // v2.1.2 bounded memory: a complete list is the authoritative set of sessions that
      // still exist, so markers for deleted sessions are released here. Markers of
      // closed-but-existing sessions survive until their next turn or archive.
      const existing = new Set(entries.map(({ agent }) => agent.id));
      for (const id of endedAgents) if (!existing.has(id)) endedAgents.delete(id);
      for (const id of revisions.keys()) if (!existing.has(id)) revisions.delete(id);
    }).catch(() => { initialized = false; });
  };
  // Every hook re-checks stopped after its identity await: a refresh that lands after stop must
  // not write changed/endedAgents/tracker state or acquire any resource. Turn-lifecycle hooks
  // additionally re-check their synchronous turn epoch so a late landing from an older turn
  // never touches the state owned by a newer turn (A4-F1).
  const hookRemovers = [
    server.addHook('agent.turn.before', async (event, context) => {
      const epoch = bumpTurnEpoch(event.agent.id);
      // v2.1.4: a new turn makes the previous turn's deferred completion obsolete at once —
      // only this turn's own completion may be pushed later, never the old one as well.
      pendingCompletions.delete(event.agent.id);
      // Synchronous entry, before any await: remember the host's turn identity so a later null
      // terminal (late/duplicate terminal of this turn) attributes to it. turn_started always
      // carries a turnId (agent-manager.js:228-231); only non-null values are recorded.
      if (event.turnId) lastStartedTurnId.set(event.agent.id, event.turnId);
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      // A newer turn.after/close.after/turn.before already landed synchronously: this stale
      // continuation must neither delete endedAgents nor start a zombie watch.
      if (currentTurnEpoch(agent.id) !== epoch) return;
      changed(agent.id); endedAgents.delete(agent.id); bootstrap(context); watch(agent, context);
    }),
    server.addHook('agent.permission.before', async (event, context) => {
      const epoch = currentTurnEpoch(event.agent.id);
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      // A turn boundary was crossed while the identity RPC was in flight: do not create or
      // tamper with the watch/tracker owned by the newer turn.
      if (currentTurnEpoch(agent.id) !== epoch) return;
      changed(agent.id);
      bootstrap(context);
      if (!tracker.has(agent.id)) watch(agent, context);
      // Native agentPermission notifications cover approvals and questions; only pause the watchdog.
      tracker.pause(agent.id, event.request.id);
    }),
    server.addHook('agent.permission.after', async (event, context) => {
      const epoch = currentTurnEpoch(event.agent.id);
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      if (currentTurnEpoch(agent.id) !== epoch) return;
      changed(agent.id);
      if (!tracker.has(agent.id) && !endedAgents.has(agent.id)) watch(agent, context);
      tracker.resume(agent.id, event.requestId, Date.now());
    }),
    server.addHook('agent.close.after', async (event, context) => {
      const epoch = bumpTurnEpoch(event.agent.id);
      const agent = await resolveIdentity(event.agent, context);
      if (stopped) return;
      if (!isMainAgent(agent)) {
        // A-P1-2: turn.before wrote this child's turnEpochs/lastStartedTurnId synchronously, so
        // close.after must release them too — otherwise closed-but-never-archived children grow
        // both maps without bound. The same epoch guard as the main path applies: a turn.before
        // that re-entered while the identity await was in flight owns the state, and this stale
        // close must not wipe it.
        if (currentTurnEpoch(event.agent.id) === epoch) forgetClosedTurnState(event.agent.id);
        return;
      }
      changed(agent.id);
      // A reopened turn (or any newer turn event) already owns the state: a late close
      // must not end the agent or stop its watch.
      if (currentTurnEpoch(agent.id) !== epoch) return;
      endedAgents.add(agent.id);
      // v2.1.4: a closed session is never notified again; its deferred completion goes with it.
      pendingCompletions.delete(agent.id);
      stopWatching(agent.id);
      // v2.1.2: the turn attribution and epoch of a closed session are dead state
      // (a late null terminal then falls back to the nonce key: over-push, never
      // swallowing). endedAgents/revisions stay until the next turn or archive.
      forgetClosedTurnState(agent.id);
    }),
    server.addHook('agent.archive.after', async (event, context) => {
      // v2.1.3: an archived session is never observed again, so its state is released
      // synchronously at entry — no identity await and no host RPC. Awaiting `resolveIdentity`
      // here made a batch archive of sessions the plugin never observed issue a `refresh()` RPC
      // per session, and left a window in which a stale turn continuation could re-watch the
      // session between the archive and the cleanup. Child sessions hold only the turn-epoch and
      // turn-id entries the synchronous hooks write for every agent; releasing those too is
      // strictly more complete than the old main-only path, which never released them.
      if (stopped) return;
      bumpTurnEpoch(event.agent.id);
      stopWatching(event.agent.id);
      forgetAgent(event.agent.id);
    }),
    server.addHook('agent.turn.after', async (event, context) => {
      const epoch = bumpTurnEpoch(event.agent.id);
      // v2.1.4: any newer turn end replaces/cancels this session's previous deferred completion
      // (synchronously, before any await); this turn may enqueue its own entry below.
      pendingCompletions.delete(event.agent.id);
      // Synchronous entry, before any await: derive this event's dedup key from its OWN turn
      // identity, never from shared state another hook may have rewritten (the old turnKeys read
      // let a late completion steal the new turn's key and swallow its notification). Non-null
      // turnId is the host's turn identity; null attributes to the last started turn (matching
      // agent-manager.js:232-236); with neither, an instance-unique key prefers over-push to
      // swallowing. No Date.now() prefix: redelivery of the same event must dedup.
      const turnKey = event.turnId ?? lastStartedTurnId.get(event.agent.id) ?? `untracked:${INSTANCE_NONCE}:${epoch}`;
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      changed(agent.id);
      const isCurrentEpoch = currentTurnEpoch(agent.id) === epoch;
      // A newer turn already landed: this late turn-end must not mark the agent ended.
      if (isCurrentEpoch) endedAgents.add(agent.id);
      bootstrap(context);
      const endingState = watched.get(agent.id);
      if (event.outcome.kind === 'canceled') {
        // Only the current epoch may stop the watch; a late canceled must not kill the
        // new turn's subscription and stall observation. No notification either way.
        if (isCurrentEpoch) stopWatching(agent.id);
        return;
      }
      // v2.1.2: no final reconcile here. Its preview/signature/tracker updates were
      // consumed by nobody — the watch is stopped right below when this is still the
      // current turn, and the completion alert reads its own newest-whole-turn page.
      // Removing the await also removes a stop/checkpoint window at every turn end.
      if (currentTurnEpoch(agent.id) === epoch && watched.get(agent.id) === endingState) stopWatching(agent.id);
      let preview = '';
      if (event.outcome.kind === 'failed') {
        // The native agentError body is a fixed "Encountered an error."; carry the real error text.
        preview = plainPreview(event.outcome.error.message, 300);
      }
      if (event.outcome.kind === 'completed') {
        try {
          // Official turn-read pattern: the newest whole turn, kept only when it is this turn.
          // A newer turn started before the read leaves no matching entries, so the completion
          // alert falls back to its generic body instead of misattributing another turn's reply.
          const page = await context.paseo.agents.ref(agent.id).timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
          const entries = event.turnId ? page.entries.filter(entry => entry.turnId === event.turnId) : page.entries;
          const text = latestReply(entries.map(({ item }) => item));
          preview = text;
        } catch { /* A history-fetch problem must not prevent the completion alert. */ }
        if (stopped) return; // stop landed during the completion read (success or failure)
        const delegations = await hasPendingDelegations({
          callerAgentId: agent.id,
          handle: context.paseo.agents.ref(agent.id),
          listAgents: (options) => context.paseo.agents.list(options),
          log,
        });
        // Stop landed during the delegation check: the in-flight check finishes its own host
        // reads, but the continuation adds no log, host read or notification.
        if (stopped) return;
        if (delegations.pending) {
          log(`Skipped waiting-parent notification; reason=${delegations.source}; agent=${agent.id}; request=turn:${turnKey}; ${delegationDetail(delegations)}`);
          // v2.1.4: the turn completed while the session was waiting on work it started. Keep the
          // summary so the 30s tick can deliver it once the wait is over — but only if this is
          // still the session's current turn (a newer turn/close/archive during the awaits above
          // already deleted the slot or bumped the epoch: never re-add it, never push twice).
          if (!stopped && currentTurnEpoch(agent.id) === epoch) {
            deferCompletion({ agent, requestId: `turn:${turnKey}`, preview, epoch, context });
            log(`Deferred waiting-parent notification; reason=${delegations.source}; agent=${agent.id}; request=turn:${turnKey}`);
          }
          return;
        }
      }
      if (stopped) return;
      const requestId = event.outcome.kind === 'failed'
        ? `turn:${turnKey}:e${errorFingerprint(event.outcome.error.message)}`
        : `turn:${turnKey}`;
      await notifier.notify({
        agent,
        request: { id: requestId, kind: event.outcome.kind === 'failed' ? 'error' : 'finished', preview },
      });
    }),
  ];
  let checking = false;
  const timer = setInterval(async () => {
    if (checking || stopped) return;
    checking = true;
    try {
    // v2.1.4 QP-1/QP-2: deliver completions that were deferred while the session was waiting on
    // work it started. One pass per tick, under the same `checking` mutex as the stall sweep.
    if (pendingCompletions.size > 0) {
      for (const [agentId, entry] of [...pendingCompletions.entries()]) {
        if (stopped) break;
        // A newer turn (epoch moved / watched again) makes the deferred completion obsolete.
        if (currentTurnEpoch(agentId) !== entry.epoch || watched.has(agentId)) { pendingCompletions.delete(agentId); continue; }
        const ref = entry.context.paseo.agents.ref(agentId);
        // Archived/closed sessions are never notified. A live refresh is the most current
        // snapshot; a refresh that throws is treated as a transient read failure (the daemon
        // gives no documented "not found" code to tell apart from a hiccup) and the entry is
        // kept for a later tick — the periodic prune below is the safety net for vanished sessions.
        let snapshot = ref.current();
        if (typeof ref.refresh === 'function') {
          try { const refreshed = await ref.refresh(); if (refreshed?.agent) snapshot = refreshed.agent; } catch { /* transient: keep */ }
        }
        if (stopped) break;
        if (currentTurnEpoch(agentId) !== entry.epoch || watched.has(agentId)) { pendingCompletions.delete(agentId); continue; }
        if (snapshot?.archivedAt || snapshot?.status === 'closed') { pendingCompletions.delete(agentId); continue; }
        // Still running without a new turn event: not a settled completion yet, look again next tick.
        if (snapshot?.status === 'running' || snapshot?.status === 'initializing') continue;
        const delegations = await hasPendingDelegations({
          callerAgentId: agentId,
          handle: ref,
          listAgents: (options) => entry.context.paseo.agents.list(options),
          log,
        });
        if (stopped) break;
        if (currentTurnEpoch(agentId) !== entry.epoch || watched.has(agentId)) { pendingCompletions.delete(agentId); continue; }
        if (delegations.pending) continue;
        // Remove BEFORE notifying: the notify awaits host reads, and a re-entrant pass must
        // never pick the same entry up twice.
        pendingCompletions.delete(agentId);
        await notifier.notify({ agent: entry.agent, request: { id: entry.requestId, kind: 'finished', preview: entry.preview } });
      }
      if (stopped) return;
    }
    // v2.1.2: the full timeline reconcile is the FALLBACK for watches whose live
    // subscription is not healthy; a healthy subscription delivers items itself.
    // Stall detection (tracker.check) still runs for every watch on every tick.
    await Promise.all([...watched.entries()].filter(([, state]) => !state.subscriptionHealthy).map(([id]) => reconcile(id)));
    if (stopped) return;
    const prefs = await preferences.read();
    const enabled = prefs.status === 'ready' && prefs.values.enabled && prefs.values.stalled;
    for (const alert of tracker.check(Date.now(), enabled)) {
      const state = watched.get(alert.agentId);
      const agent = state?.agent;
      if (!state || !agent) continue;
      const delegations = await hasPendingDelegations({
        callerAgentId: agent.id,
        handle: state.context.paseo.agents.ref(agent.id),
        listAgents: (options) => state.context.paseo.agents.list(options),
        log,
      });
      // Stop may land during the delegation check: no log, host read or push afterwards.
      if (stopped) return;
      // v2.1.3: the check paged through the agent list; the turn may have ended, been cancelled
      // or archived meanwhile (stopWatching replaced or removed the state). Only the state this
      // alert was computed from may still push — the same guard reconcile and watch apply.
      if (watched.get(alert.agentId) !== state) continue;
      if (delegations.pending) {
        log(`Skipped waiting-parent stall alert; reason=${delegations.source}; agent=${agent.id}; ${delegationDetail(delegations)}`);
        tracker.observe(alert.agentId, Date.now());
        continue;
      }
      void notifier.notify({ agent, request: { id: alert.key, kind: alert.kind, label: `${prefs.status === 'ready' ? prefs.values.stallMinutes : 20} 分钟`, preview: state.preview } });
    }
    if (stopped) return;
    // v2.1.4 QP-4: periodic release of state for sessions that no longer exist (see PRUNE_EVERY_TICKS).
    pruneTickCounter += 1;
    if (pruneTickCounter >= PRUNE_EVERY_TICKS) {
      pruneTickCounter = 0;
      const pruneContext = lastBootstrapContext;
      if ((endedAgents.size > 0 || revisions.size > 0 || pendingCompletions.size > 0 || turnEpochs.size > 0 || lastStartedTurnId.size > 0) && pruneContext) {
        try {
          // A-P1-2: turnEpochs/lastStartedTurnId also hold background agents, which the default
          // discovery list hides; include them so only truly vanished sessions are pruned.
          const entries = await collectAllAgentPages((options) => pruneContext.paseo.agents.list({ ...options, filter: { ...options?.filter, includeBackground: true } }));
          if (!stopped) {
            const removed = pruneMissingAgentState({ endedAgents, revisions, pendingCompletions, turnEpochs, lastStartedTurnId }, new Set(entries.map(({ agent }) => agent.id)));
            if (removed.length > 0) log(`Released state of vanished sessions; count=${removed.length}`);
          }
        } catch { /* A failed list is retried on the next prune cycle. */ }
      }
    }
    } catch { /* A settings/read error must not stop future observation ticks. */ }
    finally { checking = false; }
  }, 30000);
  timer.unref();
  log('Watching events with saved notification preferences and output-gap threshold');
  return () => {
    stopped = true;
    notifier.stop();
    removePreferencesListener();
    clearInterval(timer);
    for (const remove of hookRemovers) remove();
    for (const id of watched.keys()) stopWatching(id);
    lastStartedTurnId.clear();
    endedAgents.clear();
    revisions.clear();
    turnEpochs.clear();
    // v2.1.4: a stopped plugin delivers nothing, deferred completions included.
    pendingCompletions.clear();
    lastBootstrapContext = null;
    pruneTickCounter = 0;
  };
}

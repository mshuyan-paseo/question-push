import type { PluginServerContext, PluginHookAgent, PluginHookContext } from '@getpaseo/plugin/server';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createNotifier, errorFingerprint, isMainAgent, type NotifyAgent } from './server/notify.ts';
import { DelegationFirstSeen, hasPendingDelegations } from './server/delegations.ts';
import { collectAllAgentPages } from './server/agents.ts';
import { ActivityTracker } from './server/activity.ts';
import { currentTurnItems } from './server/operations.ts';
import { latestReply, latestOutput, plainPreview, taskLabel } from './server/content.ts';
import { notificationPreferences } from './shared/settings.ts';
import { notificationAllowed } from './shared/preferences.ts';

export default function contribute(server: PluginServerContext) {
  // Only the delegation check still reads daemon state (finish-subscriptions.json, fail-open).
  // Push delivery goes through server.notifications; no push tokens or server id are read.
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), '.paseo');
  const preferences = server.registerSettings(notificationPreferences);
  const log = (message: string) => console.log(`[question-push] ${message}`);
  // The daemon's delegation records carry no time; the plugin keeps its own first-seen times next to its data.
  const firstSeen = new DelegationFirstSeen(join(home, 'plugin-data', 'question-push', 'delegation-first-seen.json'), log);
  /** Asks the host that runs a cross-host child about it; the temporary host client is released right after. */
  const remoteChild = (paseo: PluginHookContext['paseo']) => typeof paseo.hosts?.client === 'function'
    ? async (serverId: string, childId: string) => {
      const host = await paseo.hosts.client(serverId);
      try { return (await host.agents.ref(childId).refresh())?.agent ?? null; } finally { await host.dispose().catch(() => {}); }
    }
    : undefined;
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
  const watched = new Map<string, { agent: NotifyAgent; context: PluginHookContext; unsubscribe: () => void; lastOutput: string; preview: string; historySignature: string; polling: boolean }>();
  const turnKeys = new Map<string, string>();
  const endedAgents = new Set<string>();
  const revisions = new Map<string, number>();
  const changed = (id: string) => revisions.set(id, (revisions.get(id) || 0) + 1);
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
    turnKeys.set(agent.id, `${Date.now()}:${tracker.start(agent.id, Date.now())}`);
    const unsubscribe = context.paseo.agents.ref(agent.id).timeline.subscribe(({ event }) => {
      const state = watched.get(agent.id);
      if (event.type === 'error') { tracker.pause(agent.id, '@observation'); return; }
      if (event.type === 'subscription_restored') { void reconcile(agent.id); return; }
      if (!state || event.type !== 'timeline' || event.item.type === 'plugin') return;
      const signature = JSON.stringify(event.item);
      if (signature === state.lastOutput) return;
      state.lastOutput = signature;
      state.preview = latestOutput([event.item]) || state.preview;
      tracker.observe(agent.id, Date.now());
    });
    watched.set(agent.id, { agent, context, unsubscribe, lastOutput: '', preview: '', historySignature: '', polling: false });
    void unsubscribe.ready.then(() => reconcile(agent.id)).catch(() => {
      if (watched.get(agent.id)?.unsubscribe === unsubscribe) tracker.pause(agent.id, '@observation');
      log(`Output observation unavailable; agent=${agent.id}`);
    });
  };
  let initialized = false;
  const bootstrap = (context: PluginHookContext) => {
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
    }).catch(() => { initialized = false; });
  };
  // Every hook re-checks stopped after its identity await: a refresh that lands after stop must
  // not write changed/endedAgents/tracker state or acquire any resource.
  const hookRemovers = [
    server.addHook('agent.turn.before', async (event, context) => { const agent = await resolveIdentity(event.agent, context); if (stopped || !isMainAgent(agent)) return; changed(agent.id); endedAgents.delete(agent.id); bootstrap(context); watch(agent, context); }),
    server.addHook('agent.permission.before', async (event, context) => {
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      changed(agent.id);
      bootstrap(context);
      if (!tracker.has(agent.id)) watch(agent, context);
      // Native agentPermission notifications cover approvals and questions; only pause the watchdog.
      tracker.pause(agent.id, event.request.id);
    }),
    server.addHook('agent.permission.after', async (event, context) => {
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      changed(agent.id);
      if (!tracker.has(agent.id) && !endedAgents.has(agent.id)) watch(agent, context);
      tracker.resume(agent.id, event.requestId, Date.now());
    }),
    server.addHook('agent.close.after', async (event, context) => { const agent = await resolveIdentity(event.agent, context); if (stopped || !isMainAgent(agent)) return; changed(agent.id); endedAgents.add(agent.id); stopWatching(agent.id); turnKeys.delete(agent.id); }),
    server.addHook('agent.turn.after', async (event, context) => {
      const agent = await resolveIdentity(event.agent, context);
      if (stopped || !isMainAgent(agent)) return;
      changed(agent.id);
      endedAgents.add(agent.id);
      bootstrap(context);
      const turnKey = turnKeys.get(agent.id) || `${Date.now()}:${event.turnId}`;
      const endingState = watched.get(agent.id);
      if (event.outcome.kind === 'canceled') { stopWatching(agent.id); return; }
      await reconcile(agent.id, true);
      // Stop may land during this wait; the continuation must not start any further host read,
      // file write, log line or notification.
      if (stopped) return;
      if (watched.get(agent.id) === endingState) stopWatching(agent.id);
      let label = '';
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
          label = taskLabel(text + (event.agent.title ?? ''));
        } catch { /* A history-fetch problem must not prevent the completion alert. */ }
        if (stopped) return; // stop landed during the completion read (success or failure)
        const delegations = await hasPendingDelegations({
          paseoHome: home,
          callerAgentId: agent.id,
          listAgents: (options) => context.paseo.agents.list(options),
          remoteChild: remoteChild(context.paseo),
          firstSeen,
          log,
        });
        // Stop landed during the delegation check: the in-flight check finishes its own internal
        // writes, but the continuation adds no log, host read or notification.
        if (stopped) return;
        if (delegations.pending) {
          log(`Skipped waiting-parent notification; reason=${delegations.source}; agent=${agent.id}; request=turn:${turnKey}; children=${delegations.childIds.map((id) => id.slice(0, 8)).join(',')}`);
          return;
        }
      }
      if (stopped) return;
      const requestId = event.outcome.kind === 'failed'
        ? `turn:${turnKey}:e${errorFingerprint(event.outcome.error.message)}`
        : `turn:${turnKey}`;
      await notifier.notify({
        agent,
        request: { id: requestId, kind: event.outcome.kind === 'failed' ? 'error' : 'finished', label, preview },
      });
    }),
  ];
  let checking = false;
  const timer = setInterval(async () => {
    if (checking || stopped) return;
    checking = true;
    try {
    await Promise.all([...watched.keys()].map(id => reconcile(id)));
    const prefs = await preferences.read();
    const enabled = prefs.status === 'ready' && prefs.values.enabled && prefs.values.stalled;
    for (const alert of tracker.check(Date.now(), enabled)) {
      const state = watched.get(alert.agentId);
      const agent = state?.agent;
      if (!state || !agent) continue;
      const delegations = await hasPendingDelegations({
        paseoHome: home,
        callerAgentId: agent.id,
        listAgents: (options) => state.context.paseo.agents.list(options),
        remoteChild: remoteChild(state.context.paseo),
        firstSeen,
        log,
      });
      if (delegations.pending) {
        log(`Skipped waiting-parent stall alert; reason=${delegations.source}; agent=${agent.id}; children=${delegations.childIds.map((id) => id.slice(0, 8)).join(',')}`);
        tracker.observe(alert.agentId, Date.now());
        continue;
      }
      void notifier.notify({ agent, request: { id: alert.key, kind: alert.kind, label: `${prefs.status === 'ready' ? prefs.values.stallMinutes : 20} 分钟`, preview: state.preview } });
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
    turnKeys.clear();
    endedAgents.clear();
    revisions.clear();
  };
}

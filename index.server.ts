import type { PluginServerContext, PluginHookAgent, PluginHookContext } from '@getpaseo/plugin/server';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { activeTokens, createQuestionNotifier, deliverExpo, isMainAgent } from './server/push.ts';
import { hasPendingDelegations } from './server/delegations.ts';
import { ActivityTracker } from './server/activity.ts';
import { currentTurnItems } from './server/operations.ts';
import { latestReply, latestOutput } from './server/content.ts';
import { notificationPreferences } from './shared/settings.ts';
import { notificationAllowed } from './shared/preferences.ts';

type CurrentAgentIdentity = PluginHookAgent & { labels?: Readonly<Record<string, unknown>> | null };

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), '.paseo');
  const serverId = readFileSync(join(home, 'server-id'), 'utf8').trim();
  const preferences = server.registerSettings(notificationPreferences);
  const notifier = createQuestionNotifier({
    serverId,
    loadTokens: async () => activeTokens(JSON.parse(await readFile(join(home, 'push-tokens.json'), 'utf8')), Date.now()),
    deliver: deliverExpo,
    log: (message) => console.log(`[question-push] ${message}`),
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
  const watched = new Map<string, { agent: CurrentAgentIdentity; context: PluginHookContext; unsubscribe: () => void; lastOutput: string; preview: string; historySignature: string; polling: boolean }>();
  const turnKeys = new Map<string, string>();
  const endedAgents = new Set<string>();
  const revisions = new Map<string, number>();
  const changed = (id: string) => revisions.set(id, (revisions.get(id) || 0) + 1);
  const log = (message: string) => console.log(`[question-push] ${message}`);
  const resolveIdentity = async (agent: PluginHookAgent, context: PluginHookContext): Promise<CurrentAgentIdentity> => {
    const handle = context.paseo.agents.ref(agent.id);
    const sync: CurrentAgentIdentity = { ...agent, labels: handle.current()?.labels ?? null };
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
      const page = await handle.timeline.refetch({ direction: 'tail', limit: 100 });
      if (stopped || watched.get(id) !== state) return;
      const items = currentTurnItems(page.entries.map(({ item }) => item));
      state.preview = latestOutput(items) || state.preview;
      const signature = JSON.stringify(items);
      tracker.resume(id, '@observation', Date.now());
      const snapshot = handle.current();
      if (snapshot && revisions.get(id) === revision) {
        tracker.syncPending(id, snapshot.pendingPermissions.map(request => request.id), Date.now());
        for (const request of snapshot.pendingPermissions) void notifier.notify({ agent: state.agent, request });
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
  const watch = (input: CurrentAgentIdentity, context: PluginHookContext) => {
    const cached = context.paseo.agents.ref(input.id).current();
    const agent: CurrentAgentIdentity = {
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
      console.log(`[question-push] Output observation unavailable; agent=${agent.id}`);
    });
  };
  let initialized = false;
  const bootstrap = (context: PluginHookContext) => {
    if (initialized) return;
    initialized = true;
    const before = new Map(revisions);
    void context.paseo.agents.list().then(({ entries }) => {
      if (stopped) return;
      for (const { agent } of entries) {
        if (!isMainAgent({ parentAgentId: agent.labels?.['paseo.parent-agent-id'] ?? null, background: agent.background === true, labels: agent.labels }) || agent.status !== 'running' || watched.has(agent.id) || endedAgents.has(agent.id) || !agent.workspaceId || (before.get(agent.id) || 0) !== (revisions.get(agent.id) || 0)) continue;
        const descriptor: CurrentAgentIdentity = { id: agent.id, workspaceId: agent.workspaceId, parentAgentId: null, provider: agent.provider, cwd: agent.cwd, title: agent.title, background: agent.background === true, metadata: { ...(agent.metadata ?? {}) }, labels: agent.labels };
        watch(descriptor, context);
        for (const request of agent.pendingPermissions) {
          tracker.pause(agent.id, request.id);
          void notifier.notify({ agent: descriptor, request });
        }
      }
    }).catch(() => { initialized = false; });
  };
  server.addHook('agent.turn.before', async (event, context) => { const agent = await resolveIdentity(event.agent, context); if (!isMainAgent(agent)) return; changed(agent.id); endedAgents.delete(agent.id); bootstrap(context); watch(agent, context); });
  server.addHook('agent.permission.before', async (event, context) => {
    const agent = await resolveIdentity(event.agent, context);
    if (!isMainAgent(agent)) return;
    changed(agent.id);
    bootstrap(context);
    if (!tracker.has(agent.id)) watch(agent, context);
    tracker.pause(agent.id, event.request.id);
    await notifier.notify({ agent, request: event.request });
  });
  server.addHook('agent.permission.after', async (event, context) => {
    const agent = await resolveIdentity(event.agent, context);
    if (!isMainAgent(agent)) return;
    changed(agent.id);
    if (!tracker.has(agent.id) && !endedAgents.has(agent.id)) watch(agent, context);
    tracker.resume(agent.id, event.requestId, Date.now());
  });
  server.addHook('agent.close.after', async (event, context) => { const agent = await resolveIdentity(event.agent, context); if (!isMainAgent(agent)) return; changed(agent.id); endedAgents.add(agent.id); stopWatching(agent.id); turnKeys.delete(agent.id); });
  server.addHook('agent.turn.after', async (event, context) => {
    const agent = await resolveIdentity(event.agent, context);
    if (!isMainAgent(agent)) return;
    changed(agent.id);
    endedAgents.add(agent.id);
    bootstrap(context);
    const turnKey = turnKeys.get(agent.id) || `${Date.now()}:${event.turnId}`;
    const endingState = watched.get(agent.id);
    if (event.outcome.kind === 'canceled') { stopWatching(agent.id); return; }
    await reconcile(agent.id, true);
    if (watched.get(agent.id) === endingState) stopWatching(agent.id);
    let label = '';
    let preview = event.outcome.kind === 'failed' ? event.outcome.error.message : '';
    if (event.outcome.kind === 'completed') {
      try {
        const page = await context.paseo.agents.ref(agent.id).timeline.refetch({ direction: 'tail', limit: 100 });
        const text = latestReply(page.entries.map(({ item }) => item));
        preview = text;
        label = /部署|deploy/i.test(text + event.agent.title) ? '部署任务'
          : /发布|release/i.test(text + event.agent.title) ? '发布任务'
          : /定时|schedule|cron/i.test(text + event.agent.title) ? '定时任务'
          : /构建|build/i.test(text + event.agent.title) ? '构建任务'
          : /测试|test/i.test(text + event.agent.title) ? '测试任务' : '';
      } catch { /* A history-fetch problem must not prevent the completion alert. */ }
      const delegations = await hasPendingDelegations({
        paseoHome: home,
        callerAgentId: agent.id,
        listAgents: () => context.paseo.agents.list(),
        log,
      });
      if (delegations.pending) {
        log(`Skipped waiting-parent notification; reason=${delegations.source}; agent=${agent.id}; request=turn:${turnKey}`);
        return;
      }
    }
    if (stopped) return;
    await notifier.notify({
      agent,
      request: { id: `turn:${turnKey}`, kind: event.outcome.kind === 'failed' ? 'error' : 'finished', label, preview },
    });
  });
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
        listAgents: () => state.context.paseo.agents.list(),
        log,
      });
      if (delegations.pending) {
        tracker.observe(alert.agentId, Date.now());
        continue;
      }
      void notifier.notify({ agent, request: { id: alert.key, kind: alert.kind, label: `${prefs.status === 'ready' ? prefs.values.stallMinutes : 20} 分钟`, preview: state.preview } });
    }
    } catch { /* A settings/read error must not stop future observation ticks. */ }
    finally { checking = false; }
  }, 30000);
  timer.unref();
  console.log('[question-push] Watching events with saved notification preferences and output-gap threshold');
  return () => {
    stopped = true;
    notifier.stop();
    removePreferencesListener();
    clearInterval(timer);
    for (const id of watched.keys()) stopWatching(id);
    turnKeys.clear();
    endedAgents.clear();
    revisions.clear();
  };
}

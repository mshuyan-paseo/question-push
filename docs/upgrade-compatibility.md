# Upgrade compatibility

The notification plugin supports Paseo `>=0.21.4`. v2.0.0 is a breaking upgrade: delivery moved from direct Expo push to the official `server.notifications.send()` channel, and question/approval pushes were removed because the native `agentPermission` notification covers them. The plugin no longer reads any daemon-private state file: neither `push-tokens.json`, nor the daemon `server-id` file, nor the former delegation files.

The supported notification types are intentionally limited to completed turns (`finished`), failures (`error`), and stalled turns (`stalled`). The notifier rejects every other kind at its final delivery boundary, so a future lifecycle hook cannot silently reintroduce removed categories. The settings schema (version 3) drops the `questions` and `approvals` toggles during migration.

Main-session-only delivery is enforced at three layers:

1. Lifecycle hooks filter `parentAgentId` (the daemon derives it from the `paseo.parent-agent-id` label).
2. Hook events are cross-checked against the current agent snapshot's labels (`paseo.parent-agent-id`, `paseo.parent-server-id`, the role labels `dsh-orchestrator.role`, `role` and `orchestrator.role`), with a `refresh()` fallback when the snapshot is not cached. Child-session exclusion is authoritative via the parent labels (`paseo.parent-agent-id` / `paseo.parent-server-id`); `orchestrator.role` is a reserved defensive key with no current writer (cross-host-orchestrator only reads it, never writes it), and `cross-host-orchestrator.role` is not read because no plugin writes it.
3. Background helper agents are excluded.

The former structured subagent-request check was removed together with permission pushes: provider subagent requests no longer reach any plugin delivery path, because the plugin only constructs `finished`/`error`/`stalled` requests itself.

Delegation suppression uses the official `PaseoAgent.waitingOn` snapshot instead of any daemon-private file: the plugin refreshes the parent through `paseo.agents.ref(id).refresh()` and suppresses completion and stall alerts while `waitingOn > 0`. That single host count covers background tasks, PR monitors, and pending local and cross-host child sessions. If the refresh throws, the plugin logs the failure (without content) and falls back to the cached `current()` snapshot, so an RPC hiccup never blocks a normal completion alert. Only when `waitingOn` is absent or zero does it fall back to every page of `paseo.agents.list()` with `filter.includeBackground` set; that catches a locally running child the host count does not expose (a local child that is not counted in the host's `waitingOn`). Archived children are not requested: an archived child is never an active local child, so since v2.1.2 the check no longer pulls up to 10,000 archived records only to discard them. Both reads fail open: a failed list stops the fallback from suppressing the parent. The plugin reads no `finish-subscriptions.json`, keeps no first-seen state, opens no cross-host client, and maintains no private delegation data.

Completion previews follow the official turn-read pattern: `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`, keeping only entries whose `turnId` equals the hook's `turnId`. When a newer turn started before the read, the completion alert falls back to its generic body instead of misattributing another turn's reply.

Since v2.1.4 a completion suppressed by the delegation check is not lost when the session never starts another turn (the 0.21.4 unified `waitingOn` model also covers sessions that only wait on a background task or standalone process). It is kept in a bounded queue (one entry per session, at most 200, oldest evicted first) and delivered by the 30-second tick once `hasPendingDelegations` reports no wait and the session is idle, not archived or closed, and still on the same turn epoch. A new turn (`agent.turn.before`), a newer turn end, close or archive of the session discards the deferred entry synchronously, so it is never pushed in addition to a newer turn's completion, and `stop()` clears the queue. A failed list read during the periodic state prune (every 20 ticks) is retried on the next cycle.

Notification keys combine event kind, agent id, and the turn/incident/error fingerprint, stay within the host's 128-character limit, and rely on the official 60-second per-agent dedup window. `deduplicated` and `rate_limited` results are logged and never retried; a `suppressed` result is logged with its reason, for example `Notification suppressed; reason=focused; kind=finished; ...`. The plugin also records every final outcome in its own single-event dedup set, including a focused suppression, so a turn suppressed while the user was looking at the session is not pushed later. That set is independent of the host's key window, and a focused suppression does not consume the host key. A send that throws is repeated once after a 3-second pause; a repeat that fails again ends the event.

Run this checklist after every Paseo or plugin dependency upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version (`>=0.21.4`).
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test`.
5. Run `node --test scripts/release-selftest.mjs`.
6. Reload `question-push`.
7. Confirm `paseo plugin ls question-push --json` reports `running`.
8. Configure the phone notification settings as described in `OVERVIEW.md` (keep native permission and terminal notifications on, turn native finished/errored off, keep plugin notifications on).
9. Create one main-session completion and confirm the notification carries the reply summary; trigger one failure and confirm the notification carries the real error text.
10. Generate a delegated subagent event and confirm the log says `Skipped subagent notification` and no push is delivered; while a child is running, confirm the parent completion log says `Skipped waiting-parent notification; reason=waiting-on` (or `reason=local-child` when the host count is zero).
11. Open the plugin settings and confirm removed notification categories are absent.

Do not remove the parent-label fallback or the supported-kind allowlist when simplifying the plugin. Those checks are the upgrade boundary that prevents unwanted notifications from returning after client changes.

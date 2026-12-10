# Upgrade compatibility

The notification plugin supports Paseo `>=0.20.3`. v2.0.0 is a breaking upgrade: delivery moved from direct Expo push to the official `server.notifications.send()` channel, and question/approval pushes were removed because the native `agentPermission` notification covers them. The plugin no longer reads `push-tokens.json` or the daemon `server-id` file.

The supported notification types are intentionally limited to completed turns (`finished`), failures (`error`), and stalled turns (`stalled`). The notifier rejects every other kind at its final delivery boundary, so a future lifecycle hook cannot silently reintroduce removed categories. The settings schema (version 3) drops the `questions` and `approvals` toggles during migration.

Main-session-only delivery is enforced at three layers:

1. Lifecycle hooks filter `parentAgentId` (the daemon derives it from the `paseo.parent-agent-id` label).
2. Hook events are cross-checked against the current agent snapshot's labels (`paseo.parent-agent-id`, `paseo.parent-server-id`, the role labels `dsh-orchestrator.role` and `role`), with a `refresh()` fallback when the snapshot is not cached. `cross-host-orchestrator.role` is no longer read: no plugin writes it.
3. Background helper agents are excluded.

The former structured subagent-request check was removed together with permission pushes: provider subagent requests no longer reach any plugin delivery path, because the plugin only constructs `finished`/`error`/`stalled` requests itself.

Delegation suppression is preserved: while a main session waits for delegated children, its completion and stall notifications are suppressed until the children settle and the parent truly finishes. The read-only `finish-subscriptions.json` check is retained because no public API exposes cross-host pending delegations, but each record is now checked against the child's real state instead of being trusted: a local child through every page of `paseo.agents.list()` (a single unpaginated call only returns the first 200 entries) with `filter.includeArchived` and `filter.includeBackground` set, because the daemon's default list hides archived and background agents, a child on another host through `paseo.hosts.client(serverId).agents.ref(childId).refresh()`. A record whose child has ended, is archived or is no longer known is a leftover and is ignored with a log line. When the state cannot be checked (the list failed, the other host is offline or the host lacks `hosts.client`), the record still suppresses the parent for 12 hours after the plugin first saw it; that time is kept in the plugin's own `PASEO_HOME/plugin-data/question-push/delegation-first-seen.json`, and the daemon's file is never written. The local-child fallback for children created without a record still fails open.

Completion previews follow the official turn-read pattern: `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`, keeping only entries whose `turnId` equals the hook's `turnId`. When a newer turn started before the read, the completion alert falls back to its generic body instead of misattributing another turn's reply.

Notification keys combine event kind, agent id, and the turn/incident/error fingerprint, stay within the host's 128-character limit, and rely on the official 60-second per-agent dedup window. `deduplicated` and `rate_limited` results are logged and never retried. A send that throws is repeated once after a 3-second pause; a repeat that fails again ends the event.

Run this checklist after every Paseo or plugin dependency upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version (`>=0.20.3`).
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test`.
5. Run `node --test scripts/release-selftest.mjs`.
6. Reload `question-push`.
7. Confirm `paseo plugin ls question-push --json` reports `running`.
8. Configure the phone notification settings as described in `OVERVIEW.md` (keep native permission and terminal notifications on, turn native finished/errored off, keep plugin notifications on).
9. Create one main-session completion and confirm the notification carries the reply summary; trigger one failure and confirm the notification carries the real error text.
10. Generate a delegated subagent event and confirm the log says `Skipped subagent notification` and no push is delivered; while a child is running, confirm the parent completion log says `Skipped waiting-parent notification`.
11. Open the plugin settings and confirm removed notification categories are absent.

Do not remove the parent-label fallback or the supported-kind allowlist when simplifying the plugin. Those checks are the upgrade boundary that prevents unwanted notifications from returning after client changes.

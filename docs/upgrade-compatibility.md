# Upgrade compatibility

The notification plugin supports Paseo `>=0.15.0`. This makes the installed client version the minimum and keeps future versions eligible until an incompatible contract requires an explicit upper bound.

The supported notification types are intentionally limited to questions, approval requests, completed turns, failures, and stalled turns. Test, build, deployment, and release results plus recovery-after-stall notifications are unsupported: their generation paths, settings fields, and settings controls are removed. The notifier also rejects those kinds at its final delivery boundary so a future lifecycle hook cannot silently reintroduce them.

Main-session-only delivery is enforced at three layers:

1. Lifecycle hooks filter `parentAgentId`.
2. Hook events are cross-checked against the current agent snapshot's `paseo.parent-agent-id` label when available.
3. Provider subagent requests routed through a parent session are rejected when structured metadata contains `subagentId`, `parentAgentId`, `parentSessionId`, or an equivalent subagent role marker.

Run this checklist after every Paseo or plugin dependency upgrade:

1. Update `@getpaseo/plugin` in `package.json` to the installed client version.
2. Run `npm install`.
3. Run `npm run typecheck`.
4. Run `npm test`.
5. Reload `question-push`.
6. Confirm `paseo plugin ls question-push --json` reports `running`.
7. Create one main-session event and confirm it produces a notification.
8. Generate a delegated subagent event and confirm the log says `Skipped subagent notification` and no push is delivered.
9. Open the plugin settings and confirm removed notification categories are absent.

Do not remove the structured request check, the parent-label fallback, or the supported-kind allowlist when simplifying the plugin. Those checks are the upgrade boundary that prevents unwanted notifications from returning after client changes.

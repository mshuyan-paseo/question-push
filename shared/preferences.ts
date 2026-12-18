export const DEFAULT_PREFERENCES = {
  enabled: true, completed: true, failed: true, stalled: true, stallMinutes: 20, alwaysPushMobile: true,
};
export type NotificationPreferences = typeof DEFAULT_PREFERENCES;
export type ToggleKey = Exclude<keyof NotificationPreferences, 'stallMinutes'>;

/**
 * v2 division of labor: Paseo's native agentPermission notifications cover questions and
 * approvals, so this plugin only sends completion summaries, error summaries and stall alerts.
 */
export const SUPPORTED_NOTIFICATION_KINDS = new Set(['finished', 'error', 'stalled']);

export function isSupportedNotificationKind(kind: string): boolean {
  return SUPPORTED_NOTIFICATION_KINDS.has(kind);
}

export function notificationAllowed(values: NotificationPreferences, request: { kind: string }): boolean {
  if (!values.enabled) return false;
  if (request.kind === 'finished') return values.completed;
  if (request.kind === 'error') return values.failed;
  if (request.kind === 'stalled') return values.stalled;
  return false;
}

export const DEFAULT_PREFERENCES = {
  enabled: true, questions: true, approvals: true, completed: true, failed: true,
  stalled: true, stallMinutes: 20,
};
export type NotificationPreferences = typeof DEFAULT_PREFERENCES;
export type ToggleKey = Exclude<keyof NotificationPreferences, 'stallMinutes'>;

const APPROVAL_KINDS = new Set(['tool', 'plan', 'mode', 'permission']);
export const SUPPORTED_NOTIFICATION_KINDS = new Set([
  'question', 'finished', 'error', 'stalled', ...APPROVAL_KINDS,
]);

export function isSupportedNotificationKind(kind: string): boolean {
  return SUPPORTED_NOTIFICATION_KINDS.has(kind);
}

export function notificationAllowed(values: NotificationPreferences, request: { kind: string; label?: string }): boolean {
  if (!values.enabled) return false;
  if (request.kind === 'question') return values.questions;
  if (request.kind === 'finished') return values.completed;
  if (request.kind === 'error') return values.failed;
  if (request.kind === 'stalled') return values.stalled;
  return APPROVAL_KINDS.has(request.kind) ? values.approvals : false;
}

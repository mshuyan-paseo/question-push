import { defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';
import { DEFAULT_PREFERENCES as d } from './preferences.ts';

const supportedKeys = [
  'enabled', 'questions', 'approvals', 'completed', 'failed', 'stalled', 'stallMinutes',
] as const;

export function migrateNotifications(values: unknown): Record<string, unknown> {
  const source = values !== null && typeof values === 'object' && !Array.isArray(values)
    ? values as Record<string, unknown>
    : {};
  return Object.fromEntries(
    supportedKeys
      .filter(key => source[key] !== undefined)
      .map(key => [key, source[key]]),
  );
}

export const notificationPreferences = defineSettings({
  id: 'notifications', scope: 'host', version: 2,
  migrate(values, fromVersion) {
    return fromVersion < 2 ? migrateNotifications(values) : values;
  },
  schema: z.object({
    enabled: z.boolean().default(d.enabled), questions: z.boolean().default(d.questions),
    approvals: z.boolean().default(d.approvals), completed: z.boolean().default(d.completed),
    failed: z.boolean().default(d.failed), stalled: z.boolean().default(d.stalled),
    stallMinutes: z.number().int().min(1).max(240).default(d.stallMinutes),
  }),
});

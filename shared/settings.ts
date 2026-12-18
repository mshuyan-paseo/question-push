import { defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';
import { DEFAULT_PREFERENCES as d } from './preferences.ts';

const supportedKeys = [
  'enabled', 'completed', 'failed', 'stalled', 'stallMinutes', 'alwaysPushMobile',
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
  id: 'notifications', scope: 'host', version: 3,
  migrate(values, fromVersion) {
    // v3 drops the questions/approvals toggles: native agentPermission notifications cover them.
    return fromVersion < 3 ? migrateNotifications(values) : values;
  },
  schema: z.object({
    enabled: z.boolean().default(d.enabled), completed: z.boolean().default(d.completed),
    failed: z.boolean().default(d.failed), stalled: z.boolean().default(d.stalled),
    stallMinutes: z.number().int().min(1).max(240).default(d.stallMinutes),
    // v2.3.0 additive field inside settings version 3: stored v3 configs without the key are
    // completed to `true` by this default; v1/v2 migration semantics stay unchanged.
    alwaysPushMobile: z.boolean().default(d.alwaysPushMobile),
  }),
});

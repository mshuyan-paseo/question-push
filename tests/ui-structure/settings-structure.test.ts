/**
 * canonical-v3 G2 runtime structure scenarios for client/notifications.tsx (NotificationSettings,
 * the only settings screen in this repo). Renders the REAL component through the faithful host
 * doubles and asserts the converged structure contract (U5 at most one row per card slot,
 * U2 card-slot/Section parents, U4 no nested cards, U1 no text in Section trailing, U3 non-empty
 * labels).
 *
 * Coverage: loading / invalid(error) / default(empty) / full(customized) / delivery-off-disabled /
 * saving-disabled / saveError / compact render / toggle-enabled / change-stall-minutes interactions.
 * This screen has no collapsible sections and does not branch on layout (compact render proves
 * structure parity).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { act } from "react-test-renderer";
import { renderStructure, assertCleanStructure, structureStats, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { NotificationSettings } from "../../client/notifications.tsx";
import { notificationPreferences } from "../../shared/settings.ts";

const props = { theme: { colors: { foreground: "#111111", foregroundMuted: "#888888" } }, host: { id: "h", label: "H" }, layout: { compact: false, platform: "web" } } as any;

function ready(values: unknown, extra: Record<string, unknown> = {}) {
  return {
    status: "ready",
    values: notificationPreferences.schema.parse(values),
    revision: "1",
    saving: false,
    saveError: null,
    save: async () => true,
    reload: async () => {},
    reset: async () => true,
    ...extra,
  };
}

const fullValues = { enabled: true, completed: true, failed: true, stalled: true, stallMinutes: 30 };

function byTestId(renderer: any, testID: string) {
  return renderer.root.findByProps({ testID });
}

test("loading: structure clean", async () => {
  resetHarness();
  harness.settingsOverride = { status: "loading" };
  const renderer = await renderStructure(h(NotificationSettings, props));
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("invalid (error): structure clean, retry + reset actions present", async () => {
  resetHarness();
  harness.settingsOverride = { status: "invalid", error: "settings read failed" };
  const renderer = await renderStructure(h(NotificationSettings, props));
  assertCleanStructure(renderer.toJSON());
  const actions = renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.label === "重新读取");
  assert.ok(actions.length >= 1);
  assert.ok(renderer.root.findAll((n: any) => typeof n.type === "string" && n.props?.label === "恢复默认设置").length >= 1);
  await unmountStructure(renderer);
});

test("default preferences: structure clean, category switches present", async () => {
  resetHarness(); // useSettings defaults to ready with schema.parse({})
  const renderer = await renderStructure(h(NotificationSettings, props));
  const result = assertCleanStructure(renderer.toJSON());
  assert.ok(result.stats.cards >= 4, `expected the settings cards, got ${result.stats.cards}`);
  assert.ok(byTestId(renderer, "notification-enabled"));
  assert.ok(byTestId(renderer, "notification-completed"));
  assert.ok(byTestId(renderer, "notification-failed"));
  assert.ok(byTestId(renderer, "notification-stalled"));
  // v2.3.0: the direct-push toggle renders by default and defaults to ON.
  const alwaysPush = byTestId(renderer, "notification-alwaysPushMobile");
  assert.equal(alwaysPush.props.value, true);
  assert.equal(alwaysPush.props.label, "始终推送到手机");
  await unmountStructure(renderer);
});

test("full customized (stallMinutes 30): structure clean, select reflects value", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const renderer = await renderStructure(h(NotificationSettings, props));
  assertCleanStructure(renderer.toJSON());
  assert.equal(renderer.root.findByProps({ label: "无进展时间" }).props.value, "30");
  await unmountStructure(renderer);
});

test("delivery off (enabled=false): category switches disabled, structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready({ ...fullValues, enabled: false });
  const renderer = await renderStructure(h(NotificationSettings, props));
  assertCleanStructure(renderer.toJSON());
  assert.equal(byTestId(renderer, "notification-completed").props.disabled, true);
  assert.equal(byTestId(renderer, "notification-stalled").props.disabled, true);
  assert.equal(byTestId(renderer, "notification-enabled").props.disabled, false);
  assert.equal(byTestId(renderer, "notification-alwaysPushMobile").props.disabled, true);
  await unmountStructure(renderer);
});

test("saving (all rows disabled/locked): structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues, { saving: true });
  const renderer = await renderStructure(h(NotificationSettings, props));
  assertCleanStructure(renderer.toJSON());
  assert.equal(byTestId(renderer, "notification-enabled").props.disabled, true);
  assert.equal(renderer.root.findByProps({ label: "恢复默认设置" }).props.disabled, true);
  await unmountStructure(renderer);
});

test("saveError notice: structure clean", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues, { saveError: "conflict" });
  const renderer = await renderStructure(h(NotificationSettings, props));
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("compact render: structure identical (screen does not branch on layout)", async () => {
  resetHarness();
  harness.settingsOverride = ready(fullValues);
  const wide = await renderStructure(h(NotificationSettings, props));
  const compact = await renderStructure(h(NotificationSettings, { ...props, layout: { compact: true, platform: "ios" } } as any));
  assertCleanStructure(wide.toJSON());
  assertCleanStructure(compact.toJSON());
  assert.deepEqual(structureStats(compact.toJSON()), structureStats(wide.toJSON()));
  await unmountStructure(wide);
  await unmountStructure(compact);
});

test("interaction: toggle enabled off saves the new value, structure clean", async () => {
  resetHarness();
  const saved: any[] = [];
  harness.settingsOverride = ready(fullValues, { save: async (values: any) => { saved.push(values); return true; } });
  const renderer = await renderStructure(h(NotificationSettings, props));
  await act(async () => {
    byTestId(renderer, "notification-enabled").props.onValueChange(false);
  });
  assertCleanStructure(renderer.toJSON());
  assert.equal(saved.length, 1);
  assert.equal(saved[0].enabled, false);
  await unmountStructure(renderer);
});

test("interaction: change stall minutes saves the new value, structure clean", async () => {
  resetHarness();
  const saved: any[] = [];
  harness.settingsOverride = ready(fullValues, { save: async (values: any) => { saved.push(values); return true; } });
  const renderer = await renderStructure(h(NotificationSettings, props));
  await act(async () => {
    renderer.root.findByProps({ label: "无进展时间" }).props.onValueChange("60");
  });
  assertCleanStructure(renderer.toJSON());
  assert.equal(saved.length, 1);
  assert.equal(saved[0].stallMinutes, 60);
  await unmountStructure(renderer);
});

test("interaction: toggle alwaysPushMobile off saves the new value, structure clean", async () => {
  resetHarness();
  const saved: any[] = [];
  harness.settingsOverride = ready(fullValues, { save: async (values: any) => { saved.push(values); return true; } });
  const renderer = await renderStructure(h(NotificationSettings, props));
  assert.equal(byTestId(renderer, "notification-alwaysPushMobile").props.value, true);
  await act(async () => {
    byTestId(renderer, "notification-alwaysPushMobile").props.onValueChange(false);
  });
  assertCleanStructure(renderer.toJSON());
  assert.equal(saved.length, 1);
  assert.equal(saved[0].alwaysPushMobile, false);
  await unmountStructure(renderer);
});

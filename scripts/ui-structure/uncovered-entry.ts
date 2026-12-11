/**
 * Poison module for un-redirected @getpaseo/plugin/* sub-entries (CANON-V3-R2 §2.4).
 * The vitest adapter's catch-all alias routes unknown sub-entries here with the entry
 * name in the URL query; importing it fails loudly instead of silently loading the
 * real SDK (which would pull react-native / host-private code into the render graph).
 */
const entry = new URL(import.meta.url).searchParams.get("entry") ?? "@getpaseo/plugin/<unknown>";
throw new Error(
  `[ui-structure] ${entry}: 标准替身未覆盖，停手汇报主控（CANON-V3-R2 §2.4）；不允许静默加载真实 SDK。`,
);
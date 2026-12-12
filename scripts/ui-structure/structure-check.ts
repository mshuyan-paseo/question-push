/**
 * Runtime structure checker over the rendered host tree — canonical-v3 G2 core.
 * (GATE-REDESIGN §3.3, adopting SPIKE-REPORT §3.4/§3.5 corrections.)
 *
 * The tree is what the HOST would render: Fragments, arrays, custom components and HOCs
 * are already resolved by React; SettingsCard's Children.toArray wrapping is reproduced
 * verbatim by the double (host v0.20.3, COMMON §5.1). Assertions:
 *   U5  each SettingsCard direct-child slot holds AT MOST ONE host row component.
 *       0-row slots are legal custom content (action Views, Text notices, self-bordered
 *       cards) and are only counted in stats. >=2 rows is the missing-divider defect.
 *   U4  no SettingsCard inside another SettingsCard (any depth).
 *   U2  a host row's immediate host parent must be a card slot, or the SettingsSection
 *       outer container when allowSectionDirectRows (default true — COMMON §3.1 U2
 *       explicitly allows SettingsSection as nearest ancestor).
 *   U1  SettingsSection trailing must not contain non-empty text (text buttons collapse).
 *   U3  host row label must be non-empty at render time.
 *   U6  (v3-r3, R4-v3 B1) container placement: SettingsCard / SettingsSection must not
 *       sit inside heading slots (section-info / section-trailing / section-header /
 *       section-title-row), inside a host row (its control slot), or inside Text /
 *       Pressable; host rows must not sit inside heading slots. Cards inside plain
 *       View / ScrollView / Modal remain allowed. Host source: SettingsInfoTip renders
 *       info inside Text; HeadingTrailing is height:0; row children render in the
 *       control slot (bundle modules 853/1565/1567).
 *   U7  (v3-r3, R4-v3 S2) exceptionTestIDs must not exempt a container whose subtree
 *       contains host Settings* rows (ADOPTION §10.7). Such an exception is IGNORED
 *       and reported; U5/U2 then apply normally.
 * Registered exceptions (exceptionTestIDs): plugin-owned self-dividing containers
 * (Divided-like) with ZERO host rows. Their subtrees are exempt from U2/U5 row-position
 * rules only.
 *
 * Converged public API for repo scenario tests (see ADOPTION.md):
 *   renderStructure(element)        — render with react-test-renderer inside act()
 *   checkStructure(tree, opts)      — collect violations + stats from renderer.toJSON()
 *   assertCleanStructure(tree, opts)— throw a formatted error on any violation
 *   structureStats(tree, opts)      — stats only
 *   unmountStructure(renderer)      — unmount inside act() (no spurious act warning)
 */
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactElement } from "react";

export const ROW_TYPES = new Set([
  "SettingsRow",
  "SettingsSwitch",
  "SettingsSelect",
  "SettingsInput",
  "SettingsAction",
]);

// v3-r3 U6: heading slots (host renders title/info/trailing, not content) and
// textual/pressable wrappers that must never contain a card or section.
const HEADING_MARKERS = new Set(["section-info", "section-trailing", "section-header", "section-title-row"]);
const TEXTUAL_WRAPPERS = new Set(["Text", "Pressable"]);
const NO_EXCEPTIONS: Set<string> = new Set();

export interface JsonNode {
  type: string;
  props: Record<string, any>;
  children: Array<JsonNode | string> | null;
}

export interface Violation {
  rule: "U1" | "U2" | "U3" | "U4" | "U5" | "U6" | "U7";
  message: string;
}

export interface CheckOptions {
  allowSectionDirectRows?: boolean; // default true (COMMON §3.1 U2)
  exceptionTestIDs?: string[];
}

export interface CheckResult {
  violations: Violation[];
  stats: {
    cards: number;
    slots: number;
    rows: number;
    sections: number;
    zeroRowSlots: string[];
  };
}

const marker = (n: JsonNode) => n.props?.["data-spike"];
const isRow = (n: JsonNode) => ROW_TYPES.has(n.type);

function describe(n: JsonNode | string | undefined): string {
  if (!n) return "root";
  if (typeof n === "string") return `text(${n.slice(0, 30)})`;
  const id = n.props?.testID ? `#${n.props.testID}` : "";
  const label = typeof n.props?.label === "string" ? ` label=${JSON.stringify(n.props.label.slice(0, 30))}` : "";
  return `${n.type}${id}${label}`;
}

function countRows(n: JsonNode, exempt: boolean, exceptions: Set<string>): number {
  let count = 0;
  for (const child of n.children ?? []) {
    if (typeof child === "string") continue;
    const ex = exempt || exceptions.has(child.props?.testID);
    if (isRow(child) && !ex) count += 1;
    count += countRows(child, ex, exceptions);
  }
  return count;
}

function hasTextContent(n: JsonNode): boolean {
  for (const child of n.children ?? []) {
    if (typeof child === "string") {
      if (child.trim() !== "") return true;
      continue;
    }
    if (child.type === "Text" && (child.children ?? []).some((c) => typeof c === "string" && c.trim() !== "")) return true;
    if (hasTextContent(child)) return true;
  }
  return false;
}

export function checkStructure(root: JsonNode | Array<JsonNode | string> | string | null, opts: CheckOptions = {}): CheckResult {
  const violations: Violation[] = [];
  const stats = { cards: 0, slots: 0, rows: 0, sections: 0, zeroRowSlots: [] as string[] };
  const rawExceptions = new Set(opts.exceptionTestIDs ?? []);
  const exceptions = new Set<string>();
  const allowSection = opts.allowSectionDirectRows !== false;

  function walk(n: JsonNode | string, ancestors: JsonNode[], exempt: boolean) {
    if (typeof n === "string") return;
    // Exceptions are pre-validated below (U7): only containers with ZERO host rows
    // enter the `exceptions` set, so U5 counting and U2 see invalid ones as ordinary.
    const ex = exempt || exceptions.has(n.props?.testID);
    const m = marker(n);

    // v3-r3 U6: cards/sections/rows placed into non-content slots.
    // Rows inside a card slot are governed by U5/U2, not U6 (shielded): a misplaced
    // CARD is the violation, not each row it legitimately contains.
    const isCard = m === "SettingsCard";
    const isSection = m === "SettingsSection";
    if (isCard || isSection || isRow(n)) {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const a = ancestors[i];
        const am = marker(a);
        if (isRow(n) && am === "card-slot") break;
        let reason: string | null = null;
        if (HEADING_MARKERS.has(am)) reason = `inside heading slot ${am}`;
        else if ((isCard || isSection) && isRow(a)) reason = `inside host row ${a.type} (control slot)`;
        else if ((isCard || isSection) && TEXTUAL_WRAPPERS.has(a.type)) reason = `inside ${a.type}`;
        if (reason) {
          violations.push({
            rule: "U6",
            message: `${isCard ? "SettingsCard" : isSection ? "SettingsSection" : n.type} ${reason}; heading/info/trailing/control slots are text/inline-only — move cards/rows into the section body or card direct children`,
          });
          break;
        }
      }
    }

    if (m === "SettingsCard") {
      stats.cards += 1;
      if (ancestors.some((a) => marker(a) === "SettingsCard")) {
        violations.push({ rule: "U4", message: `SettingsCard nested inside SettingsCard at ${describe(n)}` });
      }
      for (const slot of n.children ?? []) {
        if (typeof slot === "string" || marker(slot) !== "card-slot") continue;
        stats.slots += 1;
        const rows = countRows(slot, ex, exceptions);
        if (rows >= 2) {
          violations.push({
            rule: "U5",
            message: `card slot holds ${rows} host rows in ONE divider container (missing separators); slot child: ${describe((slot.children ?? [])[0] as JsonNode | string | undefined)}`,
          });
        } else if (rows === 0) {
          stats.zeroRowSlots.push(describe((slot.children ?? [])[0] as JsonNode | string | undefined));
        }
      }
    }

    if (m === "SettingsSection") stats.sections += 1;

    if (isRow(n)) {
      stats.rows += 1;
      const label = n.props?.label;
      if (label == null || String(label).trim() === "") {
        violations.push({ rule: "U3", message: `empty label on ${describe(n)}` });
      }
      if (!ex) {
        const parent = ancestors[ancestors.length - 1];
        const pm = parent ? marker(parent) : null;
        const legal = pm === "card-slot" || (allowSection && pm === "SettingsSection");
        if (!legal) {
          violations.push({
            rule: "U2",
            message: `host row ${n.type} (${describe(n)}) sits inside ${describe(parent)} instead of a SettingsCard direct-child slot${allowSection ? " or SettingsSection" : ""}`,
          });
        }
      }
    }

    if (m === "section-trailing" && hasTextContent(n)) {
      violations.push({ rule: "U1", message: `SettingsSection trailing contains text content (collapses on narrow screens)` });
    }

    for (const child of n.children ?? []) walk(child, [...ancestors, n], ex);
  }

  const roots = Array.isArray(root) ? root : root == null ? [] : [root];

  // v3-r3 U7 pre-pass: an exceptionTestIDs entry whose container subtree contains host
  // Settings* rows is INVALID (ADOPTION §10.7) — report it and do not exempt it, so
  // U5/U2 apply normally. Valid exceptions (zero host rows) are kept.
  const invalidExceptions = new Set<string>();
  function validateExceptions(n: JsonNode | string) {
    if (typeof n === "string") return;
    const tid = n.props?.testID;
    if (tid && rawExceptions.has(tid)) {
      if (countRows(n, false, NO_EXCEPTIONS) > 0) {
        // any occurrence with host rows invalidates the whole testID entry
        if (!invalidExceptions.has(tid)) {
          invalidExceptions.add(tid);
          violations.push({
            rule: "U7",
            message: `exceptionTestIDs must not exempt container #${tid} containing host Settings* rows (ADOPTION §10.7); exception ignored`,
          });
        }
        exceptions.delete(tid);
      } else if (!invalidExceptions.has(tid)) {
        exceptions.add(tid);
      }
    }
    for (const c of n.children ?? []) validateExceptions(c);
  }
  for (const r of roots) validateExceptions(r);

  for (const r of roots) walk(r, [], false);
  return { violations, stats };
}

/** Render an element with react-test-renderer inside act(); flushes effects/microtasks. */
export async function renderStructure(element: ReactElement): Promise<ReactTestRenderer> {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return renderer;
}

/** Throw a formatted error when any violation exists; otherwise return the full result. */
export function assertCleanStructure(tree: JsonNode | Array<JsonNode | string> | string | null, opts: CheckOptions = {}): CheckResult {
  const result = checkStructure(tree, opts);
  if (result.violations.length > 0) {
    const lines = result.violations.map((v) => `  [${v.rule}] ${v.message}`).join("\n");
    throw new Error(`ui-structure: ${result.violations.length} violation(s):\n${lines}`);
  }
  return result;
}

/** Stats only (cards/slots/rows/sections/zeroRowSlots). */
export function structureStats(tree: JsonNode | Array<JsonNode | string> | string | null, opts: CheckOptions = {}) {
  return checkStructure(tree, opts).stats;
}

/**
 * Unmount inside act() (v3-r2 supplement). A bare renderer.unmount() emits
 * "An update to Root inside a test was not wrapped in act(...)" — harmless, but it
 * drowns out meaningful act warnings. Scenario tests MUST use this instead of
 * renderer.unmount(). Assertion semantics are unchanged.
 */
export async function unmountStructure(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    renderer.unmount();
  });
}
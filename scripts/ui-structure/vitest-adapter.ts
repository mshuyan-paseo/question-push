/**
 * vitest runner adapter — canonical-v3 G2 (GATE-REDESIGN §3.3, CANON-V3-R2).
 * For repos already on vitest (archived-session-cleanup, plan-checklist).
 *
 * Usage in the repo's vitest.config.ts:
 *   import { defineConfig } from "vitest/config";
 *   import { uiStructureAliases } from "./scripts/ui-structure/vitest-adapter";
 *   export default defineConfig({
 *     resolve: { alias: uiStructureAliases() },
 *     test: { environment: "node", include: ["tests/ui-structure/*.test.tsx", ...existing] },
 *   });
 *
 * uiStructureAliases() runs the deterministic alignment guard FIRST (throws with
 * `entry: missing/extra name` lines before any scenario test loads), then returns:
 *   - exact-match aliases for the three covered SDK entries + react-native → doubles;
 *   - a react alias to the repo's react package dir (single React instance;
 *     react/jsx-runtime rewrites along);
 *   - a catch-all for any OTHER @getpaseo/plugin/* sub-entry → uncovered-entry.ts,
 *     which throws with the entry name (CANON-V3-R2 §2.4; never loads the real SDK).
 * Requires react-test-renderer as a devDependency with version EXACTLY equal to the
 * repo's installed react. No hardcoded paths.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { harnessRedirects } from './redirects.mjs';
import { runAlignmentGuard, formatGuardReport, resolveSdkDir } from './alignment-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function uiStructureAliases() {
  const requireHere = createRequire(import.meta.url);

  // Alignment guard — before any scenario test loads.
  const guard = runAlignmentGuard({ sdkDir: resolveSdkDir(import.meta.url), mocksDir: HERE });
  if (!guard.ok) throw new Error(formatGuardReport(guard));

  // Exact-match aliases (regex) so sub-entries cannot be swallowed by prefix matching.
  const aliases = Object.keys(harnessRedirects()).map((specifier) => ({
    find: new RegExp(`^${escapeRegExp(specifier)}$`),
    replacement: harnessRedirects()[specifier],
  }));
  // Single React instance: alias react to the repo's package directory so both the
  // screens and react-test-renderer share one copy (react/jsx-runtime rewrites along).
  aliases.push({ find: 'react', replacement: path.dirname(requireHere.resolve('react/package.json')) } as any);
  // Catch-all: any other @getpaseo/plugin/* sub-entry fails loudly with its name.
  // The replacement carries the original entry in a query ($1 capture); vite calls
  // customResolver with the REPLACED source, so parse the name back out and throw.
  // (A poison module alone cannot carry the name: vitest's SSR transform strips URL
  // queries from import.meta.url.)
  aliases.push({
    find: /^@getpaseo\/plugin\/(.+)$/,
    replacement: `${path.join(HERE, 'uncovered-entry.ts')}?entry=@getpaseo/plugin/$1`,
    customResolver: (source: string) => {
      const q = source.indexOf('?entry=');
      const entry = q >= 0 ? decodeURIComponent(source.slice(q + 7)) : source;
      throw new Error(`[ui-structure] ${entry}: 标准替身未覆盖，停手汇报主控（CANON-V3-R2 §2.4）；不允许静默加载真实 SDK。`);
    },
  } as any);
  return aliases;
}
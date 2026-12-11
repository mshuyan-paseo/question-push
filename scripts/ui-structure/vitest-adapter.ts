/**
 * vitest runner adapter — canonical-v3 G2 (GATE-REDESIGN §3.3).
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
 * Requires react-test-renderer as a devDependency with version EXACTLY equal to the
 * repo's installed react. No hardcoded paths: doubles resolve relative to this file,
 * react resolves from the repo's node_modules (single React instance).
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { harnessRedirects } from './redirects.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function uiStructureAliases() {
  const requireHere = createRequire(import.meta.url);
  const aliases = Object.entries(harnessRedirects()).map(([find, replacement]) => ({ find, replacement }));
  // Single React instance: alias react to the repo's package directory so both the
  // screens and react-test-renderer share one copy (react/jsx-runtime rewrites along).
  aliases.push({ find: 'react', replacement: path.dirname(requireHere.resolve('react/package.json')) });
  return aliases;
}
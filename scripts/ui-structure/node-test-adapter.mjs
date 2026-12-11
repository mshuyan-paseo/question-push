/**
 * node:test runner adapter — canonical-v3 G2 (GATE-REDESIGN §3.3, CANON-V3-R2).
 *
 * Usage (repo root; requires Node >= 22.15 for module.registerHooks, esbuild and
 * react-test-renderer as devDependencies, react-test-renderer version EXACTLY equal
 * to the repo's installed react):
 *   node --experimental-strip-types --import ./scripts/ui-structure/node-test-adapter.mjs --test tests/ui-structure/*.test.ts
 *
 * What it does, in order:
 *   1. runs the deterministic alignment guard (alignment-guard.mjs) against the
 *      repo's installed @getpaseo/plugin — BEFORE any scenario test loads; any
 *      missing/extra double export exits non-zero with `entry: missing/extra name`;
 *   2. redirects @getpaseo/plugin, /client, /client/ui and react-native to the
 *      faithful doubles; any OTHER @getpaseo/plugin/* sub-entry fails loudly
 *      (CANON-V3-R2 §2.4) instead of silently loading the real SDK;
 *   3. redirects react / react/jsx-runtime / react-test-renderer to this repo's
 *      copies (single React instance);
 *   4. transforms repo .ts/.tsx sources with esbuild (JSX cannot be type-stripped
 *      natively); node_modules files are left untouched;
 *   5. resolves TS-style extensionless relative imports.
 * No hardcoded paths: everything resolves relative to this file / the repo's node_modules.
 */
import { registerHooks, createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { harnessRedirects, reactRedirects } from './redirects.mjs';
import { runAlignmentGuard, formatGuardReport, resolveSdkDir } from './alignment-guard.mjs';

const requireHere = createRequire(import.meta.url);

// 1. alignment guard — before hooks and before any test file loads
const guard = runAlignmentGuard({ sdkDir: resolveSdkDir(import.meta.url) });
if (!guard.ok) {
  console.error(formatGuardReport(guard));
  process.exit(1);
}

const { transformSync } = requireHere('esbuild'); // repo devDependency
const redirects = { ...harnessRedirects(), ...reactRedirects(requireHere) };

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

registerHooks({
  resolve(specifier, context, nextResolve) {
    // 2. un-redirected SDK sub-entries must fail loudly, never load the real SDK
    if ((specifier === '@getpaseo/plugin' || specifier.startsWith('@getpaseo/plugin/')) && !redirects[specifier]) {
      throw new Error(`[ui-structure] ${specifier}: 标准替身未覆盖，停手汇报主控（CANON-V3-R2 §2.4）；不允许静默加载真实 SDK。`);
    }
    const target = redirects[specifier];
    if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      // TS-style extensionless relative imports need an explicit extension under Node ESM.
      if (err?.code === 'ERR_MODULE_NOT_FOUND' && (specifier.startsWith('./') || specifier.startsWith('../'))) {
        for (const ext of ['.tsx', '.ts', '.js']) {
          try { return nextResolve(specifier + ext, context); } catch {}
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if ((url.endsWith('.tsx') || url.endsWith('.ts')) && !url.includes('/node_modules/')) {
      const source = readFileSync(new URL(url), 'utf8');
      const result = transformSync(source, {
        loader: url.endsWith('.tsx') ? 'tsx' : 'ts',
        format: 'esm',
        jsx: 'automatic',
        target: 'es2022',
      });
      return { format: 'module', source: result.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
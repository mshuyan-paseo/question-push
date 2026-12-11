/**
 * node:test runner adapter — canonical-v3 G2 (GATE-REDESIGN §3.3).
 *
 * Usage (repo root; requires Node >= 22.15 for module.registerHooks, esbuild and
 * react-test-renderer as devDependencies, react-test-renderer version EXACTLY equal
 * to the repo's installed react):
 *   node --experimental-strip-types --import ./scripts/ui-structure/node-test-adapter.mjs --test tests/ui-structure/*.test.ts
 *
 * What it does:
 *   - redirects @getpaseo/plugin* and react-native imports to the faithful doubles;
 *   - redirects react / react/jsx-runtime / react-test-renderer to this repo's copies
 *     (single React instance);
 *   - transforms repo .ts/.tsx sources with esbuild (JSX cannot be type-stripped
 *     natively); node_modules files are left untouched;
 *   - resolves TS-style extensionless relative imports.
 * No hardcoded paths: everything resolves relative to this file / the repo's node_modules.
 */
import { registerHooks, createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { harnessRedirects, reactRedirects } from './redirects.mjs';

const requireHere = createRequire(import.meta.url);
const { transformSync } = requireHere('esbuild'); // repo devDependency
const redirects = { ...harnessRedirects(), ...reactRedirects(requireHere) };

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

registerHooks({
  resolve(specifier, context, nextResolve) {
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
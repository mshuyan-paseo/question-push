/**
 * Deterministic alignment guard — canonical-v3 G2 (CANON-V3-R2 §2.3, v3-r2 final).
 *
 * Verifies that the three standard doubles export EXACTLY the runtime value export
 * surface of the corresponding @getpaseo/plugin entry (missing AND extra names fail).
 * Runs automatically in both runner adapters BEFORE any scenario test loads.
 *
 * Method & reliability (CANON-V3-R2 report §3):
 *  - SDK side: parses the installed package's dist/*.d.ts export statements.
 *    Recognized VALUE forms: `export { ... } from "..."` (inline `type X` specifiers
 *    skipped, `A as B` resolved to B) and `export [declare] [async] function/const/
 *    class/let/var NAME`. Recognized TYPE-ONLY forms (skipped): `export type ...`,
 *    `export interface ...`, `export declare type/interface ...`. `export {}` (empty
 *    specifier list, with or without from) is a module marker exporting no values.
 *    FAIL-CLOSED (v3-r2 final hardening): ANY other export form — `export * from`,
 *    `export * as ns from`, `export { a, b }` without from, `export default`,
 *    `export =`, `export declare module/namespace`, or anything else unrecognized —
 *    fails the guard with `file:line original-text`. Without this, a future SDK could
 *    introduce value exports the parser misses while the doubles also lack them, and
 *    the guard would SILENTLY pass — exactly the drift it exists to prevent.
 *    The .d.ts is the authoritative contract surface: TypeScript resolves plugin
 *    imports through it (package.json "types" condition), and the host runtime supplies
 *    exactly that surface. The dist JS is NOT authoritative — verified on 0.20.3:
 *    dist/client/ui.js is `export {};` and dist/client/index.js omits
 *    openExternalUrl/useSettings/etc. that the .d.ts declares and shipping plugins
 *    import. Version premise (v3-r3, R4-v3 S1): G1 enforces declared === host AND
 *    installed === host; this guard enforces installed === declared (repo package.json)
 *    and reports the installed version. Together: installed SDK === host version, so
 *    the .d.ts the guard parses is the host's contract surface. (Before v3-r3 this
 *    comment claimed G1 alone guaranteed the installed version — it did not.)
 *  - Mock side: parses `export function/const/class/let/var NAME` declarations.
 *    Standard doubles MUST use only these export forms (no `export {}` re-exports);
 *    any other form would surface as a loud missing-name failure, never silent drift.
 *  - Never executes SDK code (the client entry would pull react-native).
 *
 * CLI: node alignment-guard.mjs [--sdk-dir <dir>] [--mocks-dir <dir>]
 * Exit 0 aligned; exit 1 with `entry: missing/extra/unrecognized-export ...` lines otherwise.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const GUARD_ENTRIES = [
  { specifier: '@getpaseo/plugin', dts: path.join('dist', 'index.d.ts'), mock: 'sdk-mock.ts' },
  { specifier: '@getpaseo/plugin/client', dts: path.join('dist', 'client', 'index.d.ts'), mock: 'client-mock.tsx' },
  { specifier: '@getpaseo/plugin/client/ui', dts: path.join('dist', 'client', 'ui.d.ts'), mock: 'ui-doubles.tsx' },
];

/** Strip comments from one line, tracking block-comment state across lines. */
function codeOfLine(line, state) {
  let code = '';
  let j = 0;
  while (j < line.length) {
    if (state.inBlock) {
      const end = line.indexOf('*/', j);
      if (end === -1) { j = line.length; } else { state.inBlock = false; j = end + 2; }
    } else {
      const blockStart = line.indexOf('/*', j);
      const lineComment = line.indexOf('//', j);
      if (lineComment !== -1 && (blockStart === -1 || lineComment < blockStart)) { j = line.length; }
      else if (blockStart !== -1) { code += line.slice(j, blockStart); state.inBlock = true; j = blockStart + 2; }
      else { code += line.slice(j); j = line.length; }
    }
  }
  return code;
}

function bracesBalanced(s) {
  let depth = 0;
  for (const ch of s) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  return depth <= 0;
}

/**
 * Parse a .d.ts into runtime value export names + unrecognized-export problems.
 * FAIL-CLOSED: any export statement form outside the recognized set is a problem
 * carrying file:line and the original source line.
 */
export function sdkValueExports(dtsPath) {
  const text = readFileSync(dtsPath, 'utf8');
  const lines = text.split(/\r?\n/);
  const names = new Set();
  const problems = [];
  const state = { inBlock: false };
  for (let i = 0; i < lines.length; i += 1) {
    const code = codeOfLine(lines[i], state).trim();
    if (!/^export\b/.test(code)) continue;
    const lineNo = i + 1;
    const original = lines[i].trim();

    // type-only forms: export type {...} / export type X = / export [declare] interface/type
    if (/^export\s+(?:declare\s+)?(?:type|interface)\b/.test(code)) continue;

    // value declarations: export [declare] [async] function/const/class/let/var NAME
    const decl = code.match(/^export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|class|let|var)\s+([A-Za-z0-9_$]+)/);
    if (decl) { names.add(decl[1]); continue; }

    // brace lists (may span lines)
    if (/^export\s*\{/.test(code)) {
      let stmt = code;
      let k = i;
      while (!bracesBalanced(stmt) && k + 1 < lines.length) { k += 1; stmt += ' ' + lines[k].trim(); }
      const open = stmt.indexOf('{');
      const close = stmt.lastIndexOf('}');
      const specs = stmt.slice(open + 1, close).split(',').map((s) => s.trim()).filter(Boolean);
      if (specs.length === 0) continue; // `export {}` module marker — no values
      const hasFrom = /\}\s*from\s*["']/.test(stmt);
      if (!hasFrom) {
        problems.push({ file: dtsPath, line: lineNo, text: original, reason: 'export { ... } without from (local value list)' });
        continue;
      }
      for (let spec of specs) {
        if (spec.startsWith('type ')) continue;
        const asMatch = spec.match(/\bas\s+([A-Za-z0-9_$]+)$/);
        names.add(asMatch ? asMatch[1] : spec);
      }
      continue;
    }

    // FAIL-CLOSED: export * / export * as ns / export default / export = / anything else
    problems.push({ file: dtsPath, line: lineNo, text: original, reason: 'unrecognized export form' });
  }
  return { names: [...names].sort(), problems };
}

export function mockValueExports(mockPath) {
  const text = readFileSync(mockPath, 'utf8');
  const names = new Set();
  for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function|const|class|let|var)\s+([A-Za-z0-9_$]+)/gm)) {
    names.add(m[1]);
  }
  return [...names].sort();
}

export function runAlignmentGuard({ sdkDir, mocksDir = HERE }) {
  const problems = [];
  const counts = [];
  // v3-r3 S1: installed SDK version must equal the repo's declaration. G1 separately
  // enforces declared === host and installed === host; this closes the loop for G2 runs.
  let sdkVersion = '<unreadable>';
  try { sdkVersion = JSON.parse(readFileSync(path.join(sdkDir, 'package.json'), 'utf8')).version; } catch {}
  const repoRoot = path.resolve(mocksDir, '..', '..');
  let declared;
  try {
    const repoPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    declared = repoPkg.dependencies?.['@getpaseo/plugin']
      ?? repoPkg.devDependencies?.['@getpaseo/plugin']
      ?? repoPkg.peerDependencies?.['@getpaseo/plugin'];
  } catch {
    // no repo package.json (e.g. CLI with explicit --mocks-dir): skip declaration comparison
  }
  if (declared !== undefined && sdkVersion !== declared) {
    problems.push({ entry: '@getpaseo/plugin', kind: 'version-mismatch', name: `installed=${sdkVersion} declared=${JSON.stringify(declared)} (must be exactly equal; run npm install)` });
  }
  for (const entry of GUARD_ENTRIES) {
    const dtsPath = path.join(sdkDir, entry.dts);
    const { names: sdkNames, problems: parseProblems } = sdkValueExports(dtsPath);
    for (const p of parseProblems) {
      problems.push({ entry: entry.specifier, kind: 'unrecognized-export', name: `${p.file}:${p.line}: ${p.text} (${p.reason})` });
    }
    const mockNames = mockValueExports(path.join(mocksDir, entry.mock));
    const sdkSet = new Set(sdkNames);
    const mockSet = new Set(mockNames);
    for (const name of sdkNames) if (!mockSet.has(name)) problems.push({ entry: entry.specifier, kind: 'missing', name });
    for (const name of mockNames) if (!sdkSet.has(name)) problems.push({ entry: entry.specifier, kind: 'extra', name });
    counts.push({ entry: entry.specifier, sdk: sdkNames.length, mock: mockNames.length });
  }
  return { ok: problems.length === 0, problems, counts, sdkVersion };
}

export function formatGuardReport(result) {
  const lines = result.problems.map((p) => `${p.entry}: ${p.kind} ${p.name}`);
  const head = result.ok
    ? `[ui-structure alignment] PASS (installed SDK ${result.sdkVersion}; ${result.counts.map((c) => `${c.entry}=${c.sdk}`).join(', ')})`
    : `[ui-structure alignment] FAIL — standard doubles diverge from the installed SDK (or the SDK uses an export form the guard cannot parse):\n  ${lines.join('\n  ')}\n停手汇报主控（CANON-V3-R2 §2.3），不得修改标准替身绕过。`;
  return head;
}

/** Resolve the installed SDK directory by walking up from a module URL inside the
 * adopting repo and reading node_modules/@getpaseo/plugin/package.json DIRECTLY.
 * (v3-r3: require.resolve would realpath junctions/symlinks and could report a
 * different installation than the one the repo actually uses.) */
export function resolveSdkDir(fromUrl) {
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (;;) {
    const candidate = path.join(dir, 'node_modules', '@getpaseo', 'plugin');
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('[ui-structure] cannot locate the installed @getpaseo/plugin package directory (run npm install; CLI outside a repo needs --sdk-dir)');
    dir = parent;
  }
}

// CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const sdkDir = get('--sdk-dir') ?? resolveSdkDir(import.meta.url);
  const mocksDir = get('--mocks-dir') ?? HERE;
  const result = runAlignmentGuard({ sdkDir, mocksDir });
  console.log(formatGuardReport(result));
  console.log(JSON.stringify(result.counts));
  process.exit(result.ok ? 0 : 1);
}
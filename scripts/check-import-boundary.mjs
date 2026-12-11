import ts from 'typescript';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';

/**
 * Static import-boundary gate (COMMON-R6 §1, aligned with Paseo 0.20.3
 * plugins/compiler-build.js:168-175,324-333).
 *
 * Paseo's real install build rejects imports of packages that are not declared
 * in the plugin's package.json — including `import type` from a transitive
 * dependency such as `@getpaseo/client` — and rejects Node builtin runtime
 * imports reachable from the client entry. A dev node_modules happens to
 * contain transitive packages, so `tsc --noEmit` alone does not catch either
 * violation; the real install does. This gate walks the TypeScript AST (never
 * regex over source text, so TSX/JSX apostrophes and comment text cannot
 * produce false positives) from both runtime entries and asserts every
 * imported package is declared or host-exempt.
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

/** Host externals the install build always provides (runtime and type-only). */
const ALWAYS_EXEMPT = new Set([
  '@getpaseo/plugin',
  'zod',
  'react',
  'react-native',
  '@tanstack/react-query',
  '@types/node',
]);
/** Exempt only when the import is type-only. */
const TYPE_ONLY_EXEMPT = new Set(['@getpaseo/protocol']);
/** `@getpaseo/client` is deliberately NOT exempt: it must always be declared. */

function packageName(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function scriptKindOf(file) {
  const ext = extname(file).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Collect every import / re-export / dynamic import / import-type specifier
 * with its type-only flag, straight from the syntax tree.
 */
function collectImports(file, src) {
  const source = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const found = [];
  const add = (specifier, isTypeOnly) => {
    if (typeof specifier === 'string' && specifier) found.push({ specifier, isTypeOnly });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        let isTypeOnly = Boolean(node.importClause?.isTypeOnly);
        const clause = node.importClause;
        // `import { type A, type B } from "x"` carries no runtime binding either.
        if (!isTypeOnly && clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          const elements = clause.namedBindings.elements;
          if (elements.length > 0 && elements.every((element) => element.isTypeOnly)) isTypeOnly = true;
        }
        add(node.moduleSpecifier.text, isTypeOnly);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        add(node.moduleSpecifier.text, Boolean(node.isTypeOnly));
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequire) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
        add(node.arguments[0].text, false);
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      const literal = ts.isLiteralTypeNode(argument) ? argument.literal : argument;
      if (ts.isStringLiteral(literal)) add(literal.text, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Resolve a relative specifier the way the plugin bundler does. */
function resolveRelative(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  const ext = extname(base);
  // TypeScript ESM style: `./x.js` points at `./x.ts` / `./x.tsx`.
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  candidates.push(base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, join(base, 'index.ts'), join(base, 'index.tsx'));
  for (const candidate of candidates) {
    if (/\.[cm]?[jt]sx?$/.test(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

function scanEntry(entry, side, declared, violations) {
  const scanned = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = resolve(queue.shift());
    if (scanned.has(file)) continue;
    scanned.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    let src;
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const { specifier, isTypeOnly } of collectImports(file, src)) {
      if (specifier.startsWith('.') || specifier.startsWith('/')) {
        const dependency = resolveRelative(specifier, file);
        if (dependency) queue.push(dependency);
        continue;
      }
      if (specifier.startsWith('node:') || isBuiltin(specifier)) {
        if (side === 'client' && !isTypeOnly) {
          violations.push({
            file,
            specifier,
            package: specifier,
            reason: 'client-reachable file imports a Node builtin at runtime (only the server bundle may)',
          });
        }
        continue;
      }
      const name = packageName(specifier);
      if (ALWAYS_EXEMPT.has(name)) continue;
      if (TYPE_ONLY_EXEMPT.has(name) && isTypeOnly) continue;
      if (!declared.has(name)) {
        violations.push({
          file,
          specifier,
          package: name,
          reason: `package "${name}" is not declared in package.json (dependencies/devDependencies/peerDependencies/optionalDependencies)`,
        });
      }
    }
  }
  return scanned;
}

export function checkImportBoundary(root = DEFAULT_ROOT) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const entries = ['index.server.ts', 'index.server.tsx', 'index.client.ts', 'index.client.tsx']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
  const violations = [];
  const seen = new Set();
  const dedup = (list) => {
    for (const violation of list) {
      const key = `${violation.file}\0${violation.specifier}\0${violation.reason}`;
      if (!seen.has(key)) {
        seen.add(key);
        violations.push(violation);
      }
    }
  };
  const scannedServer = new Set();
  const scannedClient = new Set();
  for (const entry of entries.filter((file) => /index\.server\.[cm]?tsx?$/.test(file))) {
    const sideViolations = [];
    for (const file of scanEntry(entry, 'server', declared, sideViolations)) scannedServer.add(file);
    dedup(sideViolations);
  }
  for (const entry of entries.filter((file) => /index\.client\.[cm]?tsx?$/.test(file))) {
    const sideViolations = [];
    for (const file of scanEntry(entry, 'client', declared, sideViolations)) scannedClient.add(file);
    dedup(sideViolations);
  }
  return {
    declared: [...declared],
    entries,
    scannedServer: [...scannedServer],
    scannedClient: [...scannedClient],
    violations,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const result = checkImportBoundary();
  if (result.violations.length) {
    console.error('Import boundary check FAILED: imports reachable from the plugin entries violate the Paseo install-build boundary.');
    console.error('Every imported package (including `import type`) must be declared in package.json or be a host external;');
    console.error('client-reachable files must not import Node builtins at runtime.');
    for (const violation of result.violations) {
      console.error(`  ${violation.file}: imports "${violation.specifier}" — ${violation.reason}`);
    }
    process.exitCode = 1;
  } else {
    const total = new Set([...result.scannedServer, ...result.scannedClient]).size;
    console.log(`Import boundary check passed: ${total} source files scanned (server entry: ${result.scannedServer.length}, client entry: ${result.scannedClient.length}); 0 violations.`);
  }
}
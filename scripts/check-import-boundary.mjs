import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';
import ts from 'typescript';

/**
 * Static import-boundary gate (AST edition, COMMON-R6 §1 reference implementation).
 *
 * Paseo's real install build (plugins/compiler-build.js) rejects imports of packages that are not
 * declared in the plugin's package.json — including `import type` from a transitive dependency such
 * as `@getpaseo/client` — and rejects Node builtin runtime imports reachable from the client entry.
 * A dev node_modules happens to contain transitive packages, so a plain `tsc --noEmit` does not
 * catch these violations; the real install does.
 *
 * This gate parses every source file reachable from the plugin entries with the TypeScript AST
 * (never regex over source text, so TSX apostrophes / comments / string literals cannot produce
 * false positives) and asserts:
 *   1. Client-reachable files must not import Node builtins at runtime (`node:*` / isBuiltin);
 *      type-only imports are allowed. Server-reachable files may use builtins freely.
 *   2. Every imported package name must be declared in package.json (dependencies /
 *      devDependencies / peerDependencies / optionalDependencies), except the host externals:
 *      always exempt: @getpaseo/plugin, zod, react, react-native, @tanstack/react-query, @types/node;
 *      type-only exempt: @getpaseo/protocol. `@getpaseo/client` is NOT exempt.
 *
 * The script is self-contained and only depends on DEFAULT_ROOT (the repository root derived from
 * its own location), so other plugin repositories can reuse it verbatim.
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

const ALWAYS_EXEMPT_PACKAGES = new Set([
  '@getpaseo/plugin',
  'zod',
  'react',
  'react-native',
  '@tanstack/react-query',
  '@types/node',
]);
const TYPE_ONLY_EXEMPT_PACKAGES = new Set(['@getpaseo/protocol']);

function packageName(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Extracts every import/re-export specifier with its type-only flag via the TypeScript AST.
 * Covers: import declarations (clause-level and per-specifier `type` modifiers), export
 * declarations, dynamic import("...") / require("...") calls, and import type nodes
 * (`typeof import("...")` / `import("...").Type`).
 */
function collectImports(filePath, src) {
  const sourceFile = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  const imports = [];
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const push = (specifier, isTypeOnly, node) => {
    imports.push({ specifier, isTypeOnly, line: lineOf(node) });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let isTypeOnly = Boolean(clause?.isTypeOnly);
      if (!isTypeOnly && clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const elements = clause.namedBindings.elements;
        isTypeOnly = elements.length > 0 && elements.every((element) => element.isTypeOnly);
      }
      push(node.moduleSpecifier.text, isTypeOnly, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, Boolean(node.isTypeOnly), node);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      push(node.arguments[0].text, false, node);
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
        push(argument.literal.text, true, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

/** Resolves a relative specifier to a local source file, following TypeScript ESM conventions. */
function resolveLocalImport(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier);
  const ext = extname(base);
  const candidates = [];
  if (ext === '.js' || ext === '.mjs') {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
  } else if (ext) {
    candidates.push(base);
  } else {
    candidates.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function isSourceFile(filePath) {
  return /\.[cm]?[jt]sx?$/.test(filePath);
}

/** BFS over local relative imports starting from the given entry files. */
function reachableFiles(entries) {
  const visited = new Set();
  const queue = [...entries];
  const importsByFile = new Map();
  while (queue.length > 0) {
    const file = resolve(queue.shift());
    if (visited.has(file)) continue;
    visited.add(file);
    if (!isSourceFile(file)) continue;
    let src;
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const imports = collectImports(file, src);
    importsByFile.set(file, imports);
    for (const record of imports) {
      if (record.specifier.startsWith('.') || record.specifier.startsWith('/')) {
        const dependency = resolveLocalImport(record.specifier, file);
        if (dependency) queue.push(dependency);
      }
    }
  }
  return { visited, importsByFile };
}

export function checkImportBoundary(root = DEFAULT_ROOT) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const serverEntries = ['index.server.ts', 'index.server.tsx']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
  const clientEntries = ['index.client.ts', 'index.client.tsx']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));

  const serverGraph = reachableFiles(serverEntries);
  const clientGraph = reachableFiles(clientEntries);
  const violations = [];

  const allFiles = new Set([...serverGraph.visited, ...clientGraph.visited]);
  for (const file of [...allFiles].sort()) {
    if (!isSourceFile(file)) continue;
    const serverImports = serverGraph.importsByFile.get(file) ?? [];
    const clientImports = clientGraph.importsByFile.get(file) ?? [];
    const clientReachable = clientGraph.visited.has(file);
    // A file reachable from both entries is judged by the stricter client rules; dedupe records
    // by specifier+line so shared files are not reported twice.
    const records = new Map();
    for (const record of [...serverImports, ...clientImports]) {
      records.set(`${record.specifier}:${record.line}:${record.isTypeOnly}`, record);
    }
    for (const record of records.values()) {
      const { specifier, isTypeOnly, line } = record;
      const isNodeBuiltin = specifier.startsWith('node:') || isBuiltin(specifier);
      if (isNodeBuiltin) {
        if (clientReachable && !isTypeOnly) {
          violations.push({
            file,
            line,
            specifier,
            package: specifier,
            reason: 'client-reachable runtime import of a Node builtin is rejected by the Paseo client bundle boundary (type-only imports are allowed)',
          });
        }
        continue;
      }
      if (specifier.startsWith('.') || specifier.startsWith('/')) continue;
      const name = packageName(specifier);
      if (ALWAYS_EXEMPT_PACKAGES.has(name)) continue;
      if (TYPE_ONLY_EXEMPT_PACKAGES.has(name) && isTypeOnly) continue;
      if (declared.has(name)) continue;
      violations.push({
        file,
        line,
        specifier,
        package: name,
        reason: TYPE_ONLY_EXEMPT_PACKAGES.has(name)
          ? `package "${name}" is only host-exempt for type-only imports; this runtime import must be declared in package.json`
          : `package "${name}" is not declared in package.json (dependencies/devDependencies/peerDependencies/optionalDependencies) and is not a host external`,
      });
    }
  }

  return {
    declared: [...declared],
    entries: [...serverEntries, ...clientEntries],
    scannedServer: [...serverGraph.visited].filter(isSourceFile).sort(),
    scannedClient: [...clientGraph.visited].filter(isSourceFile).sort(),
    violations,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const result = checkImportBoundary();
  if (result.violations.length > 0) {
    console.error('Import boundary check FAILED: imports reachable from plugin entries violate the Paseo bundle boundary.');
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}: imports "${v.specifier}" — ${v.reason}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `Import boundary check passed: ${result.scannedServer.length} server-reachable + ${result.scannedClient.length} client-reachable source files; all imports respect the Paseo boundary.`,
    );
  }
}

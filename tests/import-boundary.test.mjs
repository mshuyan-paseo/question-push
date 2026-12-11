import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkImportBoundary } from '../scripts/check-import-boundary.mjs';

/**
 * COMMON-R6 §1.3.4 unit coverage for the canonical AST import-boundary gate
 * (dsh-orchestrator@acd8102 reference implementation, reused verbatim per §4.1;
 * only the real-source assertions in ① are adapted to this repository).
 * Required scenarios: ① real plugin source passes; ② TSX apostrophes / comment / string pseudo
 * imports produce no false positives; ③ undeclared `import type` from @getpaseo/client is caught;
 * ④ runtime `import fs from "node:fs"` reachable from the client entry is caught.
 */

async function makeFixture(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'question-push-import-boundary-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  return dir;
}

function fixturePackage(dependencies = {}) {
  return JSON.stringify({ name: 'fixture-plugin', version: '0.0.0', dependencies });
}

test('import-boundary: ① real question-push source passes with zero violations', () => {
  const result = checkImportBoundary();
  assert.deepEqual(result.violations, []);
  assert.ok(result.scannedServer.length > 0, 'server entry graph must be scanned');
  assert.ok(result.scannedClient.length > 0, 'client entry graph must be scanned');
  assert.ok(result.entries.some((entry) => entry.endsWith('index.server.ts')));
  assert.ok(result.entries.some((entry) => entry.endsWith('index.client.tsx')));
  assert.ok(result.declared.includes('@getpaseo/plugin'), 'declared list comes from package.json');
});

test('import-boundary: ② TSX apostrophes, comments and string pseudo-imports never false-positive', async (t) => {
  const dir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': [
      'import { Text, View } from "react-native";',
      '// import fs from "node:fs";',
      '/* import evil from "evil-pkg"; */',
      'const tricky = "it\'s fine — require(\'undeclared-pkg\') and import \'fake-pkg\'";',
      "const tpl = `don't import \"nope-pkg\" here`;",
      'export default function Fixture() {',
      '  return (',
      '    <View>',
      '      <Text>don\'t panic; import "still-not-real" from text</Text>',
      '      <Text>{tricky}{tpl}</Text>',
      '    </View>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'index.server.ts': 'import fs from "node:fs";\nexport const x = fs;\n',
  });
  const result = checkImportBoundary(dir);
  assert.deepEqual(result.violations, []);
});

test('import-boundary: ③ undeclared import type from @getpaseo/client is caught; declaring it passes', async (t) => {
  const source = 'import type { PaseoApi } from "@getpaseo/client";\nexport type Api = PaseoApi;\n';
  const undeclaredDir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': source,
  });
  const result = checkImportBoundary(undeclaredDir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0];
  assert.equal(violation.package, '@getpaseo/client');
  assert.equal(violation.specifier, '@getpaseo/client');
  assert.ok(violation.file.endsWith('index.client.tsx'));
  assert.equal(violation.line, 1);
  assert.match(violation.reason, /not declared/);

  const declaredDir = await makeFixture(t, {
    'package.json': fixturePackage({ '@getpaseo/client': '0.20.3' }),
    'index.client.tsx': source,
  });
  assert.deepEqual(checkImportBoundary(declaredDir).violations, []);
});

test('import-boundary: ④ runtime node:fs reachable from the client entry is caught; type-only and server usage pass', async (t) => {
  const dir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': 'import { helper } from "./helper";\nexport default helper;\n',
    'helper.ts': 'import fs from "node:fs";\nexport const helper = () => fs;\n',
    'index.server.ts': 'import { readFile } from "node:fs/promises";\nexport const read = readFile;\n',
  });
  const result = checkImportBoundary(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0];
  assert.ok(violation.file.endsWith('helper.ts'), 'violation must point at the transitively reachable file');
  assert.equal(violation.specifier, 'node:fs');
  assert.match(violation.reason, /client-reachable runtime import/);

  const typeOnlyDir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': 'import type { Stats } from "node:fs";\nexport type S = Stats;\n',
    'index.server.ts': 'import fs from "node:fs";\nexport const x = fs;\n',
  });
  assert.deepEqual(checkImportBoundary(typeOnlyDir).violations, []);
});

test('import-boundary: per-specifier type modifiers and export declarations are classified correctly', async (t) => {
  const dir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': [
      'import { type ReactNode, useState } from "react";',
      'export { helper } from "./helper";',
      'export type { Thing } from "./types";',
      'export const value = useState;',
      '',
    ].join('\n'),
    'helper.ts': 'import { createRequire } from "node:module";\nexport const helper = createRequire;\n',
    'types.ts': 'export interface Thing { a: string }\n',
  });
  const result = checkImportBoundary(dir);
  // react is host-exempt even at runtime; the transitive runtime node:module import must fail.
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].specifier, 'node:module');
  assert.ok(result.violations[0].file.endsWith('helper.ts'));

  const allTypeDir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': 'import { type A, type B } from "@getpaseo/protocol";\nexport type X = A | B;\n',
  });
  assert.deepEqual(checkImportBoundary(allTypeDir).violations, [], 'all-type named clauses make the import type-only');
});

test('import-boundary: @getpaseo/protocol is exempt only for type-only imports', async (t) => {
  const typeDir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.client.tsx': 'import type { Foo } from "@getpaseo/protocol";\nexport type X = Foo;\n',
  });
  assert.deepEqual(checkImportBoundary(typeDir).violations, []);

  const runtimeDir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.server.ts': 'import { foo } from "@getpaseo/protocol";\nexport const x = foo;\n',
  });
  const result = checkImportBoundary(runtimeDir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, '@getpaseo/protocol');
  assert.match(result.violations[0].reason, /type-only/);
});

test('import-boundary: undeclared packages via export-from, dynamic import, require and import-type nodes are caught', async (t) => {
  const dir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.server.ts': [
      'export { parse } from "yaml";',
      'export const lazy = () => import("left-pad");',
      'const req = require("some-cjs-pkg");',
      'export type T = typeof import("type-fest").JsonObject;',
      'export const r = req;',
      '',
    ].join('\n'),
  });
  const result = checkImportBoundary(dir);
  const packages = result.violations.map((v) => v.package).sort();
  assert.deepEqual(packages, ['left-pad', 'some-cjs-pkg', 'type-fest', 'yaml']);
  for (const violation of result.violations) {
    assert.ok(violation.line >= 1 && violation.line <= 5);
  }
});

test('import-boundary: undeclared runtime package on the server side is caught; host externals stay exempt', async (t) => {
  const dir = await makeFixture(t, {
    'package.json': fixturePackage(),
    'index.server.ts': 'import { stringify } from "yaml";\nexport const x = stringify;\n',
    'index.client.tsx': [
      'import { useRpc } from "@getpaseo/plugin/client";',
      'import { SettingsRow } from "@getpaseo/plugin/client/ui";',
      'import { z } from "zod";',
      'import { useQuery } from "@tanstack/react-query";',
      'import { View } from "react-native";',
      'export const x = [useRpc, SettingsRow, z, useQuery, View];',
      '',
    ].join('\n'),
  });
  const result = checkImportBoundary(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, 'yaml');
  assert.ok(result.violations[0].file.endsWith('index.server.ts'));
});
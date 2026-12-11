import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkImportBoundary } from '../scripts/check-import-boundary.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Fixtures live in the OS temp directory and are removed afterwards; nothing is
// ever written inside the repository.
function fixture(t, files, pkg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'import-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '0.0.0', ...pkg }, null, 2));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

test('① the real plugin source passes with zero violations from both entries', () => {
  const result = checkImportBoundary(ROOT);
  assert.deepEqual(result.violations, []);
  assert.ok(result.scannedServer.length > 0, 'server entry must reach source files');
  assert.ok(result.scannedClient.length > 0, 'client entry must reach source files');
  assert.ok(result.entries.length >= 1);
});

test('② TSX apostrophes and comment/string pseudo-imports produce no false positives', (t) => {
  const dir = fixture(t, {
    'index.client.tsx': [
      "// import fake from 'commented-out';",
      "/* import alsoFake from 'block-comment'; */",
      "import { useEffect } from 'react';",
      'const message = "it\'s fine";',
      "const template = `don't import 'fake-template' here`;",
      'const quoted = \'from "fake-string"\';',
      'export default function Fixture() {',
      '  useEffect(() => {}, []);',
      '  return <View>{message}{template}{quoted}</View>;',
      '}',
    ].join('\n'),
  }, { devDependencies: { react: '19.1.0' } });
  const result = checkImportBoundary(dir);
  assert.deepEqual(result.violations, []);
  assert.ok(result.scannedClient.some((file) => file.endsWith('index.client.tsx')));
});

test('③ an undeclared @getpaseo/client type import is rejected; declaring it passes', (t) => {
  const source = "import type { AgentRef } from '@getpaseo/client';\nexport default function contribute() { return null as unknown as AgentRef; }\n";
  const undeclared = fixture(t, { 'index.client.ts': source });
  const result = checkImportBoundary(undeclared);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, '@getpaseo/client');
  assert.equal(result.violations[0].specifier, '@getpaseo/client');
  assert.match(result.violations[0].reason, /not declared/);
  const declared = fixture(t, { 'index.client.ts': source }, { devDependencies: { '@getpaseo/client': '0.20.3' } });
  assert.deepEqual(checkImportBoundary(declared).violations, []);
});

test('④ a runtime node:fs import reachable from the client entry is rejected', (t) => {
  const files = {
    'index.client.ts': "import { helper } from './helper.ts';\nexport default function contribute() { return helper; }\n",
    'helper.ts': "import fs from 'node:fs';\nexport const helper = fs;\n",
  };
  const clientSide = fixture(t, files);
  const result = checkImportBoundary(clientSide);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].specifier, 'node:fs');
  assert.match(result.violations[0].reason, /client/);
  assert.ok(result.violations[0].file.endsWith('helper.ts'));

  // The same file reachable only from the server entry is allowed.
  const serverSide = fixture(t, {
    'index.server.ts': files['index.client.ts'],
    'helper.ts': files['helper.ts'],
  });
  assert.deepEqual(checkImportBoundary(serverSide).violations, []);

  // A type-only builtin import on the client is allowed.
  const typeOnly = fixture(t, {
    'index.client.ts': "import type { Stats } from 'node:fs';\nexport default function contribute() { return null as unknown as Stats; }\n",
  });
  assert.deepEqual(checkImportBoundary(typeOnly).violations, []);
});

test('@getpaseo/protocol is exempt only for type-only imports', (t) => {
  const typeOnly = fixture(t, {
    'index.server.ts': "import type { AgentInfo } from '@getpaseo/protocol';\nexport default function contribute() { return null as unknown as AgentInfo; }\n",
  });
  assert.deepEqual(checkImportBoundary(typeOnly).violations, []);
  const runtime = fixture(t, {
    'index.server.ts': "import { describeAgent } from '@getpaseo/protocol';\nexport default function contribute() { return describeAgent; }\n",
  });
  const result = checkImportBoundary(runtime);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, '@getpaseo/protocol');
});

test('all-type-only named bindings count as type-only; mixed bindings do not', (t) => {
  const allType = fixture(t, {
    'index.server.ts': "import { type Foo, type Bar } from '@getpaseo/protocol';\nexport default function contribute() { return null as unknown as Foo | Bar; }\n",
  });
  assert.deepEqual(checkImportBoundary(allType).violations, []);
  const mixed = fixture(t, {
    'index.server.ts': "import { type Foo, Bar } from '@getpaseo/protocol';\nexport default function contribute() { return Bar as unknown as Foo; }\n",
  });
  assert.equal(checkImportBoundary(mixed).violations.length, 1);
});

test('dynamic import(), require(), re-exports and import-type nodes are all checked', (t) => {
  const dir = fixture(t, {
    'index.server.ts': [
      "export { thing } from 'undeclared-reexport';",
      "export type { T } from '@getpaseo/protocol';",
      "type Lazy = import('undeclared-import-type').T;",
      "export default async function contribute() {",
      "  const dynamic = await import('undeclared-dynamic');",
      "  const required = require('undeclared-require');",
      '  return { dynamic, required };',
      '}',
    ].join('\n'),
  });
  const result = checkImportBoundary(dir);
  const packages = result.violations.map((violation) => violation.package).sort();
  assert.deepEqual(packages, ['undeclared-dynamic', 'undeclared-import-type', 'undeclared-reexport', 'undeclared-require']);
});

test('a .js specifier maps to the .ts source for reachability', (t) => {
  const dir = fixture(t, {
    'index.client.ts': "import { helper } from './helper.js';\nexport default function contribute() { return helper; }\n",
    'helper.ts': "import path from 'node:path';\nexport const helper = path;\n",
  });
  const result = checkImportBoundary(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].specifier, 'node:path');
});

test('host externals stay exempt without a package.json declaration', (t) => {
  const dir = fixture(t, {
    'index.client.tsx': [
      "import { useState } from 'react';",
      "import { View } from 'react-native';",
      "import { useQuery } from '@tanstack/react-query';",
      "import { z } from 'zod';",
      "import { useRpc } from '@getpaseo/plugin/client';",
      "import { SidebarRow } from '@getpaseo/plugin/client/ui';",
      'export default function Fixture() { return <View>{String(useState(0)[0])}{z.string().parse("x")}{String(useQuery)}{String(useRpc)}{String(SidebarRow)}</View>; }',
    ].join('\n'),
  });
  assert.deepEqual(checkImportBoundary(dir).violations, []);
});
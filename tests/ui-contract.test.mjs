import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkUiContract } from '../scripts/check-ui-contract.mjs';

/**
 * canonical-v3 STATIC fast-hint gate unit coverage (COMMON-R6 §6: static v3 keeps U1/U3/U4/U5a
 * only). U2 (row parent) and U5b (component root multi-row Fragment) are NO LONGER static rules —
 * they are enforced by the runtime G2 structure tests in tests/ui-structure/ (which render the
 * real host tree). This file therefore covers only the static rules; the compliant fixture still
 * exercises the §5.4 forms so the static gate raises no false positives on them.
 * Required: ① real plugin source clean; ② one violating fixture per static rule with exact line;
 * ③ compliant compositions produce no false positives.
 */

async function makeFixture(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'question-push-ui-contract-'));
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

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source, marker) {
  const index = source.split('\n').findIndex((line) => line.includes(marker));
  assert.ok(index >= 0, `marker not found in fixture: ${marker}`);
  return index + 1;
}

test('ui-contract: ① real question-push client source is U1/U3/U4/U5a clean', () => {
  const result = checkUiContract();
  assert.deepEqual(result.violations, []);
  assert.ok(result.scanned.length >= 3, 'client entry graph must include the settings screen');
  assert.ok(result.scanned.some((file) => file.endsWith('index.client.tsx')));
  assert.ok(result.scanned.some((file) => file.endsWith('notifications.tsx')));
});

test('ui-contract: ② U1 — SettingsSection.trailing is caught with its exact line', async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
    'export default function Fixture() {',
    '  return (',
    '    <SettingsSection title="t" trailing={<SettingsRow label="action" />}>',
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    '    </SettingsSection>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, { 'index.client.tsx': source });
  const result = checkUiContract(dir);
  // v3-r3: U1 reports both the heading-only-slot rule and the literal-row-in-trailing rule
  // (SettingsSection/SettingsGroup.trailing must not contain SettingsCard/Settings* rows).
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.rule === 'U1'));
  assert.ok(result.violations.every((v) => v.line === lineOf(source, 'trailing=')));
  assert.ok(result.violations.every((v) => v.file.endsWith('index.client.tsx')));
});

test('ui-contract: ② U3 — empty and whitespace-only labels are caught with exact lines', async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    'export default function Fixture() {',
    '  return (',
    '    <SettingsCard>',
    '      <SettingsRow label="" />',
    '      <SettingsRow label="   " />',
    '      <SettingsRow label={" "} />',
    '      <SettingsRow label="ok" />',
    '    </SettingsCard>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, { 'index.client.tsx': source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 3);
  assert.ok(result.violations.every((v) => v.rule === 'U3'));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, 'label=""'), lineOf(source, 'label="   "'), lineOf(source, 'label={" "}')],
  );
});

test('ui-contract: ② U4 — nested SettingsCard is caught at any JSX depth', async (t) => {
  const source = [
    'import { View } from "react-native";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    'export default function Fixture() {',
    '  return (',
    '    <SettingsCard>',
    '      <View>',
    '        <SettingsCard>',
    '          <SettingsRow label="inner" />',
    '        </SettingsCard>',
    '      </View>',
    '    </SettingsCard>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, { 'index.client.tsx': source });
  const result = checkUiContract(dir);
  // The inner card nests (U4). The inner SettingsRow has a non-empty label, so U3 stays quiet;
  // the outer card's direct View child is not a Fragment, so U5a stays quiet. One violation.
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].rule, 'U4');
  const innerCardLine = source
    .split('\n')
    .map((line, index) => (line.includes('<SettingsCard>') ? index + 1 : 0))
    .filter((line) => line > 0)
    .at(-1);
  assert.equal(result.violations[0].line, innerCardLine);
});

test('ui-contract: ② U5a — a multi-row Fragment in a card child slot is caught with its exact line', async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    'export default function Fixture({ cond }) {',
    '  return (',
    '    <SettingsCard>',
    '      {cond && <><SettingsRow label="a" /><SettingsRow label="b" /></>}',
    '    </SettingsCard>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, { 'index.client.tsx': source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0];
  assert.equal(violation.rule, 'U5');
  assert.equal(violation.line, lineOf(source, '<><SettingsRow'));
  assert.ok(violation.file.endsWith('index.client.tsx'));
});

test('ui-contract: ② U5a — a .map callback returning a two-row Fragment is caught with its exact line', async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    'export default function Fixture({ items }) {',
    '  return (',
    '    <SettingsCard>',
    '      {items.map((item) => <Fragment key={item}><SettingsRow label="a" /><SettingsRow label="b" /></Fragment>)}',
    '    </SettingsCard>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, { 'index.client.tsx': source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0];
  assert.equal(violation.rule, 'U5');
  assert.equal(violation.line, lineOf(source, '<Fragment key={item}>'));
  assert.ok(violation.file.endsWith('index.client.tsx'));
});

test('ui-contract: ③ compliant compositions produce no false positives (§5.4 forms)', async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { Icon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";',
    'function CustomAction() {',
    '  return <SettingsAction label="root action" actionLabel="go" onPress={() => {}} />;',
    '}',
    'function WholeCard() {',
    '  return (',
    '    <SettingsCard>',
    '      <SettingsRow label="card row a" />',
    '      <SettingsRow label="card row b" />',
    '    </SettingsCard>',
    '  );',
    '}',
    'export default function Fixture({ cond, items }) {',
    '  return (',
    '    <SettingsSection title="t">',
    '      <SettingsCard>',
    '        <Fragment>',
    '          {cond && <SettingsSwitch label="x" value={cond} onValueChange={() => {}} />}',
    '        </Fragment>',
    '        {cond ? <SettingsRow label="yes" /> : <SettingsRow label="no" />}',
    '        {cond && <SettingsRow label="per-row a" />}',
    '        {cond && <SettingsRow label="per-row b" />}',
    '        {cond && [<SettingsRow key="a" label="arr a" />, <SettingsRow key="b" label="arr b" />]}',
    '        {items.map((item) => <SettingsRow key={item} label={item} />)}',
    '        <CustomAction />',
    '      </SettingsCard>',
    '      <WholeCard />',
    '      <SidebarRow icon="Plus" trailing={<Icon name="ChevronRight" />} onPress={() => {}} />',
    '    </SettingsSection>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, { 'index.client.tsx': source });
  const result = checkUiContract(dir);
  assert.deepEqual(result.violations, []);
});

test('ui-contract: rows reachable through local modules are scanned; server-only files are not', async (t) => {
  const screen = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    'export function Screen() {',
    '  return (',
    '    <SettingsCard>',
    '      <SettingsRow label="" />',
    '    </SettingsCard>',
    '  );',
    '}',
    '',
  ].join('\n');
  const dir = await makeFixture(t, {
    'index.client.tsx': 'import { Screen } from "./screen";\nexport default Screen;\n',
    'screen.tsx': screen,
    // A server-only file with the same violation must NOT be scanned by the UI gate.
    'index.server.ts': 'import { SettingsRow } from "@getpaseo/plugin/client/ui";\nexport const x = SettingsRow;\n',
  });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].rule, 'U3');
  assert.ok(result.violations[0].file.endsWith('screen.tsx'));
  assert.equal(result.violations[0].line, lineOf(screen, 'label=""'));
  assert.ok(!result.scanned.some((file) => file.endsWith('index.server.ts')));
});
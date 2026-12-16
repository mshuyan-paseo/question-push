import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + '\n';

function fixture(t, options = {}) {
  const temp = realpathSync(tmpdir());
  const cwd = realpathSync(mkdtempSync(join(temp, 'paseo-release-test-')));
  t.after(() => {
    assert.equal(dirname(realpathSync(cwd)), temp);
    assert.match(basename(cwd), /^paseo-release-test-/);
    rmSync(cwd, { recursive: true });
  });
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.git', 'empty-global') };
  const git = (...args) => {
    const p = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr || p.error?.message);
    return p.stdout.trim();
  };
  const write = (file, value) => writeFileSync(join(cwd, file), json(value));
  const writeText = (file, value) => {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const read = (file) => JSON.parse(readFileSync(join(cwd, file), 'utf8'));
  const readText = (file) => readFileSync(join(cwd, file), 'utf8');
  git('init', '-q', '-b', 'dev');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.hooksPath', join(cwd, '.git', 'hooks'));
  write('package.json', {
    name: 'test-plugin',
    ...(options.noVersion ? {} : { version: '0.2.3' }),
    ...(options.scripts ? { scripts: options.scripts } : {}),
  });
  if (!options.noLock) {
    write('package-lock.json', {
      name: 'test-plugin', version: '0.2.3', lockfileVersion: 3,
      packages: { '': { name: 'test-plugin', version: '0.2.3' }, 'node_modules/example': { version: '8.0.0' } },
    });
  }
  write('paseo-plugin.json', {
    id: 'test-plugin',
    description: options.description ?? 'v0.1.0 · v0.2.3 · Root description',
    translations: {
      'zh-CN': { name: '示例', description: 'v0.2.3 · 中文描述' },
      fr: { name: 'Exemple' },
    },
  });
  if (options.versionTs) {
    writeText('shared/version.ts', options.versionTs);
  }
  git('add', '.');
  git('commit', '-qm', 'Initial fixture');
  const before = git('rev-parse', 'HEAD');
  if (options.mainBranch) {
    git('branch', 'main');
  }
  const run = (argument, extraArgs = []) => spawnSync(process.execPath, [script, ...extraArgs, argument], { cwd, env, encoding: 'utf8' });
  const unchanged = (tags = '') => {
    assert.equal(git('rev-parse', 'HEAD'), before);
    assert.equal(git('tag', '--list'), tags);
    assert.equal(git('status', '--porcelain'), '');
    if (options.mainBranch) {
      assert.equal(git('rev-parse', 'refs/heads/main'), before, 'main must not move on a refused release');
    }
  };
  return { cwd, git, read, readText, run, unchanged, before };
}

test('releases metadata and an annotated tag, atomically advances dev AND main, and repeating an explicit version is a no-op', (t) => {
  const { git, read, run, before } = fixture(t, { mainBranch: true });
  const first = run('v0.2.4');
  assert.equal(first.status, 0, first.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.notEqual(commit, before);
  assert.equal(git('rev-parse', 'refs/heads/main'), commit, 'main fast-forwards to the release commit in the same transaction');
  assert.equal(git('cat-file', '-t', 'v0.2.4'), 'tag');
  assert.equal(git('rev-parse', 'v0.2.4^{}'), commit);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(read('package.json').version, '0.2.4');
  const lock = read('package-lock.json');
  assert.equal(lock.version, '0.2.4');
  assert.equal(lock.packages[''].version, '0.2.4');
  assert.equal(lock.packages['node_modules/example'].version, '8.0.0');
  const manifest = read('paseo-plugin.json');
  assert.equal(manifest.description, 'v0.2.4 · Root description');
  assert.deepEqual(manifest.translations, {
    'zh-CN': { name: '示例', description: 'v0.2.4 · 中文描述' },
    fr: { name: 'Exemple' },
  });
  const tag = git('rev-parse', 'v0.2.4');
  const again = run('0.2.4');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('rev-parse', 'refs/heads/main'), commit);
  assert.equal(git('rev-parse', 'v0.2.4'), tag);
});

test('creates main at the release commit when main does not exist yet', (t) => {
  const { git, run } = fixture(t);
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/heads/main'), '');
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'refs/heads/main'), commit, 'main is created inside the same atomic transaction');
  assert.equal(git('rev-parse', 'refs/heads/dev'), commit);
  assert.equal(git('cat-file', '-t', 'v0.2.4'), 'tag');
});

test('relative versions reset the appropriate components', (t) => {
  const { read, run, git } = fixture(t, { mainBranch: true });
  for (const [bump, expected] of [['patch', '0.2.4'], ['minor', '0.3.0'], ['major', '1.0.0']]) {
    const result = run(bump);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('package.json').version, expected);
    assert.equal(git('rev-parse', 'refs/heads/main'), git('rev-parse', 'HEAD'), 'main follows every release');
  }
});

test('adds a missing version without creating a lockfile', (t) => {
  const { git, read, run } = fixture(t, { noVersion: true, noLock: true });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.0.1');
  assert.doesNotMatch(git('ls-tree', '--name-only', 'HEAD'), /package-lock/);
});

test('rejects an invalid version and an unrelated pre-existing tag before making changes', (t) => {
  const { git, run, unchanged } = fixture(t);
  assert.match(run('00.2.4').stderr, /version/i);
  unchanged();
  git('tag', 'v0.2.4');
  assert.match(run('0.2.4').stderr, /tag.*exists/i);
  unchanged('v0.2.4');
});

test('refuses a wrong branch, dirty tree, or missing description', (t) => {
  const { cwd, git, run, unchanged } = fixture(t, { description: '' });
  git('switch', '-qc', 'other');
  assert.match(run('patch').stderr, /\bdev\b/);
  unchanged();
  git('switch', '-q', 'dev');
  const userFile = join(cwd, 'user-notes.txt');
  writeFileSync(userFile, 'keep me');
  assert.match(run('patch').stderr, /clean/i);
  assert.equal(readFileSync(userFile, 'utf8'), 'keep me');
  git('add', 'user-notes.txt');
  git('commit', '-qm', 'User notes');
  const head = git('rev-parse', 'HEAD');
  assert.match(run('patch').stderr, /description/i);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('tag', '--list'), '');
  assert.equal(git('status', '--porcelain'), '');
});

test('refuses to release when main has diverged from dev and moves no ref at all', (t) => {
  const { cwd, git, read, run, before } = fixture(t, { mainBranch: true });
  git('switch', '-q', 'main');
  writeFileSync(join(cwd, 'main-only.txt'), 'divergence');
  git('add', 'main-only.txt');
  git('commit', '-qm', 'Main-only commit');
  const divergedMain = git('rev-parse', 'refs/heads/main');
  git('switch', '-q', 'dev');
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main.*diverged/i);
  assert.equal(git('rev-parse', 'HEAD'), before, 'dev did not move');
  assert.equal(git('rev-parse', 'refs/heads/main'), divergedMain, 'main did not move');
  assert.equal(git('tag', '--list'), '', 'no tag was created');
  assert.equal(git('status', '--porcelain'), '', 'no half-applied worktree changes');
  assert.equal(read('package.json').version, '0.2.3');
  assert.equal(read('package-lock.json').packages[''].version, '0.2.3');
});

test('rolls back metadata and leaves dev, main and tag unchanged if Git rejects publishing refs', (t) => {
  const { cwd, read, run, unchanged } = fixture(t, { mainBranch: true });
  const hookDir = join(cwd, '.git', 'hooks');
  mkdirSync(hookDir, { recursive: true });
  const hook = join(hookDir, 'reference-transaction');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" != prepared ]\n');
  chmodSync(hook, 0o755);
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /reference-transaction hook|ref updates aborted by hook/i);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
  assert.equal(read('package-lock.json').packages[''].version, '0.2.3');
});

test('blocks release when test script fails and leaves worktree, HEAD and tags untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    scripts: { test: 'node -e "process.exit(1)"' },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('blocks release when build:check fails and leaves worktree, HEAD and tags untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /build:check failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('completes release when typecheck, build:check and test scripts pass', (t) => {
  const { read, run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('completes release when typecheck and test scripts pass', (t) => {
  const { read, run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('re-releasing an already released version skips workspace checks', (t) => {
  const { run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(1)"',
    },
  });
  const first = run('patch', ['--skip-checks']);
  assert.equal(first.status, 0, first.stderr);
  const commit = git('rev-parse', 'HEAD');
  const tag = git('rev-parse', 'v0.2.4');

  const second = run('0.2.4');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('rev-parse', 'v0.2.4'), tag);
  assert.equal(git('status', '--porcelain'), '');
});

test('--skip-checks prints a loud warning and records [skip-checks] in the commit AND tag messages', (t) => {
  const { run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(1)"',
      'build:check': 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(1)"',
    },
  });
  const result = run('patch', ['--skip-checks']);
  assert.equal(result.status, 0, result.stderr);
  // Loud, uppercase, red-colored warning naming the bypass and the audit marker.
  assert.match(result.stderr, /WARNING: --skip-checks BYPASSES/);
  assert.match(result.stderr, /\[skip-checks\] WILL BE RECORDED/);
  assert.ok(result.stderr.includes(String.fromCharCode(27) + '[31m'), 'warning must be ANSI red');
  // The audit marker is mandatory in both the release commit and the annotated tag.
  const commitMsg = git('log', '-1', '--format=%B');
  assert.match(commitMsg, /Release v0\.2\.4 \[skip-checks\]/);
  const tagMsg = git('tag', '-l', '--format=%(contents)', 'v0.2.4');
  assert.match(tagMsg, /Release v0\.2\.4 \[skip-checks\]/);
  assert.equal(git('cat-file', '-t', 'v0.2.4'), 'tag');
});

test('a normal release carries no [skip-checks] marker and runs the gates', (t) => {
  const { run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.includes('[skip-checks]'), false);
  assert.equal(result.stderr.includes('WARNING: --skip-checks'), false);
  const commitMsg = git('log', '-1', '--format=%B');
  assert.equal(commitMsg.includes('[skip-checks]'), false);
  const tagMsg = git('tag', '-l', '--format=%(contents)', 'v0.2.4');
  assert.equal(tagMsg.includes('[skip-checks]'), false);
});

test('npm run scripts do not emit DEP0190 warnings', (t) => {
  const { run } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.includes('DEP0190'), false, 'release should not produce DEP0190 warnings');
});

test('releases update shared/version.ts and repeating the same version skips with matching check', (t) => {
  const { git, readText, run } = fixture(t, {
    versionTs: 'export const PLUGIN_VERSION = "0.2.3";\n',
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const first = run('patch');
  assert.equal(first.status, 0, first.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(readText('shared/version.ts'), 'export const PLUGIN_VERSION = "0.2.4";\n');

  const again = run('0.2.4');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(readText('shared/version.ts'), 'export const PLUGIN_VERSION = "0.2.4";\n');
});

test('rejects malformed shared/version.ts and leaves worktree, HEAD and tags untouched', (t) => {
  const { run, unchanged } = fixture(t, {
    versionTs: 'export const PLUGIN_VERSION = `0.2.3`;',
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PLUGIN_VERSION/);
  unchanged();
});

// --- Standalone UI gates (G2) ------------------------------------------------
// Each gate appends one byte to .git/gate-runs (inside .git, so the worktree
// stays clean), proving exactly which gates ran and how often.
const markU = 'node -e "require(\'fs\').appendFileSync(\'.git/gate-runs\',\'U\')"';
const markV = 'node -e "require(\'fs\').appendFileSync(\'.git/gate-runs\',\'V\')"';
const markT = 'node -e "require(\'fs\').appendFileSync(\'.git/gate-runs\',\'T\')"';

test('runs standalone test:ui-structure and verify:ui when the test script does not include them', (t) => {
  const { cwd, run } = fixture(t, {
    scripts: {
      test: 'node -e "process.exit(0)"',
      'test:ui-structure': markU,
      'verify:ui': markV,
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, '.git', 'gate-runs'), 'utf8'), 'UV', 'both standalone UI gates ran exactly once, in order');
});

test('does not rerun UI gates that the test script already invokes', (t) => {
  const { cwd, run } = fixture(t, {
    scripts: {
      test: markT + ' && npm run test:ui-structure && npm run verify:ui',
      'test:ui-structure': markU,
      'verify:ui': markV,
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, '.git', 'gate-runs'), 'utf8'), 'TUV', 'each gate ran exactly once via the test chain');
});

test('blocks release when a standalone verify:ui gate fails and leaves refs untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    scripts: {
      test: 'node -e "process.exit(0)"',
      'verify:ui': 'node -e "process.exit(1)"',
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /verify:ui failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEV = 'refs/heads/dev';
const PACKAGE = 'package.json';
const MANIFEST = 'paseo-plugin.json';
const LOCK = 'package-lock.json';
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const oldPrefix = /^(?:v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\s*·\s*)+/i;
const bumps = ['major', 'minor', 'patch'];
let cwd = process.cwd();

function git(args, { input, env = process.env } = {}) {
  const result = spawnSync('git', args, { cwd, env, input, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('git ' + args[0] + ' failed: ' + (result.stderr || result.stdout || result.signal).trim());
  }
  return result.stdout.trimEnd();
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a JSON object');
  }
  return value;
}

function readJson(commit, name) {
  let value;
  try {
    value = JSON.parse(git(['cat-file', 'blob', commit + ':' + name]).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error('Cannot read ' + name + ': ' + error.message);
  }
  return requireObject(value, name);
}

function formatJson(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

function tagFields(ref) {
  return git(['for-each-ref', '--format=%(objecttype) %(objectname) %(*objectname)', ref]).split(' ');
}

function versionParts(value) {
  if (typeof value !== 'string' || !stableVersion.test(value)) {
    throw new Error('Expected a stable version X.Y.Z, got ' + JSON.stringify(value));
  }
  return value.split('.').map(BigInt);
}

function targetVersion(current, input) {
  const parts = versionParts(current ?? '0.0.0');
  const bump = bumps.indexOf(input);
  if (bump !== -1) {
    parts[bump] += 1n;
    return parts.map((value, index) => index > bump ? '0' : value.toString()).join('.');
  }
  const next = input.replace(/^v/, '');
  const firstDifferent = versionParts(next).map((n, index) => n - parts[index]).find((n) => n !== 0n);
  if (firstDifferent < 0n) throw new Error('Target version is older than package.json');
  return next;
}

function prefixDescription(doc, version, label) {
  if (typeof doc.description !== 'string') throw new Error(label + '.description must be a string');
  const original = doc.description.trim().replace(oldPrefix, '').trim();
  if (!original) throw new Error(label + '.description must contain a description after the version');
  doc.description = 'v' + version + ' · ' + original;
}

function prepareMetadata(base, input) {
  const pkg = readJson(base, PACKAGE);
  const current = pkg.version;
  const version = targetVersion(current, input);
  const manifest = readJson(base, MANIFEST);
  prefixDescription(manifest, version, MANIFEST);
  if (Object.hasOwn(manifest, 'translations')) {
    for (const [locale, doc] of Object.entries(requireObject(manifest.translations, 'translations'))) {
      const label = 'translations.' + locale;
      requireObject(doc, label);
      if (Object.hasOwn(doc, 'description')) prefixDescription(doc, version, label);
    }
  }
  pkg.version = version;
  const edits = [[PACKAGE, pkg], [MANIFEST, manifest]];
  if (git(['ls-tree', '--name-only', base, '--', LOCK]) === LOCK) {
    const lock = readJson(base, LOCK);
    lock.version = version;
    if (Object.hasOwn(lock, 'packages')) {
      const packages = requireObject(lock.packages, LOCK + '.packages');
      requireObject(packages[''], LOCK + '.packages[""]').version = version;
    }
    edits.push([LOCK, lock]);
  }
  return { version, current, edits };
}

function createTree(base, edits) {
  // Build and validate the release tree without staging anything in the caller's index.
  const temp = mkdtempSync(join(tmpdir(), 'paseo-release-index-'));
  const index = join(temp, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    git(['read-tree', base], { env });
    for (const [file, value] of edits) {
      const mode = git(['ls-tree', base, '--', file]).split(' ')[0];
      if (mode !== '100644' && mode !== '100755') throw new Error('Expected a tracked regular file: ' + file);
      const blob = git(['hash-object', '-w', '--stdin', '--path=' + file], { input: formatJson(value) });
      git(['update-index', '--cacheinfo', mode + ',' + blob + ',' + file], { env });
    }
    return git(['write-tree'], { env });
  } finally {
    if (existsSync(index)) unlinkSync(index);
    rmdirSync(temp);
  }
}

function requireCleanDev() {
  if (git(['branch', '--show-current']) !== 'dev') throw new Error('Run from branch dev');
  for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']) {
    if (existsSync(resolve(cwd, git(['rev-parse', '--git-path', state])))) {
      throw new Error('Finish the in-progress Git operation before releasing: ' + state);
    }
  }
  if (git(['status', '--porcelain=v1', '--untracked-files=normal'])) {
    throw new Error('A clean worktree and index are required');
  }
}

// Pre-release gate (v2.1.3): runs every workspace check the repository declares — `typecheck`,
// `build:check` (the canonical import-boundary + UI-contract gates) and `test` (which includes
// `test:ui-structure`) — so a failing check aborts the release before any ref moves. Scripts a
// fixture does not declare are skipped (e.g. the release selftest).
// npm is invoked without a shell argument string (dsh-orchestrator@acd8102 pattern) to avoid
// DEP0190 and Windows quoting issues.
function runNpmScript(scriptName) {
  const npmExecPath = process.env.npm_execpath;
  let result;
  if (npmExecPath && /\.(?:c|m)?js$/i.test(npmExecPath)) {
    result = spawnSync(process.execPath, [npmExecPath, 'run', scriptName], {
      cwd, shell: false, stdio: 'pipe', encoding: 'utf8', windowsHide: true,
    });
  } else if (process.platform === 'win32') {
    result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', 'run', scriptName], {
      cwd, shell: false, stdio: 'pipe', encoding: 'utf8', windowsHide: true,
    });
  } else {
    result = spawnSync('npm', ['run', scriptName], {
      cwd, shell: false, stdio: 'pipe', encoding: 'utf8', windowsHide: true,
    });
  }
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  if (result.status !== 0) {
    throw new Error(scriptName + ' failed with status ' + result.status);
  }
}

function runWorkspaceChecks() {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(cwd, PACKAGE), 'utf8'));
  } catch {
    return;
  }
  const scripts = pkg.scripts ?? {};
  if (scripts.typecheck) runNpmScript('typecheck');
  if (scripts['build:check']) runNpmScript('build:check');
  if (scripts.test) runNpmScript('test');
}

function publishLocalRefs(base, commit, tagRef, tagObject) {
  // Apply only the checked fast-forward. The branch and tag then move in one ref transaction.
  requireCleanDev();
  if (git(['rev-parse', 'HEAD']) !== base) throw new Error('dev moved while preparing the release');
  git(['read-tree', '-m', '-u', base, commit]);
  try {
    git(['update-ref', '--stdin'], {
      input: ['start', 'update ' + DEV + ' ' + commit + ' ' + base,
        'create ' + tagRef + ' ' + tagObject, 'prepare', 'commit', ''].join('\n'),
    });
  } catch (error) {
    // Git's two-tree update refuses to overwrite intervening worktree changes.
    if (git(['branch', '--show-current']) !== 'dev' || git(['rev-parse', 'HEAD']) !== base) {
      throw new Error(error.message + '\nRepository changed concurrently; inspect its state before retrying.');
    }
    try {
      git(['read-tree', '-m', '-u', commit, base]);
    } catch (rollbackError) {
      throw new Error(error.message + '\nRollback failed: ' + rollbackError.message);
    }
    throw error;
  }
}

function release(input) {
  if (process.env.GIT_INDEX_FILE) throw new Error('Unset GIT_INDEX_FILE before releasing');
  cwd = git(['rev-parse', '--show-toplevel']);
  requireCleanDev();
  const base = git(['rev-parse', 'HEAD']);
  const { version, current, edits } = prepareMetadata(base, input);
  const tag = 'v' + version;
  const tagRef = 'refs/tags/' + tag;
  const [existingType, , existingCommit] = tagFields(tagRef);
  if (existingType) {
    const metadataMatches = edits.every(([name, value]) =>
      JSON.stringify(readJson(base, name)) === JSON.stringify(value));
    if (current === version && metadataMatches && existingType === 'tag' && existingCommit === base) {
      console.log(tag + ' already released at ' + base + ' (no changes)');
      return;
    }
    throw new Error('Tag ' + tag + ' already exists without a matching release at HEAD');
  }
  if (version === current) throw new Error('This version is already in package.json without a matching release tag');

  runWorkspaceChecks();
  const tree = createTree(base, edits);
  const message = 'Release ' + tag;
  const commit = git(['commit-tree', tree, '-p', base, '-m', message]);
  git(['diff', '--check', base, commit]);
  const tagger = git(['var', 'GIT_COMMITTER_IDENT']);
  const tagObject = git(['mktag'], {
    input: ['object ' + commit, 'type commit', 'tag ' + tag, 'tagger ' + tagger, '', message, ''].join('\n'),
  });
  publishLocalRefs(base, commit, tagRef, tagObject);
  console.log(tag + ' created at ' + commit);
}

const [, , argument, ...rest] = process.argv;
if (!argument || rest.length || argument === '--help' || argument === '-h') {
  console.log('Usage: node scripts/release.mjs <X.Y.Z|patch|minor|major>');
  process.exitCode = (argument === '--help' || argument === '-h') && rest.length === 0 ? 0 : 1;
} else {
  try {
    release(argument);
  } catch (error) {
    console.error('Release failed: ' + error.message);
    process.exitCode = 1;
  }
}

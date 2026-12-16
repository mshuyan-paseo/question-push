import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEV = 'refs/heads/dev';
const MAIN = 'refs/heads/main';
const PACKAGE = 'package.json';
const MANIFEST = 'paseo-plugin.json';
const LOCK = 'package-lock.json';
const VERSION_TS = 'shared/version.ts';
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const oldPrefix = /^(?:v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\s*·\s*)+/i;
const bumps = ['major', 'minor', 'patch'];
let cwd = process.cwd();

function git(args, { input, env = process.env, trim = true } = {}) {
  const result = spawnSync('git', args, { cwd, env, input, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('git ' + args[0] + ' failed: ' + (result.stderr || result.stdout || result.signal || 'exit ' + result.status).trim());
  }
  return trim ? result.stdout.trimEnd() : result.stdout;
}

function runNpmScript(scriptName) {
  const npmExecPath = process.env.npm_execpath;
  let result;
  if (npmExecPath && /\.(?:c|m)?js$/i.test(npmExecPath)) {
    result = spawnSync(process.execPath, [npmExecPath, 'run', scriptName], {
      cwd,
      shell: false,
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
    });
  } else if (process.platform === 'win32') {
    result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', 'run', scriptName], {
      cwd,
      shell: false,
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
    });
  } else {
    result = spawnSync('npm', ['run', scriptName], {
      cwd,
      shell: false,
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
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
  } catch (error) {
    throw new Error('Cannot read ' + PACKAGE + ': ' + error.message);
  }
  const scripts = pkg.scripts ?? {};
  if (scripts.typecheck) runNpmScript('typecheck');
  if (scripts['build:check']) runNpmScript('build:check');
  if (scripts.test) runNpmScript('test');
  // Standalone UI gates run only when `test` does not already invoke them, so a
  // repository whose test chain includes the UI gate never runs it twice.
  if (scripts['test:ui-structure'] && !String(scripts.test ?? '').includes('ui-structure')) runNpmScript('test:ui-structure');
  if (scripts['verify:ui'] && !String(scripts.test ?? '').includes('verify:ui')) runNpmScript('verify:ui');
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

function readOptionalText(rev, filePath) {
  try {
    return git(['cat-file', 'blob', rev + ':' + filePath], { trim: false });
  } catch {
    return null;
  }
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
  const versionTsText = readOptionalText(base, VERSION_TS);
  if (versionTsText !== null) {
    const versionPattern = /(PLUGIN_VERSION\s*=\s*)["'][^"']+["']/;
    if (!versionPattern.test(versionTsText)) {
      throw new Error('Cannot locate PLUGIN_VERSION constant in ' + VERSION_TS);
    }
    const updatedVersionTs = versionTsText.replace(
      /(PLUGIN_VERSION\s*=\s*)["'][^"']+["']/,
      `$1"${version}"`,
    );
    if (updatedVersionTs !== versionTsText) {
      edits.push([VERSION_TS, updatedVersionTs]);
    }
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
      const input = typeof value === 'string' ? value : formatJson(value);
      const blob = git(['hash-object', '-w', '--stdin', '--path=' + file], { input });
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

function publishLocalRefs(base, commit, tagRef, tagObject) {
  // Apply only the checked fast-forward. dev, main and the tag then move in ONE
  // atomic ref transaction, so main can never lag behind a published release.
  requireCleanDev();
  if (git(['rev-parse', 'HEAD']) !== base) throw new Error('dev moved while preparing the release');
  // main must be absent (created at the release commit) or fast-forwardable from
  // base. A diverged main aborts BEFORE any worktree or ref change.
  const oldMain = git(['for-each-ref', '--format=%(objectname)', MAIN]);
  if (oldMain) {
    try {
      git(['merge-base', '--is-ancestor', MAIN, base]);
    } catch {
      throw new Error('refs/heads/main has diverged from dev; release refused (main only fast-forwards, no ref was moved)');
    }
  }
  const mainUpdate = oldMain
    ? 'update ' + MAIN + ' ' + commit + ' ' + oldMain
    : 'create ' + MAIN + ' ' + commit;
  git(['read-tree', '-m', '-u', base, commit]);
  try {
    git(['update-ref', '--stdin'], {
      input: ['start', 'update ' + DEV + ' ' + commit + ' ' + base,
        mainUpdate,
        'create ' + tagRef + ' ' + tagObject, 'prepare', 'commit', ''].join('\n'),
    });
  } catch (error) {
    // Git's two-tree update refuses to overwrite intervening worktree changes.
    if (git(['branch', '--show-current']) !== 'dev' || git(['rev-parse', 'HEAD']) !== base) {
      throw new Error(error.message + '\nRepository changed concurrently; inspect its state before retrying.');
    }
    const recovery = '\nTo recover manually, run: git reset --hard ' + base;
    try {
      git(['read-tree', '-m', '-u', commit, base]);
    } catch (rollbackError) {
      throw new Error(error.message + recovery + '\nRollback failed: ' + rollbackError.message);
    }
    throw new Error(error.message + recovery);
  }
}

function release(input, { skipChecks } = {}) {
  if (process.env.GIT_INDEX_FILE) throw new Error('Unset GIT_INDEX_FILE before releasing');
  cwd = git(['rev-parse', '--show-toplevel']);
  requireCleanDev();
  const base = git(['rev-parse', 'HEAD']);
  const { version, current, edits } = prepareMetadata(base, input);
  const tag = 'v' + version;
  const tagRef = 'refs/tags/' + tag;
  const [existingType, , existingCommit] = tagFields(tagRef);
  if (existingType) {
    const metadataMatches = edits.every(([name, value]) => {
      if (typeof value === 'string') {
        return readOptionalText(base, name) === value;
      }
      return JSON.stringify(readJson(base, name)) === JSON.stringify(value);
    });
    if (current === version && metadataMatches && existingType === 'tag' && existingCommit === base) {
      console.log(tag + ' already released at ' + base + ' (no changes)');
      return;
    }
    throw new Error('Tag ' + tag + ' already exists without a matching release at HEAD');
  }
  if (version === current) throw new Error('This version is already in package.json without a matching release tag');

  if (skipChecks) {
    // v0.7.5 gate hygiene (D1-5): the emergency bypass must be loud and auditable.
    // ANSI red + bold built from char codes (no escape-sequence ambiguity in this file).
    const ESC = String.fromCharCode(27);
    const RED_BOLD = ESC + '[31m' + ESC + '[1m';
    const RESET = ESC + '[0m';
    console.error(RED_BOLD + 'WARNING: --skip-checks BYPASSES THE typecheck / build:check / test RELEASE GATES!' + RESET);
    console.error(RED_BOLD + 'THE AUDIT MARKER [skip-checks] WILL BE RECORDED IN THE RELEASE COMMIT AND ANNOTATED TAG.' + RESET);
  } else {
    runWorkspaceChecks();
  }
  const tree = createTree(base, edits);
  const message = 'Release ' + tag + (skipChecks ? ' [skip-checks]' : '');
  const commit = git(['commit-tree', tree, '-p', base, '-m', message]);
  git(['-c', 'core.whitespace=cr-at-eol', 'diff', '--check', base, commit]);
  const tagger = git(['var', 'GIT_COMMITTER_IDENT']);
  const tagObject = git(['mktag'], {
    input: ['object ' + commit, 'type commit', 'tag ' + tag, 'tagger ' + tagger, '', message, ''].join('\n'),
  });
  publishLocalRefs(base, commit, tagRef, tagObject);
  console.log(tag + ' created at ' + commit);
}

const args = process.argv.slice(2);
const skipChecks = args.includes('--skip-checks');
const positional = args.filter((a) => a !== '--skip-checks');
const argument = positional[0];
if (!argument || positional.length !== 1 || argument === '--help' || argument === '-h') {
  console.log('Usage: node scripts/release.mjs [--skip-checks] <X.Y.Z|patch|minor|major>');
  process.exitCode = (argument === '--help' || argument === '-h') && positional.length <= 1 ? 0 : 1;
} else {
  try {
    release(argument, { skipChecks });
  } catch (error) {
    console.error('Release failed: ' + error.message);
    process.exitCode = 1;
  }
}
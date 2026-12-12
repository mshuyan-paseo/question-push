#!/usr/bin/env node
/**
 * check-host-compile.mjs — canonical-v3 G1 host-compile gate (GATE-REDESIGN §3.2, v3-r3).
 *
 * Compiles the plugin with the REAL host compiler (`compileDirectoryPlugin`, pure
 * in-memory, no disk writes) instead of a hand-written import-boundary imitation.
 * Single file, zero npm dependencies, Node stable builtins only (runs on system
 * Node 24.x and on Electron's built-in Node via ELECTRON_RUN_AS_NODE).
 *
 * Locate order (all candidates failing => exit 1 listing tried paths; NEVER skips silently):
 *   1. PASEO_SERVER_DIR — explicit @getpaseo/server package dir containing package.json
 *      and dist/server/server/plugins/compiler-build.js (e.g. an extracted asar copy).
 *   2. Windows desktop installs: PASEO_APP_DIR -> D:\software\Paseo ->
 *      %LOCALAPPDATA%\Programs\Paseo -> %ProgramFiles%\Paseo (needs resources\app.asar
 *      AND Paseo.exe). v3-r3 (O1): ALL existing candidates are probed for their bundled
 *      @getpaseo/server version (minimal asar reader below) and the one whose version
 *      EQUALS the repo's declared @getpaseo/plugin version is selected — an older
 *      install earlier in the list can no longer shadow a matching newer one. If none
 *      matches, fail listing every candidate and its version. The selected install's
 *      Paseo.exe re-execs this script with ELECTRON_RUN_AS_NODE=1 (transparent asar
 *      fs + ESM); the inner marker env carries the SELECTED asar path (no re-location).
 *   3. Non-Windows: `paseo` on PATH -> realpath -> @getpaseo/cli package dir ->
 *      node_modules/@getpaseo/server (also hoisted sibling); `npm root -g` (spawn
 *      failure skips); process.execPath ../lib/node_modules layout. v3-r3: the same
 *      version-equality selection applies across all found candidates.
 *
 * Version alignment (v3-r3, S1): THREE versions must be exactly equal —
 *   host @getpaseo/server version === repo's declared @getpaseo/plugin version
 *   === INSTALLED node_modules/@getpaseo/plugin version (resolved from the plugin dir).
 * Range declarations are treated as mismatch; a missing installed package is exit 1.
 * This closes the stale-node_modules hole: a stale installed SDK can no longer ride on
 * a matching declaration (the alignment guard enforces installed === declared too).
 *
 * Exit codes: 0 pass; 1 environment/locate/version; 2 host compile failure (host
 * error text passed through verbatim).
 * Usage: node scripts/check-host-compile.mjs [pluginDir]   (default: cwd)
 *
 * Known tradeoff (GATE-REDESIGN §1): dist/server/server/plugins/compiler-build.js is
 * an internal host path, not public API. A host upgrade that moves it fails LOUDLY
 * here instead of drifting silently like a hand-written rule copy.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_DIR = path.resolve(process.argv[2] ?? process.cwd());
const COMPILER_REL = path.join('dist', 'server', 'server', 'plugins', 'compiler-build.js');
const INNER_MARK = 'PASEO_HOST_COMPILE_INNER';

function fail(msg) {
  console.error(`[check-host-compile] FAIL: ${msg}`);
  process.exit(1);
}

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function isServerDir(dir) {
  return existsSync(path.join(dir, 'package.json')) && existsSync(path.join(dir, COMPILER_REL));
}

function serverDirResult(dir) {
  return { kind: 'dir', dir, compiler: path.join(dir, COMPILER_REL) };
}

/** Walk up from a file to the package directory whose package.json has the given name. */
function findPackageDir(startFile, packageName) {
  let cur = path.dirname(startFile);
  for (;;) {
    const manifest = path.join(cur, 'package.json');
    if (existsSync(manifest)) {
      try {
        if (readJson(manifest).name === packageName) return cur;
      } catch {
        // unreadable package.json: keep walking
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Minimal asar reader (R4 extract-asar.mjs method): read one JSON file from an archive
 * without Electron. Used only to probe candidate installs' bundled server versions. */
function readAsarJson(asarPath, innerPath) {
  let fd;
  try {
    fd = openSync(asarPath, 'r');
    const sizeBuf = Buffer.alloc(8);
    readSync(fd, sizeBuf, 0, 8, 0);
    const headerSize = sizeBuf.readUInt32LE(4);
    const headerBuf = Buffer.alloc(headerSize);
    readSync(fd, headerBuf, 0, headerSize, 8);
    const start = headerBuf.indexOf(0x7b);
    const end = headerBuf.lastIndexOf(0x7d);
    if (start < 0 || end < start) return null;
    const header = JSON.parse(headerBuf.subarray(start, end + 1).toString('utf8'));
    let node = header;
    for (const part of innerPath.split('/')) {
      node = node?.files?.[part];
      if (!node) return null;
    }
    if (node.files || typeof node.size !== 'number') return null;
    const buf = Buffer.alloc(node.size);
    readSync(fd, buf, 0, node.size, 8 + headerSize + Number(node.offset));
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function declaredSdkVersion() {
  let repoPkg;
  try {
    repoPkg = readJson(path.join(PLUGIN_DIR, 'package.json'));
  } catch (e) {
    fail(`cannot read plugin package.json at ${PLUGIN_DIR}: ${e.message}`);
  }
  const declared = repoPkg.dependencies?.['@getpaseo/plugin']
    ?? repoPkg.devDependencies?.['@getpaseo/plugin']
    ?? repoPkg.peerDependencies?.['@getpaseo/plugin'];
  if (!declared) fail(`repo package.json does not declare @getpaseo/plugin`);
  return declared;
}

/** v3-r3 S1: the INSTALLED SDK version. Walk up from the plugin dir reading
 * node_modules/@getpaseo/plugin/package.json DIRECTLY — require.resolve would realpath
 * junctions/symlinks and could report a different (hoisted/target) installation. */
function installedSdkVersion() {
  let dir = PLUGIN_DIR;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', '@getpaseo', 'plugin');
    const manifest = path.join(candidate, 'package.json');
    if (existsSync(manifest)) {
      try {
        return { version: readJson(manifest).version, dir: candidate };
      } catch {
        // unreadable manifest: keep walking
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  fail(`@getpaseo/plugin is declared but not installed under ${PLUGIN_DIR} (run npm install; stale/missing node_modules cannot be verified)`);
}

function locateHost(declared) {
  const tried = [];

  // 1. explicit override
  const override = process.env.PASEO_SERVER_DIR;
  if (override) {
    const dir = path.resolve(override);
    tried.push(`PASEO_SERVER_DIR=${dir}`);
    if (isServerDir(dir)) return serverDirResult(dir);
    fail(`PASEO_SERVER_DIR=${dir} does not contain package.json + ${COMPILER_REL}`);
  }

  if (process.platform === 'win32') {
    // 2. Windows: probe ALL existing candidates, select by version equality (O1).
    const candidates = [
      process.env.PASEO_APP_DIR,
      'D:\\software\\Paseo',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Paseo') : null,
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Paseo') : null,
    ].filter(Boolean);
    const found = [];
    for (const appDir of candidates) {
      const asar = path.join(appDir, 'resources', 'app.asar');
      const exe = path.join(appDir, 'Paseo.exe');
      if (!existsSync(asar) || !existsSync(exe)) {
        tried.push(`${appDir} (no resources/app.asar + Paseo.exe)`);
        continue;
      }
      const pkg = readAsarJson(asar, 'node_modules/@getpaseo/server/package.json');
      const version = pkg?.version ?? '<unreadable>';
      found.push({ appDir, asar, exe, version });
      tried.push(`${appDir} -> @getpaseo/server ${version}`);
    }
    const match = found.find((c) => c.version === declared);
    if (match) return { kind: 'asar', asar: match.asar, exe: match.exe };
    if (found.length === 0) {
      fail(`no Paseo desktop install found; tried:\n  ${tried.join('\n  ')}\nset PASEO_SERVER_DIR or PASEO_APP_DIR`);
    }
    fail(`no Paseo install matches declared @getpaseo/plugin=${declared}; candidates:\n  ${found.map((c) => `${c.appDir} -> ${c.version}`).join('\n  ')}\nupdate the matching install or set PASEO_SERVER_DIR`);
  }

  // 3. non-Windows: collect ALL candidates, then select by version equality (O1 parity).
  const found = [];
  const addCandidate = (dir, label) => {
    tried.push(label);
    if (isServerDir(dir)) {
      let version = '<unreadable>';
      try { version = readJson(path.join(dir, 'package.json')).version; } catch {}
      found.push({ dir, version });
    }
  };
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'paseo');
    if (!existsSync(candidate)) continue;
    let real;
    try { real = realpathSync.native(candidate); } catch { continue; }
    const cliDir = findPackageDir(real, '@getpaseo/cli');
    if (!cliDir) { tried.push(`PATH paseo -> ${real} (no @getpaseo/cli package found)`); continue; }
    addCandidate(path.join(cliDir, 'node_modules', '@getpaseo', 'server'), `PATH paseo -> ${real} -> cli node_modules`);
    addCandidate(path.join(path.dirname(cliDir), '@getpaseo', 'server'), `PATH paseo -> hoisted sibling`);
  }
  let npmRoot = null;
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(npmBin, ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32', timeout: 30000, windowsHide: true });
    if (r.status === 0 && r.stdout) npmRoot = r.stdout.trim();
  } catch {
    // skip candidate
  }
  if (npmRoot) {
    addCandidate(path.join(npmRoot, '@getpaseo', 'cli', 'node_modules', '@getpaseo', 'server'), `npm root -g (${npmRoot}) nested`);
    addCandidate(path.join(npmRoot, '@getpaseo', 'server'), `npm root -g hoisted`);
  } else {
    tried.push('npm root -g (spawn failed or non-zero; candidate skipped)');
  }
  const globalRoot = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules');
  addCandidate(path.join(globalRoot, '@getpaseo', 'cli', 'node_modules', '@getpaseo', 'server'), `execPath layout ${globalRoot}`);

  const match = found.find((c) => c.version === declared);
  if (match) return serverDirResult(match.dir);
  if (found.length === 0) {
    fail(`cannot locate host @getpaseo/server; tried:\n  ${tried.join('\n  ')}\nset PASEO_SERVER_DIR to the server package directory`);
  }
  fail(`no host @getpaseo/server matches declared @getpaseo/plugin=${declared}; candidates:\n  ${found.map((c) => `${c.dir} -> ${c.version}`).join('\n  ')}\nset PASEO_SERVER_DIR`);
}

async function inner(compilerPath, serverDir, declared) {
  let hostVersion;
  try {
    hostVersion = readJson(path.join(serverDir, 'package.json')).version;
  } catch (e) {
    fail(`cannot read host server package.json at ${serverDir}: ${e.message}`);
  }
  if (declared !== hostVersion) {
    fail(`version mismatch: host @getpaseo/server=${hostVersion} but repo declares @getpaseo/plugin=${JSON.stringify(declared)} (must be exactly equal; range declarations are not accepted — they release in sync)`);
  }
  // v3-r3 S1: installed SDK must equal host too (stale node_modules cannot ride on a
  // matching declaration).
  const installed = installedSdkVersion();
  if (installed.version !== hostVersion) {
    fail(`installed SDK mismatch: node_modules/@getpaseo/plugin=${installed.version} (at ${installed.dir}) but host @getpaseo/server=${hostVersion}; run npm install to align the installed SDK`);
  }
  const t0 = Date.now();
  let mod;
  try {
    mod = await import(pathToFileURL(compilerPath).href);
  } catch (e) {
    fail(`cannot load host compiler at ${compilerPath}: ${e.message}`);
  }
  if (typeof mod.compileDirectoryPlugin !== 'function') {
    fail(`host compiler at ${compilerPath} has no compileDirectoryPlugin export (host layout changed?)`);
  }
  try {
    const result = await mod.compileDirectoryPlugin(PLUGIN_DIR, hostVersion);
    console.log(`[check-host-compile] PASS host=${hostVersion} installedSdk=${installed.version} id=${result.manifest.id} clientBytes=${result.clientBundle?.length ?? 0} serverBytes=${result.serverBundle?.length ?? 0} compileMs=${Date.now() - t0}`);
    process.exit(0);
  } catch (error) {
    console.error(`[check-host-compile] FAIL host=${hostVersion} compile error:\n${error?.message ?? error}`);
    process.exit(2);
  }
}

const declared = declaredSdkVersion();
// v3-r3: the INNER process (Electron-as-node) must NOT re-run locateHost — under the
// asar fs shim, raw byte probes of app.asar fail. Use the SELECTED asar path from env.
if (process.env[INNER_MARK]) {
  const selectedAsar = process.env[INNER_MARK];
  const serverDir = path.join(selectedAsar, 'node_modules', '@getpaseo', 'server');
  await inner(path.join(serverDir, COMPILER_REL), serverDir, declared);
} else {
  const host = locateHost(declared);
  if (host.kind === 'asar') {
    const child = spawn(host.exe, [path.resolve(process.argv[1]), PLUGIN_DIR], {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [INNER_MARK]: host.asar },
      windowsHide: true,
    });
    child.on('error', (e) => fail(`cannot spawn host runtime ${host.exe}: ${e.message}`));
    child.on('exit', (code) => process.exit(code ?? 1));
  } else {
    await inner(host.compiler, host.dir, declared);
  }
}
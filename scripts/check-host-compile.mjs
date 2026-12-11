#!/usr/bin/env node
/**
 * check-host-compile.mjs — canonical-v3 G1 host-compile gate (GATE-REDESIGN §3.2).
 *
 * Compiles the plugin with the REAL host compiler (`compileDirectoryPlugin`, pure
 * in-memory, no disk writes) instead of a hand-written import-boundary imitation.
 * Single file, zero npm dependencies, Node stable builtins only (runs on system
 * Node 24.x and on Electron's built-in Node via ELECTRON_RUN_AS_NODE).
 *
 * Locate order (all candidates failing => exit 1 listing tried paths; NEVER skips silently):
 *   1. PASEO_SERVER_DIR — explicit @getpaseo/server package dir containing package.json
 *      and dist/server/server/plugins/compiler-build.js (e.g. an extracted asar copy).
 *   2. Windows desktop install: PASEO_APP_DIR -> D:\software\Paseo ->
 *      %LOCALAPPDATA%\Programs\Paseo -> %ProgramFiles%\Paseo (needs resources\app.asar
 *      AND Paseo.exe). The compiler lives inside app.asar, so this script re-execs
 *      itself under Paseo.exe with ELECTRON_RUN_AS_NODE=1 (transparent asar fs + ESM);
 *      an inner marker env prevents loops; stdio and exit code are forwarded.
 *   3. Non-Windows: realpath of `paseo` on PATH -> its @getpaseo/cli package dir ->
 *      node_modules/@getpaseo/server (also tries the hoisted sibling layout); then
 *      `npm root -g` -> @getpaseo/cli/node_modules/@getpaseo/server (spawn failure
 *      skips this candidate); then the process.execPath ../lib/node_modules layout.
 *
 * Version alignment: host @getpaseo/server version must EXACTLY equal the repo's
 * declared @getpaseo/plugin version (they release in sync). Range declarations are
 * treated as mismatch. Mismatch / locate / environment problems => exit 1.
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
import { existsSync, readFileSync, realpathSync } from 'node:fs';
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

function locateHost() {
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
    // 2. Windows desktop install candidates (asar + exe must both exist)
    const candidates = [
      process.env.PASEO_APP_DIR,
      'D:\\software\\Paseo',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Paseo') : null,
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Paseo') : null,
    ].filter(Boolean);
    for (const appDir of candidates) {
      const asar = path.join(appDir, 'resources', 'app.asar');
      const exe = path.join(appDir, 'Paseo.exe');
      tried.push(`${appDir} (resources/app.asar + Paseo.exe)`);
      if (existsSync(asar) && existsSync(exe)) return { kind: 'asar', asar, exe };
    }
    fail(`no Paseo desktop install found; tried:\n  ${tried.join('\n  ')}\nset PASEO_SERVER_DIR or PASEO_APP_DIR`);
  }

  // 3a. non-Windows: `paseo` on PATH -> realpath -> @getpaseo/cli package dir
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'paseo');
    if (!existsSync(candidate)) continue;
    let real;
    try {
      real = realpathSync.native(candidate);
    } catch {
      continue;
    }
    tried.push(`PATH paseo -> ${real}`);
    const cliDir = findPackageDir(real, '@getpaseo/cli');
    if (!cliDir) continue;
    const nested = path.join(cliDir, 'node_modules', '@getpaseo', 'server');
    if (isServerDir(nested)) return serverDirResult(nested);
    // hoisted global layout: server sits next to cli under the same node_modules
    const hoisted = path.join(path.dirname(cliDir), '@getpaseo', 'server');
    if (isServerDir(hoisted)) return serverDirResult(hoisted);
    tried.push(`  cli at ${cliDir}: no @getpaseo/server under node_modules or hoisted sibling`);
  }

  // 3b. npm root -g (spawn failure skips this candidate)
  let npmRoot = null;
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(npmBin, ['root', '-g'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 30000,
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout) npmRoot = r.stdout.trim();
  } catch {
    // skip candidate
  }
  if (npmRoot) {
    const nested = path.join(npmRoot, '@getpaseo', 'cli', 'node_modules', '@getpaseo', 'server');
    tried.push(`npm root -g (${npmRoot}) -> ${nested}`);
    if (isServerDir(nested)) return serverDirResult(nested);
    const hoisted = path.join(npmRoot, '@getpaseo', 'server');
    tried.push(`npm root -g hoisted -> ${hoisted}`);
    if (isServerDir(hoisted)) return serverDirResult(hoisted);
  } else {
    tried.push('npm root -g (spawn failed or non-zero; candidate skipped)');
  }

  // 3c. process.execPath layout (last resort; fails on npm prefix=~/.local — kept for
  // standard /usr/local layouts; the PATH/npm candidates above cover the rest)
  const globalRoot = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules');
  const nested = path.join(globalRoot, '@getpaseo', 'cli', 'node_modules', '@getpaseo', 'server');
  tried.push(`execPath layout -> ${nested}`);
  if (isServerDir(nested)) return serverDirResult(nested);

  fail(`cannot locate host @getpaseo/server; tried:\n  ${tried.join('\n  ')}\nset PASEO_SERVER_DIR to the server package directory`);
}

async function inner(compilerPath, serverDir) {
  let hostVersion;
  try {
    hostVersion = readJson(path.join(serverDir, 'package.json')).version;
  } catch (e) {
    fail(`cannot read host server package.json at ${serverDir}: ${e.message}`);
  }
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
  if (declared !== hostVersion) {
    fail(`version mismatch: host @getpaseo/server=${hostVersion} but repo declares @getpaseo/plugin=${JSON.stringify(declared)} (must be exactly equal; range declarations are not accepted — they release in sync)`);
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
    console.log(`[check-host-compile] PASS host=${hostVersion} id=${result.manifest.id} clientBytes=${result.clientBundle?.length ?? 0} serverBytes=${result.serverBundle?.length ?? 0} compileMs=${Date.now() - t0}`);
    process.exit(0);
  } catch (error) {
    console.error(`[check-host-compile] FAIL host=${hostVersion} compile error:\n${error?.message ?? error}`);
    process.exit(2);
  }
}

const host = locateHost();
if (host.kind === 'asar') {
  if (process.env[INNER_MARK]) {
    const serverDir = path.join(host.asar, 'node_modules', '@getpaseo', 'server');
    await inner(path.join(serverDir, COMPILER_REL), serverDir);
  } else {
    const child = spawn(host.exe, [path.resolve(process.argv[1]), PLUGIN_DIR], {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [INNER_MARK]: host.asar },
      windowsHide: true,
    });
    child.on('error', (e) => fail(`cannot spawn host runtime ${host.exe}: ${e.message}`));
    child.on('exit', (code) => process.exit(code ?? 1));
  }
} else {
  await inner(host.compiler, host.dir);
}
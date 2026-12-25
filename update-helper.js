/* TabPage Renamer - update restart helper (spawned detached by update.js)
 * Usage: node update-helper.js <state-file>
 * Waits for the old server process to exit, restarts the app (through the
 * LaunchAgent / logon task when that registration points at this folder,
 * otherwise by spawning server.js directly), verifies the expected version
 * answers on /api/info, and rolls the files back if it does not.
 * This file lives at the app root like server.js, so the static file server
 * (which only serves .js from /js/) never exposes it.
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { APPLY_PATHS } = require('./update.js');

const APP_NAME = 'TabPage Renamer';
const LAUNCH_LABEL = 'com.tabpagerenamer.server';
const WIN_TASK = 'TabPage Renamer';
const HOST = '127.0.0.1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let logFile = null;
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { if (logFile) fs.appendFileSync(logFile, line + '\n'); } catch { /* ignore */ }
}

function run(cmd, args, opts = {}) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: opts.timeoutMs || 30000, ...opts });
    return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
  } catch (e) {
    return { ok: false, out: String(e && e.message || e) };
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitPidGone(pid, timeoutMs = 15000) {
  const t0 = Date.now();
  while (pidAlive(pid) && Date.now() - t0 < timeoutMs) await sleep(150);
}

// The old process may linger as a zombie (not yet reaped by its parent),
// which still answers kill(pid, 0) long after its socket is gone. Stop
// waiting once the port demonstrably no longer answers.
async function waitOldGone(state) {
  const t0 = Date.now();
  let misses = 0;
  while (Date.now() - t0 < 15000) {
    if (!pidAlive(state.pid)) return;
    const info = await fetchInfo(state.port);
    if (!info) {
      if (++misses >= 3) return;
    } else {
      misses = 0;
    }
    await sleep(400);
  }
}

function fetchInfo(port) {
  return new Promise((resolve) => {
    const req = http.get({
      host: HOST, port, path: '/api/info', timeout: 1500,
      headers: { 'X-TPR': '1' },
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; if (d.length > 65536) { req.destroy(); resolve(null); } });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function waitForVersion(port, wantVersion, timeoutMs = 30000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    last = await fetchInfo(port);
    if (last && last.app === APP_NAME && last.version === wantVersion) return last;
    await sleep(500);
  }
  return null;
}

function spawnDirect(state) {
  const serverJs = path.join(state.rootDir, 'server.js');
  let stdio = 'ignore';
  try {
    const fd = fs.openSync(path.join(state.rootDir, 'server.log'), 'a');
    stdio = ['ignore', fd, fd];
  } catch { /* ignore */ }
  const child = spawn(process.execPath, [serverJs, String(state.port)], {
    cwd: state.rootDir, detached: true, stdio, windowsHide: true,
  });
  child.unref();
  log(`spawned server directly (pid ${child.pid})`);
  return true;
}

function agentPointsHere(state) {
  try {
    const plist = fs.readFileSync(
      path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`), 'utf8');
    return plist.includes(path.join(state.rootDir, 'server.js'));
  } catch { return false; }
}

function taskPointsHere(state) {
  const r = run('schtasks', ['/Query', '/TN', WIN_TASK, '/FO', 'LIST', '/V']);
  if (!r.ok) return false;
  const wanted = path.join(state.rootDir, 'server.js').replace(/\//g, '\\').toLowerCase();
  return r.out.toLowerCase().includes(wanted);
}

async function restartApp(state) {
  if (process.platform === 'darwin' && agentPointsHere(state)) {
    const r = run('launchctl', ['kickstart', '-k', `gui/${os.userInfo().uid}/${LAUNCH_LABEL}`]);
    if (r.ok) { log('restarted via LaunchAgent (kickstart)'); return true; }
    log(`launchctl kickstart failed (${r.out.trim()}); spawning directly`);
  } else if (process.platform === 'win32' && taskPointsHere(state)) {
    const r = run('schtasks', ['/Run', '/TN', WIN_TASK]);
    if (r.ok) { log('restarted via logon task (schtasks /Run)'); return true; }
    log(`schtasks /Run failed (${r.out.trim()}); spawning directly`);
  } else {
    log('no applicable service registration for this folder; spawning directly');
  }
  return spawnDirect(state);
}

async function killServerAt(pidFilePortPid) {
  const candidates = new Set();
  if (pidFilePortPid) candidates.add(pidFilePortPid);
  for (const pid of candidates) {
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
      await waitPidGone(pid, 5000);
      if (pidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    }
  }
}

async function copyInto(src, dest, destRoot) {
  const destAbs = path.resolve(dest);
  const rootAbs = path.resolve(destRoot);
  if (destAbs !== rootAbs && !destAbs.startsWith(rootAbs + path.sep)) return;
  const st = await fsp.stat(src);
  if (st.isDirectory()) {
    await fsp.mkdir(destAbs, { recursive: true });
    for (const name of await fsp.readdir(src)) await copyInto(path.join(src, name), path.join(destAbs, name), destRoot);
  } else if (st.isFile()) {
    await fsp.mkdir(path.dirname(destAbs), { recursive: true });
    await fsp.copyFile(src, destAbs);
    try { await fsp.chmod(destAbs, st.mode); } catch { /* ignore */ }
  }
}

async function rollback(state) {
  log(`rolling back to ${state.fromVersion} (mode ${state.mode})`);
  if (state.mode === 'git' && state.prevSha) {
    const r = run('git', ['reset', '--hard', state.prevSha], { cwd: state.rootDir, timeoutMs: 60000 });
    log(r.ok ? `git reset --hard ${state.prevSha} done` : `git rollback failed: ${r.out.trim()}`);
    return r.ok;
  }
  if (state.mode === 'zip') {
    const backupDir = path.join(state.rootDir, '.update-backup');
    let ok = true;
    for (const rel of APPLY_PATHS) {
      const bak = path.join(backupDir, rel);
      try {
        if (fs.existsSync(bak)) await copyInto(bak, path.join(state.rootDir, rel), state.rootDir);
        else await fsp.rm(path.join(state.rootDir, rel), { recursive: true, force: true });
      } catch (e) { ok = false; log(`rollback copy failed for ${rel}: ${e.message}`); }
    }
    return ok;
  }
  return false;
}

async function cleanup(state, stateFile) {
  try { await fsp.rm(stateFile, { force: true }); } catch { /* ignore */ }
  try { await fsp.rm(path.join(state.rootDir, '.update-backup'), { recursive: true, force: true }); } catch { /* ignore */ }
  try {
    for (const name of await fsp.readdir(state.rootDir)) {
      if (name.startsWith('.update-staging')) {
        await fsp.rm(path.join(state.rootDir, name), { recursive: true, force: true });
      }
    }
  } catch { /* ignore */ }
}

(async () => {
  const stateFile = process.argv[2];
  if (!stateFile) return;
  let state;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { return; }
  logFile = path.join(state.rootDir || '.', '.update.log');
  log(`helper started: ${state.fromVersion} -> ${state.toVersion} (mode ${state.mode}, pid ${state.pid}, port ${state.port})`);

  await waitOldGone(state);
  log('old server process exited');
  await sleep(300);

  if (!(await restartApp(state))) {
    log('restart failed; attempting rollback');
    if (await rollback(state)) {
      await restartApp(state);
      await waitForVersion(state.port, state.fromVersion, 30000);
    }
    await cleanup(state, stateFile);
    return;
  }

  const info = await waitForVersion(state.port, state.toVersion, 30000);
  if (info) {
    log(`update verified: version ${info.version} is serving`);
    await cleanup(state, stateFile);
    log('helper done (success)');
    return;
  }

  // New version did not come up healthy: stop whatever is serving (if
  // anything), restore the previous files and restart the old version.
  log('new version did not become healthy; rolling back');
  const current = await fetchInfo(state.port);
  await killServerAt(current && current.pid);
  await sleep(300);
  if (await rollback(state)) {
    await restartApp(state);
    const back = await waitForVersion(state.port, state.fromVersion, 30000);
    log(back ? `rollback verified: version ${back.version} serving` : 'rollback restart did not confirm the old version');
  }
  await cleanup(state, stateFile);
  log('helper done (rolled back)');
})();

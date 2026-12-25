/* TabPage Renamer - online update support (check / apply)
 * The browser never talks to GitHub directly (CSP connect-src 'self'):
 * this module fetches the latest GitHub Release server-side, compares it
 * with the running VERSION, and — only after the user confirms in the UI —
 * downloads and applies it, then hands over to update-helper.js for the
 * restart + rollback dance. Zero npm dependencies (Node >= 18 builtins).
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = process.env.TPR_UPDATE_REPO || 'bokuchan-tenkororin/TabPage-Renamer';
const API_BASE = (process.env.TPR_UPDATE_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10000;
// Files replaced by a ZIP update. Runtime files (server.pid/port/log),
// .git and any other user files in the folder are deliberately excluded.
const APPLY_PATHS = [
  'index.html', 'icon.svg', 'server.js', 'update.js', 'update-helper.js',
  'css', 'js', 'Start.command', 'Start.bat', 'Stop.command', 'Stop.bat',
  'README.md', 'LICENSE', 'LICENSE.ja',
];
const DOWNLOAD_HOSTS = new Set([
  'github.com', 'api.github.com', 'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function updError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.publicMessage = message;
  return e;
}
function parseVer(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function cmpVer(a, b) {
  const pa = parseVer(a);
  const pb = parseVer(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function httpGetBuffer(urlStr, { redirects = 5, maxBytes = MAX_ASSET_BYTES, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    let url;
    try { url = new URL(urlStr); } catch { return done(reject, updError(502, `Invalid URL: ${urlStr}`)); }
    const lib = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
    if (!lib) return done(reject, updError(502, `Unsupported URL protocol: ${url.protocol}`));
    const req = lib.get(url, {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'TabPage-Renamer-Updater',
        'Accept': url.hostname === 'api.github.com' || url.origin === new URL(API_BASE).origin
          ? 'application/vnd.github+json' : '*/*',
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return done(resolve, httpGetBuffer(next, { redirects: redirects - 1, maxBytes, timeoutMs }));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return done(reject, updError(502, `Download failed (HTTP ${res.statusCode}): ${urlStr}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); done(reject, updError(502, 'Downloaded file is too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => done(resolve, Buffer.concat(chunks)));
      res.on('error', (e) => done(reject, e));
    });
    req.on('timeout', () => { req.destroy(); done(reject, updError(504, `Download timed out: ${urlStr}`)); });
    req.on('error', (e) => done(reject, updError(502, `Download failed: ${e.message}`)));
  });
}

function assertTrustedDownloadUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw updError(502, 'Invalid download URL'); }
  // A custom TPR_UPDATE_API_BASE (tests / self-hosted mirror) may serve
  // assets from its own origin over plain HTTP; the stock GitHub flow is
  // restricted to HTTPS on known GitHub download hosts.
  let apiOrigin = null;
  let apiHost = null;
  try { const a = new URL(API_BASE); apiOrigin = a.origin; apiHost = a.hostname; } catch { /* ignore */ }
  if (API_BASE !== 'https://api.github.com' && u.origin === apiOrigin) return u;
  if (u.protocol !== 'https:') throw updError(502, 'Refusing non-HTTPS download URL');
  if (!DOWNLOAD_HOSTS.has(u.hostname) && u.hostname !== apiHost) {
    throw updError(502, `Refusing download from untrusted host: ${u.hostname}`);
  }
  return u;
}

function run(cmd, args, { cwd, timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; child.kill('SIGKILL'); reject(updError(504, `Command timed out: ${cmd} ${args.join(' ')}`)); }
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(updError(500, `Cannot run ${cmd}: ${e.message}`)); } });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(updError(500, `${cmd} ${args.join(' ')} failed (exit ${code}): ${out.trim().slice(-400)}`));
    });
  });
}

async function pathExists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

// Copy a file/dir preserving the executable bit (Start.command). Refuses to
// write outside destRoot (guards against crafted paths in a release ZIP).
async function copyInto(src, dest, destRoot) {
  const destAbs = path.resolve(dest);
  const rootAbs = path.resolve(destRoot);
  if (destAbs !== rootAbs && !destAbs.startsWith(rootAbs + path.sep)) {
    throw updError(500, `Refusing to write outside the app folder: ${dest}`);
  }
  const st = await fsp.stat(src);
  if (st.isDirectory()) {
    await fsp.mkdir(destAbs, { recursive: true });
    for (const name of await fsp.readdir(src)) {
      await copyInto(path.join(src, name), path.join(destAbs, name), destRoot);
    }
  } else if (st.isFile()) {
    await fsp.mkdir(path.dirname(destAbs), { recursive: true });
    await fsp.copyFile(src, destAbs);
    try { await fsp.chmod(destAbs, st.mode); } catch { /* ignore */ }
  }
}

async function checkJsSyntax(rootDir) {
  const targets = ['server.js', 'update.js', 'update-helper.js'];
  const jsDir = path.join(rootDir, 'js');
  if (await pathExists(jsDir)) {
    for (const name of await fsp.readdir(jsDir)) if (name.endsWith('.js')) targets.push(path.join('js', name));
  }
  for (const rel of targets) {
    const abs = path.join(rootDir, rel);
    if (!(await pathExists(abs))) continue;
    try {
      await run(process.execPath, ['--check', abs], { timeoutMs: 30000 });
    } catch (e) {
      throw updError(500, `Syntax check failed for ${rel}: ${e.publicMessage || e.message}`);
    }
  }
}

function createUpdater({ rootDir, version, getPort }) {
  const cacheFile = path.join(rootDir, '.update-check.json');
  const stateFile = path.join(rootDir, '.update-state.json');
  const backupDir = path.join(rootDir, '.update-backup');
  const disabled = /^(1|true|yes)$/i.test(process.env.TPR_NO_UPDATE_CHECK || '');
  let memoryCache = null;
  let applying = false;

  const hasGit = () => fs.existsSync(path.join(rootDir, '.git'));

  function saveCache(data) {
    memoryCache = data;
    try { fs.writeFileSync(cacheFile, JSON.stringify(data)); } catch { /* ignore */ }
  }
  function loadCache() {
    if (memoryCache) return memoryCache;
    try { memoryCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { memoryCache = null; }
    return memoryCache;
  }

  async function fetchLatestRelease() {
    const url = `${API_BASE}/repos/${REPO}/releases/latest`;
    const buf = await httpGetBuffer(url, { maxBytes: 4 * 1024 * 1024 });
    let data;
    try { data = JSON.parse(buf.toString('utf8')); }
    catch { throw updError(502, 'GitHub returned an invalid response'); }
    if (!data || !parseVer(data.tag_name)) throw updError(502, 'GitHub release has no valid version tag');
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const tag = String(data.tag_name);
    const zip = assets.find((a) => /\.zip$/i.test(a.name || '') && String(a.name).includes(tag.replace(/^v/, '')))
      || assets.find((a) => /\.zip$/i.test(a.name || ''));
    const sums = assets.find((a) => /^sha256sums?(\.txt)?$/i.test(a.name || '') || /^checksums?(\.txt)?$/i.test(a.name || ''));
    return {
      tag,
      version: tag.replace(/^v/, ''),
      name: data.name || tag,
      url: data.html_url || '',
      publishedAt: data.published_at || '',
      asset: zip ? { name: zip.name, url: zip.browser_download_url, size: zip.size || 0 } : null,
      sumsUrl: sums ? sums.browser_download_url : null,
      sumsName: sums ? sums.name : null,
    };
  }

  function toInfo(release, checkedAt) {
    const hasUpdate = !!release && cmpVer(release.version, version) > 0;
    return {
      disabled,
      currentVersion: version,
      latestVersion: release ? release.version : null,
      tag: release ? release.tag : null,
      name: release ? release.name : null,
      url: release ? release.url : null,
      publishedAt: release ? release.publishedAt : null,
      hasUpdate,
      method: hasGit() ? 'git' : 'zip',
      checkedAt: checkedAt || null,
    };
  }

  // Never throws: the UI treats a failed check as "no information".
  async function check({ force = false } = {}) {
    if (disabled) return toInfo(null, null);
    const cached = loadCache();
    if (!force && cached && cached.release && Date.now() - (cached.checkedAt || 0) < CHECK_TTL_MS) {
      return toInfo(cached.release, cached.checkedAt);
    }
    try {
      const release = await fetchLatestRelease();
      const checkedAt = Date.now();
      saveCache({ release, checkedAt });
      return toInfo(release, checkedAt);
    } catch (e) {
      if (cached && cached.release) return toInfo(cached.release, cached.checkedAt);
      return { ...toInfo(null, null), error: (e && e.publicMessage) || String(e && e.message || e) };
    }
  }

  async function gitApply(tag) {
    const status = await run('git', ['status', '--porcelain'], { cwd: rootDir });
    if (status.trim()) {
      throw updError(409, 'Uncommitted changes exist in the app folder; refusing git update. Commit or stash them, or update manually.');
    }
    const prevSha = (await run('git', ['rev-parse', 'HEAD'], { cwd: rootDir })).trim();
    await run('git', ['fetch', '--tags', 'origin'], { cwd: rootDir, timeoutMs: 120000 });
    const targetSha = (await run('git', ['rev-list', '-n', '1', tag], { cwd: rootDir })).trim();
    if (!targetSha || targetSha === prevSha) throw updError(409, `Already at ${tag}`);
    try {
      await run('git', ['merge', '--ff-only', targetSha], { cwd: rootDir, timeoutMs: 120000 });
      await checkJsSyntax(rootDir);
    } catch (e) {
      try { await run('git', ['reset', '--hard', prevSha], { cwd: rootDir }); } catch { /* ignore */ }
      throw updError(500, `Git update failed and was rolled back: ${e.publicMessage || e.message}`);
    }
    return { mode: 'git', prevSha };
  }

  async function extractZip(zipFile, destDir) {
    try {
      await run('tar', ['-xf', zipFile, '-C', destDir], { timeoutMs: 120000 });
      return;
    } catch (e) { /* fall through to platform extractor */ }
    if (process.platform === 'win32') {
      await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ], { timeoutMs: 120000 });
      return;
    }
    throw updError(500, 'Failed to extract the update ZIP (tar is required)');
  }

  async function zipApply(release) {
    if (!release.asset || !release.asset.url) {
      throw updError(409, 'The latest GitHub Release has no ZIP asset; publish a release with a ZIP asset attached, or update manually.');
    }
    assertTrustedDownloadUrl(release.asset.url);
    const staging = path.join(rootDir, `.update-staging-${process.pid}`);
    const extractDir = path.join(staging, 'extract');
    await fsp.rm(staging, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true });
    try {
      const zipBuf = await httpGetBuffer(release.asset.url, { timeoutMs: 60000 });
      if (release.sumsUrl) {
        assertTrustedDownloadUrl(release.sumsUrl);
        const sumsBuf = await httpGetBuffer(release.sumsUrl, { maxBytes: 1024 * 1024 });
        const expected = sumsBuf.toString('utf8').split(/\r?\n/)
          .map((l) => l.trim().split(/\s+/)).find((p) => p[1] && p[1].replace(/^\*/, '') === release.asset.name);
        const actual = crypto.createHash('sha256').update(zipBuf).digest('hex');
        if (!expected || expected[0].toLowerCase() !== actual) {
          throw updError(502, 'SHA256 verification of the update ZIP failed; refusing to apply');
        }
      }
      const zipFile = path.join(staging, 'update.zip');
      await fsp.writeFile(zipFile, zipBuf);
      await extractZip(zipFile, extractDir);
      // Release ZIPs nest everything under one top-level folder.
      const entries = await fsp.readdir(extractDir);
      let srcRoot = extractDir;
      if (entries.length === 1) {
        const only = path.join(extractDir, entries[0]);
        if ((await fsp.stat(only)).isDirectory()) srcRoot = only;
      }
      if (!(await pathExists(path.join(srcRoot, 'server.js')))) {
        throw updError(500, 'Update ZIP does not contain server.js; refusing to apply');
      }
      await checkJsSyntax(srcRoot);
      // Back up the current app files, then swap in the new ones.
      await fsp.rm(backupDir, { recursive: true, force: true });
      await fsp.mkdir(backupDir, { recursive: true });
      for (const rel of APPLY_PATHS) {
        const src = path.join(rootDir, rel);
        if (await pathExists(src)) await copyInto(src, path.join(backupDir, rel), backupDir);
      }
      try {
        for (const rel of APPLY_PATHS) {
          const src = path.join(srcRoot, rel);
          if (await pathExists(src)) await copyInto(src, path.join(rootDir, rel), rootDir);
        }
      } catch (e) {
        for (const rel of APPLY_PATHS) {
          const bak = path.join(backupDir, rel);
          try {
            if (await pathExists(bak)) await copyInto(bak, path.join(rootDir, rel), rootDir);
            else await fsp.rm(path.join(rootDir, rel), { recursive: true, force: true });
          } catch { /* best effort */ }
        }
        throw updError(500, `Applying the update failed and was rolled back: ${e.publicMessage || e.message}`);
      }
      return { mode: 'zip' };
    } finally {
      try { await fsp.rm(staging, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async function apply() {
    if (disabled) throw updError(409, 'Update checks are disabled (TPR_NO_UPDATE_CHECK)');
    if (applying) throw updError(409, 'An update is already in progress');
    if (await pathExists(stateFile)) throw updError(409, 'A previous update is still being applied');
    applying = true;
    try {
      const info = await check({ force: true });
      if (!info.hasUpdate || !info.tag) throw updError(409, 'No newer version is available');
      const release = (loadCache() || {}).release;
      const applied = hasGit() ? await gitApply(info.tag) : await zipApply(release);
      const state = {
        ...applied,
        fromVersion: version,
        toVersion: info.latestVersion,
        tag: info.tag,
        pid: process.pid,
        port: getPort(),
        rootDir,
        startedAt: Date.now(),
      };
      await fsp.writeFile(stateFile, JSON.stringify(state));
      // Detached helper: waits for this process to exit, restarts the app
      // through the service registration (or directly), health-checks the
      // new version and rolls back on failure. See update-helper.js.
      const helper = spawn(process.execPath, [path.join(rootDir, 'update-helper.js'), stateFile], {
        cwd: rootDir, detached: true, stdio: 'ignore', windowsHide: true,
      });
      helper.unref();
      return { ok: true, restarting: true, fromVersion: version, toVersion: info.latestVersion, method: applied.mode };
    } finally {
      applying = false;
    }
  }

  return { check, apply, disabled };
}

module.exports = { createUpdater, parseVer, cmpVer, APPLY_PATHS };

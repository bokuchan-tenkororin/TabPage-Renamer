#!/usr/bin/env node
'use strict';
/*
 * TabPage Renamer v1.5.0 - local rename server (zero npm dependencies)
 * Serves the static app and exposes a small JSON API for filesystem listing
 * and batch renaming of files / folders on disk.
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createUpdater } = require('./update.js');

const APP_NAME = 'TabPage Renamer';
const VERSION = '1.5.0';
const ROOT_DIR = __dirname;
const HOST = '127.0.0.1';
// Port precedence: CLI arg (node server.js 9000) > TPR_PORT env > default.
// Used by Start.bat's logon task, which cannot pass env vars to schtasks.
const argPort = parseInt(process.argv[2] || '', 10);
const envPort = parseInt(process.env.TPR_PORT || '', 10);
const BASE_PORT = [argPort, envPort].find((p) => Number.isInteger(p) && p >= 1 && p <= 65535) || 8767;
const PORT_FILE = path.join(ROOT_DIR, 'server.port');
const PID_FILE = path.join(ROOT_DIR, 'server.pid');
let currentPort = BASE_PORT;
const updater = createUpdater({ rootDir: ROOT_DIR, version: VERSION, getPort: () => currentPort });
const MAX_BODY = 4 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const ROOT_REAL = (() => { try { return fs.realpathSync(ROOT_DIR); } catch { return ROOT_DIR; } })();
// numeric: true makes digit runs compare by value, so "xxx.9.rar" sorts
// before "xxx.10.rar" (plain lexicographic order would put "10" before "2").
const JA_NUMERIC_COLLATOR = new Intl.Collator('ja', { numeric: true });
function compareNames(a, b) {
  const c = JA_NUMERIC_COLLATOR.compare(a, b);
  if (c !== 0) return c;
  // Numerically equal but textually different ("x01" vs "x1"): the collator
  // returns 0, so fall back to a deterministic code-unit order for the tie.
  return a < b ? -1 : a > b ? 1 : 0;
}

// Only the assets the UI actually loads are served statically. Everything
// else in this folder (server.js, *.pid/*.port/*.log, Start/Stop scripts,
// dotfiles) is never exposed over HTTP.
const STATIC_EXTS = new Set(['.html', '.css', '.js', '.svg', '.ico']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "connect-src 'self'", "font-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  "frame-ancestors 'none'", "worker-src 'none'",
].join('; ');

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function fsError(e) {
  if (e.status) return e;
  if (e.code === 'ENOENT') return httpError(404, 'Not found');
  if (e.code === 'EACCES' || e.code === 'EPERM') return httpError(403, 'Permission denied');
  if (e.code === 'ENOTDIR') return httpError(400, 'Not a directory');
  if (e.code === 'EEXIST') return httpError(409, 'Already exists');
  if (e.code === 'ELOOP') return httpError(400, 'Too many symbolic links');
  if (e.code === 'ENAMETOOLONG') return httpError(400, 'File name too long');
  return httpError(500, 'Server error');
}
async function pathExists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}
function json(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-TPR': '1',
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(obj));
}
function fail(res, code, message) { json(res, code, { error: message }); }

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    // A client that stalls mid-body must not hold the socket forever.
    const timer = setTimeout(() => { done(reject, httpError(408, 'Request timeout')); req.destroy(); }, 15000);
    timer.unref();
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { done(reject, httpError(413, 'Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => done(resolve, Buffer.concat(chunks)));
    req.on('error', (e) => done(reject, e));
  });
}
async function readJSON(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw httpError(400, 'Invalid JSON body'); }
}
function requireStr(v, name) {
  if (typeof v !== 'string' || !v.trim()) throw httpError(400, `Missing "${name}"`);
  return v;
}

/* ---------------- filesystem API ---------------- */

async function apiList(q) {
  const p = requireStr(q.get('path'), 'path');
  let st;
  try { st = await fsp.stat(p); } catch (e) { throw fsError(e); }
  if (!st.isDirectory()) throw httpError(400, 'Not a directory');
  const dirents = await fsp.readdir(p, { withFileTypes: true });
  const showHidden = q.get('showHidden') === '1';
  const entries = [];
  // stat entries with bounded concurrency: big folders stay responsive, and a
  // single unreadable / broken symlink entry never fails the whole listing.
  const BATCH = 64;
  for (let i = 0; i < dirents.length; i += BATCH) {
    const batch = await Promise.all(dirents.slice(i, i + BATCH).map(async (d) => {
      if (d.name.startsWith('.') && !showHidden) return null;
      const full = path.join(p, d.name);
      const item = { name: d.name, path: full, isDir: d.isDirectory(), isLink: d.isSymbolicLink(), size: 0, mtime: 0 };
      try {
        const t = await fsp.stat(full);
        item.isDir = t.isDirectory();
        item.size = t.isDirectory() ? 0 : t.size;
        item.mtime = Math.round(t.mtimeMs);
      } catch { /* keep defaults for unreadable entries / broken links */ }
      return item;
    }));
    for (const it of batch) if (it) entries.push(it);
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return compareNames(a.name, b.name);
  });
  return {
    path: p,
    name: path.basename(p) || p,
    parent: path.dirname(p),
    entries: entries.slice(0, MAX_ENTRIES),
    truncated: entries.length > MAX_ENTRIES,
    total: entries.length,
  };
}

async function apiStat(q) {
  const p = requireStr(q.get('path'), 'path');
  let st, lst;
  try { st = await fsp.stat(p); lst = await fsp.lstat(p); } catch (e) { throw fsError(e); }
  return {
    name: path.basename(p) || p,
    path: p,
    isDir: st.isDirectory(),
    isLink: lst.isSymbolicLink(),
    size: st.isDirectory() ? 0 : st.size,
    mtime: Math.round(st.mtimeMs),
  };
}

/* ---------------- locate dropped items ----------------
 * The browser never reveals the real path of a dropped file, so the client
 * sends name + size + mtime and the server searches the filesystem for a
 * matching entry. This replaces the old "pick a folder" dialog. */
// Direct children of a search root with these names (system trees like
// ~/Library or /System) are not descended into, purely to keep the walk
// fast. The same names deeper in the tree (e.g. a project folder literally
// named "Library") must remain searchable, so this set only applies at
// depth 0. A few heavy VCS/cache trees are skipped at any depth instead.
const SEARCH_SKIP_ROOT = new Set([
  'node_modules', '.git', '.svn', '.hg', '.Trash', 'Library', 'Applications',
  'System', 'private', 'dev', 'proc', 'sys', 'cores', 'Volumes',
  '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100', '.TemporaryItems',
]);
const SEARCH_SKIP_ANY = new Set([
  'node_modules', '.git', '.svn', '.hg', '.Trash',
  '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100', '.TemporaryItems',
]);
const SEARCH_MAX_DEPTH = 20;
// The time budget is the primary limiter; this cap only stops pathological
// walks (e.g. symlink cycles) from running past it in directory counts.
const SEARCH_MAX_VISITED = 2000000;
const SEARCH_MTIME_TOLERANCE = 3000;
const SEARCH_CONCURRENCY = 16;
let locateBusy = false;

// One filesystem walk at a time: parallel locate requests would only
// contend for the same disk and slow each other down.
async function opLocate(body) {
  if (locateBusy) throw httpError(409, 'Search already in progress');
  locateBusy = true;
  try { return await opLocateInner(body); }
  finally { locateBusy = false; }
}

async function opLocateInner(body) {
  const raw = Array.isArray(body.items) ? body.items : [];
  if (!raw.length) throw httpError(400, 'Missing "items"');
  if (raw.length > 500) throw httpError(413, 'Too many items');

  const wanted = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i];
    if (!it || typeof it !== 'object') continue;
    const name = path.basename(String(it.name || ''));
    if (!name || name === '.' || name === '..') continue;
    wanted.push({
      id: it.id == null ? i : it.id,
      name,
      size: Number.isFinite(it.size) ? it.size : null,
      mtime: Number.isFinite(it.mtime) ? it.mtime : null,
      isDir: !!it.isDir,
      strict: [],
      weak: [],
    });
  }
  if (!wanted.length) throw httpError(400, 'Invalid items');

  const byName = new Map();
  for (const w of wanted) {
    if (!byName.has(w.name)) byName.set(w.name, []);
    byName.get(w.name).push(w);
  }

  const rootsList = [];
  const seenRoots = new Set();
  for (const r of (Array.isArray(body.roots) ? body.roots : [])) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const abs = path.resolve(r);
    if (seenRoots.has(abs)) continue;
    seenRoots.add(abs);
    rootsList.push(abs);
  }
  if (!rootsList.length) {
    rootsList.push(os.homedir());
    if (process.platform === 'darwin' && await pathExists('/Volumes')) rootsList.push('/Volumes');
  }

  const budget = Math.min(20000, Math.max(500, Number(body.timeout) || 8000));
  const started = Date.now();
  // One DFS stack per root, worked round-robin: with a single shared stack
  // the first root's tree can eat the whole visited/time budget before
  // later roots (e.g. /Volumes) are ever explored.
  const stacks = rootsList.map((r) => [{ dir: r, depth: 0 }]);
  const visitedDirs = new Set();
  const seenLinkTargets = new Set();
  let visited = 0;
  let rr = 0;
  const allStrict = () => wanted.every((w) => w.strict.length);

  // Walk up to SEARCH_CONCURRENCY directories in parallel (one readdir at a
  // time was latency-bound on large trees); the deadline / visited caps are
  // re-checked between batches.
  while (Date.now() - started < budget && visited < SEARCH_MAX_VISITED) {
    if (allStrict()) break;
    let stack = null;
    for (let k = 0; k < stacks.length; k++) {
      const s = stacks[(rr + k) % stacks.length];
      if (s.length) { stack = s; rr = (rr + k + 1) % stacks.length; break; }
    }
    if (!stack) break;
    const batch = [];
    while (batch.length < SEARCH_CONCURRENCY && stack.length) batch.push(stack.pop());
    await Promise.all(batch.map(async ({ dir, depth }) => {
      if (visitedDirs.has(dir)) return;
      visitedDirs.add(dir);
      let dirents;
      try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        visited++;
        const full = path.join(dir, d.name);
        const cands = byName.get(d.name);
        // Resolve symlinks via stat: a dropped symlink (or an item reached
        // only through one) must be findable just like a real file/folder.
        // Stat only when the name is wanted or the entry is a symlink whose
        // target kind decides whether the walk descends into it.
        const mayDescend = depth < SEARCH_MAX_DEPTH && !SEARCH_SKIP_ANY.has(d.name) &&
          !(depth === 0 && SEARCH_SKIP_ROOT.has(d.name));
        let st = null;
        if (cands || (d.isSymbolicLink() && mayDescend)) {
          try { st = await fsp.stat(full); } catch { st = null; }
        }
        const isDir = st ? st.isDirectory() : d.isDirectory();
        if (isDir && mayDescend) {
          let descend = true;
          if (d.isSymbolicLink()) {
            // Descending into links can explode: /Volumes/macOS -> / would
            // re-walk the whole system tree, and cyclic links (a/link -> a)
            // never repeat a path string. Refuse root-level links, links to
            // an ancestor of the current dir, and repeat targets.
            if (depth === 0) descend = false;
            else {
              let real = null;
              try { real = await fsp.realpath(full); } catch { real = null; }
              const dirAbs = path.resolve(dir);
              if (!real || real === path.parse(real).root ||
                  seenLinkTargets.has(real) ||
                  dirAbs === real || dirAbs.startsWith(real + path.sep)) {
                descend = false;
              } else {
                seenLinkTargets.add(real);
              }
            }
          }
          if (descend) stack.push({ dir: full, depth: depth + 1 });
        }
        if (!cands || !st) continue;
        for (const w of cands) {
          if (w.isDir !== isDir) continue;
          if (w.strict.some((m) => m.path === full) || w.weak.some((m) => m.path === full)) continue;
          if (!w.isDir && w.size != null && st.size !== w.size) continue;
          const m = { path: full, isDir: w.isDir, size: st.size, mtime: Math.round(st.mtimeMs) };
          // Folders have no size fingerprint, so when the client supplies
          // the dropped folder's mtime (FileSystemEntry.getMetadata) it
          // separates the real folder from same-name ones elsewhere.
          if (w.mtime != null && Math.abs(st.mtimeMs - w.mtime) > SEARCH_MTIME_TOLERANCE) w.weak.push(m);
          else w.strict.push(m);
        }
      }
    }));
  }

  return {
    searched: rootsList,
    timedOut: !allStrict() && Date.now() - started >= budget,
    items: wanted.map((w) => {
      const matches = w.strict.length ? w.strict : w.weak;
      if (w.mtime != null) {
        matches.sort((a, b) => Math.abs(a.mtime - w.mtime) - Math.abs(b.mtime - w.mtime));
      }
      return { id: w.id, name: w.name, isDir: w.isDir, matches: matches.slice(0, 20) };
    }),
  };
}

async function roots() {
  const list = [{ name: 'ホーム', path: os.homedir() }];
  if (process.platform === 'darwin') {
    if (await pathExists('/Volumes')) list.push({ name: 'ボリューム', path: '/Volumes' });
  } else if (process.platform === 'win32') {
    // List every drive that exists (C:, D:, ...) like /Volumes on macOS.
    // Drives without media (empty card readers, etc.) fail the existence
    // check and are skipped.
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ';
    const found = await Promise.all([...letters].map(async (ch) => {
      const p = ch + ':\\';
      return (await pathExists(p)) ? { name: ch + ':', path: p } : null;
    }));
    for (const d of found) if (d) list.push(d);
  } else {
    list.push({ name: '/', path: '/' });
  }
  return list;
}

const WIN_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);
function validateNewName(name) {
  // Path separators, control characters and the special "." / ".." entries
  // are never valid in a single file name component.
  if (/[\u0000-\u001f\u007f/\\]/.test(name) || name === '.' || name === '..') {
    throw httpError(400, 'Invalid name');
  }
  // 255 bytes is the component limit on APFS / NTFS / ext4 alike.
  if (Buffer.byteLength(name, 'utf8') > 255) throw httpError(400, 'File name too long');
  if (process.platform === 'win32') {
    // Characters and device names Windows would reject or silently mangle
    // (a trailing dot/space is stripped, so it could collide unnoticed).
    if (/[:*?"<>|]/.test(name) || /[\s.]$/.test(name)) throw httpError(400, 'Invalid name');
    if (WIN_RESERVED.has(name.split('.')[0].toUpperCase())) throw httpError(400, 'Invalid name');
  }
}

/* Batch rename via a temporary-name phase so swaps / chains inside the
 * batch are handled safely, with a best-effort rollback on failure.
 * One batch at a time: two concurrent batches could rename each other's
 * sources mid-flight. */
let renameBusy = false;
async function opRename(body) {
  if (renameBusy) throw httpError(409, 'Rename already in progress');
  renameBusy = true;
  try { return await opRenameInner(body); }
  finally { renameBusy = false; }
}

async function opRenameInner(body) {
  const raw = body.items;
  if (!Array.isArray(raw) || !raw.length) throw httpError(400, 'Missing "items"');
  if (raw.length > 5000) throw httpError(413, 'Too many items');

  const ops = raw.map((it) => {
    if (!it || typeof it !== 'object') throw httpError(400, 'Invalid item');
    const src = path.resolve(requireStr(it.path, 'item.path'));
    const newName = requireStr(it.newName, 'item.newName');
    validateNewName(newName);
    return { src, newName, target: path.join(path.dirname(src), newName) };
  });

  // Destination comparison is case-folded: on case-insensitive filesystems
  // (APFS/NTFS defaults) "A.txt" and "a.txt" are the same target, and letting
  // both through would silently overwrite one of them in the final phase.
  const seen = new Set();
  const sources = new Set(ops.map((op) => op.src));
  const sourcesFolded = new Set(ops.map((op) => op.src.toLowerCase()));
  for (const op of ops) {
    const key = op.target.toLowerCase();
    if (seen.has(key)) throw httpError(409, 'Duplicate destination name');
    seen.add(key);
  }
  // Existence pre-checks in bounded parallel batches instead of one
  // sequential (and partly synchronous) stat per item.
  const PRECHECK_BATCH = 64;
  for (let off = 0; off < ops.length; off += PRECHECK_BATCH) {
    await Promise.all(ops.slice(off, off + PRECHECK_BATCH).map(async (op) => {
      try { await fsp.lstat(op.src); } catch (e) { throw fsError(e); }
      // A destination that is itself part of this batch is fine: the temp
      // phase frees it before the final names are applied (swaps / chains).
      // A case-only rename of the same file is likewise handled by temps.
      const targetFolded = op.target.toLowerCase();
      if (targetFolded === op.src.toLowerCase()) return;
      if (sources.has(op.target) || sourcesFolded.has(targetFolded)) return;
      try {
        await fsp.lstat(op.target);
        throw httpError(409, `Already exists: ${op.newName}`);
      } catch (e) {
        if (e.code !== 'ENOENT') throw (e.status ? e : fsError(e));
      }
    }));
  }

  const stamp = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const temps = ops.map((op, i) => path.join(path.dirname(op.src), `.tpr-${stamp}-${i}`));
  let phase = 0; // 0 = temp phase, 1 = final phase
  try {
    for (let i = 0; i < ops.length; i++) await fsp.rename(ops[i].src, temps[i]);
    phase = 1;
    for (let i = 0; i < ops.length; i++) await fsp.rename(temps[i], ops[i].target);
    return {
      renamed: ops.map((op) => ({ from: op.src, to: op.target, name: op.newName })),
      count: ops.length,
    };
  } catch (e) {
    // best effort: restore everything we touched
    for (let i = 0; i < ops.length; i++) {
      const src = ops[i].src;
      try {
        const tempExists = await pathExists(temps[i]);
        const srcExists = await pathExists(src);
        if (tempExists && !srcExists) await fsp.rename(temps[i], src);
        else if (!tempExists && !srcExists && await pathExists(ops[i].target)) {
          await fsp.rename(ops[i].target, src);
        }
      } catch { /* ignore rollback failures */ }
    }
    if (phase === 0) throw fsError(e);
    throw httpError(500, `Rename failed after phase ${phase}`);
  }
}

/* ---------------- native OS file browser ---------------- */

function pickerScript(type) {
  if (process.platform === 'darwin') {
    const choose = type === 'folder' ? 'choose folder with multiple selections allowed'
      : 'choose file with multiple selections allowed';
    return [
      'try',
      '  tell application "System Events" to activate',
      'end try',
      'set sel to ' + choose,
      'set out to {}',
      'repeat with f in sel',
      '  set end of out to POSIX path of (f as alias)',
      'end repeat',
      "set AppleScript's text item delimiters to linefeed",
      'return out as text',
    ].join('\n');
  }
  if (type === 'folder') {
    return [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join('\n');
  }
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    '$d.Multiselect = $true',
    "$d.Filter = 'All files|*.*'",
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileNames | ForEach-Object { Write-Output $_ } }',
  ].join('\n');
}

let pickerBusy = false;
const PICKER_TIMEOUT_MS = 5 * 60 * 1000;
const PICKER_MAX_OUTPUT = 1024 * 1024;

function runPicker(type) {
  const cmd = process.platform === 'darwin' ? 'osascript'
    : process.platform === 'win32' ? 'powershell' : null;
  if (!cmd) return Promise.reject(httpError(501, 'Native picker is unavailable on this platform'));
  if (pickerBusy) return Promise.reject(httpError(409, 'File picker is already open'));
  pickerBusy = true;
  const args = cmd === 'osascript' ? ['-e', pickerScript(type)]
    : ['-NoProfile', '-STA', '-Command', pickerScript(type)];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', outSize = 0, overflow = false, timedOut = false;
    const killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 5000).unref();
    }, PICKER_TIMEOUT_MS);
    killTimer.unref();
    const finish = (fn, v) => { clearTimeout(killTimer); pickerBusy = false; fn(v); };
    child.stdout.on('data', (c) => {
      outSize += c.length;
      if (outSize > PICKER_MAX_OUTPUT) {
        if (!overflow) { overflow = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } }
        return;
      }
      out += c;
    });
    child.stderr.on('data', (c) => { if (err.length < 8192) err += c; });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (overflow) return finish(reject, httpError(413, 'Picker output too large'));
      if (timedOut) return finish(reject, httpError(408, 'File picker timed out'));
      if (code === 0) return finish(resolve, out);
      const msg = String(err || out || '').trim();
      // No selection / user cancel (AppleScript error -128) is not an error.
      if (!out.trim() || /cancel/i.test(msg) || /-128/.test(msg)) return finish(resolve, null);
      finish(reject, httpError(500, msg || `Picker exited with code ${code}`));
    });
  });
}

async function opPick(body) {
  const type = body.type === 'folder' ? 'folder' : 'file';
  const out = await runPicker(type);
  if (out == null || !out.trim()) return { canceled: true, items: [] };
  const paths = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const items = [];
  for (const p of paths) {
    try {
      const st = await fsp.stat(p);
      items.push({ name: path.basename(p) || p, path: p, isDir: st.isDirectory() });
    } catch { /* skip items that vanished meanwhile */ }
  }
  // Match the in-app listing order (folders first, then natural name order)
  // instead of the OS dialog's return order.
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return compareNames(a.name, b.name);
  });
  return { canceled: false, items };
}

/* ---------------- HTTP ---------------- */

async function serveStatic(req, res, urlPath) {
  let rel = urlPath;
  try { rel = decodeURIComponent(urlPath); } catch { return fail(res, 400, 'Bad request'); }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/favicon.ico') rel = '/icon.svg';
  // Dotfile segments (.DS_Store, .git, ...) and non-asset extensions
  // (server.js, *.pid, *.log, *.bat, ...) are never served.
  if (rel.split(/[\\/]/).some((seg) => seg.startsWith('.'))) return fail(res, 404, 'Not found');
  const ext = path.extname(rel).toLowerCase();
  if (!STATIC_EXTS.has(ext)) return fail(res, 404, 'Not found');
  // By folder as well as extension: scripts only from /js/, styles only
  // from /css/, documents/images only at the root. This keeps even
  // server.js itself (a .js file at the root) from being served.
  const segs = rel.split('/').filter(Boolean);
  const placeOk = ext === '.js' ? (segs.length === 2 && segs[0] === 'js')
    : ext === '.css' ? (segs.length === 2 && segs[0] === 'css')
    : segs.length === 1;
  if (!placeOk) return fail(res, 404, 'Not found');
  const abs = path.normalize(path.join(ROOT_DIR, rel));
  if (abs !== ROOT_DIR && !abs.startsWith(ROOT_DIR + path.sep)) return fail(res, 403, 'Forbidden');
  let st;
  try { st = await fsp.stat(abs); } catch { return fail(res, 404, 'Not found'); }
  if (!st.isFile()) return fail(res, 404, 'Not found');
  // A symlink inside the app folder must not smuggle in files from outside it.
  let real;
  try { real = await fsp.realpath(abs); } catch { return fail(res, 404, 'Not found'); }
  if (real !== ROOT_REAL && !real.startsWith(ROOT_REAL + path.sep)) return fail(res, 403, 'Forbidden');
  const etag = `W/"${st.size}-${Math.round(st.mtimeMs)}"`;
  const headers = {
    'Content-Type': MIME[ext],
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
    'ETag': etag,
    'Last-Modified': st.mtime.toUTCString(),
    'Content-Security-Policy': CSP,
    ...SECURITY_HEADERS,
  };
  const inm = req.headers['if-none-match'];
  const ims = Date.parse(req.headers['if-modified-since'] || '');
  if (inm === etag || (!inm && Number.isFinite(ims) && ims >= Math.floor(st.mtimeMs / 1000) * 1000)) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
}

/* ---------------- request authentication ----------------
 * The server can rename arbitrary files, so any web page that can reach
 * 127.0.0.1 must not be able to drive it: require a custom header a
 * cross-origin page cannot set without a (refused) CORS preflight, reject
 * foreign Origin / Sec-Fetch-Site, and only accept loopback Host names so
 * DNS-rebinding domains are refused outright. */
function loopbackName(host) {
  const h = String(host || '').trim().toLowerCase();
  const name = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0];
  return ['127.0.0.1', 'localhost', '::1'].includes(name) ? name : null;
}
function apiAuthorized(req) {
  const h = req.headers;
  if (h['x-tpr'] !== '1') return false;
  if (h.origin) {
    try {
      if (!loopbackName(new URL(h.origin).host)) return false;
    } catch { return false; }
  }
  const site = String(h['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

async function handleAPI(req, res, u) {
  if (!apiAuthorized(req)) return fail(res, 403, 'Forbidden');
  const route = u.pathname.slice('/api/'.length);
  const q = u.searchParams;

  if (req.method === 'GET') {
    switch (route) {
      case 'info':
        return json(res, 200, {
          app: APP_NAME, version: VERSION, platform: process.platform,
          home: os.homedir(), roots: await roots(), cwd: ROOT_DIR, pid: process.pid,
        });
      case 'update-check': return json(res, 200, await updater.check({ force: q.get('force') === '1' }));
      case 'list': return json(res, 200, await apiList(q));
      case 'stat': return json(res, 200, await apiStat(q));
      default: return fail(res, 404, 'Unknown API');
    }
  }
  if (req.method === 'POST') {
    switch (route) {
      case 'update-apply': {
        let result;
        try {
          result = await updater.apply();
        } catch (e) {
          return fail(res, e.status || 500, e.publicMessage || 'Update failed');
        }
        json(res, 200, result);
        // The detached helper waits for this process to exit, then restarts
        // the app on the new code (see update-helper.js).
        if (result.restarting) setTimeout(() => process.exit(0), 500);
        return;
      }
      case 'rename': return json(res, 200, await opRename(await readJSON(req)));
      case 'pick': return json(res, 200, await opPick(await readJSON(req)));
      case 'locate': return json(res, 200, await opLocate(await readJSON(req)));
      default: return fail(res, 404, 'Unknown API');
    }
  }
  fail(res, 405, 'Method not allowed');
}

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, `http://${HOST}`); }
  catch { return fail(res, 400, 'Bad request'); }
  try {
    if (!loopbackName(req.headers.host)) return fail(res, 403, 'Forbidden');
    if (u.pathname === '/api/' || u.pathname.startsWith('/api/')) await handleAPI(req, res, u);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, u.pathname);
    else fail(res, 405, 'Method not allowed');
  } catch (e) {
    const err = fsError(e);
    if ((err.status || 500) >= 500) {
      console.error(`[TPR] ${req.method} ${req.url}: ${(e && e.stack) || e}`);
    }
    if (!res.headersSent) fail(res, err.status || 500, err.message);
    else res.destroy();
  }
});
// Slow-header / idle-socket hygiene. requestTimeout stays disabled because
// /api/pick legitimately waits for a human at the OS file dialog; the
// body-upload deadline lives in readBody instead.
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;

/* ---------------- startup ---------------- */

function isHealthy(port) {
  return new Promise((resolve) => {
    const req = http.get({
      host: HOST, port, path: '/api/info', timeout: 1500,
      headers: { 'X-TPR': '1' },
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; if (d.length > 65536) { req.destroy(); resolve(false); } });
      res.on('end', () => { try { resolve(JSON.parse(d).app === APP_NAME); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
function listenOnce(port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onOk); reject(err); };
    const onOk = () => { server.removeListener('error', onError); resolve(true); };
    server.once('error', onError);
    server.once('listening', onOk);
    server.listen(port, HOST);
  });
}
function readIntFile(f) {
  try { return parseInt(fs.readFileSync(f, 'utf8').trim(), 10) || 0; } catch { return 0; }
}

(async () => {
  const oldPort = readIntFile(PORT_FILE);
  const oldPid = readIntFile(PID_FILE);
  if (oldPort && oldPid && oldPid !== process.pid) {
    let alive = false;
    try { process.kill(oldPid, 0); alive = true; } catch { alive = false; }
    if (alive && (await isHealthy(oldPort))) {
      console.log(`[TPR] already running at http://${HOST}:${oldPort} (pid ${oldPid})`);
      process.exit(0);
    }
  }

  // Keep the port fixed so a bookmarked URL stays valid across restarts and
  // app updates. The service is stopped only by Stop.command / Stop.bat.
  let bound = 0;
  try {
    await listenOnce(BASE_PORT);
    bound = BASE_PORT;
    currentPort = bound;
  } catch (e) {
    if (e.code === 'EADDRINUSE' && await isHealthy(BASE_PORT)) {
      console.log(`[TPR] already running at http://${HOST}:${BASE_PORT}`);
      process.exit(0);
    }
    console.error(`[TPR] cannot listen on port ${BASE_PORT}: ${e.message}`);
    console.error('[TPR] port is already in use -- pick another, e.g. "node server.js 9000" or "TPR_PORT=9000 node server.js"');
    process.exit(1);
  }

  server.on('error', (e) => console.error('[TPR] server error:', e.message));
  try {
    fs.writeFileSync(PID_FILE, String(process.pid));
    fs.writeFileSync(PORT_FILE, String(bound));
  } catch (e) { console.error('[TPR] cannot write runtime files:', e.message); }

  const cleanup = () => {
    try { if (readIntFile(PID_FILE) === process.pid) fs.unlinkSync(PID_FILE); } catch { /* ignore */ }
    try { if (readIntFile(PORT_FILE) === bound) fs.unlinkSync(PORT_FILE); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('exit', cleanup);

  console.log(`[TPR] ${APP_NAME} v${VERSION} listening on http://${HOST}:${bound}`);

  // Warm the update-check cache in the background so the first UI check is
  // instant; failures are silent and never block startup.
  if (!updater.disabled) {
    const warm = setTimeout(() => { updater.check().catch(() => {}); }, 3000);
    warm.unref();
  }
})();

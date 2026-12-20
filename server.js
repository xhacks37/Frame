'use strict';
/*
 * Digital Photo Frame — server-only config build
 *
 * Full beta parity minus the two frame-hardware pieces: no browser display
 * (/display + /api/displays*) and no built-in input lock. This build runs on
 * Windows 11, macOS (Intel + Apple Silicon) and Linux.
 *
 * - Serves the settings web UI over plain HTTP on port 3737 ($PORT overrides).
 *   No TLS: stock Windows/macOS have no OpenSSL for self-signed certs, and a
 *   config page doesn't need it.
 * - Photos arrive on the machine by file copy / network share; there is no
 *   web upload here.
 * - Tracks the current photo (current.json) and playback settings
 *   (settings.json: interval + rotation + folder filter).
 * - WiFi setup + rescue hotspot, Tailscale login QR, USB auto-import, SMB /
 *   account password panels and designer status marks behave exactly like beta.
 *   Linux-only pieces degrade gracefully or are gated off on other OSes
 *   (nmcli WiFi is status-only there; the rescue-hotspot watchdog only runs on
 *   Linux so it never spams a desktop box).
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const os = require('os');
const http = require('http');
// WiFi setup + fallback-hotspot watchdog (NetworkManager/nmcli). Linux only.
const wifi = require('./wifi');
// Tag-drop hard linker: folders named "tagA,tagB" distribute one photo into
// several tag folders without duplicate copies. See taglinker.js.
const tagLinker = require('./taglinker');
const { UsbWatcher } = require('./usb-watcher');
const { DATA_DIR } = require('./paths');
const APP_DIR = DATA_DIR; // normal run: repo root; packaged binary: next to the executable
// public/ ships inside the bundle (pkg snapshot) — static assets must resolve
// from __dirname so a packaged binary serves them; all writable state lives under APP_DIR.
const PUBLIC_DIR = __dirname;
const PHOTOS_DIR = path.join(APP_DIR, 'photos');
const CURRENT_FILE = path.join(APP_DIR, 'current.json');
const SETTINGS_FILE = path.join(APP_DIR, 'settings.json');
const PORT = Number(process.env.PORT || 3737); // plain HTTP; $PORT overrides
const ALLOWED_EXT = tagLinker.ALLOWED_EXTS;   // single source of truth (taglinker.js)
const DEFAULT_SETTINGS = { interval: 10, rotation: 0, folderFilter: '' };
const ALLOWED_ROTATIONS = new Set([0, 90, 180, 270]);

// ---------------------------------------------------------------- setup
if (!fs.existsSync(PHOTOS_DIR)) fs.mkdirSync(PHOTOS_DIR, { recursive: true });

const app = express();
app.use(express.json());
// Settings UI assets (HTML/JS/CSS) must never be cached by the browser:
// stale app.js silently broke the power buttons on a frame.
app.use(express.static(path.join(PUBLIC_DIR, 'public'), { maxAge: 0, etag: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-store') }));

// Journal visibility for every mutating API call: logs method + path so stale
// pages, near-miss URLs and drops are all visible after the fact. GET/HEAD are
// skipped (the settings UI polls constantly).
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    console.log('[api]', req.method, req.originalUrl || req.path);
  }
  next();
});

// --------------------------------------------------------- path helpers
// Resolve a photo id ("file.jpg") to a safe absolute path within PHOTOS_DIR.
function normalizeId(id) {
  if (typeof id !== 'string') return null;
  const segments = id.split('/').filter((s) => s.length > 0);
  if (!segments.length) return null;
  if (segments.some((s) => s === '.' || s === '..' || s.indexOf(String.fromCharCode(92)) !== -1 || s.includes('/'))) return null;
  const resolved = path.resolve(PHOTOS_DIR, ...segments);
  if (resolved !== PHOTOS_DIR && !resolved.startsWith(PHOTOS_DIR + path.sep)) return null;
  return resolved;
}

function readJsonTmp(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonTmp(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

// --------------------------------------------------------- folder helpers
// Filter photos by folder path prefix. An empty filter matches all photos.
// Folder filter accepts a comma-separated list or an array; empty = everything.
function filterParts(raw) {
  if (raw == null || raw === '') return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(',');
  return parts.map((p) => String(p).trim()).filter(Boolean);
}

function matchesFolderFilter(photoId, folderFilter) {
  const parts = filterParts(folderFilter);
  if (!parts.length) return true;
  // OR across the selected folders: exact match or any subfolder of one.
  return parts.some((p) => photoId.startsWith(p + '/') || photoId === p);
}

// Walk the photos directory and collect folder structure for the UI dropdown.
function buildFolderTree() {
  const folders = new Set();
  function walk(dir, rel) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (tagLinker.isTagBundleDirName(entry.name)) continue;   // tag-drop plumbing: never a folder choice
      const fullPath = path.join(dir, entry.name);
      const relPath = rel ? rel + '/' + entry.name : entry.name;
      folders.add(relPath);
      walk(fullPath, relPath);
    }
  }
  walk(PHOTOS_DIR, '');
  return [...folders].sort((a, b) => a.localeCompare(b));
}

// ------------------------------------------------------------- settings
let settingsCache = null;

function readSettings() {
  try {
    const stat = fs.statSync(SETTINGS_FILE);
    if (settingsCache && settingsCache.mtimeMs === stat.mtimeMs) return settingsCache.data;
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    const interval = Number.isInteger(raw.interval) && raw.interval >= 0 && raw.interval <= 3600 ? raw.interval : DEFAULT_SETTINGS.interval;
    const rotation = Number.isInteger(raw.rotation) && ALLOWED_ROTATIONS.has(raw.rotation) ? raw.rotation : 0;
    const folderFilter = Array.isArray(raw.folderFilter) ? filterParts(raw.folderFilter).join(',') : (typeof raw.folderFilter === 'string' ? raw.folderFilter.trim() : '');
    settingsCache = { mtimeMs: stat.mtimeMs, data: { interval, rotation, folderFilter } };
    return settingsCache.data;
  } catch {
    settingsCache = null;
    return { ...DEFAULT_SETTINGS };
  }
}

function writeSettings(settings) {
  writeJsonTmp(SETTINGS_FILE, { interval: settings.interval, rotation: settings.rotation, folderFilter: settings.folderFilter });
}

// ---------------------------------------------------------- current photo
function readCurrentId() {
  try {
    const raw = JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8'));
    return raw && typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null;
  } catch {
    return null;
  }
}

function writeCurrentId(id) {
  writeJsonTmp(CURRENT_FILE, { id });
}

// -------------------------------------------------------------- photos
// Photo "id" is always a relative path within PHOTOS_DIR ("file.jpg").
// listPhotos(folderFilter) filters to photos inside the given folder (and subfolders).
// An empty filter returns every photo.
function listPhotos(folderFilter) {
  let all = solvePhotos();
  if (folderFilter && folderFilter !== '') all = all.filter((p) => matchesFolderFilter(p.id, folderFilter));
  // Tag folders can hold hard-linked copies of one physical file. Play each
  // file once even when several of its tag folders are selected (or none).
  const seen = new Set();
  return all.filter((p) => {
    const key = p.dev + ':' + p.ino;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Photo "id" is always a relative path within PHOTOS_DIR ("file.jpg" or "folder/file.jpg").
// The walk is recursive so photos dropped into a subfolder of the shared photos
// root (e.g. via the samba share) are found too.
function walkPhotos() {
  const out = [];
  function collect(dir, relBase) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = relBase ? relBase + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        // Tag-drop bundles ("craig,erin") are plumbing: taglinker.js hard-links
        // their files into the real tag folders and removes them; they are never
        // listed or played themselves.
        if (!tagLinker.isTagBundleDirName(entry.name)) collect(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && ALLOWED_EXT.has(path.extname(entry.name).toLowerCase())) {
        out.push(rel);
      }
    }
  }
  collect(PHOTOS_DIR, '');
  return out;
}

function solvePhotos() {
  if (!fs.existsSync(PHOTOS_DIR)) return [];
  return walkPhotos()
    .map((id) => {
      const full = path.join(PHOTOS_DIR, ...id.split('/'));
      let st;
      try { st = fs.statSync(full); } catch { return null; }
      const base = path.basename(id, path.extname(id)).replace(/^(\d{13,}-[a-z0-9]{6}-)+/, '');
      return { id, name: base, size: st.size, createdAt: st.mtime.toISOString(), dev: st.dev, ino: st.ino };
    })
    .filter(Boolean)
    // Stable order: newest first, ties broken on id, so hard-linked copies of
    // one file always dedupe to the same entry (see listPhotos).
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------- routes
app.get('/api/photos', (req, res) => {
  const settings = readSettings();
  res.json({
     // The library shows every photo; folder filtering is applied via settings.
    photos: listPhotos(settings.folderFilter),
    currentId: readCurrentId(),
    settings,
  });
});

app.get('/api/settings', (req, res) => {
  const settings = readSettings();
  res.json(settings);
});

app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  const current = readSettings();
  const interval = body.interval === undefined || body.interval === null ? current.interval : Number(body.interval);
  if (!Number.isInteger(interval) || interval < 0 || interval > 3600) {
    return res.status(400).json({ error: 'Interval must be an integer between 0 and 3600 seconds' });
  }
  const rotation = body.rotation === undefined || body.rotation === null ? current.rotation : Number(body.rotation);
  if (!Number.isInteger(rotation) || !ALLOWED_ROTATIONS.has(rotation)) {
    return res.status(400).json({ error: 'Rotation must be one of 0, 90, 180 or 270 degrees' });
  }

  const folderFilter = body.folderFilter === undefined || body.folderFilter === null ? current.folderFilter
    : (Array.isArray(body.folderFilter) ? filterParts(body.folderFilter).join(',')
      : (typeof body.folderFilter === 'string' ? body.folderFilter.trim() : ''));
  const settings = { interval, rotation, folderFilter };
  writeSettings(settings);
  res.json(readSettings());
});

// Frame power control from the settings page. On a frame the service runs as
// dpf with a passwordless-sudo rule installed by the installer; elsewhere the
// sudo probe fails and the buttons return a clean error (like beta). Spawned
// detached and unref'd: systemd terminates us during shutdown, so the response
// is sent first and nothing waits on the child.
app.post('/api/system', (req, res) => {
  console.log('[system] POST /api/system reached server:', JSON.stringify(req.body || {}));
  const action = String((req.body || {}).action || '').toLowerCase();
  if (!['poweroff', 'reboot'].includes(action)) {
    return res.status(400).json({ error: 'Unknown action' });
  }
  // Pick a path that can ACTUALLY run systemctl, so the button never fails
  // silently: root -> direct; otherwise require passwordless sudo (the
  // installer grants it) via a cheap probe before spawning.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  let argv;
  if (isRoot) {
    argv = ['systemctl', action];
  } else {
    const auth = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    if (auth.error || auth.status !== 0) {
      return res.status(503).json({ error: 'This frame user cannot run systemctl without a password.' });
    }
    argv = ['sudo', '-n', 'systemctl', action];
  }
  try {
    // stdio inherited so any failure lands in the journal; detached keeps the
    // child alive after systemd stops this unit during shutdown.
    const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'inherit' });
    child.unref();
    console.log(`[system] settings page requested '${action}' via: ${argv.join(' ')}`);
    res.json({ ok: true, action });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Return folder structure for the UI dropdown
app.get('/api/folders', (req, res) => {
  res.json({ folders: buildFolderTree() });
});

// "Set current" switches single-photo mode (interval = 0). In timed-loop mode
// the current photo is ignored by the slideshow, but we keep it so it reappears
// in single-photo mode.
app.post('/api/current', (req, res) => {
  const id = req.body && req.body.id;
  if (id === null || id === '') {
    writeCurrentId(null);
    return res.json({ id: null });
  }
  if (typeof id !== 'string') return res.status(400).json({ error: 'Invalid id' });
  const file = normalizeId(id);
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Photo not found' });
  writeCurrentId(id);
  res.json({ id });
});

app.delete('/api/photos/:id', (req, res) => {
  const id = req.params.id;
  const file = normalizeId(id);
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Photo not found' });
  fs.unlinkSync(file);
  if (readCurrentId() === id) writeCurrentId(null);
  res.json({ deleted: id });
});

// -------------------------------------------------------------- usb import API
// Removable-drive imports report here; the settings UI polls /api/usb/events
// and shows each unacked event as a modal, acking it when the user hits OK.
app.get('/api/usb/events', (req, res) => {
  res.json({ events: usbWatcher.listEvents() });
});

app.post('/api/usb/events/:id/ack', (req, res) => {
  const acked = usbWatcher.ack(req.params.id);
  res.json({ ok: true, acked });
});

// -------------------------------------------------------------- wifi setup API
// WiFi management + fallback hotspot live in wifi.js (NetworkManager/nmcli).
// The config panel polls /api/wifi/status and can scan, connect to a network,
// or configure the AP. On non-Linux OSes there is no nmcli, so status reports
// unavailable and every action returns its error — exactly what beta shows on
// an unprivileged box.
app.get('/api/wifi/status', (req, res) => {
  res.json(wifi.status());
});

// -------------------------------------------------------------- hotspot QR codes
// The WiFi panel renders the AP join code as a server-side PNG (offline-safe —
// no CDN). Images are cached.
const qrCache = new Map(); // text -> PNG buffer
app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '');
  if (!text) return res.status(400).json({ error: 'missing text' });
  try {
    let buf = qrCache.get(text);
    if (!buf) {
      buf = await require('qrcode').toBuffer(text, { type: 'png', width: 640, margin: 1 });
      if (qrCache.size > 32) qrCache.clear();
      qrCache.set(text, buf);
    }
    res.type('image/png').set('Cache-Control', 'public, max-age=3600').send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// -------------------------------------------------------------- designer marks
// Beta frames render colored status marks on the settings sections; ?admin=true
// previews them anywhere. Marks themselves persist server-side so any device
// opening the panel sees the same annotations.
// Beta flag: BETA_MODE=1 in .env is the source of truth; the legacy .beta
// marker file still counts so older installs behave alike.
function envBeta() {
  try {
    const raw = fs.readFileSync(path.join(APP_DIR, '.env'), 'utf8');
    return /(^|\n)\s*BETA_MODE\s*=\s*(1|true|yes)\b/i.test(raw);
  } catch (e) { return false; }
}

app.get('/api/config', (req, res) => {
  let version = 'unknown';
  try { // app version as the settings header subtitle (package.json is bundled by pkg — __dirname resolves inside the snapshot AND equals APP_DIR when unpackaged)
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    if (pkg && pkg.version) version = pkg.version;
  } catch (e) {}
  res.json({ beta: envBeta() || fs.existsSync(path.join(APP_DIR, '.beta')), hostname: os.hostname(), version });
});

// ---- frame options: beta enrollment ----------------------------------------
// Rhea wants every admin change to land in a clean state: flipping the beta
// flag reboots the frame a few seconds after the response goes out (so the UI
// still sees the change, then the machine restarts). Linux frames reboot via
// systemctl; on other OSes the sudo probe fails and nothing is scheduled.
// One pending reboot at a time; nothing is scheduled unless sudo works.
let rebootTimer = null;
function canReboot() {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) return true;
  try { return spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0; } catch (e) { return false; }
}
function scheduleReboot(reason) {
  if (rebootTimer) clearTimeout(rebootTimer);          // a newer change replaces the older one
  if (!canReboot()) return false;                       // no sudo — skip silently, don't error
  rebootTimer = setTimeout(() => {
    rebootTimer = null;
    console.log('[frame-options] ' + reason + '; rebooting now');
    const r = runAsRoot(['systemctl', 'reboot']);
    if (!r.ok) console.error('[frame-options] reboot failed:', r.message);
  }, 5000).unref();
  return true;
}

// Run a root command: direct when the service is already root, otherwise via
// passwordless sudo (the installer grants dpf this on frames).
function runAsRoot(argv) {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (!isRoot) {
    const auth = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    if (auth.error || auth.status !== 0) return { ok: false, message: 'This machine user cannot run sudo without a password.' };
    argv = ['sudo', '-n'].concat(argv);
  }
  try {
    const r = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit' });
    return { ok: !r.error && r.status === 0 };
  } catch (e) { return { ok: false, message: e.message }; }
}

// POST /api/config/beta flips this machine's beta flag: BETA_MODE in .env plus
// the legacy .beta marker, kept in sync so both readers always agree.
// Admin-gated like designer-mark edits.
app.post('/api/config/beta', (req, res) => {
  if (String(req.query.admin || '').toLowerCase() !== 'true')
    return res.status(403).json({ error: 'admin=true required' });
  const enabled = !!((req.body || {}).enabled);
  try {
    const envPath = path.join(APP_DIR, '.env');
    let raw = '';
    try { raw = fs.readFileSync(envPath, 'utf8'); } catch (e) { /* no .env yet */ }
    const lines = raw.split('\n').filter((l) => l.trim() !== '' && !/^\s*BETA_MODE\s*=/i.test(l));
    if (enabled) {
      lines.push('BETA_MODE=1');
      fs.writeFileSync(envPath, lines.join('\n') + '\n');
    } else if (lines.length) {
      fs.writeFileSync(envPath, lines.join('\n') + '\n');
    } else if (fs.existsSync(envPath)) {
      fs.unlinkSync(envPath); // nothing else left in .env — don't leave an empty file behind
    }
    const marker = path.join(APP_DIR, '.beta');
    try {
      if (enabled) fs.writeFileSync(marker, '');
      else if (fs.existsSync(marker)) fs.unlinkSync(marker);
    } catch (e) { /* marker cleanup is best-effort; .env is authoritative */ }
    console.log('[frame-options] beta enrollment set to', enabled ? 'ON' : 'OFF');
    const willReboot = scheduleReboot('beta enrollment changed to ' + (enabled ? 'ON' : 'OFF'));
    res.json({ ok: true, beta: enabled, rebootScheduled: willReboot });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Marks live in a versioned, repo-tracked design-notes.json at the app root so
// the whole team shares one source of truth. Machines with no local copy read
// the canonical GitHub version straight from raw.githubusercontent (read-only,
// cached in memory); a local copy is created only when this machine makes a
// manual (admin) change.
const DESIGN_NOTES = path.join(APP_DIR, 'design-notes.json');
const GH_DESIGN_NOTES_URL = 'https://raw.githubusercontent.com/xhacks37/Frame/beta/design-notes.json';
const GH_CACHE_MS = 60_000;
let ghCache = { at: 0, data: null };

// Canonical marks from GitHub for machines without a local copy. Cached
// (including failures) so an offline box doesn't hammer raw.githubusercontent
// per request.
async function githubDesignNotes() {
  if (Date.now() - ghCache.at < GH_CACHE_MS && ghCache.data !== null) return ghCache.data;
  try {
    const r = await fetch(GH_DESIGN_NOTES_URL, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    ghCache = { at: Date.now(), data: JSON.parse(await r.text()) || {} };
  } catch (e) {
    console.warn('[design-notes] GitHub fallback failed, serving empty marks:', e.message);
    ghCache = { at: Date.now(), data: {} };
  }
  return ghCache.data;
}

const DESIGN_STATUSES = ['working', 'in-progress', 'do-not-touch'];

app.get('/api/design-notes', async (req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(DESIGN_NOTES, 'utf8')) || {}); }
  catch (e) { // no local copy on this machine -> read-only GitHub version
    const fromGithub = await githubDesignNotes();
    res.json(fromGithub || {});
  }
});

// Changes are admin-only: the UI only offers the dropdowns under ?admin=true,
// but the server enforces it too so nothing can mutate marks without it.
app.post('/api/design-notes', async (req, res) => {
  if (String(req.query.admin || '').toLowerCase() !== 'true')
    return res.status(403).json({ error: 'admin=true required to change design marks' });
  // Merge into what's stored: a section present with a valid status is marked,
  // one present empty/absent-value is cleared, unknown keys ignored. Partial
  // POSTs must never wipe marks other sections carry. Without a local copy the
  // edit starts from GitHub's version; writing it creates this machine's local
  // copy.
  let notes = {};
  if (fs.existsSync(DESIGN_NOTES)) {
    try { notes = JSON.parse(fs.readFileSync(DESIGN_NOTES, 'utf8')) || {}; } catch (e) {}
  } else {
    const g = await githubDesignNotes();
    notes = Object.assign({}, g);
    console.log('[design-notes] manual change: created local copy from GitHub version');
  }
  for (const [section, status] of Object.entries(req.body || {})) {
    if (typeof section === 'string' && typeof status === 'string' && DESIGN_STATUSES.includes(status)) notes[section] = status;
    else if (status === undefined || status === null || status === '') delete notes[section];
  }
  try { fs.writeFileSync(DESIGN_NOTES, JSON.stringify(notes)); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: 'could not save design notes' }); }
});

// -------------------------------------------------------------- tailscale login QR
// The settings UI shows a scannable QR of the Tailscale login link so a machine
// can be signed into the tailnet from a phone — no auth key, no typing.
// `tailscale up` without a key prints "visit https://login.tailscale.com/a/…"
// and then waits; we run it in the background, capture that URL, and drop it
// once BackendState is Running (signed in). A stale link dies on logout or key
// expiry. On Linux the login endpoint also installs tailscale if missing.
const TS_BIN_CANDIDATES = ['/usr/bin/tailscale', '/usr/sbin/tailscale'];
const TS_AUTH_RE = /https:\/\/login\.tailscale\.com\/[az]\w+/;

function tailscaleBinary() {
  for (const p of TS_BIN_CANDIDATES) if (fs.existsSync(p)) return p;
  try {
    const w = execFileSync('which', ['tailscale'], { encoding: 'utf8' }).trim();
    return w && fs.existsSync(w) ? w : null;
  } catch (e) { return null; }
}

// Current auth state. BackendState values include Running, NeedsLogin,
// Stopped and TailscaleDown — only Running counts as signed in.
function tailscaleState() {
  const bin = tailscaleBinary();
  if (!bin) return { available: false };
  try {
    const st = JSON.parse(execFileSync(bin, ['status', '--json'], { encoding: 'utf8' }));
    const backend = String((st && st.BackendState) || '');
    return { available: true, state: backend, logged_in: backend === 'Running' };
  } catch (e) {
    return { available: false, error: e.message };
  }
}

let tsLoginProc = null; // one background `tailscale up` at a time
let tsAuthUrl = '';

function startTailscaleLogin() {
  if (tsLoginProc) return false; // login already in flight
  const bin = tailscaleBinary();
  if (!bin) return false;
  try {
    tsAuthUrl = ''; // any previously captured link is stale once we retry
    tsLoginProc = spawn(bin, ['up'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const grab = (buf) => {
      const m = String(buf).match(TS_AUTH_RE);
      if (m && !tsAuthUrl) tsAuthUrl = m[0];
    };
    tsLoginProc.stdout.on('data', grab);
    tsLoginProc.stderr.on('data', grab);
    tsLoginProc.on('exit', () => { tsLoginProc = null; });
    tsLoginProc.on('error', () => { tsLoginProc = null; });
    return true;
  } catch (e) { tsLoginProc = null; return false; }
}

app.get('/api/tailscale/status', (req, res) => {
  const s = tailscaleState();
  res.json({
    available: !!s.available,
    state: s.state || null,
    error: s.error || null,
    logged_in: !!(s && s.logged_in),
    // the link is only meaningful while unauthenticated; it stops being served
    // once this machine is signed in (or when `tailscale up` finds nothing to say)
    auth_url: (s && s.logged_in) ? '' : tsAuthUrl,
  });
});

app.post('/api/tailscale/login', (req, res) => {
  let s = tailscaleState();
  if (!s.available) {
    if (process.platform !== 'linux') {
      return res.status(503).json({ error: 'Tailscale install is Linux-only on this build (on a Mac/Windows box, install it from tailscale.com and use Show login QR here)' });
    }
    // The UI asked and the binary is missing (installer --tailscale was skipped):
    // install it now instead of sending Rhea back to a terminal. Bounded so a dead
    // network fails fast rather than hanging the request.
    try {
      execFileSync('sudo', ['-n', 'bash', '-c',
        "timeout 90s bash -c 'curl -fsSL https://tailscale.com/install.sh | sh || apt-get install -y tailscale'"],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    } catch (e) {
      return res.status(503).json({ error: 'could not install Tailscale on this machine: ' + String(e.message || e).slice(0, 160) });
    }
    // Daemon ready at boot and running now, so `tailscale up` can reach it.
    try { execFileSync('sudo', ['-n', 'systemctl', 'enable', '--now', 'tailscaled'], { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {}
    s = tailscaleState();
    if (!s.available) return res.status(503).json({ error: 'tailscale is still not available on this machine after install' });
  }
  if (s.logged_in) return res.json({ ok: true, logged_in: true });
  res.json({ ok: true, started: startTailscaleLogin() });
});

app.post('/api/wifi/scan', (req, res) => {
  const r = wifi.scan();
  const networks = r.networks || [];
  if (!networks.length && r.error) return res.json({ networks: [], warning: r.error });
  res.json({ networks });
});

app.post('/api/wifi/connect', (req, res) => {
  const body = req.body || {};
  const r = wifi.connectWifi(typeof body.ssid === 'string' ? body.ssid : '',
    typeof body.password === 'string' ? body.password : '');
  res.status(r.ok ? 200 : 400).json(r);
});

app.put('/api/wifi/hotspot', (req, res) => {
  const r = wifi.setHotspot(req.body || {});
  res.status(r.ok ? 200 : 400).json(r);
});

// -------------------------------------------------------------- smb share password
// The Samba share password is whatever the installer set; when it stayed on the
// "ChangeMe" default the installer writes a marker next to server.js. The config
// UI shows a forced-update prompt and this endpoint actually changes it (Linux
// frames only — needs root's smbpasswd).
const SMB_PASSWORD_MARKER = path.join(APP_DIR, '.smb-password-default');

app.get('/api/smb/password-status', (req, res) => {
  res.json({ default: fs.existsSync(SMB_PASSWORD_MARKER), user: os.userInfo().username });
});

app.post('/api/smb/password', (req, res) => {
  const pw = typeof ((req.body || {}).password) === 'string' ? String(req.body.password).trim() : '';
  if (!pw || pw.length < 8 || pw.length > 63) {
    return res.status(400).json({ ok: false, error: 'New password must be 8-63 characters with no spaces.' });
  }
  const user = os.userInfo().username;
  let known = false;
  try {
    known = execFileSync('pdbedit', ['-L'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .some((l) => l && l.split(':')[0] === user);
  } catch (e) { known = false; }
  try {
    execFileSync('sudo', ['-n', '/usr/bin/smbpasswd'].concat(known ? [user] : ['-a', user]), {
      input: pw + '\n' + pw + '\n',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    const msg = String(e.stderr || e.stdout || e.message || '').trim().split(/\r?\n/)[0] || e.message;
    return res.status(known ? 500 : 400).json({
      ok: false,
      error: 'Could not set the Samba password (' + msg + '). Over SSH run: sudo smbpasswd -a ' + user,
    });
  }
  try { fs.rmSync(SMB_PASSWORD_MARKER, { force: true }); } catch (e) {}
  res.json({ ok: true });
});

// -------------------------------------------------------------- account password
// The frame's Linux login starts life on the installer default ("ChangeMe",
// baked into autoinstall user-data); a blocking modal forces a real one.
// Changing it also re-syncs the Samba share password when a share is installed,
// so both secrets stay in lockstep. Needs root's passwd/smbpasswd (Linux frames
// only; elsewhere this endpoint reports what beta would: not changeable here).
const ACCOUNT_MARKER = path.join(APP_DIR, '.account-password-default');

function accountIsDefault() { return fs.existsSync(ACCOUNT_MARKER); }

app.get('/api/account/password-status', (req, res) => {
  res.json({ default: accountIsDefault(), user: os.userInfo().username });
});

app.post('/api/account/password', (req, res) => {
  const pw = typeof ((req.body || {}).password) === 'string' ? String(req.body.password).trim() : '';
  if (!pw || pw.length < 8 || pw.length > 63) {
    return res.status(400).json({ ok: false, error: 'New password must be 8-63 characters with no spaces.' });
  }
  const user = os.userInfo().username;
  try {
    // chpasswd instead of interactive `passwd`: piped `passwd` can die with
    // "Authentication token manipulation error" when pam_pwquality retries and
    // swallows the retyped line. chpasswd takes user:password on stdin with no
    // prompt desync — verified to really change /etc/shadow (hash-checked).
    // Its location varies by distro (/usr/bin vs /usr/sbin) — resolve at runtime.
    // If PAM still refuses, fall back to applying an openssl-generated
    // yescrypt hash with `usermod -p`, which bypasses PAM entirely. The 8-63-char
    // validation above is the only policy gate enforced.
    const firstLine = e => String((e && (e.stderr || e.stdout)) || (e && e.message) || '').trim().split(/\r?\n/)[0] || 'failed';
    let chpasswd = null;
    for (const c of ['/usr/bin/chpasswd', '/usr/sbin/chpasswd']) { if (fs.existsSync(c)) { chpasswd = c; break; } }
    let pamErr = null;
    let useHash = false;
    if (chpasswd) {
      try { execFileSync('sudo', ['-n', chpasswd], { input: user + ':' + pw + '\n', stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e) { pamErr = firstLine(e); }
    } else useHash = true;
    if (useHash || pamErr) {
      try {
        const hash = execFileSync('openssl', ['passwd', '-6', pw]).toString().trim();
        execFileSync('sudo', ['-n', '/usr/sbin/usermod', '-p', hash, user], { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        return res.status(500).json({ ok: false, error: 'Could not set the account password (' + (pamErr || 'no chpasswd binary') + '; direct-hash update also failed: ' + firstLine(e) + '). Over SSH run: sudo passwd ' + user });
      }
    }
  } catch (e) {
    const msg = String(e.stderr || e.stdout || e.message || '').trim().split(/\r?\n/)[0] || e.message;
    return res.status(500).json({ ok: false, error: 'Could not set the account password (' + msg + '). Try a longer/stronger password, or over SSH run: sudo passwd ' + user });
  }
  // Account password landed: drop the default flag so the forced panel closes.
  try { fs.rmSync(ACCOUNT_MARKER, { force: true }); } catch (e) {}
  // If Samba is installed, give the share the same password too ("use the same
  // password"). A failed sync never blocks the account change that already worked.
  let smbSynced = false;
  let smbErr = '';
  if (fs.existsSync('/usr/bin/smbpasswd') && fs.existsSync('/etc/samba/smb.conf')) {
    try {
      execFileSync('sudo', ['-n', '/usr/bin/smbpasswd', '-a', user], { input: pw + '\n' + pw + '\n', stdio: ['pipe', 'pipe', 'pipe'] });
      smbSynced = true;
      // Share is now in sync - drop its marker so its own modal doesn't nag.
      try { fs.rmSync(SMB_PASSWORD_MARKER, { force: true }); } catch (e) {}
    } catch (e) {
      smbErr = String(e.stderr || e.stdout || e.message || '').trim().split(/\r?\n/)[0] || 'smbpasswd failed';
    }
  }
  if (smbErr) return res.json({ ok: true, smbSynced: false, smbError: smbErr });
  res.json({ ok: true, smbSynced });
});

// -------------------------------------------------------------- startup
// Tag-drop linker: hard-links photos from "tagA,tagB" folders into each tag
// folder (see taglinker.js).
new tagLinker.TagLinker(PHOTOS_DIR).start();

// USB auto-import: a removable drive carrying a top-level "pics" folder gets its
// contents copied into the library; completed imports surface in the UI as events.
const usbWatcher = new UsbWatcher(PHOTOS_DIR);
usbWatcher.start();

// WiFi watchdog: only meaningful on Linux frames (NetworkManager/nmcli). When
// this machine has no Wi-Fi connection it starts broadcasting the fallback
// hotspot so the config UI stays reachable; when Wi-Fi comes back, the AP is
// switched off. Gated off elsewhere so a desktop box never spams failed nmcli
// probes every tick.
if (process.platform === 'linux' && !process.env.PHOTOFRAME_DISABLE_WIFI) wifi.startWatchdog();

if (fs.existsSync(path.join(APP_DIR, '.smb-password-default'))) {
  console.warn('WARNING: Samba share password is still the install default ("ChangeMe") — change it in the config UI.');
}

// -------------------------------------------------------------- serve
const httpServer = http.createServer(app);

httpServer.listen(PORT, () => {
  console.log('Photo frame server-only on port ' + PORT + ' — config UI at http://localhost:' + PORT + '/');
});

httpServer.on('error', (err) => {
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    console.error(
      'Cannot bind port ' + PORT + ': not permitted for user ' + process.getuid() + '.\n' +
      'Use a high port instead: PORT=3737 photo-frame   (or 8080, etc.)'
    );
    process.exit(1);
  }
  console.error('Server error:', err);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

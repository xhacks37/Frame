'use strict';
/*
 * Digital Photo Frame — config server + browser display (kiosk)
 *
 * - Serves a config web UI (this file) over HTTPS on port 443 by default
 *   (self-signed cert auto-generated in certs/, see tls.js). A plain-HTTP
 *   compatibility endpoint stays alive on HTTP_PORT (default 3737) so existing
 *   kiosk URLs and bookmarks keep working.
 * - There is no web upload: photos arrive on the machine through the Samba share
 *   that install-photo-frame.sh exposes at photos/ (see README).
 * - Tracks the current photo (current.json)
 * - Tracks playback settings (settings.json: interval + rotation + folder filter)
 *
 * Folder filtering: photos are filtered by their path relative to PHOTOS_DIR.
 * The root folder shows all photos; selecting a subfolder shows only photos
 * inside it and its descendants. With no filter, play every photo.
 *
 *
 * Display model: kiosk browser pages (/display?d=N) drive each screen. The
 * kiosk unit opens /display?d=1 — display 1 is the master display: it cannot
 * be closed (no auto-delete) or deleted, and other displays mirror it.
 * The config UI only writes photos and JSON files.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const os = require('os');
const http = require('http');
// WiFi setup + fallback-hotspot watchdog (NetworkManager/nmcli). See WIFI.md.
const wifi = require('./wifi');
// Tag-drop hard linker: folders named "tagA,tagB" distribute one photo into
// several tag folders without duplicate copies. See taglinker.js + README.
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
const PORT = Number(process.env.PORT || 443); // HTTPS by default; $PORT overrides
const ALLOWED_EXT = tagLinker.ALLOWED_EXTS;   // single source of truth (taglinker.js)
const DEFAULT_SETTINGS = { interval: 10, rotation: 0, folderFilter: '' };
const ALLOWED_ROTATIONS = new Set([0, 90, 180, 270]);

// ---------------------------------------------------------------- setup
if (!fs.existsSync(PHOTOS_DIR)) fs.mkdirSync(PHOTOS_DIR, { recursive: true });

const app = express();
app.use(express.json());
// Settings UI assets (HTML/JS/CSS) must never be cached by the browser:
// stale app.js silently broke the power buttons on a frame. Photos are
// served separately with proper caching further down.
app.use(express.static(path.join(PUBLIC_DIR, 'public'), { maxAge: 0, etag: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-store') }));

// Journal visibility for every mutating API call: logs method + path so stale
// pages, near-miss URLs and drops are all visible after the fact. GET/HEAD are
// skipped (the kiosk polls them constantly).
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    console.log('[api]', req.method, req.originalUrl || req.path);
  }
  next();
});

// Last time a non-loopback client touched the server — fallback signal for AP
// client presence when association tools (iw/neighbour table) cannot see it:
// wrong interface or missing tooling otherwise pins clients to 0 forever and
// the display never swaps off the join QR. The settings UI's 3s refresh keeps
// this fresh while a phone has the panel open; loopback/link-local are ignored
// (the kiosk display polls over 127.0.0.1).
let lastExternalRequest = 0;
// Addresses belonging to this machine: any interface IP plus the AP subnet IP.
// Traffic aimed at those is self-traffic (the kiosk polls display.html over
// its own AP address rather than 127.0.0.1), and must never count as an
// external client — otherwise constant self-hits keep the request-presence
// fallback alive forever and, with a blind L2 detector, pin "joined" permanently.
const SELF_IP_TTL_MS = 5 * 1000; // AP IP can change via setHotspot; refresh often enough
let selfIps = new Set();
let selfIpsAt = -Infinity;
function ownIps() {
  const now = Date.now();
  if (now - selfIpsAt < SELF_IP_TTL_MS) return selfIps;
  const s = new Set();
  try {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) if (!a.internal && a.family === 'IPv4') s.add(a.address);
    }
    const cfg = readWifi();
    if (cfg && typeof cfg.ip === 'string' && cfg.ip.trim()) s.add(cfg.ip.trim());
  } catch (e) { /* best effort */ }
  selfIps = s; selfIpsAt = now;
  return selfIps;
}
app.use((req, res, next) => {
  let ip = req.socket.remoteAddress || '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv4-mapped loopback
  if (ip && !/^(127\.|::1|fe80::)/.test(ip) && !ownIps().has(ip)) lastExternalRequest = Date.now();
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
// Small mtime-cache so the 1 s display tick can call readSettings freely.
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

// -------------------------------------------------------------- displays
// Independent display profiles. Each profile drives a browser window at
// /display?d=<id> with its own photo settings (interval, folder filter) and
// screen rotation. Display 1 is the master: it cannot close or be deleted,
// and other displays can mirror it (same photo, same timing). The config
// server advances each looping display itself; no root process is involved.
const DISPLAYS_FILE = path.join(APP_DIR, 'displays.json');
const MASTER_DISPLAY_ID = 1; // the master display (kiosk URL /display?d=1)
const isLockedMasterDisplay = (d) => d && d.id === MASTER_DISPLAY_ID;
let displays = loadDisplays();
const displayTimers = new Map();   // id -> timestamp of last advance
const displayPresence = new Map();  // id -> number of connected sockets viewing it
const displayDeleteTimers = new Map(); // id -> pending auto-delete timer

function loadDisplays() {
  try {
    const raw = JSON.parse(fs.readFileSync(DISPLAYS_FILE, 'utf8'));
    const list = Array.isArray(raw.displays) ? raw.displays : (Array.isArray(raw) ? raw : []);
    const parsed = list
      .filter((d) => d && Number.isInteger(d.id))
      .map((d) => {
        const folderFilter = Array.isArray(d.folderFilter) ? filterParts(d.folderFilter).join(',') : (typeof d.folderFilter === 'string' ? d.folderFilter.trim() : '');
        // Legacy X-display mirror (group:'main') no longer exists — drop it.
        const group = typeof d.group !== 'string' && Number.isInteger(d.group) ? d.group : null;
        return {
          id: d.id,
          name: typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 40) : 'Display ' + d.id,
          interval: Number.isInteger(d.interval) && d.interval >= 0 && d.interval <= 3600 ? d.interval : DEFAULT_SETTINGS.interval,
          // null = follow the global Playback rotation; an explicit integer is
          // an override. Stored 0 migrates to null (see comment above).
          rotation: (function () {
            const r = Number.isInteger(d.rotation) && ALLOWED_ROTATIONS.has(d.rotation) ? d.rotation : null;
            return r === 0 ? null : r;
          })(),
          folderFilter,
          index: Number.isInteger(d.index) && d.index >= 0 ? d.index : 0,
          currentId: typeof d.currentId === 'string' && d.currentId.length > 0 ? d.currentId : null,
          group,
        };
      });
    const ids = new Set(parsed.map((d) => d.id));
    for (const d of parsed) if (d.group && !ids.has(d.group)) d.group = null; // mirror of a gone display → independent
    return parsed;
  } catch {
    return [];
  }
}

// Ensure the master display always exists (locked, independent).
function ensureMasterDisplay() {
  if (!findDisplay(MASTER_DISPLAY_ID)) {
    displays = [{
      id: MASTER_DISPLAY_ID,
      name: 'Master display',
      interval: DEFAULT_SETTINGS.interval,
      rotation: null, // follows the global Playback rotation until overridden
      folderFilter: '',
      index: 0,
      currentId: null,
      group: null,
    }, ...displays];
    try { saveDisplays(); } catch (e) { console.warn('could not persist master display: ' + e.message); }
  }
}

ensureMasterDisplay(); // self-heal on startup (also called by GET /api/displays)

function saveDisplays() {
  writeJsonTmp(DISPLAYS_FILE, {
    displays: displays.map((d) => ({ id: d.id, name: d.name, interval: d.interval, rotation: d.rotation, folderFilter: d.folderFilter, index: d.index, currentId: d.currentId, group: d.group || null })),
  });
}

function removeDisplayById(id, reason) {
  const d = findDisplay(id);
  if (!d) return;
  displays = displays.filter((x) => x.id !== id);
  saveDisplays();
  displayTimers.delete(id);
  if (displayDeleteTimers.has(id)) {
    clearTimeout(displayDeleteTimers.get(id));
    displayDeleteTimers.delete(id);
  }
  console.log('Display ' + d.id + ' removed' + (reason ? ' — ' + reason : ''));
}

function findDisplay(id) {
  return displays.find((d) => d.id === Number(id)) || null;
}

// Which group a display belongs to. Independent displays are their own group;
// mirrors follow a master display (display 1 or any other display) and show the
// same photo at the same time.
function isMirror(d) {
  return Number.isInteger(d.group) && !!findDisplay(d.group);
}

function masterDisplayName(d) {
  if (!d.group) return null;
  const m = findDisplay(d.group);
  return m ? m.name : '(deleted display)';
}

// The state a display shows right now. Independent displays use their own
// index/currentId; mirrors show the same show the master does.
function displayState(d) {
  if (d.group && findDisplay(d.group)) {
    const st = displayState(findDisplay(d.group));
    return {
      ...st,
      rotation: Number.isInteger(d.rotation) ? d.rotation : readSettings().rotation,
      writtenAt: Date.now(),
    };
  }
  return ownDisplayState(d);
}

function ownDisplayState(d) {
  const photos = displayPhotoList(d);
  if (d.interval > 0 && photos.length) {
    const idx = d.index % photos.length;
    return {
      writtenAt: Date.now(), mode: 'loop', interval: d.interval,
      rotation: Number.isInteger(d.rotation) ? d.rotation : readSettings().rotation,
      count: photos.length, list: photos.map((p) => p.id), index: idx, currentId: photos[idx].id,
    };
  }
  const singleId = d.currentId && fs.existsSync(path.join(PHOTOS_DIR, ...d.currentId.split('/'))) ? d.currentId : null;
  return {
    writtenAt: Date.now(), mode: singleId ? 'single' : 'none', interval: 0, rotation: d.rotation,
    count: singleId ? 1 : 0, list: singleId ? [singleId] : [], index: singleId ? 0 : -1, currentId: singleId,
  };
}

function displayPhotoList(d) {
  return listPhotos(effectiveFolderFilter(d));
}

// Playback baseline: a display with no filter of its own follows the global
// "Folder filter" selection, so ticking folders in settings actually changes
// what plays on screens. A display's own non-empty filter always wins.
function effectiveFolderFilter(d) {
  const own = d && typeof d.folderFilter === 'string' ? d.folderFilter.trim() : '';
  if (own) return own;
  return readSettings().folderFilter || '';
}

// State in the same shape as display-loop.js' browser state file, so
// /display?d=N can render it unchanged.
function advanceDisplay(d) {
  if (isMirror(d)) return; // mirrors are driven by their master / X display, not by this timer
  const photos = displayPhotoList(d);
  if (!photos.length) return;
  d.index = (d.index + 1) % photos.length;
  d.currentId = photos[d.index].id;
}

function broadcastDisplayState(d) {
  if (!io) return;
  io.to('display:' + d.id).emit('dispstate', displayState(d));
}

// Advance every looping (non-mirror) display on a 1s tick.
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const d of displays) {
    if (isMirror(d)) continue; // mirrors follow their master's state
    if (d.interval <= 0 || !displayPhotoList(d).length) continue;
    const last = displayTimers.get(d.id);
    if (last === undefined || now - last >= d.interval * 1000) {
      advanceDisplay(d);
      displayTimers.set(d.id, now);
      changed = true;
    }
  }
  if (changed) {
    saveDisplays();
    displays.forEach(broadcastDisplayState);
    broadcastLibrary();
  }
}, 1000);

function photoNameById(id) {
  if (!id) return null;
  const p = listPhotos([]).find((x) => x.id === id);
  return p ? p.name : id;
}

function normalizeDisplayPatch(body, d) {
  const out = {};
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw new Error('Name must be a non-empty string');
    out.name = body.name.trim().slice(0, 40);
  }
  if (body.interval !== undefined && body.interval !== null) {
    const v = Number(body.interval);
    if (!Number.isInteger(v) || v < 0 || v > 3600) throw new Error('Interval must be an integer between 0 and 3600 seconds');
    out.interval = v;
  }
  if (body.rotation !== undefined) {
    if (body.rotation === null) {
      out.rotation = null; // follow the global Playback rotation
    } else {
      const v = Number(body.rotation);
      if (!Number.isInteger(v) || !ALLOWED_ROTATIONS.has(v)) throw new Error('Rotation must be one of 0, 90, 180 or 270 degrees');
      out.rotation = v;
    }
  }
  if (body.folderFilter !== undefined && body.folderFilter !== null) {
    const v = Array.isArray(body.folderFilter) ? filterParts(body.folderFilter).join(',')
      : (typeof body.folderFilter === 'string' ? body.folderFilter.trim() : '');
    out.folderFilter = v;
  }
  if (body.currentId !== undefined) {
    if (body.currentId === null || body.currentId === '') {
      out.currentId = null;
    } else if (typeof body.currentId === 'string' && fs.existsSync(path.join(PHOTOS_DIR, ...body.currentId.split('/')))) {
      out.currentId = body.currentId;
    } else {
      throw new Error('Unknown photo id');
    }
  }
  return out;
}

function applyDisplayPatch(d, patch) {
  if (isMirror(d) && (patch.interval !== undefined || patch.folderFilter !== undefined || patch.currentId !== undefined)) {
    throw new Error('Photo, folder filter and timing are shared with the ' + masterDisplayName(d) + ' display — edit the master instead');
  }
  Object.assign(d, patch);
  if (patch.folderFilter !== undefined) {
    d.folderFilter = patch.folderFilter;
  }
  // a settings change restarts this display's loop timing
  if (!isMirror(d) && (patch.interval !== undefined || patch.folderFilter !== undefined || patch.currentId !== undefined)) {
    displayTimers.set(d.id, Date.now());
    const photos = displayPhotoList(d);
    if (photos.length) d.index = Math.min(d.index, photos.length - 1) % photos.length;
  }
  saveDisplays();
  broadcastDisplayState(d);
  broadcastLibrary();
}

// Switch a mirror back to an independent display, keeping whatever it was
// mirroring live right now (current photo/timing if any).
function unlinkDisplayMirror(d) {
  const masterId = typeof d.group === 'number' ? d.group : null;
  const st = displayState(d);
  d.group = null;
  if (st.mode === 'loop' || st.mode === 'single' || st.mode === 'none') {
    d.interval = st.interval || 0;
    d.index = st.index >= 0 ? st.index : 0;
    d.currentId = st.currentId || d.currentId;
    const master = masterId ? findDisplay(masterId) : null;
    d.folderFilter = master ? (master.folderFilter || '') : d.folderFilter;
  }
  displayTimers.set(d.id, Date.now());
  d._lastKey = null;
  saveDisplays();
  broadcastDisplayState(d);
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
  // Push the new global settings to every connected screen immediately:
  // library carries it for pages that read lib.settings, and a dispstate
  // rebroadcast covers screens in display mode (they ignore 'state' events).
  displays.forEach((d) => broadcastDisplayState(d));
  broadcastLibrary();
  res.json(readSettings());
});

// Frame power control from the settings page. The service runs as dpf with a
// passwordless-sudo rule installed by the installer, so systemctl can be
// invoked directly. Spawned detached and unref'd: systemd terminates us during
// shutdown, so the response is sent first and nothing waits on the child.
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

// -------------------------------------------------------------- displays API
function displayView(d) {
  const st = displayState(d);
  return {
    ...d,
    state: st,
    currentName: photoNameById(st.currentId),
    isMirror: isMirror(d),
    masterName: masterDisplayName(d),
    isMaster: isLockedMasterDisplay(d),
  };
}

app.get('/api/displays', (req, res) => {
  // Self-heal: if displays.json was reset/corrupted, the master is re-added
  // before we respond, so it always shows up in the Displays area.
  ensureMasterDisplay();
  res.json({ displays: displays.map(displayView) });
});

app.post('/api/displays', (req, res) => {
  const body = req.body || {};
  let id = displays.length ? Math.max(...displays.map((d) => d.id)) + 1 : 1;
  while (findDisplay(id)) id++;
  let base, group;
  if (body.duplicateOf === 'main' || body.duplicateOf === 'x') {
    // Legacy shorthand: mirror of the master display (display 1).
    body.duplicateOf = MASTER_DISPLAY_ID;
  }
  // The panel's "Free display" option posts an empty string; Number("") is 0,
  // which trips the lookup below. Any blank value means "no duplicate source".
  if (typeof body.duplicateOf === 'string' && !body.duplicateOf.trim()) body.duplicateOf = null;
  if (body.duplicateOf !== undefined && body.duplicateOf !== null) {
    const dupId = Number(body.duplicateOf);
    const src = Number.isInteger(dupId) ? findDisplay(dupId) : null;
    if (!src) return res.status(400).json({ error: 'Unknown display to duplicate' });
    if (isMirror(src)) {
      // Duplicate the whole group, not just the mirror. Mirrors the master.
      group = src.group;
      base = { name: 'Display ' + id, interval: src.interval, rotation: src.rotation, folderFilter: src.folderFilter || '', currentId: displayState(src).currentId };
    } else {
      group = src.id;
      base = { name: 'Display ' + id, interval: src.interval, rotation: src.rotation, folderFilter: src.folderFilter || '', currentId: displayState(src).currentId };
    }
  } else {
    base = { name: 'Display ' + id, interval: DEFAULT_SETTINGS.interval, rotation: 0, folderFilter: '', currentId: null };
    group = null;
  }
  let patch;
  try {
    patch = normalizeDisplayPatch({ name: body.name, interval: body.interval, rotation: body.rotation, folderFilter: body.folderFilter }, base);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const d = { ...base, ...patch, id, folderFilter: patch.folderFilter || base.folderFilter || '', index: 0 };
  d.group = group;
  displayTimers.set(d.id, Date.now());
  displays.push(d);
  displayTimers.set(d.id, Date.now());
  saveDisplays();
  broadcastDisplayState(d);
  res.status(201).json({ displays: displays.map(displayView) });
});

app.put('/api/displays/:id', (req, res) => {
  const d = findDisplay(req.params.id);
  if (!d) return res.status(404).json({ error: 'Unknown display' });
  try {
    applyDisplayPatch(d, normalizeDisplayPatch(req.body || {}, d));
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  res.json(displayView(d));
});

// Break a mirror away from its master. The moved display keeps whatever
// photo/timing it was mirroring live — then it is independent again.
app.post('/api/displays/:id/unlink', (req, res) => {
  const d = findDisplay(req.params.id);
  if (!d) return res.status(404).json({ error: 'Unknown display' });
  if (!isMirror(d)) return res.json(displayView(d));
  unlinkDisplayMirror(d);
  res.json(displayView(d));
});

app.delete('/api/displays/:id', (req, res) => {
  const d = findDisplay(req.params.id);
  if (!d) return res.status(404).json({ error: 'Unknown display' });
  if (isLockedMasterDisplay(d)) return res.status(403).json({ error: 'The master display cannot be deleted' });
  const mirrors = displays.filter((x) => x.id !== d.id && x.group === d.id);
  for (const m of mirrors) unlinkDisplayMirror(m); // keepd display whatever it was mirroring
  displays = displays.filter((x) => x.id !== d.id);
  displayTimers.delete(d.id);
  for (const m of mirrors) displayTimers.delete(m.id);
  for (const m of mirrors) displayTimers.set(m.id, Date.now());
  saveDisplays();
  displays.forEach(broadcastDisplayState);
  broadcastLibrary();
  res.json({ ok: true });
});

app.post('/api/displays/:id/current', (req, res) => {
  const d = findDisplay(req.params.id);
  if (!d) return res.status(404).json({ error: 'Unknown display' });
  try {
    applyDisplayPatch(d, normalizeDisplayPatch(req.body || {}, d));
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  res.json(displayView(d));
});

app.delete('/api/photos/:id', (req, res) => {
  const id = req.params.id;
  const file = normalizeId(id);
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Photo not found' });
  fs.unlinkSync(file);
  if (readCurrentId() === id) writeCurrentId(null);
  broadcastLibrary();
  res.json({ deleted: id });
});

// Return folder structure for the UI dropdown
app.get('/api/folders', (req, res) => {
  res.json({ folders: buildFolderTree() });
});

// "Set current" switches single-photo mode (interval = 0). In timed-loop mode
// the current photo is ignored by the frame, but we keep it so it reappears
// in single-photo mode.
app.post('/api/current', (req, res) => {
  const id = req.body && req.body.id;
  if (id === null || id === '') {
    writeCurrentId(null);
    broadcastLibrary();
    return res.json({ id: null });
  }
  if (typeof id !== 'string') return res.status(400).json({ error: 'Invalid id' });
  const file = normalizeId(id);
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Photo not found' });
  writeCurrentId(id);
  broadcastLibrary();
  res.json({ id });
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
// WiFi management + fallback hotspot live in wifi.js. The control panel polls
// /api/wifi/status and can scan, connect to a network, or configure the AP.
app.get('/api/wifi/status', (req, res) => {
  res.json(wifi.status());
});

// -------------------------------------------------------------- hotspot QR codes
// When the frame drops to its fallback hotspot the display page shows join
// instructions with a QR code; once a client is on the AP it swaps to a panel
// URL QR so nobody has to type anything. Images are rendered server-side
// (offline-safe — no CDN) and cached.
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

// Everything the display page needs for its hotspot overlay in one payload.
// AP-client presence with hysteresis. Every raw signal has its own failure mode
// (iw misses on a wrong iface, the neighbour table goes STALE when a phone
// stops sending traffic, request-presence expires while the device is simply
// idle), so combining them per-poll made the display flip back and forth. Now:
//  - join fires IMMEDIATELY on any positive signal (speed matters when someone
//    waits for the swap after connecting);
//  - leave only after signals have been silent for LEAVE_GRACE_MS, which absorbs
//    ARP blips and one-off detection hiccups;
//  - when association detection is blind (raw === -1), request presence covers
//    it: the panel polls every 3s, so an open tab keeps it fresh while a
//    disconnected device ages out after REQ_FRESH_MS.
const PRESENCE = { LEAVE_GRACE_MS: 45 * 1000, REQ_FRESH_MS: 5 * 60 * 1000 };
let hsJoinAt = 0;   // ms timestamp when the joined state began (0 = not joined)
let hsLastSig = 0;  // ms timestamp of the last positive signal

function hotspotPresence(raw) {
  const now = Date.now();
  let sig = false;
  if (raw >= 1) sig = true;                     // L2 sees clients: authoritative
  else if (raw === -1) {                        // detection blind: request fallback
    sig = lastExternalRequest > 0 && now - lastExternalRequest < PRESENCE.REQ_FRESH_MS;
  }
  if (sig) { hsLastSig = now; if (!hsJoinAt) hsJoinAt = now; return true; }
  // Silent: keep the previous state only inside the grace window.
  if (hsJoinAt && now - hsLastSig > PRESENCE.LEAVE_GRACE_MS) hsJoinAt = 0;
  return !!hsJoinAt;
}

function hotspotScreen() {
  const s = wifi.status();
  const active = !!(s.available && s.mode === 'ap' && s.apRunning);
  if (!active) { hsJoinAt = 0; hsLastSig = 0; } // AP down: presence resets
  let raw = active ? wifi.apClientCount() : 0;  // -1 when association detection is blind
  const present = active && hotspotPresence(raw);
  return {
    active,
    ssid: active ? (s.apSsid || '') : '',
    password: active ? (s.apPassword || '') : '',
    url: active ? (s.apUrl || '') : '',
    clients: present ? Math.max(raw >= 0 ? raw : 1, 1) : 0,
    // Self-explanatory diagnostics when the swap misbehaves on a frame:
    // raw === -1 -> iw and neighbour table are both blind (check iface);
    // reqAgeMs large / -1 -> no non-loopback requests recently.
    diag: {
      raw,
      reqAgeMs: lastExternalRequest > 0 ? Date.now() - lastExternalRequest : -1,
      joinAgeMs: hsJoinAt > 0 ? Date.now() - hsJoinAt : -1,
      // Which detector ran and why it failed: iface queried, iw result,
      // neighbour lines seen. Diagnoses "never switches" frames from one curl.
      probe: wifi.apDiag ? wifi.apDiag() : null,
    },
  };
}
app.get('/api/hotspot', (req, res) => {
  res.json(hotspotScreen());
});

// -------------------------------------------------------------- designer marks
// Beta frames (installer --beta -> .beta marker) render colored status marks on
// the settings sections; ?admin=true previews them anywhere. Marks themselves
// persist server-side so any device opening the panel sees the same annotations.
// Beta flag: BETA_MODE=1 in .env is the source of truth (installer --beta writes
// it); the legacy .beta marker file still counts so older installs behave alike.
function envBeta() {
  try {
    const raw = fs.readFileSync(path.join(APP_DIR, '.env'), 'utf8');
    return /(^|\n)\s*BETA_MODE\s*=\s*(1|true|yes)\b/i.test(raw);
  } catch (e) { return false; }
}

app.get('/api/config', (req, res) => {
  let version = 'unknown';
  try { // app version as the settings header subtitle (package.json is the source of truth)
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
    if (pkg && pkg.version) version = pkg.version;
  } catch (e) {}
  res.json({ beta: envBeta() || fs.existsSync(path.join(APP_DIR, '.beta')), hostname: os.hostname(), version });
});

// ---- frame options: beta enrollment + built-in input lock -------------------
// Rhea wants every admin change to land in a clean state: flipping the beta
// flag or the built-in input lock reboots the frame a few seconds after the
// response goes out (so the UI still sees the change, then the frame restarts).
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
    console.log('[frame-options] ' + reason + '; rebooting frame now');
    const r = runAsRoot(['systemctl', 'reboot']);
    if (!r.ok) console.error('[frame-options] reboot failed:', r.message);
  }, 5000).unref();
  return true;
}

// POST /api/config/beta flips this frame's beta flag: BETA_MODE in .env plus
// the legacy .beta marker, kept in sync so both readers (installer semantics +
// envBeta above) always agree. Admin-gated like designer-mark edits.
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

// GET /api/system/inputs — built-in input lock status. Device modes are
// world-readable, so no privilege is needed to read it. Also reports whether
// the installer's boot service + udev rule are in place (reboot-proof).
const INPUT_LOCK_UNIT = '/etc/systemd/system/dpf-input-lock.service';
const INPUT_LOCK_UNIT_NAME = 'dpf-input-lock.service'; // systemctl wants the bare name
// Frames installed with an older installer have dpf-* names; newer ones get
// photo-frame-* names. Check both so boot info is right either way.
const INPUT_LOCK_RULES = [
  '/etc/udev/rules.d/72-dpf-input-lock.rules',
  '/etc/udev/rules.d/72-photo-frame-input-lock.rules',
];

function builtinInputNodes() {
  const nodes = [];
  let devs;
  try { devs = fs.readdirSync('/dev/input'); } catch (e) { return nodes; }
  for (const name of devs) {
    if (!/^event\d+$/.test(name)) continue;
    let syspath = '';
    try { syspath = fs.realpathSync(path.join('/sys/class/input', name, 'device')); } catch (e) { continue; }
    if (/\/(sound|usb)\//.test(syspath)) continue; // audio jacks + external USB keep working
    nodes.push('/dev/input/' + name);
  }
  return nodes;
}

function inputBootInfo() {
  const installed = fs.existsSync(INPUT_LOCK_UNIT);
  let enabled = false;
  if (installed) {
    try {
      const r = spawnSync('systemctl', ['is-enabled', INPUT_LOCK_UNIT_NAME], { stdio: 'pipe' });
      enabled = String(r.stdout || '').trim() === 'enabled';
    } catch (e) { /* not queryable — treat as disabled */ }
  }
  const ruleActive = INPUT_LOCK_RULES.some(p => fs.existsSync(p));
  return { installed, enabled, ruleActive };
}

// Drift guard: while locked, once a minute re-run a root batch that restores
// every built-in node to mode 600 with no named ACL entries. udev can restore
// default group-readable permissions on re-probe, and a leftover named-user
// ACL trumps mode bits even when the mode looks right — either one would let a
// session silently reopen the devices. Cheap (one sudo call per pass) and logs
// only when it actually had to fix something.
const REASSERT_EVERY_MS = 60_000;
function reassertBuiltInLock() {
  const nodes = builtinInputNodes();
  if (!nodes.length) return { ok: false, fixed: false };
  const quoted = nodes.map(n => `'${n}'`).join(' ');
  const script = `for n in ${quoted}; do ` +
    `[ -e "$n" ] || continue; ` +
    `if [ "$(stat -c %a "$n")" != "600" ]; then chmod 600 "$n"; CH=1; fi; ` +
    `if getfacl -p "$n" | grep -qE "^user:[a-z]|^group:[a-z]"; then setfacl -b "$n"; CH=1; fi; ` +
    `done; [ -z "$CH" ] || echo FIXED`;
  const r = runAsRoot(['bash', '-c', script], { capture: true });
  return { ok: r.ok, fixed: /FIXED/.test(r.stdout || '') };
}
function reassertIntervalTick() {
  try { const st = inputLockStatus(); if (!st || !st.locked) return; } catch (e) { return; }
  const r = reassertBuiltInLock();
  if (r.ok && r.fixed) console.warn('[input-lock] built-in node permissions drifted; re-locked');
}
setInterval(reassertIntervalTick, REASSERT_EVERY_MS).unref();

function inputLockStatus() {
  const boot = inputBootInfo();
  const nodes = builtinInputNodes();
  if (!nodes.length) return { locked: false, count: 0, lockedCount: 0, boot };
  let lockedCount = 0;
  for (const n of nodes) {
    try { const st = fs.statSync(n); if ((st.mode & 0o777) === 0o600) lockedCount++; } catch (e) { /* node gone */ }
  }
  return { locked: lockedCount === nodes.length, count: nodes.length, lockedCount, boot };
}

// Run a root command like /api/system does: direct when the service is already
// root, otherwise via passwordless sudo (the installer grants dpf this).
// {capture:true} returns stdout as well (used by the drift guard).
function runAsRoot(argv, opts) {
  const capture = !!(opts && opts.capture);
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (!isRoot) {
    const auth = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    if (auth.error || auth.status !== 0) return { ok: false, message: 'This frame user cannot run sudo without a password.' };
    argv = ['sudo', '-n'].concat(argv);
  }
  try {
    const r = spawnSync(argv[0], argv.slice(1), { stdio: capture ? 'pipe' : 'inherit' });
    return { ok: !r.error && r.status === 0, stdout: capture ? (r.stdout || '').toString() : '' };
  } catch (e) { return { ok: false, message: e.message }; }
}

// Which of the rule filenames actually exists on this frame (older installs
// used dpf-*, newer ones photo-frame-*). Falls back to the first candidate so
// rename attempts behave as harmless no-ops.
function activeInputLockRulePath() {
  for (const p of INPUT_LOCK_RULES) if (fs.existsSync(p)) return p;
  return INPUT_LOCK_RULES[0];
}

// Flip the built-in input lock both ways. ON: chmod 600 now, then enable the
// boot service + udev rule when installed so it survives reboots. OFF: undo
// the persistence first (nothing may re-lock mid-unlock), restore node
// permissions (0620 root:input + ACL for the session user, so touch/keys work
// again immediately and after reboot), then re-trigger udev so libinput/mutter
// pick the devices back up. Externals (/sound/, /usb/) are never touched.
function setInputLock(enabled) {
  const nodes = builtinInputNodes();
  if (!nodes.length) return { ok: true, status: inputLockStatus(), message: 'no built-in input devices found' };
  const msgs = [];
  if (enabled) {
    if (!runAsRoot(['chown', 'root:root'].concat(nodes)).ok || !runAsRoot(['chmod', '600'].concat(nodes)).ok)
      return { ok: false, status: inputLockStatus(), message: 'could not lock the input nodes' };
    // Mode 600 alone is not enough: a named-user ACL (left over from an earlier
    // unlock, or granted by logind at login) trumps the mode bits. Strip every
    // ACL entry so nothing can reopen the devices through it.
    runAsRoot(['setfacl', '-b'].concat(nodes));
    msgs.push('Built-in inputs locked now (mode 0600).');
    if (fs.existsSync(INPUT_LOCK_UNIT)) {
      if (!runAsRoot(['systemctl', 'enable', INPUT_LOCK_UNIT_NAME]).ok) msgs.push('Boot service could not be enabled.');
      else msgs.push('Boot lock enabled — survives reboots.');
      // If we previously disabled the rule, put it back and reload udev.
      const rulePath = activeInputLockRulePath();
      if (fs.existsSync(rulePath + '.disabled')) {
        runAsRoot(['mv', rulePath + '.disabled', rulePath]);
      }
      runAsRoot(['udevadm', 'control', '--reload-rules']);
    } else {
      msgs.push('No boot lock installed — runtime lock only; reinstall with --disable-inputs to make it reboot-proof.');
    }
    // A running session already holds the devices open and chmod cannot revoke
    // an open file descriptor, so end every session on the seat: auto-login puts
    // a fresh graphical session up within seconds, mutter/libinput must re-open
    // the built-ins against mode 600 (and fail), and the photo-frame-kiosk user
    // unit restarts with it. Without auto-login configured we only say "applies
    // at next login" rather than stranding the frame on the greeter.
    if (fs.existsSync('/etc/gdm3/custom.conf') && /AutomaticLoginEnable\s*=\s*True/i.test(fs.readFileSync('/etc/gdm3/custom.conf', 'utf8'))) {
      msgs.push('Ending the graphical session so the lock takes effect now.');
      runAsRoot(['loginctl', 'terminate-seat', 'seat0']);
    } else if (fs.existsSync(INPUT_LOCK_UNIT)) {
      msgs.push('Lock applies at next login; the running session keeps working until then.');
    }
  } else {
    if (fs.existsSync(INPUT_LOCK_UNIT)) runAsRoot(['systemctl', 'disable', '--now', INPUT_LOCK_UNIT_NAME]);
    let ruleBack = false;
    const rulePath = activeInputLockRulePath();
    if (fs.existsSync(rulePath)) {
      ruleBack = runAsRoot(['mv', rulePath, rulePath + '.disabled']).ok;
      runAsRoot(['udevadm', 'control', '--reload-rules']);
    }
    if (!runAsRoot(['chown', 'root:input'].concat(nodes)).ok || !runAsRoot(['chmod', '620'].concat(nodes)).ok)
      return { ok: false, status: inputLockStatus(), message: 'could not restore node permissions' };
    const user = process.env.USER || process.env.LOGNAME || '';
    if (user) {
      // ACL grants the session user access right away; group membership covers
      // future logins/reboots without depending on udev tags.
      runAsRoot(['setfacl', '-m', 'u:' + user + ':rw-'].concat(nodes));
      runAsRoot(['usermod', '-aG', 'input', user]);
    }
    msgs.push('Built-in inputs unlocked (mode 0620, session ACL restored).');
    if (ruleBack) msgs.push('Re-lock rule disabled — stays off until toggled back on.');
    // Let udev re-evaluate input devices so libinput/mutter reopen them.
    runAsRoot(['udevadm', 'trigger', '--action=change', '--subsystem-match=input']);
  }
  console.log('[frame-options] built-in inputs ->', enabled ? 'LOCKED' : 'UNLOCKED');
  return { ok: true, status: inputLockStatus(), message: msgs.join(' ') };
}

// ---------------------------------------------------- graphical session health
// A forced session teardown (the input lock above ends every session on the
// seat) can leave GDM in a state where it silently never retries automatic
// login — empirically, after terminate-seat or stopping user@1000.service,
// subsequent greeters never log dpf back in and the frame would sit locked at
// the greeter. Every 60s we check whether dpf actually has a desktop session;
// if not, while GDM is up showing its greeter, we run the sequence that
// demonstrably un-sticks it: flip AutomaticLoginEnable off/on across two
// restarts. The flips always end at True, so custom.conf keeps its original
// value. Skipped for the first 45s after start so a slow boot is never fought;
// afterwards every 30s. A heal only fires once the no-desktop state has
// persisted for 60s straight — a normal auto-login completes within ~40s, so
// this never cuts one off mid-flight (that restart storm is exactly what lets
// a session open devices during the udev re-probe window it creates). A 90s
// cooldown covers the case where a heal itself needs more time.
const GDM_CONF = '/etc/gdm3/custom.conf';
const graphHealthStartedAt = Date.now();
let lastHealAt = 0;
let stuckSince = 0;

function graphicalSessionState() {
  try {
    const r = spawnSync('bash', ['-c', 'ps -eo user=,args= | grep gnome-shell || true'], { encoding: 'utf8' });
    let greeter = false, desktop = false;
    for (const line of (r.stdout || '').split('\n')) {
      if (!line.trim()) continue;
      const parts = line.trim().split(/\s+/);
      const user = parts[0], cmd = parts.slice(1).join(' ');
      if (/^gdm/.test(user) || /--mode=gdm\b/.test(cmd)) greeter = true;
      if (user === 'dpf' && /--mode=ubuntu\b/.test(cmd)) desktop = true;
    }
    return { greeter, desktop };
  } catch (e) { return { greeter: false, desktop: false }; }
}

setInterval(() => {
  if (!fs.existsSync(GDM_CONF)) return;                    // no GDM here — nothing to heal
  if (Date.now() - graphHealthStartedAt < 45_000) return;  // let a slow boot settle first
  const st = graphicalSessionState();
  if (st.desktop) {                                     // session is up — all good
    stuckSince = 0;
    return;
  }
  let active = false;
  try { active = spawnSync('systemctl', ['is-active', 'gdm3'], { stdio: 'pipe' }).status === 0; } catch (e) {}
  if (!active) {                                            // GDM itself died — restart it
    console.warn('[graphical-health] gdm3 not running; restarting');
    runAsRoot(['systemctl', 'restart', 'gdm3']);
    return;
  }
  if (!st.greeter) return;                                  // mid-transition — next tick will judge

  // Stuck grace: only heal a state that has persisted for 60s straight. A
  // normal auto-login completes within ~40s, so this never cuts one off
  // mid-flight — and never restarts GDM into the udev re-probe storm that
  // lets a new session open devices during a permissions window.
  const now = Date.now();
  if (stuckSince === 0) { stuckSince = now; return; }
  if (now - stuckSince < 60_000) return;                     // login may still be in progress
  stuckSince = 0;
  lastHealAt = now;                                          // cooldown covers the next ticks

  const conf = fs.readFileSync(GDM_CONF, 'utf8');
  if (!/AutomaticLoginEnable\s*=/.test(conf)) {             // no drop-in knob — just restart GDM
    runAsRoot(['systemctl', 'restart', 'gdm3']);
    return;
  }

  console.warn('[graphical-health] greeter up but no dpf desktop session; recovering automatic login');
  const sleep = () => spawnSync('sleep', ['2'], { stdio: 'ignore' });
  runAsRoot(['sed', '-i', 's/AutomaticLoginEnable=.*/AutomaticLoginEnable=False/', GDM_CONF]);
  runAsRoot(['systemctl', 'restart', 'gdm3']);
  sleep();
  runAsRoot(['sed', '-i', 's/AutomaticLoginEnable=.*/AutomaticLoginEnable=True/', GDM_CONF]);
  runAsRoot(['systemctl', 'restart', 'gdm3']);
}, 30_000).unref();

app.get('/api/system/inputs', (req, res) => {
  try { res.json(inputLockStatus()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/system/inputs/toggle?admin=true — flip the lock both ways.
app.post('/api/system/inputs/toggle', (req, res) => {
  if (String(req.query.admin || '').toLowerCase() !== 'true')
    return res.status(403).json({ error: 'admin=true required' });
  const enabled = !!((req.body || {}).enabled);
  try {
    const r = setInputLock(enabled);
    if (!r.ok && r.message === 'This frame user cannot run sudo without a password.')
      return res.status(503).json({ error: r.message });
    if (r.ok) r.rebootScheduled = scheduleReboot('built-in input lock changed to ' + (enabled ? 'ON' : 'OFF'));
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Legacy alias: POST /api/system/inputs/lock = toggle on.
app.post('/api/system/inputs/lock', (req, res) => {
  if (String(req.query.admin || '').toLowerCase() !== 'true')
    return res.status(403).json({ error: 'admin=true required' });
  try {
    const r = setInputLock(true);
    if (!r.ok && r.message === 'This frame user cannot run sudo without a password.')
      return res.status(503).json({ error: r.message });
    if (r.ok) r.rebootScheduled = scheduleReboot('built-in input lock changed to ON');
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Marks live in a versioned, repo-tracked design-notes.json at the app root so
// the whole team shares one source of truth; the master frame's 5-minute sync
// cron (tools/design-sync.sh) pushes panel edits back to GitHub. Frames with no
// local copy read the canonical GitHub version straight from raw.githubusercontent
// (read-only, cached in memory — nothing is ever written to disk for them); a
// local copy is created only when this frame makes a manual (admin) change.
const DESIGN_NOTES = path.join(APP_DIR, 'design-notes.json');
const GH_DESIGN_NOTES_URL = 'https://raw.githubusercontent.com/xhacks37/Frame/beta/design-notes.json';
const GH_CACHE_MS = 60_000;
let ghCache = { at: 0, data: null };

// Canonical marks from GitHub for frames without a local copy. Cached (including
// failures) so an offline frame doesn't hammer raw.githubusercontent per request.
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
  catch (e) { // no local copy on this frame -> read-only GitHub version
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
  // edit starts from GitHub's version; writing it creates this frame's local copy.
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
// The settings UI shows a scannable QR of the Tailscale login link so a frame can
// be signed into the tailnet from a phone — no auth key, no typing. `tailscale up`
// without a key prints "visit https://login.tailscale.com/a/…" and then waits; we
// run it in the background, capture that URL, and drop it once BackendState is
// Running (signed in). A stale link dies on logout or key expiry.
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
    // once this frame is signed in (or when `tailscale up` finds nothing to say)
    auth_url: (s && s.logged_in) ? '' : tsAuthUrl,
  });
});

app.post('/api/tailscale/login', (req, res) => {
  let s = tailscaleState();
  if (!s.available) {
    // The UI asked and the binary is missing (installer --tailscale was skipped):
    // install it now instead of sending Rhea back to a terminal. Bounded so a dead
    // network fails fast rather than hanging the request.
    try {
      execFileSync('sudo', ['-n', 'bash', '-c',
        "timeout 90s bash -c 'curl -fsSL https://tailscale.com/install.sh | sh || apt-get install -y tailscale'"],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    } catch (e) {
      return res.status(503).json({ error: 'could not install Tailscale on this frame: ' + String(e.message || e).slice(0, 160) });
    }
    // Daemon ready at boot and running now, so `tailscale up` can reach it.
    try { execFileSync('sudo', ['-n', 'systemctl', 'enable', '--now', 'tailscaled'], { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {}
    s = tailscaleState();
    if (!s.available) return res.status(503).json({ error: 'tailscale is still not available on this frame after install' });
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
// UI shows a forced-update prompt and this endpoint actually changes it.
// Changing needs root's smbpasswd — the installer granted that command
// passwordless via /etc/sudoers.d/50-photo-frame-wifi (see install script).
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

// -------------------------------------------------------------- account password (dpf)
// The frame's Linux login starts life on the installer default ("ChangeMe", baked
// into autoinstall user-data); a blocking modal forces a real one. Changing it
// also re-syncs the Samba share password when a share is installed, so both
// secrets stay in lockstep. Needs root's passwd/smbpasswd - the installer granted
// passwordless sudo via /etc/sudoers.d/50-photo-frame-wifi (see install script).
// Account default flag: marker file, same pattern as the Samba one. The installer
// creates .account-password-default only when $SERVER_USER's shadow password is
// unset/locked; a successful POST /api/account/password removes it (below).
// (The old check hashed "ChangeMe" via `openssl -6` — missing the `passwd`
// subcommand, so it always threw to a null hash and failed closed to
// "default: true" forever; that is why this modal could never close.)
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
    // If PAM still refuses (e.g. the empty "pam_chauthtok() failed" chpasswd gives
    // when a pwquality retry or the SSSD stack line hiccups on a piped change),
    // fall back to applying an openssl-generated yescrypt hash with `usermod -p`,
    // which bypasses PAM entirely. The 8-63-char validation above is the only
    // policy gate enforced (dpf has NOPASSWD sudo — verified on frame).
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

// Simple one-shot current-photo endpoint used by framebuffer loops.
// Root CA certificate — lets a phone/laptop download it and install it as a
// trusted root. The installer also adds it to the system CA store; the kiosk's
// Firefox profile gets it automatically via ensure-firefox-trust.sh (see tls.js).
app.get('/cert.pem', (req, res) => {
  const ca = path.join(APP_DIR, 'certs', 'ca.crt');
  const crt = fs.existsSync(ca) ? ca : path.join(APP_DIR, 'certs', 'server.crt'); // legacy fallback
  if (!fs.existsSync(crt)) return res.status(404).type('text/plain').send('TLS not configured — run the server once or use the installer first');
  res.type('application/x-pem-file').sendFile(crt);
});

app.get('/current.jpg', (req, res) => {
  const id = readCurrentId();
  if (!id) return res.status(404).type('text/plain').send('no photo set');
  const file = normalizeId(id);
  if (!file || !fs.existsSync(file)) return res.status(404).type('text/plain').send('current photo missing');
  res.set('Cache-Control', 'no-cache').sendFile(file);
});

// Browser-based frame display: point any screen at /display?d=<id>.
// Displays are browser-driven via Socket.IO; /display defaults to the master.
app.get('/display', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(APP_DIR, 'public', 'display.html'));
});

// thumbnail endpoint for the web UI (absolute path under photos/)
app.use('/photos', express.static(PHOTOS_DIR, { index: false, maxAge: '5m', dotfiles: 'deny' }));

// -------------------------------------------------------- folder scanner
// Tag-drop linker: hard-links photos from "tagA,tagB" folders into each tag
// folder (see taglinker.js). onActed pushes a library update so kiosk displays
// pick up freshly linked photos without waiting for the next unrelated event.
new tagLinker.TagLinker(PHOTOS_DIR, { onActed: () => broadcastLibrary() }).start();

// USB auto-import: a removable drive carrying a top-level "pics" folder gets its
// contents copied into the library; completed imports surface in the UI as events.
const usbWatcher = new UsbWatcher(PHOTOS_DIR, { onEvent: () => broadcastLibrary() });
usbWatcher.start();

// WiFi watchdog: when this machine has no Wi-Fi connection it starts
// broadcasting the fallback hotspot (see WIFI.md) so the config UI stays
// reachable; when Wi-Fi comes back, the AP is switched off.
if (!process.env.PHOTOFRAME_DISABLE_WIFI) wifi.startWatchdog();

// Push hotspot QR state to connected displays whenever it changes (the AP
// watchdog itself runs in wifi.js; this only mirrors its outcome over Socket.IO).
let lastHotspotSig = '';
setInterval(() => {
  if (!io) return;
  const h = hotspotScreen();
  const stage = h.active && h.clients >= 1 ? 'joined' : 'join';
  const sig = [h.active, h.ssid, h.password ? 'p' : '', h.url, stage].join('|');
  if (sig !== lastHotspotSig) {
    lastHotspotSig = sig;
    io.emit('hotspot', h);
  }
}, 2000).unref();

// -------------------------------------------------------------- realtime sync
// The browser display (/display) is kept in step with the config server by
// pushing updates over Socket.IO instead of polling. The config server advances
// each looping (non-mirror) display once a second and broadcasts the full display
// state; mirror displays render the same state their master produces.
const { Server: SocketIOServer } = require('socket.io');

let io = null;

function currentLibrary() {
  const settings = readSettings();
  return { photos: listPhotos(settings.folderFilter), currentId: readCurrentId(), settings: settings };
}

function broadcastLibrary() {
  if (!io) return;
  io.emit('library', currentLibrary());
}

// Keep connected displays honest about plain filesystem changes: USB import,
// tag-drop moves and API calls all broadcast explicitly, but a file dropped
// straight into the share root — or one deleted there — fires nothing. Compare
// the library signature every 5s (one readdir+stat pass, already done by every
// /api/photos call) and emit only when something actually changed.
let lastLibrarySig = '';
setInterval(() => {
  if (!io) return;
  const lib = currentLibrary();
  const sig = lib.photos.map((p) => p.id + ':' + p.createdAt).join('|');
  if (sig !== lastLibrarySig) {
    lastLibrarySig = sig;
    io.emit('library', lib);
  }
}, 5000).unref();

// -------------------------------------------------------------- serve
// HTTPS with the self-signed cert when available; plain HTTP otherwise.
// See tls.js for certificate generation and WIFI.md/README for trust notes.
const tls = require('./tls');
const tlsCreds = tls.ensureCert();
let httpServer;
if (tlsCreds) {
  // Send the full chain (leaf + root CA): browsers only trust chains that end
  // at a trusted CA, not at a bare self-signed leaf. See ensure-firefox-trust.sh.
  const certPem = tls.chainPem() || fs.readFileSync(tlsCreds.crt);
  httpServer = require('https').createServer({ key: fs.readFileSync(tlsCreds.key), cert: certPem }, app);
} else {
  httpServer = http.createServer(app);
}
io = new SocketIOServer(httpServer, { cors: { origin: '*' } });

io.on('connection', (socket) => {
  const dParam = socket.handshake.query.d;
  const dId = Number(dParam);
  const disp = Number.isInteger(dId) && dId > 0 ? findDisplay(dId) : findDisplay(MASTER_DISPLAY_ID);
  if (disp) {
    // A window viewing one of the independent displays: follow that display only.
    socket.join('display:' + disp.id);
    socket.emit('init', { state: displayState(disp), library: currentLibrary(), display: { id: disp.id, name: disp.name, master: disp.id === MASTER_DISPLAY_ID }, hotspot: hotspotScreen() });
    const n = (displayPresence.get(disp.id) || 0) + 1;
    displayPresence.set(disp.id, n);
    if (n === 1 && displayDeleteTimers.has(disp.id)) {
      clearTimeout(displayDeleteTimers.get(disp.id));
      displayDeleteTimers.delete(disp.id);
    }
    socket.on('disconnect', () => {
      const left = (displayPresence.get(disp.id) || 0) - 1;
      if (left > 0) {
        displayPresence.set(disp.id, left);
        return;
      }
      displayPresence.delete(disp.id);
      // The master display never auto-closes: it can't be deleted.
      if (isLockedMasterDisplay(disp)) return;
      if (!displayDeleteTimers.has(disp.id)) {
        // Last window for this display is gone: delete it after 30s unless one reconnects.
        displayDeleteTimers.set(disp.id, setTimeout(() => {
          displayDeleteTimers.delete(disp.id);
          removeDisplayById(disp.id, 'no connected window for 30s');
        }, 30000));
      }
    });
    return;
  }
  socket.emit('init', { state: displayState(findDisplay(MASTER_DISPLAY_ID)), library: currentLibrary(), displayError: 'Display not found', hotspot: hotspotScreen() });
});

const scheme = tlsCreds ? 'https' : 'http';
if (fs.existsSync(path.join(APP_DIR, '.smb-password-default'))) {
  console.warn('WARNING: Samba share password is still the install default ("ChangeMe") — change it in the config UI.');
}

httpServer.listen(PORT, () => {
  console.log('Photo frame ' + PORT + ' — config UI at ' + scheme + '://localhost:' + PORT + '/');
});

httpServer.on('error', (err) => {
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    console.error(
      'Cannot bind port ' + PORT + ': not permitted for user ' + process.getuid() + '.\n' +
      'For a privileged port run the installer (its photo-frame.service grants CAP_NET_BIND_SERVICE),\n' +
      'or: sudo setcap cap_net_bind_service=+ep "$(readlink -f "$(command -v node)")"\n' +
      'Or override with PORT=<high-port>.'
    );
    process.exit(1);
  }
  console.error('Server error:', err);
});

// Compatibility: the old plain-HTTP endpoint stays alive on HTTP_PORT (default
// 3737) so existing kiosk URLs and bookmarks keep working.
const legacyPort = Number(process.env.HTTP_PORT || 3737);
if (legacyPort !== PORT && process.env.PHOTOFRAME_HTTP_ONLY !== '1') {
  const legacyServer = http.createServer(app);
  io.attach(legacyServer);   // Socket.IO on the legacy HTTP port too (kiosk serves from here)
  legacyServer.listen(legacyPort, () => {
    console.log('Legacy HTTP compatibility: http://localhost:' + legacyPort + '/');
  });
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

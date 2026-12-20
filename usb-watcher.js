'use strict';
/*
 * USB watcher — automatic photo import from removable drives.
 *
 * Every poll scans the mount points under /media and /run/media/<user> for
 * REMOVABLE block devices (findmnt confirms each is a real mount; /sys says
 * which are removable). Recent Ubuntu versions mount USB sticks at
 * /run/media/<user>/ instead of /media/, so both roots are watched.
 * When a drive carries a top-level "pics" folder, everything inside it is
 * copied recursively into PHOTOS_DIR:
 *
 *  - symlinks are skipped;
 *  - files whose names contain control characters or Windows/SMB-illegal
 *    characters (<>:"|?*,\x7f) are skipped and reported (they could not be
 *    shared back over SMB anyway);
 *  - name collisions never overwrite a library photo: the incoming file gets
 *    a "_1", "_2", ... suffix instead;
 *  - before copying, an import is refused if free disk space on the library
 *    would fall below MIN_FREE_BYTES (reported as a warning event).
 *
 * Each completed import becomes an event (drive label, pics path, counts,
 * renames, skips, warnings, timestamp) kept server-side until the web UI acks
 * it; see /api/usb/events in server.js. The config panel polls and shows each
 * new event as a modal with an OK button.
 *
 * Sub-folders with comma names inside pics are picked up seconds later by the
 * tag linker, so tag-drop conventions work on USB photos too.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const POLL_MS = 5000;                   // scan cadence
const MIN_FREE_BYTES = 500 * 1024 ** 2; // refuse if the library disk would end up with less than this free
const REMOUNT_GUARD_MS = 10_000;       // ignore a re-mount of the same device within this window (USB bounce)
const MAX_COPY_DEPTH = 64;              // runaway-recursion cap
const MAX_EVENTS = 50;                  // event log cap

// Characters Windows/SMB reject in names; files containing them are skipped.
const ILLEGAL_NAME_RE = new RegExp('[\\x00-\\x1f<>:"|?*' + String.fromCharCode(127) + ']');

function fmtBytes(n) {
  n = Number(n) || 0;
  const gb = 1024 ** 3, mb = 1024 ** 2;
  if (n >= gb) return (n / gb).toFixed(1) + ' GB';
  if (n >= mb) return (n / mb).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

// True only when sysfs says the device is removable (USB sticks/card readers).
// Extracts the DISK name from a partition path: /dev/sda1 -> "sda", /dev/mmcblk0p1 -> "mmcblk0",
// /dev/nvme0n1p2 -> "nvme0n1". (G1 wraps "/dev/<disk>(<part>)?" for the whole path; m[2] is the disk.)
function isRemovableBlock(devPath) {
  const m = String(devPath).match(/^(\/dev\/((?:sd[a-z]|mmcblk\d|nvme\d+n\d))(?:p?\d+)?)$/);
  const base = m ? m[2] : String(devPath).split('/').pop().replace(/\d+$/, '');   // fallback: strip trailing digits from the device name only
  let rm;
  try { rm = fs.readFileSync('/sys/block/' + path.basename(base) + '/removable', 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[usb-watcher] could not read removability of /sys/block/' + path.basename(base) + ': ' + e.message);
    return false;
  }
  return rm.trim() === '1';
}

// Removable mount points under one or more roots as [{devicePath, mountPoint, label}].
function defaultListRemovableMounts(mediaRoots) {
  const out = [];
  const seen = new Set();
  for (const mediaRoot of mediaRoots) {
  let entries;
  try { entries = fs.readdirSync(mediaRoot); } catch (e) { continue; }
  for (const name of entries) {
    const mp = path.join(mediaRoot, name);
    let st;
    try { st = fs.statSync(mp); } catch (e) { continue; }
    if (!st.isDirectory()) continue;
    // Confirm it is a real mount point and get its block device.
    let srcLine;
    try {
      srcLine = execFileSync('findmnt', ['-n', '-o', 'SOURCE,TARGET', '--target', mp], { encoding: 'utf8' }).trim().split('\n').pop();
    } catch (e) { continue; }
    const parts = srcLine.split(/\s+/);
    const dev = parts[0];
    if (!dev || !/^\/dev\/\S+$/.test(dev)) continue;
    const target = parts.length >= 2 ? parts[parts.length - 1] : '';
    if (target !== mp) continue;                   // not mounted at this exact path
    if (!isRemovableBlock(dev)) continue;         // internal / non-removable disk
    const key = dev + '|' + mp;
    if (seen.has(key)) continue;                  // already found via another root
    seen.add(key);
    out.push({ devicePath: dev, mountPoint: mp, label: name });
  }
  }
  return out;
}

class UsbWatcher {
  constructor(photosDir, opts = {}) {
    this.photosDir = path.resolve(photosDir);
    this.pollMs = Number(opts.pollMs) > 0 ? Number(opts.pollMs) : POLL_MS;
    this.minFreeBytes = Number.isFinite(Number(opts.minFreeBytes)) && opts.minFreeBytes !== undefined
      ? Number(opts.minFreeBytes) : MIN_FREE_BYTES;
    // Mount roots to watch: /media (classic) plus /run/media/<user> (recent
    // Ubuntu). An explicit string or array in opts overrides both.
    this.mediaRoots = Array.isArray(opts.mediaRoot)
      ? opts.mediaRoot.slice()
      : [path.join(String(opts.mediaRoot || '/media')), path.join('/run/media', os.userInfo().username)];
    // Overridable seams (tests): mount enumeration + free-space probe.
    this.listRemovableMounts = typeof opts.listRemovableMounts === 'function'
      ? () => opts.listRemovableMounts.call(this) : () => defaultListRemovableMounts(this.mediaRoots);
    this.freeBytesFn = typeof opts.freeBytes === 'function' ? opts.freeBytes : () => {
      const st = fs.statfsSync(this.photosDir);
      return Math.round(Number(st.bavail) * (Number(st.bsize) || 4096));
    };

    this.events = [];        // newest first; each {id, acked} managed below
    this.acked = new Set();
    this.seq = 0;
    this.timer = null;
    this.busy = false;       // one import at a time
    this.onLog = typeof opts.onLog === 'function' ? opts.onLog : (m) => console.log('[usb-watcher] ' + m);
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    this.importedAt = new Map();   // devicePath -> ms first seen
    this.unmountedAt = new Map();  // devicePath -> ms last unmount (bounce dedupe)
  }

  start() {
    if (this.timer) return;
    setImmediate(() => this.scanOnce());
    this.timer = setInterval(() => this.scanOnce(), this.pollMs);
    this.onLog('watching ' + this.mediaRoots.join(', ') + ' for removable drives with a "pics" folder (every ' + this.pollMs + ' ms)');
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  scanOnce() {
    const now = Date.now();
    let mounts;
    try { mounts = this.listRemovableMounts(); } catch (e) { return 0; }
    // Devices that vanished since last scan: forget import state, note the unmount time.
    for (const dev of [...this.importedAt.keys()]) {
      if (!mounts.some((m) => m.devicePath === dev)) {
        this.importedAt.delete(dev);
        this.unmountedAt.set(dev, now);
      }
    }
    let triggered = 0;
    if (this.busy) return 0;            // still importing; retry next tick
    for (const m of mounts) {
      if (this.importedAt.has(m.devicePath)) continue;
      const unmountedAt = this.unmountedAt.get(m.devicePath);
      if (unmountedAt && now - unmountedAt < REMOUNT_GUARD_MS) continue;   // just bounced out and back
      const picsPath = path.join(m.mountPoint, 'pics');
      let ok;
      try { ok = fs.statSync(picsPath).isDirectory(); } catch (e) { ok = false; }
      if (!ok) continue;                // no top-level pics folder: ignore silently
      this.importedAt.set(m.devicePath, now);
      this.busy = true;
      triggered++;
      this.onLog('importing "pics" from removable drive ' + (m.label || m.devicePath));
      Promise.resolve(this.importDrive(m))
        .then((ev) => {
          if (ev) { ev.warnings = [...(ev.warnings || [])]; this.events.unshift(ev); while (this.events.length > MAX_EVENTS) this.events.pop(); }
          const w = ev && ev.warnings ? ev.warnings.join('; ') : '';
          this.onLog((w ? 'warn: ' + w + '; ' : '') + 'done importing "pics" from ' + (m.label || m.devicePath) + ': ' + (ev ? ev.filesCopied : 0) + ' file(s), ' + fmtBytes(ev && ev.bytesCopied) );
          if (this.onEvent) this.onEvent();
        })
        .catch((err) => { this.events.unshift(this.makeEvent(m, { status: 'failed', filesCopied: 0, bytesCopied: 0, renamed: 0, symlinksSkipped: 0, illegalSkipped: 0, warnings: ['Import failed: ' + (err && err.message) || err] })); while (this.events.length > MAX_EVENTS) this.events.pop(); if (this.onEvent) this.onEvent(); })
        .finally(() => { this.busy = false; });
    }
    return triggered;
  }

  makeEvent(m, body) {
    const picsPath = path.join(m.mountPoint, 'pics');
    return Object.assign({
      id: 'usb-' + (++this.seq) + '-' + Date.now(),
      timestamp: new Date().toISOString(),
      driveLabel: m.label || '',
      devicePath: m.devicePath || '',
      picsPath,
    }, body);
  }

  // Walk pics recursively, collecting regular files (symlinks and illegal names skipped).
  async collectFolder(dirAbs, relPrefix, depth) {
    const res = { files: [], symlinksSkipped: 0, illegalSkipped: 0, truncated: false };
    let entries;
    try { entries = fs.readdirSync(dirAbs); } catch (e) { return res; }
    if (depth > MAX_COPY_DEPTH) { res.truncated = true; return res; }
    for (const name of entries) {
      const abs = path.join(dirAbs, name);
      const rel = relPrefix ? relPrefix + '/' + name : name;
      let st;
      try { st = fs.lstatSync(abs); } catch (e) { continue; }
      if (st.isSymbolicLink()) { res.symlinksSkipped++; continue; }
      if (st.isDirectory()) {
        const sub = await this.collectFolder(abs, rel, depth + 1);
        res.files.push(...sub.files); res.symlinksSkipped += sub.symlinksSkipped;
        res.illegalSkipped += sub.illegalSkipped; res.truncated = res.truncated || sub.truncated;
        continue;
      }
      if (!st.isFile()) continue;
      const base = path.basename(rel);
      if (ILLEGAL_NAME_RE.test(base)) { res.illegalSkipped++; continue; }
      res.files.push({ abs, rel, size: st.size });
    }
    return res;
  }

  // Copy every collected file into the library with collision-safe naming.
  async copyFiles(files) {
    let bytesCopied = 0, renamed = 0, filesCopied = 0;
    const warnings = [];
    for (const f of files) {
      let target = path.join(this.photosDir, f.rel);
      try { fs.mkdirSync(path.dirname(target), { recursive: true }); } catch (e) { warnings.push('could not create folder for ' + f.rel + ': ' + e.message); continue; }
      if (fs.existsSync(target)) {
        const dot = f.rel.lastIndexOf('.');
        const stem = dot >= 0 ? f.rel.slice(0, dot) : f.rel;
        const ext = dot >= 0 ? f.rel.slice(dot) : '';
        const dir = path.dirname(target);
        let n = 1;
        while (fs.existsSync(path.join(dir, stem + '_' + n + ext))) {
          if (++n > 999) { warnings.push('too many collisions for ' + f.rel); break; }
        }
        target = path.join(dir, stem + '_' + n + ext);
        renamed++;
      }
      try {
        await fs.promises.copyFile(f.abs, target);
        bytesCopied += f.size;
        filesCopied++;
      } catch (e) { warnings.push('could not copy ' + f.rel + ': ' + e.message); }
    }
    return { filesCopied, bytesCopied, renamed, warnings };
  }

  // One full import of a drive's pics folder. Returns the event object.
  async importDrive(m) {
    const picsPath = path.join(m.mountPoint, 'pics');
    const collected = await this.collectFolder(picsPath, '', 0);
    const totalBytes = collected.files.reduce((s, f) => s + f.size, 0);

    let free;
    try { free = this.freeBytesFn(); } catch (e) { free = null; }
    if (free !== null && free - totalBytes < this.minFreeBytes) {
      return this.makeEvent(m, {
        status: 'nospace', filesCopied: 0, bytesCopied: 0, renamed: 0,
        symlinksSkipped: collected.symlinksSkipped, illegalSkipped: collected.illegalSkipped,
        warnings: ['Not enough disk space: needed about ' + fmtBytes(totalBytes) + ', but only ' + fmtBytes(free) + ' is free on the library disk — nothing was copied.'],
      });
    }

    const copied = await this.copyFiles(collected.files);
    const skipped = [];
    if (collected.symlinksSkipped) skipped.push(collected.symlinksSkipped + ' symlink(s)');
    if (collected.illegalSkipped) skipped.push(collected.illegalSkipped + ' file(s) with illegal characters in their names');
    const warnings = [...copied.warnings];
    if (skipped.length) warnings.push('Skipped ' + skipped.join(', ') + '.');
    if (collected.truncated) warnings.push('Folders deeper than ' + MAX_COPY_DEPTH + ' levels were not copied.');

    const status = collected.files.length === 0
      ? 'empty'
      : copied.filesCopied === collected.files.length ? 'ok'
      : copied.filesCopied > 0 ? 'partial' : 'failed';

    return this.makeEvent(m, {
      status,
      filesCopied: copied.filesCopied,
      bytesCopied: copied.bytesCopied,
      renamed: copied.renamed,
      symlinksSkipped: collected.symlinksSkipped,
      illegalSkipped: collected.illegalSkipped,
      warnings,
    });
  }

  // UI API helpers (server.js wires these to /api/usb/events).
  listEvents() {
    return this.events.map((e) => Object.assign({}, e, { acked: this.acked.has(e.id) }));
  }

  ack(id) {
    if (!this.events.some((e) => e.id === id)) return false;
    this.acked.add(id);
    return true;
  }
}

module.exports = { UsbWatcher, fmtBytes, isRemovableBlock, ILLEGAL_NAME_RE };

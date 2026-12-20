'use strict';
/*
 * wifi.js — WiFi setup + self-healing fallback hotspot (NetworkManager/nmcli)
 *
 * The config server is a normal user service, but changing the machine's Wi-Fi
 * needs NetworkManager access. Two things make that work:
 *
 * 1. Privilege: install-photo-frame.sh installs /etc/sudoers.d/50-photo-frame-wifi,
 *    giving the server user passwordless `sudo nmcli ...`. We probe at startup and
 *    re-probe every 30s until it succeeds (NetworkManager may not be ready yet).
 *    and degrade with a clear error if the rule is missing (see WIFI.md for the
 *    manual setup).
 *
 * 2. Fallback hotspot: a watchdog polls NetworkManager; whenever this machine has
 *    no infrastructure Wi-Fi connection it starts a persistent AP connection
 *    ("PhotoFrame-AP", default SSID PhotoFrame-Setup, open by design - no
 *    password, no security properties at all), for phones
 *    that repeatedly fail WPA2 joins); IPv4 192.168.42.1/24) so you can reach https://<ap-ip>/ (port 443 by default;
 *    plain http on :3737 stays available for compatibility) and fix the
 *    network settings from the web UI. When the machine is back on a real network,
 *    the AP is switched off.
 *
 * Config file (wifi.json, next to server.js): { enabled, ssid, password, ip }.
 *
 * Test overrides (used by the mock in unsloth-tmp/):
 *   PHOTOFRAME_NMCLI=/path/to/mock   alternative nmcli command
 *   PHOTOFRAME_NO_SUDO=1             never prefix sudo
 *   PHOTOFRAME_IFACE=wlan0           force a Wi-Fi interface
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
// Server-only build ships without TLS (no tls.js / certs — stock Win/macOS have
// no OpenSSL). With no cert the rescue-hotspot panel URL is always plain HTTP;
// keep the rest of wifi.js untouched.
const certAvailable = () => false;

// Panel URL as shown in the UI/API: HTTPS on port 443 by default (self-signed
// cert, auto-generated — see tls.js); plain HTTP otherwise.
// Best-effort live IPv4 of the interface (read-only; no root needed). NM's
// "shared" hotspot picks 10.42.x on its own, which can differ from cfg.ip.
function liveIp(iface) {
  const res = spawnSync('ip', ['-4', '-o', 'addr', 'show', iface], { encoding: 'utf8' });
  if (!res.error && res.status === 0) {
    const m = res.stdout.match(/(\d{1,3}\.){3}\d{1,3}\/\d+/);
    return m ? m[0].split('/')[0] : null;
  }
  return null;
}

function panelUrl(ip) {
  const port = Number(process.env.PORT || 443);
  if (!certAvailable()) return `http://${ip}:${port}/`;
  return port === 443 ? `https://${ip}/` : `https://${ip}:${port}/`;
}

const APP_DIR = require('./paths').DATA_DIR; // packaged binary: data next to the executable
const WIFI_FILE = path.join(APP_DIR, 'wifi.json');
const HOTSPOT_CON_NAME = 'PhotoFrame-AP'; // stable NetworkManager connection name for the AP
const DEFAULT_WIFI = {
  enabled: true,
  ssid: 'PhotoFrame-Setup',
  password: '', // OPEN network by design; blank password = no security
  ip: '192.168.42.1',
};

// ------------------------------------------------------------------ helpers

const NMCLI_BIN = process.env.PHOTOFRAME_NMCLI || 'nmcli';
const NO_SUDO = process.env.PHOTOFRAME_NO_SUDO === '1';
const FORCE_IFACE = process.env.PHOTOFRAME_IFACE || '';

let privProbedAt = 0;       // ms timestamp of the last sudo probe
let privWarned = false;     // log the WARNING only on transition, not every retry tick
const PRIV_RETRY_MS = 30_000; // re-probe while unprivileged: NetworkManager may not be ready at boot
let privilegedCache = null; // null until probed
let lastTickError = null;
let suppressHotspotUntil = 0; // while a connect() is in flight, don't flap the AP

function log(msg) {
  console.log('[wifi] ' + msg);
}

// Unescape nmcli TSV (':' inside values is escaped as '\:') and parse one row.
function parseTsvLine(line) {
  const parts = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length && line[i + 1] === ':') { cur += ':'; i++; }
    else if (line[i] === ':') { parts.push(cur); cur = ''; }
    else cur += line[i];
  }
  parts.push(cur);
  return parts;
}

function parseTsv(out) {
  return out.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.length > 0)
    .map(parseTsvLine);
}

// Actions that need root. Read-only queries run fine unprivileged.
const ROOT_ACTIONS = new Set(['add', 'delete', 'modify', 'up', 'down', 'rescan']);

function needsRoot(args) {
  // nmcli subcommands: [tool, action, ...] e.g. ['connection','add'] or ['dev','wifi','list'].
  // Global flags (-t, -g, ...) may come first; filter them so dispatch sees real verbs.
  const cmd = args.filter((x) => !x.startsWith('-'));
  const a = cmd[0];
  if (a === 'general' || a === 'device') return false; // only read-only usage here
  if (a === 'connection' || a === 'conn') {
    // subaction decides: show/list are read-only, add/delete/up/down/modify change state
    return ROOT_ACTIONS.has(cmd[1] || '');
  }
  if (a === 'dev') {
    const second = cmd[1];
    if (second === 'wifi') return ROOT_ACTIONS.has(cmd[2]); // only rescan is a write
    return true;
  }
  return ROOT_ACTIONS.has(a);
}

function runNm(args) {
  const useSudo = !NO_SUDO && needsRoot(args);
  const argv = useSudo ? ['sudo', '-n', NMCLI_BIN, ...args] : [NMCLI_BIN, ...args];
  const res = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (res.error) return { ok: false, error: res.error.message };
  return {
    ok: res.status === 0,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    exit: res.status == null ? -1 : res.status,
  };
}

// One privileged probe per process: can we sudo nmcli without a password?
function ensurePrivileged() {
  const now = Date.now();
  if (privProbedAt && now - privProbedAt < PRIV_RETRY_MS) return privilegedCache;
  privProbedAt = now;
  // NO_SUDO=1 means we run unprivileged by design (root service or the local
  // mock-nmcli test harness): skip the sudo probe, treat commands as runnable.
  if (NO_SUDO) { privilegedCache = true; return privilegedCache; }
  const res = spawnSync('sudo', ['-n', NMCLI_BIN, 'general', 'status'], { encoding: 'utf8' });
  const ok = !res.error && res.status === 0;
  if (ok) {
    if (!privilegedCache && privWarned) log('[wifi] passwordless "sudo nmcli" is now available.');
    privilegedCache = true;
  } else {
    if (!privWarned) {
      privWarned = true;
      log('WARNING: passwordless "sudo nmcli" is not available — WiFi changes will be refused.');
      log('Run install-photo-frame.sh, or add manually to /etc/sudoers.d/50-photo-frame-wifi:');
      log(`  $USER ALL=(ALL) NOPASSWD: /usr/bin/nmcli`);
    }
    privilegedCache = false;
  }
  return privilegedCache;
}

function notPrivilegedError() {
  return 'Passwordless sudo for nmcli is not set up. Run install-photo-frame.sh or see WIFI.md (sudoers rule) to enable WiFi changes.';
}

// ---------------------------------------------------------------- config file

function readWifi() {
  let obj = null;
  try { obj = JSON.parse(fs.readFileSync(WIFI_FILE, 'utf8')); } catch {}
  const cfg = { ...DEFAULT_WIFI, ...(obj || {}) };
  // Legacy installs wrote "ChangeMe"; the AP is open by design now. Migrate any
  // saved default to a blank password and persist it once.
  if (cfg.password === 'ChangeMe') {
    cfg.password = '';
    try { fs.writeFileSync(WIFI_FILE, JSON.stringify(cfg, null, 2) + '\n'); } catch {}
  }
  return cfg;
}

function writeWifi(cfg) {
  const tmp = WIFI_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ ...readWifi(), ...cfg }, null, 2));
  fs.renameSync(tmp, WIFI_FILE);
  return readWifi();
}

function validateSsid(ssid) {
  if (typeof ssid !== 'string') return 'SSID must be a string';
  const s = ssid.trim();
  if (!s || s.length > 32) return 'SSID must be 1–32 characters';
  return null;
}

function validatePass(pw) {
  if (typeof pw !== 'string') return 'Password must be a string';
  const p = pw === '' ? '' : pw.trim();
  if (p && (p.length < 8 || p.length > 63)) return 'Password must be 8–63 characters';
  return null;
}

// ------------------------------------------------------------- nmcli queries

function listWifiDevices() {
  // parseTsvLine() splits on ':' — only `nmcli -t` output is colon-separated,
  // so every nmcli query that feeds it must pass `-t -f ...`.
  const res = runNm(['-t', '-f', 'DEVICE,TYPE,STATE', 'device', 'status']);
  if (!res.ok) return [];
  // rows are DEVICE:TYPE:STATE
  return parseTsv(res.stdout)
    .filter((r) => r.length >= 2 && r[1] === 'wifi')
    .map((r) => ({ iface: r[0], state: r[2] || '' }));
}

function getIface() {
  if (FORCE_IFACE) return FORCE_IFACE;
  const devs = listWifiDevices();
  return devs.length ? devs[0].iface : null;
}

// Active connections. Returns [{type, name}] (name may contain escaped colons).
function activeConnections() {
  const res = runNm(['-t', '-f', 'NAME,TYPE', 'connection', 'show', '--active']);
  if (!res.ok) return [];
  // With `-t` each row is NAME:TYPE (no header); colons inside a name are
  // escaped by nmcli and parseTsvLine() unescapes them.
  const rows = parseTsv(res.stdout).filter((r) => r.length >= 2);
  return rows.map((r) => ({ name: r[0], type: r[1] || '' }));
}

function isApRunning() {
  const acts = activeConnections();
  if (acts.length === 0) {
    // no output at all — fall back to a direct check for the AP connection
    return false;
  }
  return acts.some((c) => c.name === HOTSPOT_CON_NAME);
}

function infraSsid() {
  const acts = activeConnections().filter((c) => c.type === '802-11-wireless' && c.name !== HOTSPOT_CON_NAME);
  if (!acts.length) return null;
  const name = acts[0].name;
  // connection name is not always the SSID; read the real one. Note: nmcli's
  // -g must come BEFORE the positional arguments or it is silently ignored
  // (which returns the full property dump, not just the SSID). Right after
  // activation NetworkManager can transiently fail this query, so retry
  // briefly before falling back to the raw connection name — a caller must
  // treat that fallback as "not yet confirmed".
  for (let i = 0; i < 4; i++) {
    const ssidRes = runNm(['-g', '802-11-wireless.ssid', 'connection', 'show', name]);
    if (ssidRes.ok && ssidRes.stdout.trim() !== '') return ssidRes.stdout.trim();
    awaitSleep(250);
  }
  return name;
}

function statusSnapshot() {
  const cfg = readWifi();
  const iface = getIface();
  if (!iface) {
    return { available: false, error: 'No Wi-Fi interface found', mode: 'offline', apSsid: cfg.ssid, apUrl: panelUrl(cfg.ip) };
  }
  const apRunning = isApRunning();
  const infra = infraSsid();
  const port = Number(process.env.PORT || 3737);
  const s = {
    available: true,
    iface,
    mode: infra ? 'infrastructure' : (apRunning ? 'ap' : 'offline'),
    apSsid: cfg.ssid,
    apPassword: cfg.password,
    apIp: apRunning ? (liveIp(iface) || cfg.ip) : cfg.ip,
    hotspotEnabled: !!cfg.enabled,
    apUrl: panelUrl(apRunning ? (liveIp(iface) || cfg.ip) : cfg.ip),
    apRunning,
    infraSsid: infra,
    privileged: !!privilegedCache,
    watchdogError: lastTickError,
  };
  return s;
}

// ------------------------------------------------------------------ hotspot

function upHotspot(cfg) {
  const iface = getIface();
  if (!iface) return { ok: false, error: 'No Wi-Fi interface' };
  if (!ensurePrivileged()) return { ok: false, error: notPrivilegedError() };

  // (Re)create the AP profile so SSID/password/IP changes always take effect.
  const del = runNm(['connection', 'delete', HOTSPOT_CON_NAME, '--force']);
  if (!del.ok && !/not found|does not exist|unknown connection/i.test(del.stdout + del.stderr)) {
    return { ok: false, error: 'Could not remove old AP profile: ' + (del.stderr || del.stdout).trim().split(/\r?\n/)[0] };
  }

  const apPw = String(cfg.password || '').trim();

  const common = [
    'connection', 'add', 'type', 'wifi',
    'ifname', iface,
    'con-name', HOTSPOT_CON_NAME,
    'ssid', cfg.ssid,
    // Pin the AP subnet to cfg.ip so https://<cfg.ip>/ always works; NM's bare
    // "shared" method silently picks 10.42.x instead, which made the panel's
    // advertised URL stale (apIp/apUrl fell back to cfg.ip via failed liveIp).
    ...(/^(\d{1,3}\.){3}\d{1,3}$/.test(String(cfg.ip || '')) ? ['ipv4.addresses', `${cfg.ip}/24`] : []),
    'ipv4.method', 'shared',
    'ipv6.method', 'ignore',
    '802-11-wireless.mode', 'ap',
    // Blank password = OPEN network: omit every wifi-sec property. nmcli treats
    // key-mgmt=none as WEP and then prompts for a wep-key0 it can't supply in a
    // daemon, so an open profile must simply carry no security settings at all.
    ...apPw ? ['wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', apPw] : [],
    'connection.autoconnect', 'no',
  ];

  const add = runNm(common);
  if (!add.ok) return { ok: false, error: 'Could not create AP connection: ' + (add.stderr || add.stdout).trim().split(/\r?\n/)[0] };

  let up = runNm(['connection', 'up', HOTSPOT_CON_NAME]);
  if (!up.ok) {
    // retry on 2.4 GHz channel 6 — some adapters/regulatory domains refuse 5 GHz APs
    const mod = runNm(['connection', 'modify', HOTSPOT_CON_NAME, '802-11-wireless.band', 'g', '802-11-wireless.channel', '6']);
    up = runNm(['connection', 'up', HOTSPOT_CON_NAME]);
    if (!mod.ok && !up.ok) return { ok: false, error: 'AP would not start (5 GHz attempt failed): ' + ((up.stderr || up.stdout).trim().split(/\r?\n/)[0]) };
  }

  if (!up.ok) return { ok: false, error: 'AP would not start: ' + (up.stderr || up.stdout).trim().split(/\r?\n/)[0] };

  // wait for the AP to actually become active on the air
  for (let i = 0; i < 16; i++) {
    awaitSleep(500);
    if (isApRunning()) return { ok: true, url: panelUrl(cfg.ip) };
  }
  return { ok: false, error: 'AP created but never became active (check logs: journalctl -u photo-frame)' };
}

function downHotspot() {
  if (!isApRunning()) return true;
  const res = runNm(['connection', 'down', HOTSPOT_CON_NAME]);
  return res.ok || /not currently active|unknown/i.test(res.stderr + res.stdout);
}

// ------------------------------------------------------------------ connect

function sanitizeConnName(ssid) {
  let name = String(ssid).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  if (!name) name = 'wifi';
  return 'pf-' + name;
}

function connectWifi(ssid, password) {
  const ssidErr = validateSsid(ssid);
  if (ssidErr) return { ok: false, error: ssidErr };
  const passErr = validatePass(password);
  if (passErr) return { ok: false, error: passErr };

  const iface = getIface();
  if (!iface) return { ok: false, error: 'No Wi-Fi interface found' };
  if (!ensurePrivileged()) return { ok: false, error: notPrivilegedError() };
  // Quiet the fallback watchdog first so it can't restart the AP mid-connect,
  // then switch any live hotspot off so wlp2s0 is free for `connection up`.
  // Without this, connecting while the rescue AP is running deletes the old
  // profile and then fails to take over the radio, stranding the machine.
  suppressHotspotUntil = Date.now() + 45000;
  if (isApRunning()) downHotspot();



  // Keep the fallback AP from flapping while NetworkManager works on the new network.
  suppressHotspotUntil = Date.now() + 45000;

  const ssidStr = String(ssid).trim();
  const pw = password == null ? '' : String(password).trim();
  const conName = sanitizeConnName(ssidStr);

  // Drop an old profile for the same target so a changed password takes effect.
  runNm(['connection', 'delete', conName, '--force']);

  const addArgs = [
    'connection', 'add', 'type', 'wifi',
    'ifname', iface,
    'con-name', conName,
    'ssid', ssidStr,
    'ipv4.method', 'auto',
    'connection.autoconnect', 'yes',
  ];
  if (pw) addArgs.push('wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', pw);

  const add = runNm(addArgs);
  if (!add.ok) {
    suppressHotspotUntil = 0;
    return { ok: false, error: 'Could not create connection profile: ' + (add.stderr || add.stdout).trim().split(/\r?\n/)[0] };
  }

  const up = runNm(['connection', 'up', conName]);
  if (!up.ok) {
    suppressHotspotUntil = 0;
    runNm(['connection', 'delete', conName, '--force']);
    return { ok: false, error: 'Could not connect to that network (SSID or password wrong?). ' + (up.stderr || up.stdout).trim().split(/\r?\n/)[0] };
  }

  // Confirm the device really landed on the requested SSID. While NM is still
  // settling, infraSsid() may transiently return the raw connection name as a
  // fallback; treat that as "not yet confirmed" and keep polling instead of
  // deleting a working connection over an unverified read.
  let gotSsid = null;
  for (let i = 0; i < 40; i++) {
    awaitSleep(500);
    const cur = infraSsid();
    if (!cur) continue;                        // no Wi-Fi active yet
    if (cur === ssidStr) { gotSsid = cur; break; }   // landed on target
    if (cur !== conName) { gotSsid = cur; break; }   // landed elsewhere
  }
  if (!gotSsid || gotSsid !== ssidStr) {
    runNm(['connection', 'delete', conName, '--force']); // remove the broken profile
    suppressHotspotUntil = 0;
    return { ok: false, error: `Connection failed${gotSsid ? ' (ended up on "' + gotSsid + '")' : ''}. The fallback hotspot will come back in a few seconds so you can retry.` };
  }

  // We're on a real network now: switch the AP off.
  if (isApRunning()) downHotspot();
  return { ok: true, ssid: gotSsid };
}

// --------------------------------------------------------------- scan & hotspot config

function scan() {
  if (!ensurePrivileged()) return { networks: [], error: notPrivilegedError() };
  // Kick off a fresh passive scan first — without it nmcli just lists whatever
  // was cached, which can be empty or stale. Best effort; an in-flight scan is fine.
  runNm(['dev', 'wifi', 'rescan']);
  awaitSleep(1200);
  // Ask for exactly three fields: plain `nmcli -t dev wifi list` starts with the
  // IN-USE marker and BSSID columns, so r[0] isn't the SSID (it's empty unless
  // this machine is connected to that very network). nmcli escapes ':' inside
  // values as '\:' and parseTsvLine() unescapes it again.
  let res = runNm(['-t', '-f', 'SSID,SIGNAL,SECURITY', 'dev', 'wifi', 'list']);
  if (!res.ok) return { networks: [], error: (res.stderr || res.stdout).trim().split(/\r?\n/)[0] || 'scan failed' };

  // rows: SSID:SIGNAL:SECURITY — keep the strongest entry per SSID
  const bySsid = new Map();
  for (const r of parseTsv(res.stdout)) {
    const ssid = (r[0] || '').trim();
    if (!ssid) continue;
    const signal = Number(r[1]) || 0;
    if (!bySsid.has(ssid) || bySsid.get(ssid).signal < signal) {
      bySsid.set(ssid, { ssid, signal, security: r[2] === 'wpa2' ? 'WPA/WPA2' : (r[2] ? r[2] : 'open') });
    }
  }
  const networks = [...bySsid.values()].sort((a, b) => b.signal - a.signal);
  return { networks };
}

function setHotspot(body) {
  const cfg = readWifi();
  if (typeof body === 'object' && body !== null) {
    if (body.enabled !== undefined) cfg.enabled = !!body.enabled;
    if (typeof body.ssid === 'string') {
      const err = validateSsid(body.ssid);
      if (err) return { ok: false, error: err };
      cfg.ssid = body.ssid.trim();
    }
    if (typeof body.ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(body.ip.trim())) {
      cfg.ip = body.ip.trim();
    }
  }
  const saved = writeWifi(cfg);
  // If the AP is already running with old settings, restart it with the new ones.
  if (isApRunning()) downHotspot();
  return { ok: true, hotspot: { enabled: saved.enabled, ssid: saved.ssid, ip: saved.ip } };
}

// ------------------------------------------------------------------ watchdog

// Synchronous sleep (short polling loops only; no async deps in this file).
function awaitSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function tick() {
  try {
    lastTickError = null;
    const cfg = readWifi();
    if (!getIface()) return;

    if (!cfg.enabled) {
      if (isApRunning()) { downHotspot(); log('WiFi reconnect: fallback AP stopped'); }
      return;
    }

    // While a connect() call is in flight, NetworkManager may briefly have no
    // connection; don't start the AP into that gap.
    if (Date.now() < suppressHotspotUntil) return;

    const infra = infraSsid();
    const apUp = isApRunning();

    if (!infra && !apUp) {
      log('No Wi-Fi connection — starting fallback hotspot');
      const r = upHotspot(cfg);
      if (r.ok) log('Fallback AP up: ' + r.url);
      else { lastTickError = r.error; log('Failed to start hotspot: ' + r.error); }
    } else if (infra && apUp) {
      downHotspot();
      log('Wi-Fi reconnected — fallback AP stopped');
    }
  } catch (e) {
    lastTickError = e.message;
  }
}

function startWatchdog(intervalMs = 5000) {
  ensurePrivileged();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
}

// Number of stations currently associated with the fallback hotspot interface.
// Uses `iw dev <iface> station dump`; returns -1 when iw is missing or cannot
// be run — callers treat any non-positive value as "no clients observed" so a
// machine without iw simply stays on the join-QR stage. The installer adds iw
// to its dependency list.
// The AP's actual interface: prefer what NetworkManager reports as actively
// broadcasting a wifi-ap connection; fall back to the first Wi-Fi device. A
// frame with more than one radio can otherwise report 0 clients no matter how
// many phones are associated, because iw and the neighbour-table fallback were
// being run against the wrong interface.
function apIface() {
  try {
    const res = spawnSync(NMCLI_BIN, ['-t', '-f', 'DEVICE,TYPE', 'connection', 'show', '--active'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 });
    if (res && !res.error && typeof res.status === 'number' && res.status === 0) {
      for (const line of String(res.stdout || '').split('\n')) {
        const i = line.lastIndexOf(':');
        if (i > 0 && line.slice(i + 1) === 'wifi-ap') return line.slice(0, i);
      }
    }
  } catch (e) { /* nmcli unavailable: fall through */ }
  return getIface();
}

// Number of stations associated with the fallback hotspot interface.
// `iw dev <iface> station dump` is primary, BUT some platforms report 0
// stations even while clients are genuinely associated — the kernel neighbour
// table still shows them REACHABLE (ARP-verified). Frame-ABCDEF hit exactly
// this: iw exited healthy with an empty listing while the phone sat there. We
// therefore always cross-check the neighbour table on the AP subnet and take
// the max, so an empty-but-lying station dump can no longer mask a client.
// -1 only when BOTH detectors are blind (no interface / tools missing).
// Only REACHABLE/PERMANENT neighbour entries count: a disconnected phone leaves
// STALE behind for hours, which used to pin "clients" high forever (the old
// "settings QR with nobody connected" bug).
let apProbe = { iface: null, iw: -2, iwErr: null, neigh: -1, neighLines: 0, source: 'none' };

function apDiag() { return Object.assign({}, apProbe); }

function apClientCount() {
  const iface = apIface();
  apProbe = { iface: iface || null, iw: -2, iwErr: null, neigh: -1, neighLines: 0, source: 'none' };
  if (!iface) return -1;
  // Authoritative when it works: lists associated stations immediately, drops
  // them on disassociation. Prefix sudo -n when not running as root.
  let argv = ['iw', 'dev', iface, 'station', 'dump'];
  if (!NO_SUDO && typeof process.getuid === 'function' && process.getuid() !== 0) {
    argv = ['sudo', '-n'].concat(argv);
  }
  const res = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  apProbe.iwErr = res && res.error ? String(res.error.code || (res.error.message || '').slice(0, 30)) : null;
  let stations = -1; // -1 = iw failed or unavailable
  if (res && !res.error && typeof res.status === 'number' && res.status === 0) {
    apProbe.iw = 0;
    stations = (res.stdout || '').split('\n').filter((l) => /^\s*Station:/i.test(l)).length;
  } else {
    apProbe.iw = res ? (typeof res.status === 'number' ? res.status : -3) : -3;
  }
  // Neighbour-table cross-check on the AP subnet (cfg.ip prefix, e.g. 192.168.42).
  const neigh = spawnSync('ip', ['neigh', 'show', 'dev', iface], { encoding: 'utf8' });
  let neighCount = -1;
  if (neigh && !neigh.error && typeof neigh.status === 'number' && neigh.status === 0) {
    apProbe.neigh = 0;
    const lines = (neigh.stdout || '').split('\n').filter((l) => l.trim());
    apProbe.neighLines = lines.length;
    const cfg = readWifi();
    const prefix = String(cfg.ip || '').replace(/\.\d+$/, '');
    if (prefix) {
      neighCount = 0;
      for (const line of lines) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 3 || !fields[0].startsWith(prefix + '.')) continue;
        const state = fields[fields.length - 1] || '';
        if (!(state === 'REACHABLE' || state === 'PERMANENT')) continue;
        neighCount += 1;
      }
    }
  } else {
    apProbe.neigh = neigh && neigh.error ? -3 : (neigh ? (typeof neigh.status === 'number' ? neigh.status : -1) : -1);
  }
  const best = Math.max(stations, neighCount);
  if (best < 0) return -1; // both detectors blind
  apProbe.source = stations > 0 && stations >= neighCount ? 'iw' : (neighCount > 0 ? 'neigh' : 'iw');
  return best;
}

module.exports = {
  status: statusSnapshot,
  apClientCount,
  apDiag,
  apIface,
  scan,
  connectWifi,
  setHotspot,
  startWatchdog,
  readWifi,
  tick, // exposed for tests; the watchdog calls it on a timer
  _internals: { HOTSPOT_CON_NAME, upHotspot, downHotspot },
};

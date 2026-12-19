// Photo Frame config panel
const $ = (id) => document.getElementById(id);
const state = { photos: [], settings: { interval: 10, rotation: 0, folderFilter: '' }, folders: [] };

// Folder filter is now multi-select: a comma-joined list of checked folder paths.
function folderParts(filter) {
  if (!filter) return [];
  const parts = Array.isArray(filter) ? filter : String(filter).split(',');
  return parts.map((p) => p.trim()).filter(Boolean);
}

// Client-side mirror of server matchesFolderFilter(): OR over the selected folders.
function folderMatches(photoId, filter) {
  const parts = folderParts(filter);
  if (!parts.length) return true;
  return parts.some((p) => photoId.startsWith(p + '/') || photoId === p);
}

function folderFilterValue() {
  const box = $('folderChecks');
  if (!box) return '';
  return [...box.querySelectorAll('input[type=checkbox]:checked')].map((i) => i.value).join(',');
}

function selectedFolder() {
  return folderFilterValue(); // kept for compatibility with older call sites
}

// Bulk buttons live outside #folderChecks, so also suppress the
// rewind-sync briefly after they fire (the box only guards focus).
let folderBulkUntil = 0;

function syncFolderSelection() {
  const box = $('folderChecks');
  if (!box) return;
  // Don't rewind while user is interacting with the folder filter.
  if (box.contains(document.activeElement)) return;
  if (Date.now() < folderBulkUntil) return;
  const want = new Set(folderParts(state.settings.folderFilter || ''));
  for (const c of box.querySelectorAll('input[type=checkbox]')) {
    c.checked = want.has(c.value);
  }
}

function toast(msg, isErr) {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2600);
}

function api(path, opts = {}) {
  return fetch(path, {
    ...opts,
    headers: opts.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
  }).then(async (res) => {
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error((data && data.error) || 'Request failed (' + res.status + ')');
    return data;
  });
}

function syncSettingsInputs() {
  const intervalInput = $('interval');
  if (intervalInput && document.activeElement !== intervalInput) intervalInput.value = state.settings.interval;
  const rotationSelect = $('rotationSelect');
  if (rotationSelect && document.activeElement !== rotationSelect) rotationSelect.value = String(state.settings.rotation);
  syncFolderSelection();
  const status = $('settingsStatus');
  if (status) {
    const folderFilter = state.settings.folderFilter || '';
    const playable = state.photos.filter((p) => folderMatches(p.id, folderFilter)).length;
    const parts = folderParts(folderFilter);
    const filterText = parts.length ? ' in "' + parts.slice(0, 3).join(', ') + (parts.length > 3 ? ', \u2026' : '') + '"' : ' (all photos)';
    status.textContent = state.settings.interval === 0
      ? 'Single photo mode' + (state.settings.rotation ? ' — rotated ' + state.settings.rotation + '\u00b0' : '')
      : 'Looping every ' + state.settings.interval + 's \u2014 ' + playable + ' photo' + (playable === 1 ? '' : 's') + ' playable' + filterText + (state.settings.rotation ? ' \u2014 rotated ' + state.settings.rotation + '\u00b0' : '');
  }
}

function render() {
  syncSettingsInputs();
}

async function refresh() {
  try {
    const data = await api('/api/photos');
    state.photos = data.photos || [];
    state.settings = {
      interval: data.settings ? data.settings.interval : 10,
      rotation: data.settings ? (Number(data.settings.rotation) || 0) : 0,
      folderFilter: data.settings ? (data.settings.folderFilter || '') : '',
    };
  } catch (err) {
    toast('Could not refresh: ' + err.message, true);
    return;
  }
  render();
}

async function loadFolders() {
  try {
    const data = await api('/api/folders');
    state.folders = data.folders || [];
    populateFolderSelect();
  } catch (err) {
    toast('Could not load folders: ' + err.message, true);
  }
}

// Build the multi-select checkbox list, indented by folder depth.
function populateFolderSelect() {
  const box = $('folderChecks');
  if (!box) return;
  box.innerHTML = '';
  const want = new Set(folderParts(state.settings.folderFilter || ''));
  for (const folder of state.folders) {
    const depth = Math.max(1, folder.split('/').length);
    const row = document.createElement('label');
    row.className = 'chk-row';
    row.style.paddingLeft = ((depth - 1) * 14 + 2) + 'px';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = folder;
    cb.checked = want.has(folder);
    const name = document.createElement('span');
    name.textContent = folder.split('/').pop() || folder;
    row.append(cb, name);
    box.appendChild(row);
  }
  if (!box.children.length) box.innerHTML = '<span style="color:var(--muted);font-size:13px">No folders found yet.</span>';
}



// Smooth auto-save: reads the current fields, validates, and pushes to the server.
const autoSaveState = $('autoSaveState');
let autoSaveTimer = null;

function setAutoSaveStatus(text, kind) {
  if (!autoSaveState) return;
  autoSaveState.textContent = text;
  autoSaveState.classList.toggle('err', kind === 'err');
  autoSaveState.classList.toggle('saving', kind === 'saving');
}

async function autoSave(immediate = false) {
  if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null; }
  const intervalInput = $('interval');
  const rotationSelect = $('rotationSelect');
  const interval = parseInt(intervalInput.value, 10);
  const rotation = rotationSelect.value ? Number(rotationSelect.value) : 0;
  const folderFilter = folderFilterValue();
  if (!Number.isFinite(interval) || interval < 0 || interval > 3600) {
    setAutoSaveStatus('invalid interval', 'err');
    return;
  }
  if (![0, 90, 180, 270].includes(rotation)) {
    setAutoSaveStatus('invalid rotation', 'err');
    return;
  }
  setAutoSaveStatus('saving\u2026', 'saving');
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ interval, rotation, folderFilter }) });
    setAutoSaveStatus('saved', 'saved');
    refresh();
  } catch (err) {
    setAutoSaveStatus('save failed: ' + err.message, 'err');
  }
}

function queueAutoSave(debounceMs) {
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => autoSave(), debounceMs);
}

// Interval & rotation commit immediately; folder selection debounces.
$('interval').addEventListener('change', () => autoSave(true));
$('rotationSelect').addEventListener('change', () => autoSave(true));
// Delegated on the container so it survives list re-renders.
$('folderChecks').addEventListener('change', () => queueAutoSave(300));

// "Select all" / "Clear" bulk toggles for the folder filter list.
function setAllBoxes(on) {
  const box = $('folderChecks');
  if (!box) return;
  const inputs = box.querySelectorAll('input[type=checkbox]');
  if (!inputs.length) return;
  folderBulkUntil = Date.now() + 1500;
  for (const c of inputs) {
    if (c.checked !== on) { c.checked = on; c.dispatchEvent(new Event('change', { bubbles: true })); }
  }
}
if ($('chkAllBtn')) $('chkAllBtn').addEventListener('click', () => setAllBoxes(true));
if ($('chkNoneBtn')) $('chkNoneBtn').addEventListener('click', () => setAllBoxes(false));

// Photos arrive over the Samba share (see README); there is no web upload.
const shot = document.getElementById('shot-input');
if (shot) shot.addEventListener('change', () => refresh());

setInterval(refresh, 5000);
refresh();
loadFolders();

// ---- displays (independent screens) ----
state.displays = [];

function dapi(path, method, body) {
  const opts = { method: method, headers: { 'Content-Type': 'application/json' } };
  if (method !== 'GET' && method !== 'HEAD') opts.body = JSON.stringify(body || {});
  return fetch(path, opts).then((res) =>
    res.json().catch(() => ({ })).then((data) => {
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    })
  );
}

function displayStatus(msg, isErr) {
  const el = $('displaysStatus');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'settings-status' + (isErr ? ' error' : '');
}

async function refreshDisplays() {
  try {
    const data = await dapi('/api/displays', 'GET');
    state.displays = data.displays || [];
    renderDisplays();
  } catch (e) {
    displayStatus('Could not load displays: ' + e.message, true);
  }
}

function rotationOptions(selValue) {
  // null/undefined = follow the global Playback rotation ("Auto")
  const autoSel = (selValue === null || selValue === undefined) ? ' selected' : '';
  return '<option value=""' + autoSel + '>Auto \u2014 follow global</option>' + ['0', '90', '180', '270']
    .map((v) => '<option value="' + v + '"' + (Number(v) === Number(selValue) ? ' selected' : '') + '>' + v + '\u00b0</option>')
    .join('');
}

function renderDisplays() {
  const list = $('displaysList');
  if (!list) return;
  list.innerHTML = '';

  const dup = $('dupSelect');
  if (dup && document.activeElement !== dup) {
    const prev = dup.value;
    const key = state.displays.map((d) => d.id).join('|');
    let html = '<option value="">Free display (default settings)</option>';
    for (const d of state.displays) {
      html += '<option value="' + d.id + '">' + (d.isMaster ? 'Master — ' : '') + d.name + '</option>';
    }
    if (dup.dataset.key !== key) {
      dup.dataset.key = key;
      dup.innerHTML = html;
    }
    if ([...dup.options].some((o) => o.value === prev)) dup.value = prev;
  }

  if (!state.displays.length) {
    const p = document.createElement('p');
    p.className = 'tag-empty';
    p.textContent = 'No displays yet \u2014 add one below, then open it in a new browser window.';
    list.appendChild(p);
    return;
  }

  for (const d of state.displays) {
    const row = document.createElement('div');
    const isMirror = !!d.isMirror;
    row.className = 'display-row' + (isMirror ? ' display-row-mirror' : '');

    const f1 = document.createElement('div');
    f1.className = 'field';
    f1.innerHTML = '<label>Display ' + d.id + ' name</label>';
    const labelSuffix = d.isMaster ? ' (Master — locked)' : (isMirror ? ' (Mirror)' : '');
    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.value = d.name;
    nameIn.title = d.isMaster ? 'Master display — locked: it can\u2019t be closed or deleted' : (isMirror ? 'Mirror of ' + (d.masterName || 'master') : '');
    nameIn.addEventListener('change', () => saveDisplay(d.id, { name: nameIn.value }));
    f1.appendChild(nameIn);
    if (d.isMaster) {
      const badge = document.createElement('div');
      badge.className = 'display-link-note master-note';
      badge.textContent = 'Master display — locked. It cannot be closed or deleted. Other displays mirror it.';
      f1.appendChild(badge);
    } else if (isMirror) {
      const link = document.createElement('div');
      link.className = 'display-link-note';
      link.textContent = 'Linked to ' + (d.masterName || 'master') + ' \u2014 same photo, same time. Editing its timing would break the link.';
      f1.appendChild(link);
    }

    const f2 = document.createElement('div');
    f2.className = 'field';
    f2.innerHTML = '<label>Seconds between photos</label>';
    const intIn = document.createElement('input');
    intIn.type = 'number'; intIn.min = '0'; intIn.max = '3600'; intIn.step = '1';
    intIn.value = d.interval;
    if (isMirror) { intIn.disabled = true; intIn.title = 'Shared with ' + (d.masterName || 'master'); }
    intIn.addEventListener('change', () => saveDisplay(d.id, { interval: Number(intIn.value) }));
    f2.appendChild(intIn);

    const f3 = document.createElement('div');
    f3.className = 'field';
    f3.innerHTML = '<label>Rotation</label>';
    const rotSel = document.createElement('select');
    rotSel.innerHTML = rotationOptions(d.rotation);
    rotSel.addEventListener('change', () => saveDisplay(d.id, { rotation: rotSel.value === '' ? null : Number(rotSel.value) }));
    f3.appendChild(rotSel);

    const f4 = document.createElement('div');
    f4.className = 'field';
    f4.innerHTML = '<label title="When left empty, this display follows the global Folder filter in Playback settings">Folder filter</label>';
    const folderIn = document.createElement('input');
    folderIn.type = 'text';
    folderIn.value = d.folderFilter || '';
    if (isMirror) { folderIn.disabled = true; folderIn.title = 'Shared with ' + (d.masterName || 'master'); }
    folderIn.addEventListener('change', () => saveDisplay(d.id, { folderFilter: folderIn.value }));
    f4.appendChild(folderIn);


    const btns = document.createElement('div');
    btns.className = 'field display-btns';
    const openBtn = document.createElement('button');
    openBtn.type = 'button'; openBtn.className = 'upload-btn';
    openBtn.textContent = 'Open';
    openBtn.addEventListener('click', () => window.open('/display?d=' + d.id, '_blank'));
    btns.appendChild(openBtn);
    const dupBtn = document.createElement('button');
    dupBtn.type = 'button'; dupBtn.className = 'btn';
    if (d.isMaster) {
      dupBtn.textContent = 'Mirror';
      dupBtn.title = 'Add an external screen that shows the same show as the master';
    } else {
      dupBtn.textContent = isMirror ? 'Duplicate group' : 'Duplicate';
    }
    dupBtn.addEventListener('click', () => createDisplay(d.id));
    btns.appendChild(dupBtn);
    if (isMirror) {
      const unlinkBtn = document.createElement('button');
      unlinkBtn.type = 'button'; unlinkBtn.className = 'btn';
      unlinkBtn.textContent = 'Unlink';
      unlinkBtn.title = 'Keep this display on its own \u2014 it will keep showing what it was just until you edit it';
      unlinkBtn.addEventListener('click', async () => {
        try {
          await dapi('/api/displays/' + d.id + '/unlink', 'POST');
          displayStatus('Display ' + d.id + ' unlinked');
        } catch (e) { displayStatus('Unlink failed: ' + e.message, true); }
        refreshDisplays();
      });
      btns.appendChild(unlinkBtn);
    }
    if (!d.isMaster) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button'; delBtn.className = 'btn';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        if (!confirm('Delete display ' + d.id + '?')) return;
        try { await dapi('/api/displays/' + d.id, 'DELETE'); displayStatus('Display ' + d.id + ' deleted'); }
        catch (e) { displayStatus('Delete failed: ' + e.message, true); }
        refreshDisplays();
      });
      btns.appendChild(delBtn);
    }

    row.append(f1, f2, f3, f4, btns);
    list.appendChild(row);
  }
}

async function saveDisplay(id, patch) {
  try {
    await dapi('/api/displays/' + id, 'PUT', patch);
    displayStatus('Display ' + id + ' saved');
  } catch (e) {
    displayStatus('Save failed: ' + e.message, true);
  }
  refreshDisplays();
}

async function createDisplay(duplicateOf) {
  try {
    await dapi('/api/displays', 'POST', { duplicateOf: duplicateOf });
    displayStatus('Display created');
  } catch (e) {
    displayStatus('Create failed: ' + e.message, true);
  }
  refreshDisplays();
}

// ------------------------------------------------------------------ WiFi panel
let lastWifiKey = '';

function setWifiStatus(msg, isError) {
  const s = $('wifiStatus');
  if (!s) return;
  s.textContent = msg || '';
  s.style.color = isError ? 'var(--danger)' : '';
}

function renderWifi(st) {
  const line = $('wifiLine'), box = $('apBox'), hint = $('wifiHint');
  if (!line || !st) return;
  const key = JSON.stringify(st);
  if (key === lastWifiKey) return; // avoid rebuilding while unchanged
  lastWifiKey = key;

  line.className = 'wifi-line';
  line.textContent = '';
  box.hidden = true;
  if (hint) hint.textContent = 'change this machine\u2019s network, or keep a rescue hotspot ready';

  if (!st.available) {
    line.classList.add('offline');
    line.textContent = st.error || 'WiFi is not available on this machine.';
    return;
  }
  if (st.privileged === false) {
    hint.textContent += ' \u2014 passwordless sudo for nmcli is missing; run install-photo-frame.sh or see WIFI.md';
  }

  if (st.mode === 'infrastructure') {
    line.classList.add('ok');
    line.innerHTML = '\u2705 Connected to <strong>' + esc(st.infraSsid) + '</strong> on ' + esc(st.iface);
    return;
  }

  if (st.mode === 'ap') {
    // The machine lost its Wi-Fi connection and is broadcasting the rescue hotspot.
    line.classList.add('ap');
    line.textContent = '\uD83E\uDE84 Broadcasting rescue hotspot \u2014 use it to get back in.';
    box.hidden = false;
    $('apSsidText').textContent = st.apSsid;
    $('apPassText').textContent = st.apPassword;
    const link = $('apUrlLink');
    link.href = st.apUrl;
    link.textContent = st.apUrl;
    return;
  }

  line.classList.add('offline');
  line.textContent = st.hotspotEnabled
    ? '\u26a0\ufe0f No Wi-Fi connection \u2014 the fallback hotspot will start automatically within a few seconds.' + (st.watchdogError ? ' Last error: ' + st.watchdogError : '')
    : '\u26a0\ufe0f No Wi-Fi connection. The fallback hotspot is disabled, so this machine can only be reached over its wired network or by plugging in a keyboard and typing the new SSID with nmcli.';
}

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML.replace(/\u00a0/g, ' ').replace(/[<>]/g, '');
}

let lastWifiStatus = null;

async function refreshWifi() {
  try {
    const st = await api('/api/wifi/status');
    lastWifiStatus = st;
    renderWifi(st);
  } catch (e) { /* offline: keep last render */ }
}

// Fill the AP form with saved hotspot settings (once, only when untouched).
function initApForm(st) {
  const cb = $('apEnabled');
  if (cb && document.activeElement !== cb) cb.checked = !!st.hotspotEnabled;
  const ssidInput = $('apSsidInput');
  if (ssidInput && !ssidInput.value) ssidInput.value = st.apSsid || '';
}

async function wifiScan() {
  setWifiStatus('Scanning for networks\u2026');
  try {
    const r = await api('/api/wifi/scan', { method: 'POST' });
    const sel = $('wifiNetList');
    sel.innerHTML = '<option value="">all found</option>';
    for (const n of r.networks) {
      const o = document.createElement('option');
      o.value = n.ssid;
      o.textContent = n.ssid + '  (' + n.security + ', ' + n.signal + '%)';
      sel.appendChild(o);
    }
    setWifiStatus(r.networks.length ? r.networks.length + ' networks found' : (r.warning || 'no networks found'));
  } catch (e) {
    setWifiStatus('Scan failed: ' + e.message, true);
  }
}

async function wifiConnect() {
  const ssid = $('wifiSsid').value.trim();
  if (!ssid) { setWifiStatus('Enter an SSID first', true); return; }
  const btn = $('wifiConnectBtn');
  btn.disabled = true;
  btn.textContent = 'Connecting\u2026';
  setWifiStatus('Connecting to "' + ssid + '\u2026" this can take a few seconds');
  try {
    const r = await api('/api/wifi/connect', { method: 'POST', body: JSON.stringify({ ssid, password: $('wifiPass').value }) });
    setWifiStatus('');
    toast('\u2705 Connected to ' + r.ssid);
  } catch (e) {
    setWifiStatus(e.message + ' \u2014 if this machine is now offline, its rescue hotspot comes back in seconds.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect & save WiFi';
  }
}

async function apSave() {
  const body = {
    enabled: $('apEnabled').checked,
    ssid: $('apSsidInput').value.trim(),
  };
  try {
    await api('/api/wifi/hotspot', { method: 'PUT', body: JSON.stringify(body) });
    setWifiStatus('\uD83D\uDCBE Fallback hotspot settings saved' + (body.enabled ? '' : '(fallback disabled)'));
    toast('Hotspot settings saved');
  } catch (e) {
    setWifiStatus(e.message, true);
  }
}

$('wifiScanBtn') && $('wifiScanBtn').addEventListener('click', wifiScan);
$('wifiNetList').addEventListener('change', () => { if ($('wifiNetList').value) $('wifiSsid').value = $('wifiNetList').value; });
$('wifiConnectBtn').addEventListener('click', wifiConnect);
$('apSaveBtn').addEventListener('click', apSave);

// First successful status fetch pre-fills the hotspot form with saved values.
refreshWifi().then(() => { if (lastWifiStatus) initApForm(lastWifiStatus); });
setInterval(refreshWifi, 3000);

// --- Forced password updates -------------------------------------------------
// The dpf account login and the Samba share password both start on the
// installer's "ChangeMe" default; a blocking modal forces real ones. The
// account flag is a shadow-hash check on the server, the Samba flag is a
// marker-file check (/api/smb/password-status).
let secSmbUser = '';

async function updateSecurityModal() {
  const ov = $('secOverlay');
  if (!ov) return;
  let smbDefault = false, accDefault = false;
  try {
    const [smb, acc] = await Promise.all([api('/api/smb/password-status'), api('/api/account/password-status')]);
    secSmbUser = smb.user || '';
    setSecSmbHint();
    smbDefault = !!smb.default;
    accDefault = !!acc.default;
  } catch (e) { return; } // server unreachable: leave the screen as-is
  $('secAccountWrap').style.display = accDefault ? '' : 'none';
  $('secSmbWrap').style.display = smbDefault ? '' : 'none';
  if (!accDefault && !smbDefault) { ov.classList.add('hidden'); return; }
  ov.classList.remove('hidden');
}


async function secSmbSet() {
  const pw = ($('secSmbPass').value || '').trim();
  const msg = $('secSmbMsg'), btn = $('secSmbSetBtn');
  if (pw.length < 8 || pw.length > 63) { msg.textContent = 'New password must be 8-63 characters.'; return; }
  btn.disabled = true;
  msg.textContent = 'Saving…';
  try {
    await api('/api/smb/password', { method: 'POST', body: JSON.stringify({ password: pw }) });
    $('secSmbPass').value = '';
    msg.textContent = '';
    toast('\u2705 Samba share password updated');
    updateSecurityModal(); // re-check flags; the marker is gone server-side
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

const $secWifiSetBtn = $('secWifiSetBtn');
const $secSmbSetBtn = $('secSmbSetBtn');
const $secAccSetBtn = $('secAccSetBtn');
async function secAccSet() {
  const pw = ($('secAccPass').value || '').trim();
  const msg = $('secAccMsg'), btn = $('secAccSetBtn');
  if (pw.length < 8 || pw.length > 63) { msg.textContent = 'New password must be 8-63 characters.'; return; }
  btn.disabled = true;
  msg.textContent = 'Saving\u2026';
  try {
    const r = await api('/api/account/password', { method: 'POST', body: JSON.stringify({ password: pw }) });
    $('secAccPass').value = '';
    msg.textContent = r.smbSynced ? 'Account + Samba share password updated' : 'Account password updated';
    toast('\u2705 Account password set');
    updateSecurityModal(); // re-check flags; modal closes once nothing is default
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

$secSmbSetBtn && $secSmbSetBtn.addEventListener('click', secSmbSet);
$secAccSetBtn && $secAccSetBtn.addEventListener('click', secAccSet);
updateSecurityModal();               // first check right away
setInterval(updateSecurityModal, 5000); // then keep the flags fresh

// The Samba command hint rides along with every flag check.
function setSecSmbHint() {
  const el = $('secSmbCmd');
  if (el && secSmbUser) el.textContent = 'sudo smbpasswd -a ' + secSmbUser;
}

// Kick off the first check as soon as the page loads; every wifi status refresh
// also re-checks (see refreshWifi below).
updateSecurityModal();

// --- USB import events: poll for completed "pics" drive imports and show a modal for each one
let usbShownId = null;   // id of the event currently displayed in the modal

function usbEsc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function fmtUsbBytes(n) {
  n = Number(n) || 0;
  const gb = 1024 ** 3, mb = 1024 ** 2;
  if (n >= gb) return (n / gb).toFixed(1) + ' GB';
  if (n >= mb) return (n / mb).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

const USB_STATUS_TEXT = { ok: 'Import complete', partial: 'Partial import', failed: 'Import failed', nospace: 'Not enough disk space', empty: 'Empty pics folder' };

function hideUsbModal() {
  const ov = document.getElementById('usbModalOverlay');
  if (ov) ov.classList.add('hidden');
}

async function checkUsbEvents() {
  let r;
  try { r = await api('/api/usb/events'); } catch (err) { return; }   // server briefly down: stay quiet
  const unacked = (r.events || []).filter((e) => !e.acked);
  if (!unacked.length) { usbShownId = null; hideUsbModal(); return; }
  const ev = unacked[0];                    // newest first
  if (ev.id === usbShownId) return;         // this import is already on screen
  usbShownId = ev.id;
  renderUsbModal(ev);
}

function renderUsbModal(ev) {
  const rowHtml = [];
  const add = (k, vHtml) => rowHtml.push('<div class="usb-row"><span class="k">' + usbEsc(k) + '</span><span>' + vHtml + '</span></div>');
  add('Status', usbEsc(USB_STATUS_TEXT[ev.status] || ev.status));
  add('Drive', ev.driveLabel ? '<em>&quot;' + usbEsc(ev.driveLabel) + '&quot;</em>' : '(unnamed drive)');
  add('Imported from', '<code>' + usbEsc(ev.picsPath || '') + '</code>');
  add('Copied', usbEsc((ev.filesCopied || 0) + ' file(s) — ' + fmtUsbBytes(ev.bytesCopied)));
  if ((ev.renamed || 0) > 0) add('Renamed on clash', usbEsc(ev.renamed + ' got a "_1"/"_2" suffix so nothing was overwritten'));
  const skipped = (ev.symlinksSkipped || 0) + (ev.illegalSkipped || 0);
  if (skipped > 0) add('Skipped', usbEsc(skipped + ' item(s): symlinks or illegal characters in file names'));
  const warns = ev.warnings || [];
  const warnHtml = warns.length ? '<div class="usb-warns">' + warns.map((w) => usbEsc(w)).join('<br>') + '</div>' : '';
  const t = ev.timestamp ? new Date(ev.timestamp).toLocaleString() : '';
  document.getElementById('usbModalTitle').textContent = 'USB photo import';
  document.getElementById('usbModalBody').innerHTML = rowHtml.join('') + warnHtml + (t ? '<p class="usb-time">Plugged in at ' + usbEsc(t) + '</p>' : '');
  document.getElementById('usbModalOverlay').classList.remove('hidden');
}

function usbAckShown() {
  const id = usbShownId;
  usbShownId = null;
  hideUsbModal();
  if (id) api('/api/usb/events/' + encodeURIComponent(id) + '/ack', { method: 'POST' }).catch(() => {});   // if the ack fails, the next poll re-shows it
}

document.getElementById('usbOkBtn').addEventListener('click', usbAckShown);
setInterval(checkUsbEvents, 4000);
checkUsbEvents();

$('addDisplayBtn').addEventListener('click', () => createDisplay($('dupSelect').value));

refreshDisplays();
setInterval(refreshDisplays, 5000);

// ---- frame power buttons (settings header, top right) ----------
function powerAction(btn, action, workingLabel) {
  // No confirm dialog — one tap acts immediately. The server validates the
  // privilege path first, so a failure comes back as a visible error instead
  // of silently doing nothing.
  btn.disabled = true;
  btn.textContent = workingLabel;
  dapi('/api/system', 'POST', { action: action })
    .then(() => displayStatus(workingLabel))
    .catch((e) => {
      btn.disabled = false;
      btn.textContent = action === 'reboot' ? '\u21bb Restart' : '\u23fb Shutdown';
      displayStatus('Power command failed: ' + e.message, true);
    });
}
(function wirePowerButtons() {
  const offBtn = $('powerOffBtn'), onBtn = $('powerRestartBtn');
  if (offBtn) offBtn.addEventListener('click', () => powerAction(offBtn, 'poweroff', 'Frame is shutting down\u2026'));
  if (onBtn) onBtn.addEventListener('click', () => powerAction(onBtn, 'reboot', 'Frame is restarting\u2026'));
})();

// ---- tailscale login QR (settings UI) ------------------------------------
let tsAuthUrl = '';

function renderTailscale(s) {
  const line = $('tsLine'), btn = $('tsLoginBtn'), box = $('tsQrBox'), img = $('tsQrImg'), wrap = $('tsAuthWrap');
  if (!line || !btn || !box) return;
  box.hidden = true;
  wrap.innerHTML = '';
  btn.disabled = false;
  btn.textContent = 'Show login QR';

  if (!s || !s.available) {
    line.textContent = (s && s.error)
      ? 'Tailscale check failed: ' + s.error
      : 'Tailscale is not set up on this frame yet — click to install it and sign in.';
    btn.disabled = false; // server installs Tailscale on demand now
    tsAuthUrl = '';
    return;
  }

  if (s.logged_in) {
    // Signed in: the QR must disappear entirely, along with any stale link.
    line.textContent = '✓ Tailscale is running — this frame is signed in to your tailnet.';
    tsAuthUrl = '';
    btn.disabled = true;
    btn.textContent = 'Signed in';
    return;
  }

  const needsLogin = s.state === 'NeedsLogin';
  line.textContent = needsLogin
    ? (tsAuthUrl ? 'Waiting for your phone to finish the login…' : 'This frame is not signed in to Tailscale yet.')
    : ('Tailscale state: ' + (s.state || 'unknown') + ' — start the service, then try again.');

  if (tsAuthUrl) {
    box.hidden = false;
    img.src = '/api/qr?text=' + encodeURIComponent(tsAuthUrl);
    wrap.innerHTML = '<br /><a href="' + tsAuthUrl + '" target="_blank" rel="noopener">Open this login link on your phone instead</a>';
  } else if (needsLogin) {
    btn.textContent = 'Get login link';
  }
}

function refreshTailscale() {
  api('/api/tailscale/status')
    .then((s) => renderTailscale(s))
    .catch(() => { /* server busy or endpoint not yet there — next poll retries */ });
}

$('tsLoginBtn').addEventListener('click', () => {
  if (tsAuthUrl) return; // a fresh link is already on screen
  api('/api/tailscale/login', { method: 'POST' })
    .then(() => refreshTailscale())
    .catch((e) => toast('Could not start the Tailscale login: ' + e.message, true));
});

refreshTailscale();
setInterval(refreshTailscale, 3000);

// ---- designer status marks ---------------------------------------------------
// ?admin=true adds a per-section dropdown (design annotations). Beta builds
// (installer --beta) also render the colored marks; both gates set body data
// attributes that style.css hangs the visuals on. Marks persist server-side via
// /api/design-notes, keyed by each section head's data-section.
const ADMIN_MODE = new URLSearchParams(location.search).get('admin') === 'true';
if (ADMIN_MODE) document.body.dataset.admin = '1';

const DESIGN_MARKS = [['', '\u2014'], ['working', 'Working'], ['in-progress', 'In progress'], ['do-not-touch', 'Do not touch']];

function applyDesignMarks(marks) {
  for (const head of document.querySelectorAll('.settings-head[data-section]')) {
    const section = head.closest('section');
    if (!section) continue;
    const marked = marks[head.dataset.section] || '';
    // Beta frames color every section; unmarked ones default to red "do not
    // touch" — nothing is done until the designer marks it green/amber.
    const visual = marked || (document.body.dataset.beta === '1' ? 'do-not-touch' : '');
    section.classList.remove('working', 'in-progress', 'do-not-touch');
    if (visual) section.classList.add(visual);
    // "Do not touch" locks the whole section: every control disabled, so a red
    // section can't be fiddled with by accident. ?admin=true lifts the lock for
    // editing; the designer dropdown is always enabled.
    const locked = visual === 'do-not-touch' && !ADMIN_MODE;
    section.classList.toggle('locked', locked);
    for (const el of section.querySelectorAll('button, input, select, textarea')) {
      if (el.classList.contains('designer-select')) continue;
      el.disabled = locked;
    }
    const sel = head.querySelector('.designer-select');
    if (sel && sel.value !== marked) sel.value = marked; // resync after server load
  }
}

(function initDesignerMarks() {
  if (ADMIN_MODE) {
    for (const head of document.querySelectorAll('.settings-head[data-section]')) {
      const sel = document.createElement('select');
      sel.className = 'designer-select';
      sel.title = 'Designer status mark (shown on beta frames)';
      for (const [value, label] of DESIGN_MARKS) {
        const o = document.createElement('option');
        o.value = value; o.textContent = label;
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => {
        const marks = {};
        for (const h of document.querySelectorAll('.settings-head[data-section]')) {
          const s = h.querySelector('.designer-select');
          // Empty values are sent too — the server clears a section when it
          // sees one, so "—" has to actually unmark.
          if (s) marks[h.dataset.section] = s.value;
        }
        api('/api/design-notes' + (ADMIN_MODE ? '?admin=true' : ''), { method: 'POST', body: JSON.stringify(marks) })
          // Repaint the instant the save lands — no page refresh needed.
          .then(() => applyDesignMarks(marks))
          .catch(() => toast('Could not save the section mark', true));
      });
      head.appendChild(sel);
    }
  }
  // Load marks + beta flag together: on beta frames every section shows its
  // status color; admin preview shows only explicitly marked sections.
  Promise.all([api('/api/config').catch(() => null), api('/api/design-notes').catch(() => null)])
    .then(([c, m]) => {
      if (c && c.beta) document.body.dataset.beta = '1';
      applyDesignMarks(m || {});
      // Brand header: this frame's hostname as the title, its version as the subtitle.
      const t = document.getElementById('frameTitle'), s = document.getElementById('frameSubtitle');
      if (c && t && c.hostname) t.textContent = c.hostname;
      if (c && s && c.version && c.version !== 'unknown') s.textContent = 'v' + c.version;
    }).catch(() => {});
})();

// ---- frame options: beta enrollment + built-in input lock --------------------
// Beta toggle flips BETA_MODE in the server's .env (+ legacy .beta marker, kept
// in sync server-side) and repaints section colors with a fresh marks fetch.
// The input-lock card shows live node-permission status and can apply the same
// chmod 600 lock the installer's boot service uses, mid-session. Both mutators
// are admin-only server-side (POST ?admin=true), matching the designer gate;
// non-admin visitors see status only.
(function initFrameOptions() {
  const betaEl = $('betaEnroll'), lockToggleEl = $('inputLockToggle'), statusEl = $('frameOptionsStatus');
  if (!betaEl) return;

  function repaintBeta() {
    // Re-read flag + marks from the server so colors, defaults and section locks
    // all agree with what was just written — cheap local calls.
    Promise.all([api('/api/config').catch(() => null), api('/api/design-notes').catch(() => ({}))])
      .then(([c, m]) => {
        if (c && c.beta) document.body.dataset.beta = '1'; else document.body.dataset.beta = '';
        applyDesignMarks(m || {});
      })
      .catch(() => {});
  }

  function refreshInputLock() {
    api('/api/system/inputs').then((s) => {
      if (!s) return;
      lockToggleEl.checked = !!s.locked;
      const bootNote = (s.boot && s.boot.enabled) ? ' \u2014 reboot-proof via boot service' : '';
      const next = s.locked
        ? '\uD83D\uDD12 Built-in inputs locked' + bootNote
        : (s.count ? 'Built-in inputs open \u2014 ' + s.count + ' device(s) active' : 'No built-in input devices found');
      if (statusEl.textContent !== next) statusEl.textContent = next; // strip updates, no flicker
    }).catch(() => {});
  }

  // Mirror the server flags on load.
  api('/api/config').then((c) => { if (c) betaEl.checked = !!c.beta; }).catch(() => {});

  betaEl.addEventListener('change', () => {
    const on = betaEl.checked;
    betaEl.disabled = true;
    api('/api/config/beta?admin=true', { method: 'POST', body: JSON.stringify({ enabled: on }) })
      .then((r) => {
        statusEl.textContent = on ? 'This frame is now enrolled in the beta channel.' : 'Beta enrollment switched off \u2014 normal colors.';
        if (r && r.rebootScheduled) statusEl.textContent += ' The frame will reboot now.';
        repaintBeta(); // colors/section locks follow immediately
      })
      .catch((e) => { betaEl.checked = !on; toast('Could not change beta enrollment: ' + e.message, true); })
      .finally(() => { if (ADMIN_MODE) betaEl.disabled = false; });
  });

  if (lockToggleEl) lockToggleEl.addEventListener('change', () => {
    const on = lockToggleEl.checked;
    lockToggleEl.disabled = true;
    api('/api/system/inputs/toggle?admin=true', { method: 'POST', body: JSON.stringify({ enabled: on }) })
      .then((r) => {
        refreshInputLock(); // status strip shows the new state
        if (r && r.rebootScheduled) toast('Built-in input lock changed \u2014 the frame will reboot now.', false);
      })
      .catch((e) => { lockToggleEl.checked = !on; toast('Could not change the built-in input lock: ' + e.message, true); })
      .finally(() => { if (ADMIN_MODE) lockToggleEl.disabled = false; });
  });

  if (!ADMIN_MODE) {
    // Status is visible to everyone; the controls are admin-only (the server
    // enforces that too), so hide them instead of showing dead toggles.
    betaEl.disabled = true;
    if (lockToggleEl) lockToggleEl.style.display = 'none';
  }
  refreshInputLock();
  setInterval(refreshInputLock, 10000);
})();
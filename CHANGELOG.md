# Changelog

Photo Frame — following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) conventions.

Channel note: `main` is the stable branch; everything below is the **beta** channel, tagged on the `beta` branch and auto-deployed to frames via the daily updater. Versioning tracks the release tag (`1.0_beta`, now `Frame_1.2_beta`), not semver patch numbers.

## [Frame_1.2_beta] — 2026-12-18 · commit `41ffe5c` (head of `beta`)

The beta release where a frame stopped being touchable by accident and started taking care of itself: input locking hardened to four independent layers, auto-login recovers itself, and admin changes apply cleanly with an automatic reboot. Everything in this entry shipped to Mom's Frame and is live-retested on it.

### Added
- **Frame options card** — new settings section with two admin-only toggles (shown when the URL ends in `?admin=true`): **Enroll in beta** and **Disable built-in inputs**. Both rows look identical to every other option, with live state in a status strip instead of a field box.
- **Built-in input lock** — four independent layers keep touch and trackpad off, so nothing can sneak it back: a udev rule locks the `/dev/input/*` built-in nodes on add|change (excluding USB devices and the HDMI audio jack), a boot service re-locks before login, the server chmods nodes to `600 root:root` and strips leftover ACL entries, and a 60-second drift guard re-locks anything that restores permissions later. **External devices are never touched** — USB keyboards/mice and the audio jack keep working as fallbacks. Installer gets `--disable-inputs` for a stronger initial lock.
- **Auto-reboot on admin changes** — flipping either toggle schedules a frame reboot 5 seconds after the response lands (one pending reboot at a time, sudo-gated), so every change takes effect in a clean state; the UI announces "the frame will reboot now". Verified both directions live: setting persisted across reboots, Tailscale and auto-login came back unattended.
- **Self-updating beta frames** — `--beta` installs schedule a daily check (04:00 local) that applies new pushes from `origin/beta` automatically, behind three safety nets: syntax gate (`node --check`), backup + rollback on health-check failure, and per-SHA cooldown. rsync `--checksum` so same-size edits are never skipped. Health check probes the server's real defaults (443 HTTPS / 3737 legacy HTTP / `$PORT` override).
- **Design notes as version-controlled source of truth** — marks moved into repo-tracked `design-notes.json` (beta branch only). Mom's Frame is the master: a 5-minute timer pushes mark changes; other frames read GitHub's copy (60 s in-memory cache, offline-tolerant) and create a local copy **only** from their own manual admin edit — updates never clobber or seed local copies.
- **Empty-library guide on display** — `display.html` shows the import-guide QR overlay when the photo library is empty (hotspot QR still takes priority); a 5 s library-signature sync refreshes connected displays on plain file adds/deletes at the Samba share root, USB imports and API mutations.
- **Import-guide QR in README** — links to `PHOTO-IMPORTS.md` for frames with no photos yet; sized to 85% of the hotspot QR convention (`min(32.3vmin, 374px)`).
- **Repo relocation** — all references repointed to `github.com/xhacks37/Frame` (old URL still redirects; ISO bootstrap, installer `REPO_URL` defaults, updater origin, uninstall help text).
- **Standalone Linux binary support** — data-root resolution (`paths.js`): writable state lives next to the executable when packaged via `@yao-pkg/pkg`, UI served from the bundle; normal `node server.js` behavior unchanged. Verified side-by-side on a frame; binaries ship as release assets, not git commits (when that happens).
- **Two-column settings layout** — the control panel lays out cards two-up on desktop (≥900px: Playback | WiFi, Tailscale | Displays), masonry-style so each card drops into the shorter column; phones and small tablets keep the single stacked column.

### Changed
- Locking the built-in input now ends the graphical session immediately — chmod can't revoke already-open file descriptors — and a kiosk autostart entry keeps the slideshow running across session restarts and reboots.

### Fixed
- **Auto-login no longer gets stuck on the greeter** — a health check recovers GDM automatic login once the failure state has lasted 60 seconds; earlier premature restarts (which raced udev re-probes and let fresh sessions open locked nodes) are gone, so touch stays disabled through logins.
- Input locking no longer defeated by leftover ACL entries (`user:dpf:rw-*` overrides mode bits — now stripped on lock and in the boot script), or by old `dpf-*` udev rule filenames (both rule names supported; server re-heals whichever is live).
- Input status reporting resolved symlink realpaths before excluding sound/USB — the audio jack no longer gets counted, so status reflects reality instead of silently misreporting.
- Updater no longer rolls itself back on frames: `rsync --no-owner/--no-group` plus exec-bit fixup ends the unprivileged-chown failure loop (rc 23).
- `design-sync.sh` compatibility fixes for older frame gits (shallow clone instead of sparse-checkout; SSH remote URL so the deploy key applies to clone and push; exec bit preserved through rsync).
- `systemctl` unit references use bare names again — full paths were rejected (`Invalid argument`) and boot-enabled status always read false.
- The built-in input option now looks identical to the other settings rows (field-inline layout, 16px accent checkbox), and it is a real toggle rather than a passive status display.

## [1.0.0-beta] — 2026-12-15 · tag `1.0_beta` (commit `d0208ae`)

The first build designed for designers and testers. Install with `--beta` to get the full designer tooling; it clones from the beta branch automatically. ISO autoinstall provisions already run the installer with `--beta`, so freshly built frames land on beta code too.

### Added
- **Designer status marks** — mark each settings section **Working** (green), **In progress** (amber) or **Do not touch** (red) via a dropdown that appears when the URL ends in `?admin=true`. The color wraps the entire section (full-perimeter ring plus same-color glow, border and shadow only); nothing inside gets re-tinted. Marks persist server-side per frame; partial saves merge safely so one edit can't wipe the others.
- **Locked sections** — a section reading *Do not touch* disables and dims every button and input inside it, so red sections can't be fiddled with by accident. `?admin=true` lifts the lock for editing while keeping the red ring visible as a status cue.
- **Flag-driven beta mode** — the `--beta` installer writes `BETA_MODE=1` into `/opt/photo-frame/.env` (legacy `.beta` marker kept as fallback); with the flag set, every section shows its status color on every page load. Unmarked sections default to red *do not touch*: nothing is assumed done until marked.
- **Server-side admin gate** — mark writes are enforced server-side too: `POST /api/design-notes` without `?admin=true` gets a 403; the hidden dropdowns are no longer the only thing guarding edits.

### Changed
- **Tailscale sign-in moved out of install** — into the Settings UI, sign in on demand (it can install Tailscale itself if missing).
- **Installer branch handling** — `--beta` pulls from the beta branch; an explicit branch/tag argument or `REPO_REF` env still takes precedence.

### Fixed
- Mark changes now repaint instantly — no page refresh needed anymore.
- Clearing a mark via "—" now actually unmarks it.

## [Unreleased]

### Changed
- Settings header branding: the title is now this frame's hostname and the subtitle its version (e.g. `MomsFrame` / `v1.2_beta`) instead of "Photo Frame — config & playback". The app version now matches the release name (`package.json` bumped to `1.2_beta`). Long hostnames ellipsize; non-beta frames keep the default wording only until loaded.

---

*Generated from all commits on `beta` since tag `1.0_beta`, including live verification on Mom's Frame.*
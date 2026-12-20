# Photo Frame — cross-platform build (Windows 11 / macOS / Linux)

Cross-platform build of the Digital Photo Frame app: **beta's display model and
settings UI, minus the frame-hardware networking pieces.** The browser kiosk
displays (`/display?d=N` + `/api/displays*`) are back; WiFi setup/rescue
hotspot and Tailscale login QR are removed entirely.

| Stays (same as beta) | Removed |
|---|---|
| Browser displays (`/display?d=N`, `/api/displays*`), Socket.IO live sync, master display 1 locked (cannot be closed or deleted) | WiFi setup + rescue hotspot — entire feature (`wifi.js`, `/api/wifi/*`, `/api/hotspot`, watchdog) |
| Settings web UI, photo library + folder filters, current-photo control, playback settings | Tailscale login QR — entire feature (binary discovery, login routes) |
| USB auto-import, tag-drop hard links, SMB/account password change, designer status marks, power buttons, beta enrollment | Built-in input lock (`/api/system/inputs*`) and TLS (`tls.js`, HTTPS listener) |

Plain HTTP server on port 80 (`$PORT` overrides; binding :80 needs admin/root — the
frame's systemd service runs elevated). A generic QR endpoint
(`/api/qr?text=...`) stays — beta's WiFi/Tailscale pages were its only
consumers, but `/display`'s empty-library import-guide overlay still uses it.

## Run from source

```bash
npm install
node server.js          # http://localhost:80/     (set PORT=... for dev; binding :80 needs admin)
```

Photos are placed in `photos/` by file copy / network share — there is no web
upload. The settings UI reads and writes `settings.json`, `current.json` and
the admin files next to the server. Displays open at `/display?d=2`, `d=3`, …;
each can mirror or run its own photo settings.

## Build a standalone binary with pkg

The pinned invocation (plain `pkg . --targets …` fails on this toolchain — see
the commit history):

```bash
npx pkg . --targets node24-win-x64 --no-bytecode --public-packages "*" --public
# repeat for: node24-linux-x64, node24-macos-x64, node24-macos-arm64
```

Binaries land in `dist/` (gitignored). State (`settings.json`, `photos/`) is
written next to the executable.

- **macOS**: Gatekeeper quarantine may require ad-hoc signing once per binary:
  `codesign --sign - photo-frame-macos-<arch>`
- **Linux**: `chmod +x photo-frame-linux-x64` if downloaded from a release.

## Beta enrollment

Flip "Enrolled in the beta channel" in Frame options (`?admin=true` unlocks
the control) — the server writes `BETA_MODE=1` to `.env` + the legacy `.beta`
marker, and reboots a Linux frame 5 s later (sudo-gated; other OSes get no
reboot scheduled).
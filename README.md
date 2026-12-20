# Photo Frame — server-only build (Windows 11 / macOS / Linux)

Cross-platform config-server build of the Digital Photo Frame app: **full beta
parity minus the two frame-hardware pieces** — there is no browser display
(`/display` + `/api/displays*`) and no built-in input lock. Everything else
behaves exactly like beta.

| Stays (same as beta) | Removed / Linux-only |
|---|---|
| WiFi setup + rescue hotspot, Tailscale login QR, USB auto-import, tag-drop hard links, SMB/account password change, designer status marks, power buttons, beta enrollment, playback settings | Browser displays (`/display?d=N`, `/api/displays*`) — no kiosk here |
| Settings web UI, photo library + folder filters, current-photo control | Built-in input lock (`/api/system/inputs*`) — the frame is a config box |
| Plain-HTTP server on port 3737 | TLS (`tls.js`), Socket.IO broadcast layer (UI polls instead) |
| | Windows/macOS: nmcli WiFi status-only; rescue-hotspot watchdog, USB import and tag-drop Linux-only; tailscale install-on-demand Linux-only |

## Run from source

```bash
npm install
node server.js          # http://localhost:3737/   (set PORT=... to override)
```

Photos are placed in `photos/` by file copy / network share — there is no web
upload. The settings UI reads and writes `settings.json`, `current.json` and
the admin files next to the server.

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
- Port 443 needs root; the server defaults to 3737 precisely for that reason.

## Beta enrollment

Flip "Enrolled in the beta channel" in Frame options (`?admin=true` unlocks
the control) — the server writes `BETA_MODE=1` to `.env` + the legacy `.beta`
marker, and reboots a Linux frame 5 s later (sudo-gated; other OSes get no
reboot scheduled).

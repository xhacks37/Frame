# Windows installer

One double-click setup for the Photo Frame desktop app. The wizard asks:

1. **Where should Photo Frame go?** (default `%ProgramFiles64%\Photo Frame`)
2. **Where should your photos go?** (default `<install dir>\photos`, any absolute path on this PC or a UNC share)
3. It then installs the app, registers the **PhotoFrame** Windows service, starts it, and lets inbound access through the firewall — all in one run.

The chosen photo library is handed to the service as its `PHOTOFRAME_PHOTOS_DIR` environment value (`server.js` reads that name, with a fallback next to the exe), and the uninstaller reads it back from `HKLM\Services\PhotoFrame` so uninstalls never orphan or delete the library folder.

## Build

From this directory, with NSIS 3.x installed (tested against 3.13):

```bat
:: full build - requires admin at install time, registers the service
makensis photoframe.nsi

:: self-test build - compiles and installs to a scratch dir without admin;
:: the service step will warn (expected in this mode)
makensis -DTESTMODE=1 photoframe.nsi
```

`..\dist\photo-frame-win-x64.exe` must exist first (build it with `node-standalone-binaries`/pkg). Output: `photo-frame-setup.exe`.

## Files

| file | role |
|---|---|
| `photoframe.nsi` | main script: version defines, pages, section includes |
| `defines.nsh` | MUI2 + plugin includes, shared defines, scratch vars |
| `photos-page.nsh` | "Where should your photos go?" custom nsDialogs page |
| `install-section.nsh` | copies files, generates/runs `pf-setup.ps1`, writes ARK key, firewall rule |
| `uninstall-section.nsh` | stops/deletes service + rule, protects the photos folder, removes tree |

At install time NSIS generates two PowerShell scripts into `$PLUGINSDIR`:

- `pf-setup.ps1` — reads `pf-params.txt` (the wizard's choices: photos dir + install dir), validates/creates the photos folder, `sc.exe create/config`s the service, writes its `Environment`, starts it and waits for RUNNING.
- `pf-readphotos.ps1` (uninstall only) — prints the recorded photos folder from the service key so the uninstaller can move it to the desktop before removing the tree.

Exit codes of `pf-setup.ps1`: `0` ok, `1` params unreadable, `2` relative path rejected, `3` folder could not be created, `4` service command failed, `5` service never reached RUNNING. A non-zero result warns, rolls back the install tree and stops.

## Uninstall behavior

- Stops + deletes the service, firewall rule and registry entry (best effort).
- If the photos folder lives **inside** the install tree it is moved to `%USERPROFILE%\Desktop\Photo Frame photos` first; folders outside the tree are untouched as user data. If that move fails, a warning appears and the install tree is left in place (never deleted with a library inside).

## Notes

- The service runs elevated by design (the frame's services do); plain HTTP on port 80.
- `TESTMODE` drops `RequestExecutionLevel` to `user` so the whole wizard can be smoke-tested without admin rights; normal builds keep `admin`.
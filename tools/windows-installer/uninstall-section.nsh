; Section Uninstall - removes the service, firewall rule, registry entry and
; files, while protecting the photos folder the user chose at install time.
; Included by photoframe.nsi after the install section.

Section Uninstall
  ; ---- stop and delete the service (best effort) -----------------------------
  InitPluginsDir
  nsExec::Exec '"$SYSDIR\sc.exe" stop "${SVCNAME}"'
  Pop $0   ; result ignored - it may already be gone
  ; Give a stopped service a moment to release its files before we remove them.
  Sleep 1500
  nsExec::Exec '"$SYSDIR\sc.exe" delete "${SVCNAME}"'
  Pop $0

  ; ---- firewall rule ----------------------------------------------------------
  nsExec::Exec '"$WINDIR\system32\netsh.exe" advfirewall firewall delete rule name="${FW_RULE}"'
  Pop $0

  ; ---- Add/Remove Programs entry ------------------------------------------------
  DeleteRegKey HKLM "${UNINST_KEY}"

  ; ---- protect the photos folder ---------------------------------------------
  ; A generated PowerShell script reads the folder recorded on the service
  ; (service Environment, PHOTOFRAME_PHOTOS_DIR) or falls back to the default
  ; <install tree>\photos, then moves it out of the install tree when it lives
  ; inside it so RMDir below cannot take the library with it. It prints one
  ; status word on stdout: MOVED / NOFOLDER / OUTSIDE (all fine to continue)
  ; or FAILED (nothing may be removed). The install directory travels through a
  ; params file so any characters are safe.
  FileOpen $PFParams "$PLUGINSDIR\pf-uninstall-params.txt" w
  FileWrite $PFParams "$INSTDIR$\r$\n"
  FileClose $PFParams

  ; ---- generated PowerShell helper -------------------------------------------
  ; No double quotes anywhere in the generated script (single quotes and
  ; concatenation only), so every line can be written with a double-quoted
  ; FileWrite: $$ = literal $, $\r$\n = CRLF. ${SVCNAME} expands at compile time.
  FileOpen $PFSetup "$PLUGINSDIR\pf-movephotos.ps1" w

  FileWrite $PFSetup "# Photo Frame uninstall helper, generated on every uninstall run.$\r$\n"
  FileWrite $PFSetup "# Reads the photos folder recorded for the service environment (or falls back$\r$\n"
  FileWrite $PFSetup "# to <install tree>\photos), then moves it out of the install tree when it lives$\r$\n"
  FileWrite $PFSetup "# inside it so RMDir cannot take the library with it. Prints one status word:$\r$\n"
  FileWrite $PFSetup "#   MOVED    - folder was moved to the desktop Photo Frame photos folder$\r$\n"
  FileWrite $PFSetup "#   NOFOLDER - nothing exists at the location (continue is safe)$\r$\n"
  FileWrite $PFSetup "#   OUTSIDE  - folder lives outside the install tree; left untouched$\r$\n"
  FileWrite $PFSetup "#   FAILED   - could not move it out safely; leave the install tree alone.$\r$\n"
  FileWrite $PFSetup "$\r$\n"
  FileWrite $PFSetup "$$lines = @(Get-Content -LiteralPath '$PLUGINSDIR\pf-uninstall-params.txt' -Encoding Default -ErrorAction SilentlyContinue)$\r$\n"
  FileWrite $PFSetup "if ($$lines.Count -lt 1) { Write-Output 'FAILED'; exit 0 }$\r$\n"
  FileWrite $PFSetup "$$installDir = $$lines[0].Trim()$\r$\n"
  FileWrite $PFSetup "$\r$\n"
  FileWrite $PFSetup "# The recorded location comes from the service environment; if nothing was ever$\r$\n"
  FileWrite $PFSetup "# stored there, fall back to the default folder inside the install tree.$\r$\n"
  FileWrite $PFSetup "$$photosDir = $$null$\r$\n"
  FileWrite $PFSetup "try {$\r$\n"
  FileWrite $PFSetup "    $$props = Get-ItemProperty -Path ('HKLM:\SYSTEM\CurrentControlSet\Services\' + '${SVCNAME}') -Name 'Environment' -ErrorAction SilentlyContinue$\r$\n"
  FileWrite $PFSetup "    if ($$props) {$\r$\n"
  FileWrite $PFSetup "        foreach ($$entry in @($$props.Environment)) {$\r$\n"
  FileWrite $PFSetup "            if ($$entry -like 'PHOTOFRAME_PHOTOS_DIR=*') { $$photosDir = $$entry.Substring(22); break }$\r$\n"
  FileWrite $PFSetup "        }$\r$\n"
  FileWrite $PFSetup "    }$\r$\n"
  FileWrite $PFSetup "} catch {$\r$\n"
  FileWrite $PFSetup "}$\r$\n"
  FileWrite $PFSetup "if (-not $$photosDir) { $$photosDir = Join-Path $$installDir 'photos' }$\r$\n"
  FileWrite $PFSetup "$\r$\n"
  FileWrite $PFSetup "# Nothing there? Then there is nothing to protect.$\r$\n"
  FileWrite $PFSetup "if (-not (Test-Path -LiteralPath $$photosDir)) { Write-Output 'NOFOLDER'; exit 0 }$\r$\n"
  FileWrite $PFSetup "$\r$\n"
  FileWrite $PFSetup "# Is it inside the install tree? Compare normalised paths case-insensitively.$\r$\n"
  FileWrite $PFSetup "$$child = $$photosDir.TrimEnd('\\')$\r$\n"
  FileWrite $PFSetup "$$parent = $$installDir.TrimEnd('\\')$\r$\n"
  FileWrite $PFSetup "if ($$child.ToLower().StartsWith($$parent.ToLower() + '\' )) {$\r$\n"
  FileWrite $PFSetup "    $$dest = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Photo Frame photos'$\r$\n"
  FileWrite $PFSetup "    if (Test-Path -LiteralPath $$dest) { Write-Output 'FAILED'; exit 0 }$\r$\n"
  FileWrite $PFSetup "    try {$\r$\n"
  FileWrite $PFSetup "        Move-Item -LiteralPath $$photosDir -Destination $$dest -Force$\r$\n"
  FileWrite $PFSetup "        Write-Output 'MOVED'; exit 0$\r$\n"
  FileWrite $PFSetup "    } catch {$\r$\n"
  FileWrite $PFSetup "        Write-Output 'FAILED'; exit 0$\r$\n"
  FileWrite $PFSetup "    }$\r$\n"
  FileWrite $PFSetup "} else {$\r$\n"
  FileWrite $PFSetup "    Write-Output 'OUTSIDE'; exit 0$\r$\n"
  FileWrite $PFSetup "}$\r$\n"
  FileClose $PFSetup

  nsExec::ExecToStack '"$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\pf-movephotos.ps1"'
  Pop $0   ; exit code (unused - the status word on stdout decides)
  Pop $UnPhotosDir

  ${If} $UnPhotosDir == "FAILED"
    StrCpy $PFWarnMsg "The photo library could not be moved out of the install tree - it has been left where it is and the install folder was kept."
    ; Silent installs must never block on a dialog nobody can see (hangs under /S).
    ${If} ${Silent}
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$PFWarnMsg"
    ${EndIf}
  ${ElseIf} $UnPhotosDir == ""
    ; Nothing printed (the script itself could not run): leave the tree alone.
    StrCpy $PFWarnMsg "The photo library protection step could not run - the install folder has been kept."
    ; Silent installs must never block on a dialog nobody can see (hangs under /S).
    ${If} ${Silent}
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$PFWarnMsg"
    ${EndIf}
  ${EndIf}

  ; ---- remove the rest of the install tree ------------------------------------
  ${If} $UnPhotosDir <> "FAILED"
    RMDir /r "$INSTDIR"
  ${EndIf}

  ; Best-effort cleanup of the start menu shortcut.
  Delete "$SMPROGRAMS\${APPNAME}.lnk"

SectionEnd
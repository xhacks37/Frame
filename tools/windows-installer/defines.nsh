; Photo Frame Windows installer - shared defines. Included from photoframe.nsi,
; install-section.nsh and uninstall-section.nsh.
;
; Compile normally (elevated, registers the service):  makensis.exe photoframe.nsi
; Compile self-test mode (no admin needed, no service): makensis.exe -DTESTMODE=1 photoframe.nsi

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

; ---- identity --------------------------------------------------------------
Name "${APPNAME}"
Unicode True
; Default install location; self-test mode installs to a scratch directory
; instead so non-admin TESTMODE builds stay fully testable.
!ifdef TESTMODE
  InstallDir "$TEMP\PhotoFrameSelfTest"
!else
  InstallDir "$PROGRAMFILES64\${APPNAME}"
!endif
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APPNAME}"
VIAddVersionKey "FileDescription" "${APPNAME} Windows installer"
VIAddVersionKey "FileVersion" "${VERSION}.0"
VIAddVersionKey "LegalCopyright" "(c) 2026 Rhea - personal use"

; Elevation: needed to register the PhotoFrame service. Self-test mode installs
; to a scratch directory without any admin rights, so drop that requirement in
; TESTMODE builds (the last declaration wins).
RequestExecutionLevel admin
!ifdef TESTMODE
  RequestExecutionLevel user
!endif

; Service account name as registered in SCM, plus the friendly display name
; shown in services.msc. The service binary receives PHOTOFRAME_PHOTOS_DIR via
; its Environment value, so server.js picks up the configured library location
; (and the uninstaller can read it back from HKLM\Services\PhotoFrame when it
; needs to).
!define SVCNAME      "PhotoFrame"
!define SVCDISPLAY   "Photo Frame service"

; The registry key Add/Remove Programs reads (written by install-section.nsh).
!define UNINST_KEY   "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\${APPNAME}"

; Firewall rule the installer adds for inbound access to the server.
!define FW_RULE      "Photo Frame server"

; ---- photos folder wizard page ----------------------------------------------
; The user picks the location of their photo library on a custom page between
; the install directory and the install files. Whatever is typed there is
; recorded by the OnChange callback into $PhotosSel (photos-page.nsh), which
; the "Install" section later hands to the service as its PHOTOFRAME_PHOTOS_DIR
; environment value (server.js reads that name, see server.js line ~42).
!define PFBUILDSTR "v5.3"

Var PhotosSel      ; path collected from the custom page
Var PhotosEdit     ; nsDialogs handle of the path input box

; Shared scratch handles/flags used by install-section.nsh and uninstall-section.nsh.
Var PFParams     ; handle of the file carrying the wizard's choices to setup scripts
Var PFSetup      ; handle of a generated PowerShell script file (install/uninstall)
Var PFWarnMsg    ; warning text shown when a setup step fails during install
Var UnPhotosDir  ; photos folder found at uninstall time (or fallback default)
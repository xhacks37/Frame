; Photo Frame Windows installer - main script.
;
; Build (elevated, registers the service):  makensis.exe photoframe.nsi
; Self-test build (no admin needed):        makensis.exe -DTESTMODE=1 photoframe.nsi

!define APPNAME "Photo Frame"
!define OUTFILE "photo-frame-setup.exe"
!define VERSION "1.2.0"
!define EXE   "photo-frame-win-x64.exe"

; The setup exe lands next to the packaged app binary (release artifacts together).
OutFile "..\..\dist\${OUTFILE}"

; Shared defines + MUI includes (defines.nsh needs these first).
!include "defines.nsh"

; ---- wizard pages -------------------------------------------------------------
!define MUI_WELCOMEPAGE_TITLE "Photo Frame Setup"

!include "photos-page.nsh"             ; PFPhotosDirCreate / PFPhotosDirChanged

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY       ; "Where should Photo Frame go?"
Page custom PFPhotosDirCreate          ; "Where should your photos go?" (photos-page.nsh)
!insertmacro MUI_PAGE_INSTFILES

; Language last, per the MUI macro ordering warnings.
!insertmacro MUI_LANGUAGE "English"

; ---- sections ------------------------------------------------------------------
!include "install-section.nsh"         ; Section "Install"
!include "uninstall-section.nsh"       ; Section Uninstall
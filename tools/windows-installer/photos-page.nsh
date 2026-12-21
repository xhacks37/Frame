; Photo Frame Windows installer - the "Where are your photos?" wizard page.
; inserted between the install directory and the install files pages by
; photoframe.nsi:   Page custom PFPhotosDirCreate
; (defines.nsh is included once, by photoframe.nsi, before this file)
;
; DEBUG BUILD NOTE: every step appends a marker line to
; %TEMP%\pf-install-debug.log (append mode). Remove all log lines once the
; install issue is solved.
;
; v4 fix (crash at first nsDialogs::CreateControl, A1-only log, 6 identical
; reports from Rhea's machine, WER fault offset 0x1a92 in nsDialogs.dll):
;  - this page now calls "nsDialogs::Create 1018" + Pop FIRST, before any
;    CreateControl - exactly like every official nsDialogs custom page
;    (Examples/nsDialogs/welcome.nsi::nsDialogsDirectory) and MUI's own
;    Welcome/Finish pages. The plugin's globals (g_dialog.controls etc.) are
;    only valid after a successful Create; v3 jumped straight to CreateControl
;    on state left over from MUI's never-destroyed Welcome dialog, and the
;    first control store then hit stale/freed memory and crashed.
;
; v3 fixes vs v2 (crash at first nsDialogs::CreateControl, A1-only log):
;  - every CreateControl call is a SINGLE physical line (no "\" continuation)
;  - every CreateControl handle is popped off NSIS's stack right after it is
;    created (nsDialogs pushes each one; leaving them there unbalances the stack)

Var PFLogF

Function PFPhotosDirCreate
  FileOpen $PFLogF "$TEMP\pf-install-debug.log" "a"
  FileWrite $PFLogF "== page-create start == build=${PFBUILDSTR} time=${__DATE__}/${__TIME__} exe=$EXEDIR$\r$\n"

  ; v4: create this page's own dialog container BEFORE any control, exactly
  ; like every official nsDialogs custom page (Examples/nsDialogs/welcome.nsi
  ; ::nsDialogsDirectory) and MUI's Welcome/Finish pages. Skipping it leaves
  ; the plugin's globals stale from MUI's never-destroyed Welcome dialog, and
  ; the first CreateControl then crashes inside nsDialogs.dll (WER offset
  ; 0x1a92 - the faulting store into the controls array).
  FileWrite $PFLogF "A0 creating dialog container (Create 1018)$\r$\n"
  nsDialogs::Create 1018
  Pop $0
  FileWrite $PFLogF "A0b Create handle=$0$\r$\n"

  ; Default to <install location>\photos - the install directory page has
  ; already populated $INSTDIR before this page is shown.
  StrCpy $PhotosSel "$INSTDIR\photos"

  ; Question text
  FileWrite $PFLogF "A1 creating STATIC#1 ('$PhotosSel')$\r$\n"
  nsDialogs::CreateControl STATIC ${WS_VISIBLE}|${WS_CHILD}|${WS_CLIPSIBLINGS} 0 20 16 -40 20 "Where should Photo Frame store your photos?"
  Pop $0
  FileWrite $PFLogF "A2 done STATIC#1$\r$\n"

  ; One line of guidance
  FileWrite $PFLogF "A3 creating STATIC#2$\r$\n"
  nsDialogs::CreateControl STATIC ${WS_VISIBLE}|${WS_CHILD}|${WS_CLIPSIBLINGS} 0 20 48 -40 36 "Leave it as-is, or type any folder on this PC. Photo Frame will create it if it is not there yet."
  Pop $0
  FileWrite $PFLogF "A4 done STATIC#2$\r$\n"

  ; The input box itself
  FileWrite $PFLogF "A5 creating EDIT$\r$\n"
  nsDialogs::CreateControl EDIT ${WS_VISIBLE}|${WS_CHILD}|${WS_CLIPSIBLINGS}|${ES_AUTOHSCROLL}|${WS_TABSTOP} ${WS_EX_CLIENTEDGE} 20 95 -40 18 "$PhotosSel"
  Pop $PhotosEdit
  FileWrite $PFLogF "A6 after Pop HWND=$PhotosEdit$\r$\n"

  ; The box is prefilled with a valid path, so enable Next right away; the
  ; OnChange callback keeps it in sync once the user starts editing.
  FileWrite $PFLogF "A7 GetFunctionAddress$\r$\n"
  GetFunctionAddress $0 PFPhotosDirChanged
  FileWrite $PFLogF "A8 fn=$0$\r$\n"
  FileWrite $PFLogF "A9 nsDialogs::OnChange$\r$\n"
  nsDialogs::OnChange $PhotosEdit $0
  FileWrite $PFLogF "A10 OnChange registered; HWNDPARENT=$HWNDPARENT$\r$\n"

  ; Give the edit initial focus (standard NSIS custom-page idiom)
  SendMessage $HWNDPARENT ${WM_NEXTDLGCTL} $PhotosEdit 1
  FileWrite $PFLogF "A11 WM_NEXTDLGCTL sent$\r$\n"

  FileWrite $PFLogF "A12 nsDialogs::Show$\r$\n"
  nsDialogs::Show
FunctionEnd

; Runs on every keystroke in the input box. An empty box keeps Next disabled so
; the wizard can never advance without a location; anything else is remembered
; as the photos folder and Next is re-enabled. Validity of the path itself is
; enforced by the pf-mkdir batch at install time, so nothing to check here.
Function PFPhotosDirChanged
  ; nsDialogs pushes the control's HWND onto the stack when it calls us;
  ; leaving it there corrupts the stack on every event - must be popped.
  Pop $0
  FileWrite $PFLogF "B0 OnChange fired$\r$\n"
  ; Length of what is currently in the box
  System::Call "user32::GetWindowTextLengthW(p$PhotosEdit).r0"   ; $0 = length

  ${If} $0 == "0"
    ; nothing typed yet - keep Next disabled
    FileWrite $PFLogF "B1 empty -> disable Next$\r$\n"
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 0
  ${Else}
    ; remember the typed path and enable Next
    System::Call "user32::GetWindowTextW(p$PhotosEdit,t.r1,i${NSIS_MAX_STRLEN})"   ; $1 = text
    StrCpy $PhotosSel $1
    FileWrite $PFLogF "B2 got text: $PhotosSel$\r$\n"
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 1
  ${EndIf}
  FileWrite $PFLogF "B3 done$\r$\n"
FunctionEnd
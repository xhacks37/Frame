; Photo Frame Windows installer - the "Where are your photos?" wizard page.
; inserted between the install directory and the install files pages by
; photoframe.nsi:   Page custom PFPhotosDirCreate
; (defines.nsh is included once, by photoframe.nsi, before this file)

Function PFPhotosDirCreate
  ; Default to <install location>\photos - the install directory page has
  ; already populated $INSTDIR before this page is shown.
  StrCpy $PhotosSel "$INSTDIR\photos"

  ; Question text
  nsDialogs::CreateControl STATIC ${WS_VISIBLE}|${WS_CHILD}|${WS_CLIPSIBLINGS} \
    0 20 16 -40 20 "Where should Photo Frame store your photos?"

  ; One line of guidance
  nsDialogs::CreateControl STATIC ${WS_VISIBLE}|${WS_CHILD}|${WS_CLIPSIBLINGS} \
    0 20 48 -40 36 "Leave it as-is, or type any folder on this PC. Photo Frame will create it if it is not there yet."

  ; The input box itself
  nsDialogs::CreateControl EDIT ${WS_VISIBLE}|${WS_CHILD}|${WS_CLIPSIBLINGS}|${ES_AUTOHSCROLL}|${WS_TABSTOP} \
    ${WS_EX_CLIENTEDGE} 20 95 -40 18 "$PhotosSel"
  Pop $PhotosEdit

  ; The box is prefilled with a valid path, so enable Next right away; the
  ; OnChange callback keeps it in sync once the user starts editing.
  GetFunctionAddress $0 PFPhotosDirChanged
  nsDialogs::OnChange $PhotosEdit $0
  SendMessage $HWNDPARENT ${WM_NEXTDLGCTL} $PhotosEdit 1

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
  ; Length of what is currently in the box
  System::Call "user32::GetWindowTextLengthW(p$PhotosEdit).r0"   ; $0 = length

  ${If} $0 == "0"
    ; nothing typed yet - keep Next disabled
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 0
  ${Else}
    ; remember the typed path and enable Next
    System::Call "user32::GetWindowTextW(p$PhotosEdit,t.r1,i${NSIS_MAX_STRLEN})"   ; $1 = text
    StrCpy $PhotosSel $1
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 1
  ${EndIf}
FunctionEnd
; Explorer integration: the preview pane / thumbnails (PdfPreview.dll) and
; Windows Search's text filter (PdfFilter.dll). They register for the
; current user (HKCU), like SumatraPDF's own installer does.
!macro NSIS_HOOK_POSTINSTALL
  ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\PdfPreview.dll"'
  ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\PdfFilter.dll"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ExecWait '"$SYSDIR\regsvr32.exe" /u /s "$INSTDIR\PdfPreview.dll"'
  ExecWait '"$SYSDIR\regsvr32.exe" /u /s "$INSTDIR\PdfFilter.dll"'
!macroend

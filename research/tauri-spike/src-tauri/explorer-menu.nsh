!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\Directory\shell\AIO.OpenFolder" "" "Open with AIO"
  WriteRegStr HKCU "Software\Classes\Directory\shell\AIO.OpenFolder" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\AIO.OpenFolder\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --open-folder "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\AIO.OpenFolder" "" "Open with AIO"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\AIO.OpenFolder" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe"'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\AIO.OpenFolder\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --open-folder "%V"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\AIO.OpenFolder"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\AIO.OpenFolder"
!macroend

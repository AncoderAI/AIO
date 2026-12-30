; Probe only the selected installation. Never truncate a file or kill a process.
!include FileFunc.nsh
!macro AIO_WaitForRuntime file label access
  StrCpy $0 "$INSTDIR\probe-sidecar\${file}"
  aio_retry_${label}:
    StrCpy $1 20
  aio_check_${label}:
    ; FILE_SHARE_READ, OPEN_EXISTING. Only missing files/paths are safe to skip.
    System::Call 'kernel32::CreateFileW(w r0, i ${access}, i 1, p 0, i 3, i 0, p 0) p .r2 ?e'
    Pop $3
    StrCmp $2 -1 0 aio_close_${label}
    StrCmp $3 2 aio_ready_${label}
    StrCmp $3 3 aio_ready_${label}
    Sleep 250
    IntOp $1 $1 - 1
    StrCmp $1 0 0 aio_check_${label}
    DetailPrint "Cannot access $0 (Windows error $3)"
    IfSilent aio_cancel_${label}
    ClearErrors
    ${GetOptions} $CMDLINE "/P" $2
    IfErrors 0 aio_cancel_${label}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Cannot access $0 (Windows error $3).$\r$\nClose AIO and its background tasks, check permissions, then retry." /SD IDCANCEL IDRETRY aio_retry_${label}
  aio_cancel_${label}:
    SetErrorLevel 2
    Quit
  aio_close_${label}:
    System::Call 'kernel32::CloseHandle(p r2)'
  aio_ready_${label}:
!macroend

!macro AIO_CheckRuntime access
  Push $0
  Push $1
  Push $2
  Push $3
  !insertmacro AIO_WaitForRuntime "node.exe" node ${access}
  !insertmacro AIO_WaitForRuntime "aio-terminal-host.exe" terminal ${access}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; Tauri's reinstall page can invoke the old uninstaller before PREINSTALL.
; Register a nonvisual page first. /S skips both pages and uses PREINSTALL.
Page custom AIO_CheckPreviousRuntime
Function AIO_CheckPreviousRuntime
  Push $INSTDIR
  Push $0
  ClearErrors
  ${GetOptions} $CMDLINE "/UPDATE" $0
  IfErrors 0 done ; Tauri updates in place without uninstalling
  ReadRegStr $INSTDIR HKCU "Software\ancoder\AIO" ""
  StrCmp $INSTDIR "" done
  !insertmacro AIO_CheckRuntime 0x40010000 ; GENERIC_WRITE | DELETE
  done:
  Pop $0
  Pop $INSTDIR
  ClearErrors
  Abort ; skip this page
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ; Let Tauri coordinate shutdown before waiting for its child processes.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro AIO_CheckRuntime 0x40000000 ; GENERIC_WRITE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro AIO_CheckRuntime 0x00010000 ; DELETE
!macroend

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

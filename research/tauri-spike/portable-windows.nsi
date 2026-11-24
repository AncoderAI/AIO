Unicode true
Name "AIO"
Icon "${AIO_ICON}"
OutFile "${AIO_OUTPUT}"
RequestExecutionLevel user
SilentInstall silent
SetCompressor /SOLID lzma

Section
    InitPluginsDir
    SetOutPath "$PLUGINSDIR\AIO"
    File "${AIO_PAYLOAD}\ancoder-tauri-spike.exe"
    File /r "${AIO_PAYLOAD}\probe-sidecar"
    ClearErrors
    ExecWait '"$OUTDIR\ancoder-tauri-spike.exe"' $0
    IfErrors launch_failed
    SetErrorLevel $0
    Goto done

launch_failed:
    MessageBox MB_OK|MB_ICONSTOP "AIO could not be started."
    SetErrorLevel 1
done:
    SetOutPath "$EXEDIR"
SectionEnd

Unicode true

; Portico runs as the person who installs it: it installs per-user under
; %LOCALAPPDATA%\Programs\Portico Media Server, starts when they sign in to Windows
; from HKCU\...\Run so it reads the media their own account can (their folders and
; signed-in network shares), and keeps its data in %LOCALAPPDATA%\Portico. Installing
; per-user requires no administrator rights, so silent (/S) auto-updates complete
; unattended with zero UAC prompts.
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define PRODUCT_NAME "Portico Media Server"
!define PRODUCT_PUBLISHER "Justin Ehler"
!define PRODUCT_WEB_SITE "https://getportico.tv"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Portico Media Server"

Name "${PRODUCT_NAME}"
Icon "portico.ico"
UninstallIcon "portico.ico"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Portico Media Server"
InstallDirRegKey HKCU "Software\Portico Media Server" "InstallDir"

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

; Ends every running copy of the installed program, and waits until it has gone: Windows keeps
; a running program's files locked. Requests a graceful shutdown first (the server's per-PID
; stop event, plus WM_CLOSE via CloseMainWindow and taskkill without /F for older versions)
; and waits up to 15 seconds so the server can flush SQLite and close cleanly, before falling
; back to Stop-Process -Force. $INSTDIR is passed via PORTICO_INSTDIR rather than interpolated
; into PowerShell source. The program's path comes from CIM: this installer is 32-bit, and a
; 32-bit PowerShell gets no Path from Get-Process for a 64-bit program.
!macro StopPortico
  Push $0
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTICO_INSTDIR", t r0)'
  Pop $0
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if (-not $$env:PORTICO_INSTDIR) { exit 1 }; $$exe = [IO.Path]::GetFullPath([IO.Path]::Combine($$env:PORTICO_INSTDIR, 'portico-server.exe')); $$ids = @(Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq $$exe | ForEach-Object ProcessId); if (-not $$ids) { exit 0 }; $$tk = Join-Path $$env:SystemRoot 'System32\taskkill.exe'; foreach ($$id in $$ids) { $$p = Get-Process -Id $$id -ErrorAction SilentlyContinue; $$names = @('Local\PorticoServerStop-' + $$id); if ($$p) { $$names += ('Session\' + $$p.SessionId + '\PorticoServerStop-' + $$id) }; foreach ($$name in $$names) { try { $$ev = [System.Threading.EventWaitHandle]::OpenExisting($$name); $$null = $$ev.Set(); $$ev.Dispose(); break } catch {} }; if ($$p) { $$null = $$p.CloseMainWindow() }; & $$tk /PID $$id 2>$$null | Out-Null }; foreach ($$i in 1..15) { if (-not (Get-Process -Id $$ids -ErrorAction SilentlyContinue)) { exit 0 }; Start-Sleep 1 }; Stop-Process -Id $$ids -Force -ErrorAction SilentlyContinue; foreach ($$i in 1..15) { if (-not (Get-Process -Id $$ids -ErrorAction SilentlyContinue)) { exit 0 }; Start-Sleep 1 }; exit 1"`
  Pop $2
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTICO_INSTDIR", i 0)'
!macroend

Section "Install"
  SetShellVarContext current
  ; Best-effort cleanup of a legacy Windows service from earlier machine-wide installs.
  ; Non-admin users lack service control rights, so any failure is ignored cleanly.
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop PorticoMediaServer'
  Pop $2
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete PorticoMediaServer'
  Pop $2
  !insertmacro StopPortico
  StrCmp $2 "0" stopped
  MessageBox MB_ICONSTOP "Portico could not stop. Installation files have been left in place." /SD IDOK
  SetErrorLevel 1
  Abort
stopped:
  ; Remove stale bundled web, media tools, license trees, and update scratch folders before extracting.
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\third_party"
  RMDir /r "$INSTDIR\licenses"
  RMDir /r "$INSTDIR\.portico-update-new"
  RMDir /r "$INSTDIR\.portico-update-prev"
  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*"
  WriteRegStr HKCU "Software\Portico Media Server" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "URLInfoAbout" "${PRODUCT_WEB_SITE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  ; Start at each sign-in for the current user. Settings > Apps > Startup can turn it off.
  WriteRegStr HKCU "${RUN_KEY}" "${PRODUCT_NAME}" '"$INSTDIR\portico-server.exe"'
  CreateDirectory "$SMPROGRAMS\Portico Media Server"
  WriteINIStr "$SMPROGRAMS\Portico Media Server\Portico Media Server.url" "InternetShortcut" "URL" "http://127.0.0.1:32500/"
  CreateShortcut "$SMPROGRAMS\Portico Media Server\Start Portico Media Server.lnk" "$INSTDIR\portico-server.exe"
  ; Start the server now as the current user (portico-server.exe is built with -H windowsgui).
  Exec '"$INSTDIR\portico-server.exe"'
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  !insertmacro StopPortico
  StrCmp $2 "0" stopped
  MessageBox MB_ICONSTOP "Portico could not stop. Installation files have been kept." /SD IDOK
  SetErrorLevel 1
  Abort
stopped:
  DeleteRegValue HKCU "${RUN_KEY}" "${PRODUCT_NAME}"
  RMDir /r "$SMPROGRAMS\Portico Media Server"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "Software\Portico Media Server"
  ; Remove only Portico-owned files and trees so installing into a shared folder
  ; never wipes unrelated user files on uninstall.
  Delete "$INSTDIR\portico-server.exe"
  Delete "$INSTDIR\manifest.json"
  Delete "$INSTDIR\manifest.sig"
  Delete "$INSTDIR\qualification-receipt.json"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\THIRD-PARTY-NOTICES.md"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\third_party"
  RMDir /r "$INSTDIR\licenses"
  RMDir /r "$INSTDIR\.portico-update-new"
  RMDir /r "$INSTDIR\.portico-update-prev"
  RMDir "$INSTDIR"
SectionEnd

Unicode true

; Portico runs as the person who installs it, as Plex does: it starts when they sign in to
; Windows, as them, so it reads the media their own account can (their folders, and network
; shares they have signed in to), and keeps its data in their %LOCALAPPDATA%\Portico. The
; installer needs administrator rights only for Program Files and the firewall rule.
RequestExecutionLevel admin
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
InstallDir "$PROGRAMFILES64\Portico Media Server"
InstallDirRegKey HKLM "Software\Portico Media Server" "InstallDir"

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

; Ends every running copy of the installed program, and waits until it has gone: Windows keeps
; a running program's files. Requests a graceful shutdown first (the server's per-PID stop event,
; plus WM_CLOSE via CloseMainWindow and taskkill without /F for older versions) and waits up to
; 15 seconds so the server can flush SQLite and close cleanly, before falling back to
; Stop-Process -Force. $INSTDIR is passed via PORTICO_INSTDIR rather than interpolated into
; PowerShell source. The program's path comes from CIM: this installer is 32-bit, and a 32-bit
; PowerShell gets no Path from Get-Process for a 64-bit program.
!macro StopPortico
  Push $0
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTICO_INSTDIR", t r0)'
  Pop $0
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if (-not $$env:PORTICO_INSTDIR) { exit 1 }; $$exe = [IO.Path]::GetFullPath([IO.Path]::Combine($$env:PORTICO_INSTDIR, 'portico-server.exe')); $$ids = @(Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq $$exe | ForEach-Object ProcessId); if (-not $$ids) { exit 0 }; $$tk = Join-Path $$env:SystemRoot 'System32\taskkill.exe'; foreach ($$id in $$ids) { $$p = Get-Process -Id $$id -ErrorAction SilentlyContinue; $$names = @('Local\PorticoServerStop-' + $$id); if ($$p) { $$names += ('Session\' + $$p.SessionId + '\PorticoServerStop-' + $$id) }; foreach ($$name in $$names) { try { $$ev = [System.Threading.EventWaitHandle]::OpenExisting($$name); $$null = $$ev.Set(); $$ev.Dispose(); break } catch {} }; if ($$p) { $$null = $$p.CloseMainWindow() }; & $$tk /PID $$id 2>$$null | Out-Null }; foreach ($$i in 1..15) { if (-not (Get-Process -Id $$ids -ErrorAction SilentlyContinue)) { exit 0 }; Start-Sleep 1 }; Stop-Process -Id $$ids -Force -ErrorAction SilentlyContinue; foreach ($$i in 1..15) { if (-not (Get-Process -Id $$ids -ErrorAction SilentlyContinue)) { exit 0 }; Start-Sleep 1 }; exit 1"`
  Pop $2
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTICO_INSTDIR", i 0)'
!macroend

; Writes the Run entry into the interactive desktop user's hive (the owner of explorer.exe, who
; also receives the launched server below) so UAC elevation with a different admin account does
; not split startup registration (admin HKCU) from the running user (interactive explorer.exe).
!macro RegisterInteractiveRun
  Push $0
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTICO_INSTDIR", t r0)'
  Pop $0
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if (-not $$env:PORTICO_INSTDIR) { exit 1 }; $$exe = [IO.Path]::GetFullPath([IO.Path]::Combine($$env:PORTICO_INSTDIR, 'portico-server.exe')); $$val = [char]34 + $$exe + [char]34; $$sid = $$null; $$exp = Get-CimInstance Win32_Process -Filter 'Name=''explorer.exe''' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($$exp) { $$res = Invoke-CimMethod -InputObject $$exp -MethodName GetOwnerSid -ErrorAction SilentlyContinue; if ($$res -and $$res.ReturnValue -eq 0 -and $$res.Sid) { $$sid = $$res.Sid } }; $$path = if ($$sid -and (Test-Path ('Registry::HKEY_USERS\' + $$sid + '\Software\Microsoft\Windows\CurrentVersion'))) { 'Registry::HKEY_USERS\' + $$sid + '\${RUN_KEY}' } else { 'HKCU:\${RUN_KEY}' }; if (-not (Test-Path $$path)) { New-Item -Path $$path -Force | Out-Null }; Set-ItemProperty -Path $$path -Name '${PRODUCT_NAME}' -Value $$val -Type String"`
  Pop $2
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTICO_INSTDIR", i 0)'
!macroend

!macro UnregisterInteractiveRun
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Remove-ItemProperty -Path 'HKCU:\${RUN_KEY}' -Name '${PRODUCT_NAME}' -ErrorAction SilentlyContinue; foreach ($$exp in @(Get-CimInstance Win32_Process -Filter 'Name=''explorer.exe''' -ErrorAction SilentlyContinue)) { $$res = Invoke-CimMethod -InputObject $$exp -MethodName GetOwnerSid -ErrorAction SilentlyContinue; if ($$res -and $$res.ReturnValue -eq 0 -and $$res.Sid) { Remove-ItemProperty -Path ('Registry::HKEY_USERS\' + $$res.Sid + '\${RUN_KEY}') -Name '${PRODUCT_NAME}' -ErrorAction SilentlyContinue } }"`
  Pop $2
!macroend

Section "Install"
  SetShellVarContext all
  ; An install from before 18 Nov 2026 ran Portico as a Windows service: it is removed. Its data
  ; in %ProgramData%\Portico is left where it is.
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
  ; Remove stale bundled web, media tools, and license trees before extracting the new release.
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\third_party"
  RMDir /r "$INSTDIR\licenses"
  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*"
  WriteRegStr HKLM "Software\Portico Media Server" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "URLInfoAbout" "${PRODUCT_WEB_SITE}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Portico Media Server"'
  Pop $2
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="Portico Media Server" dir=in action=allow program="$INSTDIR\portico-server.exe" enable=yes profile=any protocol=TCP localport=32500'
  Pop $2
  StrCmp $2 "0" firewall_set
  MessageBox MB_ICONSTOP "Portico could not add its firewall rule." /SD IDOK
  SetErrorLevel 1
  Abort
firewall_set:
  ; Started at each sign-in, as the interactive desktop user (matching explorer.exe below).
  ; Settings > Apps > Startup can turn it off.
  !insertmacro RegisterInteractiveRun
  CreateDirectory "$SMPROGRAMS\Portico Media Server"
  WriteINIStr "$SMPROGRAMS\Portico Media Server\Portico Media Server.url" "InternetShortcut" "URL" "http://127.0.0.1:32500/"
  CreateShortcut "$SMPROGRAMS\Portico Media Server\Start Portico Media Server.lnk" "$INSTDIR\portico-server.exe"
  ; Started now as well, through Explorer: this installer runs with administrator rights, and
  ; Explorer starts the program with the signed-in owner's ordinary ones, as a sign-in does.
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\portico-server.exe"'
SectionEnd

Section "Uninstall"
  SetShellVarContext all
  !insertmacro StopPortico
  StrCmp $2 "0" stopped
  MessageBox MB_ICONSTOP "Portico could not stop. Installation files have been kept." /SD IDOK
  SetErrorLevel 1
  Abort
stopped:
  !insertmacro UnregisterInteractiveRun
  DeleteRegValue HKCU "${RUN_KEY}" "${PRODUCT_NAME}"
  nsExec::ExecToLog '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Portico Media Server"'
  Pop $2
  RMDir /r "$SMPROGRAMS\Portico Media Server"
  SetShellVarContext current
  RMDir /r "$SMPROGRAMS\Portico Media Server"
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  DeleteRegKey HKLM "Software\Portico Media Server"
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
  RMDir "$INSTDIR"
SectionEnd

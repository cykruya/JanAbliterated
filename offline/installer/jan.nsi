; The installer of JanAbliterated. Everything it needs is in it.
;
;   makensis /DSTAGE=<dir> /DVERSION=0.8.8 /DOUTFILE=<exe> jan.nsi
;
; STAGE is put together by stage.ps1:
;   app\     what goes to the installation directory
;   node\    Node.js 12.20.1, for computers without that of Visual Studio 2019
;   webview2.exe, installer.ico
;
; Command line: /S silent, /AllUsers (default) or /CurrentUser, /D=<directory>

Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2
; Not solid: that would first unpack everything to the temporary directory.
SetCompressor lzma
SetCompressorDictSize 64

!define PRODUCT "JanAbliterated"
!define EXE "JanAbliterated.exe"
!define BUNDLEID "jan.abliterated"
!define KEY "Software\JanAbliterated"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT}"
!define WEBVIEW2 "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define PLUGIN "..\..\src-tauri\plugins\tauri-plugin-agent-tools\src\tools"
!define POWERSHELL "$WINDIR\sysnative\WindowsPowerShell\v1.0\powershell.exe"

; Asks for administrator rights where the account has them, and installs for all
; users then. The choice to install for one user stays on its page.
!define MULTIUSER_EXECUTIONLEVEL Highest
!define MULTIUSER_MUI
!define MULTIUSER_INSTALLMODE_COMMANDLINE
!define MULTIUSER_USE_PROGRAMFILES64
!define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCT}"
!define MULTIUSER_INSTALLMODE_INSTDIR_REGISTRY_KEY "${KEY}"
!define MULTIUSER_INSTALLMODE_INSTDIR_REGISTRY_VALUENAME "InstallDir"
!define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${KEY}"
!define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "InstallMode"

!include MUI2.nsh
!include MultiUser.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include Sections.nsh
!include WinVer.nsh
!include WordFunc.nsh
!include x64.nsh

Name "${PRODUCT}"
OutFile "${OUTFILE}"
BrandingText "${PRODUCT} ${VERSION}"
ShowInstDetails show
ShowUninstDetails show
VIProductVersion "${VERSION}.0"
VIAddVersionKey ProductName "${PRODUCT}"
VIAddVersionKey ProductVersion "${VERSION}"
VIAddVersionKey FileVersion "${VERSION}"
VIAddVersionKey FileDescription "${PRODUCT} (offline)"
VIAddVersionKey LegalCopyright "Apache-2.0"

!define MUI_ICON "${STAGE}\installer.ico"
!define MUI_UNICON "${STAGE}\installer.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${NSISDIR}\Contrib\Graphics\Wizard\nsis3-metro.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${MUI_WELCOMEFINISHPAGE_BITMAP}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_NOAUTOCLOSE
; Through Explorer, which starts it without administrator rights.
!define MUI_FINISHPAGE_RUN "$WINDIR\explorer.exe"
!define MUI_FINISHPAGE_RUN_PARAMETERS '$\"$INSTDIR\${EXE}$\"'
!define MUI_FINISHPAGE_SHOWREADME ""
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(DesktopShortcut)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${STAGE}\app\resources\LICENSE"
!insertmacro MULTIUSER_PAGE_INSTALLMODE
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_COMPONENTS
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro Text name english chinese
  LangString ${name} ${LANG_ENGLISH} "${english}"
  LangString ${name} ${LANG_SIMPCHINESE} "${chinese}"
!macroend
!insertmacro Text DesktopShortcut "Create a desktop shortcut" "创建桌面快捷方式"
!insertmacro Text NeedsWindows10 "JanAbliterated needs 64-bit Windows 10 or later." "JanAbliterated 需要 64 位的 Windows 10 或更高版本。"
!insertmacro Text NoAdmin "This account has no administrator rights, so JanAbliterated can be installed for this account only.$\r$\n$\r$\nTo install it for all users, cancel, right-click the installer and choose $\"Run as administrator$\"." "当前账户没有管理员权限，只能为当前用户安装 JanAbliterated。$\r$\n$\r$\n如需为所有用户安装，请取消，然后右键点击安装程序，选择“以管理员身份运行”。"
!insertmacro Text OtherJan "JanAbliterated $1 is already installed in$\r$\n$2$\r$\n$\r$\nUninstall it first? Chats, settings and models are kept, and this version goes on using them." "电脑上已经安装了 JanAbliterated $1：$\r$\n$2$\r$\n$\r$\n要先卸载它吗？聊天记录、设置和模型都会保留，并由新版本继续使用。"
!insertmacro Text Running "JanAbliterated is running. Close it and go on?" "JanAbliterated 正在运行。要关闭它并继续吗？"
!insertmacro Text StillRunning "Some files of JanAbliterated are still in use. Close JanAbliterated and try again." "JanAbliterated 的部分文件仍被占用。请关闭 JanAbliterated 后重试。"
!insertmacro Text NodeFound "Using the Node.js of Visual Studio 2019" "使用 Visual Studio 2019 自带的 Node.js"
!insertmacro Text NodeInstalled "No Node.js of Visual Studio 2019 found, installing Node.js 12.20.1" "没有找到 Visual Studio 2019 自带的 Node.js，正在安装 Node.js 12.20.1"
!insertmacro Text WebViewFound "WebView2 Runtime found:" "已有 WebView2 运行时："
!insertmacro Text WebViewInstall "Installing WebView2 Runtime 96, this takes a minute..." "正在安装 WebView2 运行时 96，需要一两分钟……"
!insertmacro Text WebViewFailed "WebView2 Runtime could not be installed (code $0). JanAbliterated cannot start without it." "WebView2 运行时安装失败（代码 $0）。没有它，JanAbliterated 无法启动。"
!insertmacro Text SandboxDevices "Letting Git work in the app container..." "正在让 Git 能在沙箱里使用……"
!insertmacro Text UninstallApp "JanAbliterated" "JanAbliterated"
!insertmacro Text UninstallData "User data" "用户数据"
!insertmacro Text UninstallAppText "The program." "程序本身。"
!insertmacro Text UninstallDataText "Chats, settings and the models in JanAbliterated's usual data folder, for your account. The files you imported models from stay." "当前用户的聊天记录、设置，以及默认数据文件夹里的模型。导入模型时所用的原文件不受影响。"

; --- Running copies ---------------------------------------------------------

; Runs one of the scripts next to this file, which take their arguments from the
; environment. $0 is its exit code, or "error" if PowerShell cannot be run.
!macro RunScript name
  !insertmacro RunScriptFrom "." "${name}"
!macroend
!macro RunScriptFrom folder name
  InitPluginsDir
  File "/oname=$PLUGINSDIR\${name}" "${folder}\${name}"
  nsExec::ExecToStack '"${POWERSHELL}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\${name}"'
  Pop $0
  Pop $1
!macroend
!define SetEnv "!insertmacro SetEnv"
!macro SetEnv name value
  System::Call 'kernel32::SetEnvironmentVariable(t "${name}", t "${value}")'
!macroend

!macro CloseJan un
Function ${un}CloseJan
  ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
    Return
  ${EndIf}
  ${SetEnv} JAN_DIR "$INSTDIR"
  ${SetEnv} JAN_CLOSE ""
  !insertmacro RunScript close-jan.ps1
  ${If} $0 != 10
    Return
  ${EndIf}
  MessageBox MB_OKCANCEL|MB_ICONQUESTION "$(Running)" /SD IDOK IDOK +2
    Abort
  retry:
  ${SetEnv} JAN_CLOSE "1"
  !insertmacro RunScript close-jan.ps1
  ${If} $0 == 10
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(StillRunning)" /SD IDCANCEL IDRETRY retry
    Abort
  ${EndIf}
FunctionEnd
!macroend
!insertmacro CloseJan ""
!insertmacro CloseJan "un."

; --- Start ------------------------------------------------------------------

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "$(NeedsWindows10)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  SetRegView 64
  !insertmacro MULTIUSER_INIT
  ${If} $MultiUser.Privileges != "Admin"
  ${AndIf} $MultiUser.Privileges != "Power"
    MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$(NoAdmin)" /SD IDOK IDOK +2
    Quit
  ${EndIf}
FunctionEnd

; An installation in another place, such as one for this user only.
!macro RemoveOther hive
  ReadRegStr $2 ${hive} "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $3 ${hive} "${UNINSTKEY}" "UninstallString"
  ReadRegStr $1 ${hive} "${UNINSTKEY}" "DisplayVersion"
  StrCpy $4 $2 1
  ${If} $4 == '"'
    StrCpy $2 $2 -1 1
  ${EndIf}
  ${If} $2 != ""
  ${AndIf} $2 != $INSTDIR
  ${AndIf} $3 != ""
  ${AndIf} ${FileExists} "$2\uninstall.exe"
    ${If} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION "$(OtherJan)" /SD IDNO IDYES`
      ; _? keeps the uninstaller from going on in a copy of itself, unwaited.
      ExecWait '$3 /S _?=$2'
      Delete "$2\uninstall.exe"
      RMDir "$2"
    ${EndIf}
  ${EndIf}
!macroend

; --- WebView2 ---------------------------------------------------------------

; Leaves the version of the installed runtime in $1, or nothing if there is none
; that is recent enough.
Function FindWebView2
  ReadRegStr $1 HKLM "SOFTWARE\WOW6432Node\${WEBVIEW2}" "pv"
  ${If} $1 == ""
  ${OrIf} $1 == "0.0.0.0"
    ReadRegStr $1 HKCU "SOFTWARE\${WEBVIEW2}" "pv"
  ${EndIf}
  ${VersionCompare} "$1" "96.0.0.0" $2
  ${If} $2 == 2 ; older
    StrCpy $1 ""
  ${EndIf}
FunctionEnd

; --- Installation -----------------------------------------------------------

Section "-Jan"
  !insertmacro RemoveOther HKCU
  ${If} $MultiUser.InstallMode == "AllUsers"
    !insertmacro RemoveOther HKLM
  ${EndIf}
  Call CloseJan

  ; Nothing of an earlier version stays next to the new one.
  RMDir /r "$INSTDIR\resources\bin"
  RMDir /r "$INSTDIR\resources\help"
  RMDir /r "$INSTDIR\resources\mcp"
  RMDir /r "$INSTDIR\resources\models"
  RMDir /r "$INSTDIR\resources\node"
  RMDir /r "$INSTDIR\resources\nsudo"

  SetOutPath "$INSTDIR"
  File /r "${STAGE}\app\*.*"

  CreateDirectory "$INSTDIR\resources\node"
  ${SetEnv} JAN_NODE_PATH "$INSTDIR\resources\node\node-path.txt"
  !insertmacro RunScript find-node.ps1
  ${If} ${FileExists} "$INSTDIR\resources\node\node-path.txt"
    DetailPrint "$(NodeFound)"
  ${Else}
    DetailPrint "$(NodeInstalled)"
    SetOutPath "$INSTDIR\resources\node"
    File /r "${STAGE}\node\*.*"
    SetOutPath "$INSTDIR"
  ${EndIf}

  ; So that Git works in the app container. For one user alone, it takes the switch in
  ; Settings > Shell. The program does without, so that it is no reason to stop.
  ${If} $MultiUser.InstallMode == "AllUsers"
    DetailPrint "$(SandboxDevices)"
    ${SetEnv} JAN_REMOVE ""
    !insertmacro RunScriptFrom "${PLUGIN}" sandbox-devices.ps1
  ${EndIf}

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr SHCTX "${KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr SHCTX "${KEY}" "InstallMode" "$MultiUser.InstallMode"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" '"$INSTDIR\${EXE}"'
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "Based on Jan by Menlo Research"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe" /$MultiUser.InstallMode'
  WriteRegStr SHCTX "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /$MultiUser.InstallMode /S'
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" 1
  SetDetailsPrint none
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  SetDetailsPrint both
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$0"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\${EXE}"
SectionEnd

Section "-WebView2"
  Call FindWebView2
  ${If} $1 != ""
    DetailPrint "$(WebViewFound) $1"
    Return
  ${EndIf}
  retry:
  DetailPrint "$(WebViewInstall)"
  InitPluginsDir
  SetCompress off
  File "/oname=$PLUGINSDIR\webview2.exe" "${STAGE}\webview2.exe"
  SetCompress auto
  ExecWait '"$PLUGINSDIR\webview2.exe" /silent /install' $0
  Delete "$PLUGINSDIR\webview2.exe"
  Call FindWebView2
  ${If} $1 == ""
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(WebViewFailed)" /SD IDCANCEL IDRETRY retry
    SetErrorLevel 3
  ${EndIf}
SectionEnd

Function CreateDesktopShortcut
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\${EXE}"
FunctionEnd

; --- Removal ----------------------------------------------------------------

Function un.onInit
  SetRegView 64
  !insertmacro MULTIUSER_UNINIT
FunctionEnd

Section "un.$(UninstallApp)" UnApp
  SectionIn RO
  Call un.CloseJan
  ; What the switch for the local network has allowed (LOCAL_CONTAINER_SID in
  ; appcontainer.rs). Nothing to do if it was never on.
  nsExec::ExecToStack '"$WINDIR\sysnative\CheckNetIsolation.exe" LoopbackExempt -d -p=S-1-15-2-2221632750-3267513223-766076291-283103708-3899932937-762568719-1329120827'
  Pop $0
  Pop $1
  ; And the task that lets Git work in the app container. It is out of sight, and stays, for
  ; those who are no administrator.
  ${If} ${FileExists} "$WINDIR\sysnative\Tasks\JanAbliterated Sandbox Devices"
    ${SetEnv} JAN_REMOVE "1"
    !insertmacro RunScriptFrom "${PLUGIN}" sandbox-devices.ps1
  ${EndIf}
  RMDir /r "$INSTDIR\resources\bin"
  RMDir /r "$INSTDIR\resources\help"
  RMDir /r "$INSTDIR\resources\mcp"
  RMDir /r "$INSTDIR\resources\models"
  RMDir /r "$INSTDIR\resources\node"
  RMDir /r "$INSTDIR\resources\nsudo"
  Delete "$INSTDIR\resources\LICENSE"
  RMDir "$INSTDIR\resources"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\bun.exe"
  Delete "$INSTDIR\uv.exe"
  Delete "$INSTDIR\${EXE}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  DeleteRegKey SHCTX "${UNINSTKEY}"
  DeleteRegKey SHCTX "${KEY}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT}"
SectionEnd

Section /o "un.$(UninstallData)" UnData
  SetShellVarContext current
  RMDir /r "$APPDATA\${PRODUCT}"
  RMDir /r "$APPDATA\${BUNDLEID}"
  RMDir /r "$LOCALAPPDATA\${BUNDLEID}"
SectionEnd

!insertmacro MUI_UNFUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${UnApp} "$(UninstallAppText)"
  !insertmacro MUI_DESCRIPTION_TEXT ${UnData} "$(UninstallDataText)"
!insertmacro MUI_UNFUNCTION_DESCRIPTION_END

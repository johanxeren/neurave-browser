; Installiert ohne Administratorrechte nur für den angemeldeten Benutzer.
Unicode true
!include "MUI2.nsh"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\NeuraveBrowser"
Name "Neurave Browser"
OutFile "..\dist\Neurave-Browser-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Neurave Browser"
RequestExecutionLevel user
SetCompressor /SOLID lzma
!define MUI_ICON "Neurave.ico"
!define MUI_UNICON "Neurave.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\NeuraveBrowser.exe"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "German"

Section
  ; Läuft der Browser noch, ist seine Datei gesperrt.
  retry:
  ClearErrors
  IfFileExists "$INSTDIR\NeuraveBrowser.exe" 0 copy
  Delete "$INSTDIR\NeuraveBrowser.exe"
  IfErrors 0 copy
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Bitte schließe den Neurave Browser." /SD IDCANCEL IDRETRY retry
  Abort
  copy:
  SetOutPath "$INSTDIR"
  File /r "..\dist\app\*"
  WriteUninstaller "$INSTDIR\Deinstallieren.exe"
  CreateShortcut "$SMPROGRAMS\Neurave Browser.lnk" "$INSTDIR\NeuraveBrowser.exe"
  CreateShortcut "$DESKTOP\Neurave Browser.lnk" "$INSTDIR\NeuraveBrowser.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "Neurave Browser"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "1.0.0"
  WriteRegStr HKCU "${KEY}" "Publisher" "Neurave"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\NeuraveBrowser.exe"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Deinstallieren.exe"'
  ; Damit Windows den Browser als Standardbrowser anbietet.
  WriteRegStr HKCU "Software\Classes\NeuraveBrowserURL" "" "Neurave Browser"
  WriteRegStr HKCU "Software\Classes\NeuraveBrowserURL" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\NeuraveBrowserURL\shell\open\command" "" '"$INSTDIR\NeuraveBrowser.exe" "%1"'
  WriteRegStr HKCU "Software\NeuraveBrowser\Capabilities" "ApplicationName" "Neurave Browser"
  WriteRegStr HKCU "Software\NeuraveBrowser\Capabilities" "ApplicationDescription" "Browser mit Videoerkennung und Werbeschutz"
  WriteRegStr HKCU "Software\NeuraveBrowser\Capabilities\URLAssociations" "http" "NeuraveBrowserURL"
  WriteRegStr HKCU "Software\NeuraveBrowser\Capabilities\URLAssociations" "https" "NeuraveBrowserURL"
  WriteRegStr HKCU "Software\RegisteredApplications" "Neurave Browser" "Software\NeuraveBrowser\Capabilities"
SectionEnd

Section "Uninstall"
  ; Läuft der Browser noch, bliebe sonst die Hälfte der Dateien liegen.
  retry:
  ClearErrors
  Delete "$INSTDIR\NeuraveBrowser.exe"
  IfErrors 0 remove
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Bitte schließe den Neurave Browser." /SD IDCANCEL IDRETRY retry
  Abort
  remove:
  ; Lesezeichen und Verlauf unter %LocalAppData%\NeuraveBrowser bleiben erhalten.
  RMDir /r "$INSTDIR\ui"
  RMDir /r "$INSTDIR\runtimes"
  RMDir /r "$INSTDIR\de"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.exe"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\*.txt"
  Delete "$INSTDIR\*.pdb"
  Delete "$INSTDIR\*.xml"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Neurave Browser.lnk"
  Delete "$DESKTOP\Neurave Browser.lnk"
  DeleteRegKey HKCU "${KEY}"
  DeleteRegKey HKCU "Software\Classes\NeuraveBrowserURL"
  DeleteRegKey HKCU "Software\NeuraveBrowser"
  DeleteRegValue HKCU "Software\RegisteredApplications" "Neurave Browser"
SectionEnd

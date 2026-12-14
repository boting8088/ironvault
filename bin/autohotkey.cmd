@echo off
rem IronVault bundled AutoHotkey v1 launcher.
rem Usage: bin\autohotkey.cmd
set "AHK=%~dp0autohotkey-v1\AutoHotkeyU64.exe"
set "SCRIPT=%~dp0..\assets\hotkey.ahk"
if not exist "%AHK%" goto missing_ahk
if not exist "%SCRIPT%" goto missing_script
start "" "%AHK%" "%SCRIPT%"
exit /b 0

:missing_ahk
echo [autohotkey] missing: "%AHK%"
exit /b 1

:missing_script
echo [autohotkey] missing: "%SCRIPT%"
exit /b 1

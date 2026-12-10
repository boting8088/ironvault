@echo off
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"
set "EXIT_CODE=1"

if not "%~1"=="" goto dispatch

:menu
cls
echo IronVault
echo.
echo   1. Install    (setup + init + enable 2FA + open extensions page)
echo   2. Update     (setup + enable 2FA, keep vault, open extensions page)
echo   3. Uninstall
echo   4. Exit
echo.
choice /c 1234 /n /m "Select [1-4]: "
if errorlevel 4 exit /b 0
if errorlevel 3 goto uninstall
if errorlevel 2 goto update
if errorlevel 1 goto install
goto menu

:install
echo.
choice /c yn /n /m "Proceed with install? [Y/N]: "
if errorlevel 2 goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%install.ps1" -Init
if errorlevel 1 (
  echo.
  echo Install failed.
  pause
  goto menu
)
echo.
pause
goto menu

:update
echo.
choice /c yn /n /m "Proceed with update? [Y/N]: "
if errorlevel 2 goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%install.ps1" -AskVaultPath
if errorlevel 1 (
  echo.
  echo Update failed.
  pause
  goto menu
)
echo.
pause
goto menu

:uninstall
echo.
choice /c yn /n /m "Proceed with uninstall? [Y/N]: "
if errorlevel 2 goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%uninstall.ps1"
if errorlevel 1 (
  echo.
  echo Uninstall failed.
  pause
  goto menu
)
echo.
pause
goto menu

:dispatch
set "ACTION=%~1"
if /i "%ACTION%"=="-h" set "EXIT_CODE=0" & goto usage
if /i "%ACTION%"=="--help" set "EXIT_CODE=0" & goto usage
if /i "%ACTION%"=="/?" set "EXIT_CODE=0" & goto usage
set "INIT_FLAG="
if /i "%ACTION%"=="install" (
  set "PS_SCRIPT=%SCRIPT_DIR%install.ps1"
  set "INIT_FLAG=-Init"
  echo %* | findstr /i /c:"-Init" >nul && set "INIT_FLAG="
) else if /i "%ACTION%"=="update" (
  set "PS_SCRIPT=%SCRIPT_DIR%install.ps1"
) else if /i "%ACTION%"=="uninstall" (
  set "PS_SCRIPT=%SCRIPT_DIR%uninstall.ps1"
) else (
  echo Unknown command: %ACTION%
  goto usage
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" %INIT_FLAG% %2 %3 %4 %5 %6 %7 %8 %9
exit /b %errorlevel%

:usage
echo Usage: ironvault-setup.cmd                          (interactive menu)
echo        ironvault-setup.cmd ^<install^|update^|uninstall^> [options...]
echo.
echo   install    = install.ps1 -Init   (init vault if missing; enable 2FA)
echo   update     = install.ps1         (keep existing vault; enable 2FA)
echo   uninstall  = uninstall.ps1       (vault is never deleted)
echo.
echo   ironvault-setup.cmd install -DryRun
echo   ironvault-setup.cmd install -VaultPath "D:\vaults\vault.enc"
echo   ironvault-setup.cmd update -DryRun
echo   ironvault-setup.cmd uninstall -DryRun
echo   ironvault-setup.cmd uninstall -KeepConfig
exit /b %EXIT_CODE%
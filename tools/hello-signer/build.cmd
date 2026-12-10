@echo off
REM Build the Windows Hello signer helper (Rust) inside an MSVC dev environment.
REM Usage: tools\hello-signer\build.cmd
setlocal
set "CARGO_BIN=%USERPROFILE%\.cargo\bin"
set "PATH=%CARGO_BIN%;%PATH%"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (
  echo [build] vswhere.exe not found. Install Visual Studio Build Tools with the C++ workload.
  exit /b 1
)
set "VS_DIR="
for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS_DIR=%%i"
if not defined VS_DIR (
  echo [build] No Visual Studio installation with the C++ toolchain found.
  exit /b 1
)
call "%VS_DIR%\Common7\Tools\VsDevCmd.bat" -arch=x64 -host_arch=x64 >nul
if errorlevel 1 (
  echo [build] VsDevCmd failed: "%VS_DIR%"
  exit /b 1
)
pushd "%~dp0"
cargo build --release
if errorlevel 1 (
  popd
  echo [build] cargo build failed
  exit /b 1
)
copy /Y "target\release\ironvault-hello-signer.exe" "..\..\bin\ironvault-hello-signer.exe" >nul
if errorlevel 1 (
  popd
  echo [build] copy to bin\ironvault-hello-signer.exe failed
  exit /b 1
)
popd
echo [build] bin\ironvault-hello-signer.exe is ready
exit /b 0

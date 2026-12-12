@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
if "%~1"=="--check" goto check
"%~dp0..\node_modules\electron\dist\electron.exe" "%~dp0file_safety_preview.js" --disable-gpu
if errorlevel 1 pause
exit /b
:check
"%~dp0..\node_modules\electron\dist\electron.exe" "%~dp0file_safety_preview.js" --disable-gpu --check
exit /b %errorlevel%

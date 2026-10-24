@echo off
REM XGet Clone 启动脚本（Windows）
REM 取消 ELECTRON_RUN_AS_NODE 以确保 Electron 以 GUI 模式运行
set ELECTRON_RUN_AS_NODE=
cd /d "%~dp0"
node_modules\electron\dist\electron.exe . --disable-gpu --no-sandbox %*

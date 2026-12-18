@echo off
chcp 65001 > nul
cd /d "%~dp0"
rem Change the port below if needed.
set PMPIA_PORT=8080
node server.js
pause

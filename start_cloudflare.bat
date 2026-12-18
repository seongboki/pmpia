@echo off
chcp 65001 > nul
cd /d "%~dp0"
rem Cloudflare Tunnel mode: only local access to 8080, outside users come in via HTTPS tunnel
set PMPIA_PORT=8080
set PMPIA_HOST=127.0.0.1
set PMPIA_SECURE_COOKIE=1
set PMPIA_TRUST_PROXY=1
if not exist data mkdir data
rem Restart automatically when the server stops (log: data\server.log, restarts: data\server-restart.log)
:loop
echo [%date% %time%] PMPia server running (log: data\server.log)
node server.js >> data\server.log 2>&1
set RC=%errorlevel%
echo %date% %time% exit code %RC% >> data\server-restart.log
echo [%date% %time%] server stopped (exit code %RC%), restarting in 5 seconds...
rem ping works as a delay even without a console (Task Scheduler)
ping -n 6 127.0.0.1 > nul
goto loop

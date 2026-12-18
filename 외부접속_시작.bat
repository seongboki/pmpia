@echo off
chcp 65001 > nul
rem PMPia: start server + Cloudflare HTTPS tunnel and show the external address
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\external.ps1"

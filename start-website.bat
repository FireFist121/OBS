@echo off
cd /d "%~dp0"
echo Starting OBS Goal & QR Overlay Website on http://127.0.0.1:3456 ...
start /b cmd /c "timeout /t 1 /nobreak >nul & start "" "http://127.0.0.1:3456/""
node server.js
pause

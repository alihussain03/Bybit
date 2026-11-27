@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install the LTS version from https://nodejs.org/
  echo Then close this window and double-click start-windows.bat again.
  pause
  exit /b 1
)
node server.mjs --open
pause

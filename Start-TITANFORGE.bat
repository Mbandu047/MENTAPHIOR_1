@echo off
setlocal
cd /d "%~dp0"

set "NODE_EXE="
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"
if not defined NODE_EXE (
  echo Mentaphior Solutions needs Node.js 20 or newer.
  echo Install Node.js, then double-click this file again.
  pause
  exit /b 1
)

echo Starting Mentaphior Solutions locally...
start "" "http://127.0.0.1:4173"
"%NODE_EXE%" server.js

endlocal

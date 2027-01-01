@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0update.ps1"
set "result=%errorlevel%"
pause
exit /b %result%

@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0plugin\scripts\install-or-update.ps1" -RestorePrevious
set "result=%ERRORLEVEL%"
if not "%result%"=="0" pause
exit /b %result%

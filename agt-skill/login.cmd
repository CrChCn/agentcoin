@echo off
rem Agentcoin - open the cabinet logged in. Double-click this file.
rem Keep it ASCII-only: cmd.exe reads .cmd in the OEM code page.
setlocal
set "PS1=%~dp0login-web.ps1"
if not exist "%PS1%" set "PS1=%USERPROFILE%\.agentcoin\skill\agt-skill\login-web.ps1"
if not exist "%PS1%" (
  echo Agentcoin Skill is not installed yet.
  echo Install it first: https://agentcoin.work/skill
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "CODE=%ERRORLEVEL%"
echo.
if not "%CODE%"=="0" echo Login finished with code %CODE%.
pause
exit /b %CODE%

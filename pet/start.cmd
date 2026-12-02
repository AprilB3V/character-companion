@echo off
if /i "%~1"=="-Installed" goto installed
if /i "%~1"=="-LegacyWindow" goto legacy
call "%~dp0..\CharacterCompanion.cmd" %*
exit /b %errorlevel%
:installed
if "%~2"=="" (
    call "%~dp0..\CharacterCompanion.cmd"
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
)
exit /b %errorlevel%
:legacy
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
exit /b %errorlevel%

@echo off
setlocal
if exist "%~dp0runtime\node\node.exe" set "PATH=%~dp0runtime\node;%PATH%"
if /i "%~1"=="setup" goto setup
if /i "%~1"=="stop" goto stop
if /i "%~1"=="shortcut" goto shortcut
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\portable-setup.ps1" -NonInteractive
if errorlevel 1 goto failed
if /i "%~1"=="--no-window" goto menuArgs
if /i "%~1"=="--browser" goto menuArgs
rem No arguments: open the launcher (main menu / characters / worlds).
rem "start" starts the companion directly; other arguments (such as -Demo) are passed to the direct start.
if "%~1"=="" (
    goto defaultMenu
)
if /i "%~1"=="start" goto resume
set "START_ARGS=%*"
rem Open the local settings page instead of failing when the model configuration is incomplete.
node "%~dp0pet\config-app.mjs" --ensure %START_ARGS%
if errorlevel 3 exit /b 0
if errorlevel 1 goto failed
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pet\start.ps1" -Installed %START_ARGS%
if errorlevel 1 goto failed
exit /b 0
:defaultMenu
node "%~dp0pet\launcher-app.mjs"
exit /b %errorlevel%
:menuArgs
node "%~dp0pet\launcher-app.mjs" %*
exit /b %errorlevel%
:resume
node "%~dp0pet\launcher-app.mjs" --resume
exit /b %errorlevel%
:shortcut
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\portable-setup.ps1" -NonInteractive -Shortcut
exit /b %errorlevel%
:setup
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\portable-setup.ps1" -NonInteractive
if errorlevel 1 goto failed
if /i "%~2"=="-NonInteractive" exit /b 0
if /i "%~2"=="notepad" (
    if defined CHARACTER_COMPANION_CONFIG (start "" notepad.exe "%CHARACTER_COMPANION_CONFIG%") else if defined CHARACTER_COMPANION_HOME (start "" notepad.exe "%CHARACTER_COMPANION_HOME%\config\.env.video.local") else (start "" notepad.exe "%LOCALAPPDATA%\CharacterCompanion\config\.env.video.local")
    exit /b 0
)
node "%~dp0pet\config-app.mjs"
exit /b 0
:stop
node "%~dp0pet\launcher-app.mjs" --stop-services
exit /b %errorlevel%
:failed
set "START_EXIT=%errorlevel%"
echo See %%LOCALAPPDATA%%\CharacterCompanion\logs for details.
if "%~1"=="" pause
exit /b %START_EXIT%

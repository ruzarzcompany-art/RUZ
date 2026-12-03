@echo off
rem Sijil camera agent - one-click update. Downloads the latest agent files,
rem checks them, replaces the old ones (keeping a backup) and restarts the agent.
chcp 65001 >nul
set PYTHONUTF8=1
setlocal
set "DIR=C:\sijil-edge"
if not exist "%DIR%\agent.py" set "DIR=%~dp0"
cd /d "%DIR%"
if not exist agent.py (
  echo [X] Agent folder not found. Put this file inside the sijil-edge folder and run it again.
  goto end
)
if not exist .venv\Scripts\python.exe (
  echo [X] .venv not found in %CD% - the agent was not installed here.
  goto end
)
set "BASE=https://raw.githubusercontent.com/ruzarzcompany-art/RUZ/main/tools/edge-agent"
if exist _update rmdir /s /q _update
mkdir _update

echo [1/4] Downloading the new files...
curl -fsSL -o "_update\agent.py" "%BASE%/agent.py"
if errorlevel 1 goto faildownload
curl -fsSL -o "_update\logic.py" "%BASE%/logic.py"
if errorlevel 1 goto faildownload

echo [2/4] Checking the new files...
.venv\Scripts\python "_update\agent.py" --help >nul 2>"_update\check.log"
if errorlevel 1 goto failcheck

echo [3/4] Installing (old files kept as .bak)...
copy /y agent.py agent.py.bak >nul
copy /y logic.py logic.py.bak >nul
copy /y "_update\agent.py" agent.py >nul
if errorlevel 1 goto failcopy
copy /y "_update\logic.py" logic.py >nul
if errorlevel 1 goto failcopy

echo [4/4] Restarting the agent...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -like '*agent.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
timeout /t 25 /nobreak >nul
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -like '*agent.py*' }) { exit 0 } else { exit 1 }"
if errorlevel 1 (
  echo     The agent was not running - starting it now.
  start "sijil-edge" /min cmd /c "%DIR%\start-windows.bat"
  timeout /t 25 /nobreak >nul
)
rmdir /s /q _update
echo.
echo ===== DONE - the agent is updated. Last lines of its log: =====
powershell -NoProfile -Command "Get-Content -Path 'agent.log' -Tail 12 -Encoding UTF8"
goto end

:faildownload
echo [X] Download failed - check the internet connection. Nothing was changed.
goto end

:failcheck
echo [X] The new files did not pass the check. Nothing was changed. Details:
type "_update\check.log"
goto end

:failcopy
echo [X] Could not replace the files - restoring the old ones.
copy /y agent.py.bak agent.py >nul
copy /y logic.py.bak logic.py >nul

:end
echo.
pause

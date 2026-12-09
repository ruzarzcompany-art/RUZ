@echo off
rem Sijil camera agent - daily automatic restart of this PC at 04:05 (restaurant closed).
rem The agent starts by itself after the restart (install-autostart.bat).
chcp 65001 >nul
schtasks /create /tn "SijilEdgeDailyRestart" /sc daily /st 04:05 /tr "shutdown /r /f /t 60 /c \"Sijil daily restart\"" /f
if errorlevel 1 (
  echo [X] Could not create the scheduled task.
) else (
  echo ===== DONE - this PC will restart by itself every day at 04:05. =====
  schtasks /query /tn "SijilEdgeDailyRestart" /fo list | findstr /i "TaskName Next Status"
)
echo.
pause

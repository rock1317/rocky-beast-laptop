@echo off
rem Rocky fallback installer: per-user, shortcuts + uninstall entry.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
pause

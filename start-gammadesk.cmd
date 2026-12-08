@echo off
rem Runs GammaDesk in this window so you can watch it. Closing the window stops it; the "GammaDesk watchdog" task
rem then brings it back (hidden) within 15 minutes. If it is already running hidden, run "node keep-alive.mjs stop" first.
title GammaDesk
cd /d "%~dp0"
node keep-alive.mjs
echo.
echo keep-alive has exited. Press any key to close this window.
pause >nul

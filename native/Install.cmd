@echo off
setlocal
set "REELCATCH_INSTALL_DIR=%~dp0"
echo ReelCatch YouTube helper
echo For Brave, Chrome, or Edge, copy the extension ID shown in ReelCatch.
echo For Firefox, press Enter.
set "REELCATCH_EXTENSION_ID="
set /p "REELCATCH_EXTENSION_ID=Extension ID: "
if not defined REELCATCH_EXTENSION_ID goto firefox
powershell.exe -NoProfile -Command "if ($env:REELCATCH_EXTENSION_ID -cnotmatch '^[a-p]{32}$') { Write-Error 'Invalid extension ID'; exit 1 }; & (Join-Path $env:REELCATCH_INSTALL_DIR 'reelcatch-youtube.exe') --install --extension-id $env:REELCATCH_EXTENSION_ID; exit $LASTEXITCODE"
goto finish
:firefox
"%~dp0reelcatch-youtube.exe" --install
:finish
pause

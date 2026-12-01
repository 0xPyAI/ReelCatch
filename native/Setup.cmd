@echo off
setlocal DisableDelayedExpansion
set "extension_dir=%~dp0chromium"
if not "%~1"=="" set "extension_dir=%~f1"
"%~dp0native\reelcatch-youtube.exe" --install --extension-dir "%extension_dir%"
set "setup_result=%errorlevel%"
if "%setup_result%"=="0" echo See INSTALL.txt for the steps to load ReelCatch in your browser.
pause
exit /b %setup_result%

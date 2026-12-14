@echo off
rem zeroshot Codex exit-code shim (see README). Forwards every argument to lib\codex-shim.mjs.
node "%~dp0..\..\lib\codex-shim.mjs" %*
exit /b %ERRORLEVEL%

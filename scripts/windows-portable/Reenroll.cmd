@echo off
call "%~dp0Launch.cmd" --reenroll %*
exit /b %ERRORLEVEL%

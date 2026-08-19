@echo off
REM Task Scheduler entry point. Run this, not node directly.
REM
REM PowerShell wraps node so the run can be teed: the operator watches the
REM console window AND logs\worker.log keeps the history. A plain >> redirect
REM would leave the console blank, which is the whole reason for the wrapper.
REM
REM Three details are load-bearing, all verified:
REM   [Console]::OutputEncoding  - without it PowerShell 5.1 decodes node's
REM                                UTF-8 output as the OEM codepage (mojibake).
REM   .TargetObject              - PowerShell 5.1 wraps a native command's
REM                                stderr in ErrorRecords, so `2>&1` alone
REM                                prints a NativeCommandError block around
REM                                every error line. TargetObject is the raw
REM                                line; plain [string] casting turns a BLANK
REM                                stderr line into the text
REM                                "System.Management.Automation.RemoteException".
REM   Add-Content -Encoding UTF8 - Tee-Object in 5.1 has no -Encoding and
REM                                writes UTF-16LE, which most tools cannot read.
REM
REM exit $LASTEXITCODE forwards node's code out of PowerShell; %RC% captures it
REM before `timeout` can overwrite ERRORLEVEL. Verified: exit codes 0, 1 and 3
REM all reach the caller unchanged.
cd /d "%~dp0"
if not exist logs mkdir logs
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; node dist\index.js --live 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $s = [string]$_.TargetObject } else { $s = [string]$_ }; $s; Add-Content -Path logs\worker.log -Value $s -Encoding UTF8 }; exit $LASTEXITCODE"
set RC=%ERRORLEVEL%
echo.
echo ==== finished with exit code %RC% ====
REM timeout, not pause: pause never exits unattended and would block every
REM later scheduled run. Under Task Scheduler stdin is redirected and timeout
REM exits at once -- harmless, because %RC% was captured above.
timeout /t 120
exit /b %RC%

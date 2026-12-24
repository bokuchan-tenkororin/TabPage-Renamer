@echo off
chcp 65001 >nul
REM =========================================================
REM  TabPage Renamer v1.2.0 - Start (Windows)
REM  1 回実行するとログオン時に自動起動するタスクを登録し、
REM  Stop.bat を実行するまでサーバを維持します
REM  フォルダを移動・改名した場合も、再実行すればタスクが
REM  現在の場所を指すように更新されます
REM =========================================================
cd /d "%~dp0"
setlocal EnableExtensions

echo ==========================================
echo  TabPage Renamer v1.2.0  Start
echo ==========================================

set "TASK=TabPage Renamer"
if not defined TPR_PORT set "TPR_PORT=8767"
set "DEFAULT_PORT=%TPR_PORT%"
set "THIS_DIR=%~dp0"
if "%THIS_DIR:~-1%"=="\" set "THIS_DIR=%THIS_DIR:~0,-1%"

REM --- node を探す（Microsoft Store のスタブは除外する） ---
set "NODE="
for /f "delims=" %%N in ('where node 2^>nul') do call :try_node "%%N"
if not defined NODE (
  echo [ERROR] node.exe が見つかりません。Node.js 18 以降をインストールしてください: https://nodejs.org
  pause
  exit /b 1
)

REM --- 書込み可否（pid/port をこのフォルダに書くため） ---
copy /y nul ".tpr-write-test" >nul 2>&1
if errorlevel 1 (
  echo [WARN] このフォルダに書き込めません。サーバは起動しますが pid/port ファイルが書けず、Stop.bat で停止できない場合があります。
) else (
  del /q ".tpr-write-test" >nul 2>&1
)

call :read_port
call :server_state
if "%STATE%"=="current" goto READY
if "%STATE%"=="other" goto KILL_OLD
goto REGISTER_TASK

:KILL_OLD
echo [ .. ] 別フォルダのサーバが起動中です (pid %OLDPID%)。停止してこのフォルダから起動し直します...
if defined OLDPID taskkill /PID %OLDPID% /F >nul 2>&1
set /a TRY=0
:WAIT_OLD
set /a TRY+=1
call :server_state
if "%STATE%"=="current" goto READY
if "%STATE%"=="none" goto REGISTER_TASK
if %TRY% LSS 20 (
  ping -n 2 127.0.0.1 >nul
  goto WAIT_OLD
)
echo [ERROR] 別フォルダのサーバを停止できませんでした。手動で停止してから再実行してください。
pause
exit /b 1

:REGISTER_TASK
REM --- ログオンタスクを毎回登録・更新する（移動・Node入替えに追随） ---
echo [ .. ] 自動起動タスクを登録中...
schtasks /Create /TN "%TASK%" /TR "\"%NODE%\" \"%~dp0server.js\" %DEFAULT_PORT%" /SC ONLOGON /F >nul 2>&1
if errorlevel 1 echo [WARN] タスク登録に失敗しました（直接起動を試みます）

echo [ .. ] サーバを起動中...
schtasks /Run /TN "%TASK%" >nul 2>&1

set /a TRY=0
:WAIT
set /a TRY+=1
call :read_port
call :server_state
if "%STATE%"=="current" goto READY
if %TRY% LSS 30 (
  ping -n 2 127.0.0.1 >nul
  if %TRY% EQU 10 schtasks /Run /TN "%TASK%" >nul 2>&1
  goto WAIT
)

REM --- タスク経由で起動しない場合は直接起動する ---
echo [ .. ] 直接起動します (log: %TEMP%\TabPage Renamer.err.log)
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%NODE%' -ArgumentList @('%~dp0server.js','%DEFAULT_PORT%') -RedirectStandardOutput '%TEMP%\TabPage Renamer.out.log' -RedirectStandardError '%TEMP%\TabPage Renamer.err.log' -WindowStyle Minimized" >nul 2>&1

set /a TRY=0
:WAIT_DIRECT
set /a TRY+=1
call :read_port
call :server_state
if "%STATE%"=="current" goto READY
if %TRY% LSS 30 (
  ping -n 2 127.0.0.1 >nul
  goto WAIT_DIRECT
)

echo [ERROR] サーバを起動できませんでした。ログを確認してください: %TEMP%\TabPage Renamer.err.log
pause
exit /b 1

:READY
echo [ OK ] サーバ起動: http://127.0.0.1:%PORT%
start "" "http://127.0.0.1:%PORT%"
echo 停止するには Stop.bat を実行してください。
exit /b 0

REM =========================================================
:read_port
set "PORT="
if exist server.port set /p PORT=<server.port
if not defined PORT set "PORT=%DEFAULT_PORT%"
goto :eof

REM STATE=current（このフォルダ）/ other（別フォルダ）/ none のいずれか
:server_state
set "STATE=none"
set "OLDPID="
set "OTHER_CWD="
for /f "delims=" %%P in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue'; try { $i = Invoke-RestMethod -Uri 'http://127.0.0.1:%PORT%/api/info' -Headers @{'X-TPR'='1'} -TimeoutSec 2; Write-Output $i.pid; Write-Output $i.cwd } catch { exit 1 }" 2^>nul') do (
  if not defined OLDPID (set "OLDPID=%%P") else (set "OTHER_CWD=%%P")
)
if defined OLDPID (
  if /I "%OTHER_CWD%"=="%THIS_DIR%" (set "STATE=current") else (set "STATE=other")
)
goto :eof

:try_node
if defined NODE goto :eof
echo "%~1" | findstr /I /C:"\WindowsApps\" >nul
if not errorlevel 1 goto :eof
set "NODE=%~1"
goto :eof

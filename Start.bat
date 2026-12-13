@echo off
chcp 65001 >nul
REM =========================================================
REM  TabPage Renamer v1.0.0 - Start (Windows)
REM  1 回実行するとログオン時に自動起動するタスクを登録し、
REM  Stop.bat を実行するまでサーバを維持します
REM =========================================================
cd /d "%~dp0"

echo ==========================================
echo  TabPage Renamer v1.0.0  Start
echo ==========================================

set "NODE="
for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE set "NODE=%%N"
if not defined NODE (
  echo [ERROR] node.exe が見つかりません。Node.js をインストールしてください。
  pause
  exit /b 1
)

set "TASK=TabPage Renamer"
set "DEFAULT_PORT=8767"

set "PORT="
if exist server.port set /p PORT=<server.port
if not defined PORT set "PORT=%DEFAULT_PORT%"

curl -sf -m 2 -H "X-TPR: 1" "http://127.0.0.1:%PORT%/api/info" 2>nul | findstr /C:"TabPage Renamer" >nul
if not errorlevel 1 goto READY

REM register the logon task once; do not remove an existing registration
schtasks /Query /TN "%TASK%" >nul 2>&1
if errorlevel 1 (
  echo [ .. ] 自動起動タスクを登録中...
  schtasks /Create /TN "%TASK%" /TR "\"%NODE%\" \"%~dp0server.js\"" /SC ONLOGON /F >nul 2>&1
  if errorlevel 1 echo [WARN] タスク登録に失敗しました（通常起動は継続します）
)

echo [ .. ] サーバを起動中...
schtasks /Run /TN "%TASK%" >nul 2>&1

set /a TRY=0
:WAIT
set /a TRY+=1
set "PORT="
if exist server.port set /p PORT=<server.port
if not defined PORT set "PORT=%DEFAULT_PORT%"
curl -sf -m 2 -H "X-TPR: 1" "http://127.0.0.1:%PORT%/api/info" 2>nul | findstr /C:"TabPage Renamer" >nul
if not errorlevel 1 goto READY
if %TRY% LSS 60 (
  ping -n 2 127.0.0.1 >nul
  if %TRY% EQU 10 schtasks /Run /TN "%TASK%" >nul 2>&1
  goto WAIT
)

echo [ERROR] サーバを起動できませんでした。
pause
exit /b 1

:READY
echo [ OK ] サーバ起動: http://127.0.0.1:%PORT%
start "" "http://127.0.0.1:%PORT%"
echo 停止するには Stop.bat を実行してください。

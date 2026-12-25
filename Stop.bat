@echo off
chcp 65001 >nul
REM =========================================================
REM  TabPage Renamer v1.3.1 - Stop (Windows)
REM  自動起動タスクを削除し、サーバを完全に停止します
REM =========================================================
cd /d "%~dp0"

echo ==========================================
echo  TabPage Renamer v1.3.1  Stop
echo ==========================================

set "TASK=TabPage Renamer"

schtasks /Delete /TN "%TASK%" /F >nul 2>&1
if not errorlevel 1 (
  echo [ OK ] 自動起動タスクを削除しました
) else (
  echo [ -- ] 自動起動タスクは登録されていませんでした
)

set "PID="
if exist server.pid set /p PID=<server.pid
if defined PID (
  taskkill /PID %PID% /F >nul 2>&1
  if not errorlevel 1 (
    echo [ OK ] サーバを停止しました (pid %PID%)
  ) else (
    echo [ -- ] サーバは動作していませんでした
  )
) else (
  echo [ -- ] PID ファイルがありません
)
del /q server.pid server.port 2>nul
echo ==========================================

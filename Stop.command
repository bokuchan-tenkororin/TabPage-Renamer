#!/bin/bash
# =========================================================
#  TabPage Renamer v1.0.0 — Stop.command (macOS)
#  常駐エージェントを解除し、サーバを完全に停止します
# =========================================================
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR" || exit 1

PORT_FILE="$DIR/server.port"
PID_FILE="$DIR/server.pid"
LABEL="com.tabpagerenamer.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

echo "=========================================="
echo " TabPage Renamer v1.0.0  Stop"
echo "=========================================="

# Unregister first so launchd does not bring the server back after kill.
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || launchctl unload -w "$PLIST" 2>/dev/null
if [ -f "$PLIST" ]; then
  rm -f "$PLIST"
  echo "[ OK ] 常駐エージェントを解除しました"
fi

PID="$(cat "$PID_FILE" 2>/dev/null | tr -d '[:space:]')"
case "$PID" in ''|*[!0-9]*) PID="" ;; esac   # never kill a non-numeric value
if [ -n "$PID" ]; then
  kill "$PID" 2>/dev/null && echo "[ OK ] サーバを停止しました (pid $PID)" || echo "[ -- ] サーバは動作していませんでした"
  # give the process a moment to exit before clearing the runtime files
  sleep 0.3
fi
rm -f "$PID_FILE" "$PORT_FILE"
echo "=========================================="

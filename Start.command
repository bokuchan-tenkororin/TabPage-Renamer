#!/bin/bash
# =========================================================
#  TabPage Renamer v1.3.0 — Start.command (macOS)
#  1) 動作中のサーバを確認（このフォルダのサーバだけを有効とします）
#  2) LaunchAgent を登録し、サーバを最短で起動（0.1 秒刻みで待ちます）
#  3) 起動を確認したらブラウザでアプリを開く
#  サーバは Stop.command を実行するまで止まりません
# =========================================================
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR" || exit 1
[ -w "$DIR" ] || echo "[WARN] このフォルダに書き込めません。常駐サーバは起動しますが pid/port ファイルが書けず、Stop 時の停止ができない場合があります。"

PORT_FILE="$DIR/server.port"
PID_FILE="$DIR/server.pid"
LOG="$DIR/server.log"
APP_ID="TabPage Renamer"
LABEL="com.tabpagerenamer.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DEFAULT_PORT="${TPR_PORT:-8767}"
WAIT_AGENT=20    # LaunchAgent 経由の起動待ち: 0.1s × 20 = 2 秒
WAIT_DIRECT=30   # 直接起動の待ち      : 0.1s × 30 = 3 秒

echo "=========================================="
echo " TabPage Renamer v1.3.0  Start"
echo "=========================================="

node_bin() {
  if [ -n "${TPR_NODE:-}" ] && [ -x "$TPR_NODE" ]; then echo "$TPR_NODE"; return; fi
  command -v node 2>/dev/null
}
app_url() {
  local port=""
  [ -f "$PORT_FILE" ] && port="$(tr -d '[:space:]' < "$PORT_FILE" 2>/dev/null)"
  [ -n "$port" ] || port="$DEFAULT_PORT"
  echo "http://127.0.0.1:${port}"
}
info_json() { curl -sf -m 1 -H "X-TPR: 1" "$(app_url)/api/info" 2>/dev/null; }
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }
info_field() { printf '%s' "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p"; }

# このフォルダのサーバが応答しているときだけ成功（別フォルダの残骸は失敗扱い）
server_ok() {
  local info
  info="$(info_json)" || return 1
  [ -n "$info" ] || return 1
  [ "$(info_field "$info" app)" = "$APP_ID" ] || return 1
  [ "$(info_field "$info" cwd)" = "$DIR" ]
}
wait_ok() {
  local i=0
  while [ "$i" -lt "$1" ]; do
    server_ok && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}
agent_loaded() { launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; }
# 登録済みの plist がこのフォルダと現在の node を指しているか
# （nvm 等で Node を入れ替えると古いパスが残り起動し続けるため要チェック）
agent_current() {
  [ -f "$PLIST" ] || return 1
  grep -qF "$DIR/server.js" "$PLIST" || return 1
  [ -z "${NODE:-}" ] && return 0
  grep -qF "<string>$(xml_escape "$NODE")</string>" "$PLIST"
}

install_agent() {
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  AGENT_LOG="$HOME/Library/Logs/TabPage Renamer.log"
  NODE_DIR="$(dirname "$NODE")"
  # Paths may contain &, <, > or " — escape them so the plist stays valid
  # (and a crafted folder name cannot inject extra plist keys).
  NODE_XML="$(xml_escape "$NODE")"
  DIR_XML="$(xml_escape "$DIR")"
  NODE_DIR_XML="$(xml_escape "$NODE_DIR")"
  PORT_XML="$(xml_escape "$DEFAULT_PORT")"
  LABEL_XML="$(xml_escape "$LABEL")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL_XML}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_XML}</string>
    <string>${DIR_XML}/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>${DIR_XML}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${NODE_DIR_XML}:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin</string>
    <key>TPR_PORT</key><string>${PORT_XML}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
    <key>Crashed</key><true/>
  </dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${AGENT_LOG}</string>
  <key>StandardErrorPath</key><string>${AGENT_LOG}</string>
</dict>
</plist>
EOF
  launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null
  if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then
    echo "[ OK ] 常駐エージェントを登録しました（再起動後も自動起動）"
  elif launchctl load -w "$PLIST" 2>/dev/null; then
    echo "[ OK ] 常駐エージェントを登録しました（再起動後も自動起動）"
  else
    echo "[WARN] LaunchAgent の登録に失敗しました（直接起動します）"
  fi
}

if server_ok; then
  echo "[ OK ] サーバは起動済みです: $(app_url)"
else
  NODE="$(node_bin)"
  if [ -z "$NODE" ]; then
    echo "[ERROR] node が見つかりません。Node.js をインストールしてください: https://nodejs.org"
    echo "        もしくは TPR_NODE 環境変数に node のフルパスを指定してください。"
    exit 1
  fi

  # フォルダ移動・改名前のサーバが残っていれば停止する
  #（古い場所を指しているため静的ファイルが 404 になります）
  info="$(info_json)"
  # このアプリのサーバ（"app" を返すもの）だけを対象にする
  oldpid=""
  if [ -n "$info" ] && [ -n "$(info_field "$info" app)" ]; then
    oldpid="$(printf '%s' "$info" | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')"
    case "$oldpid" in
      ''|*[!0-9]*) oldpid="" ;;
    esac
    if [ -n "$oldpid" ]; then
      echo "[ .. ] 砂かぶりのサーバを停止します (pid $oldpid)"
      kill "$oldpid" 2>/dev/null
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        info_json >/dev/null || break
        sleep 0.1
      done
    fi
    rm -f "$PID_FILE" "$PORT_FILE"
  fi

  if [ "$(uname -s)" = "Darwin" ]; then
    if agent_current && agent_loaded; then
      echo "[ .. ] サーバを起動中..."
      launchctl kickstart -k "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 \
        || launchctl start "$LABEL" >/dev/null 2>&1
    else
      install_agent
    fi
    wait_ok "$WAIT_AGENT" || true
  fi

  # 起動しない場合のフォールバック（launchd が使えない環境など）
  if ! server_ok; then
    # アプリフォルダが書けない場所でも起動できるよう、ログ先を切り替える
    LOG_FILE="$LOG"
    if ! ( : >> "$LOG" ) 2>/dev/null; then
      mkdir -p "$HOME/Library/Logs"
      LOG_FILE="$HOME/Library/Logs/TabPage Renamer.log"
      echo "[WARN] アプリフォルダに書き込めません。ログは $LOG_FILE に出します（pid/port ファイルも書けないため Stop 時に手動停止が必要です）"
    fi
    echo "[ .. ] 直接起動します (log: $LOG_FILE)"
    nohup "$NODE" "$DIR/server.js" >> "$LOG_FILE" 2>&1 &
    wait_ok "$WAIT_DIRECT" || true
  fi

  if ! server_ok; then
    echo "[ERROR] サーバを起動できませんでした。ログを確認してください: $LOG"
    tail -n 20 "$LOG" 2>/dev/null
    exit 1
  fi
  echo "[ OK ] サーバ起動: $(app_url)"
fi

URL="$(app_url)"
CHROME="/Applications/Google Chrome.app"
if [ -d "$CHROME" ]; then
  # 起動中の Chrome へ即座に渡す（-n は毎回新プロセスを立ち上げるため遅い）
  if open -a "$CHROME" "$URL" 2>/dev/null; then
    echo "[ OK ] Chrome で開きました: $URL"
    echo "=========================================="
    echo " 停止するには Stop.command を実行してください"
    echo "=========================================="
    exit 0
  fi
fi
open "$URL" 2>/dev/null && echo "[ OK ] ブラウザで開きました: $URL" || echo "[WARN] ブラウザを自動で開けませんでした。手動で開いてください: $URL"

echo "=========================================="
echo " 停止するには Stop.command を実行してください"
echo "=========================================="

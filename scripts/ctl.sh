#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_DIR="$ROOT/logs"
mkdir -p "$PID_DIR"

# Defaults (localhost-bound)
export HOST="${HOST:-127.0.0.1}"
export PORT="${PORT:-3100}"
export QWEN_TTS_HOST="${QWEN_TTS_HOST:-127.0.0.1}"
export QWEN_TTS_PORT="${QWEN_TTS_PORT:-5051}"
export QWEN_TTS_URL="${QWEN_TTS_URL:-http://127.0.0.1:${QWEN_TTS_PORT}}"
export ZONOS_URL="${ZONOS_URL:-http://localhost:8000}"

PINCERX_PID="$PID_DIR/pincerx.pid"
QWEN_PID="$PID_DIR/qwen-tts.pid"
PINCERX_LOG="$PID_DIR/pincerx.log"
QWEN_LOG="$PID_DIR/qwen-tts.log"

is_running() { local pidfile="$1"; [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }

start_pincerx() {
  if is_running "$PINCERX_PID"; then echo "pincerx already running (pid $(cat "$PINCERX_PID"))"; return 0; fi
  cd "$ROOT"
  nohup env HOST="$HOST" PORT="$PORT" QWEN_TTS_URL="$QWEN_TTS_URL" ZONOS_URL="$ZONOS_URL" node api/server.js >> "$PINCERX_LOG" 2>&1 &
  echo $! > "$PINCERX_PID"
  echo "pincerx started pid $! -> http://$HOST:$PORT"
}

start_qwen() {
  if is_running "$QWEN_PID"; then echo "qwen-tts already running (pid $(cat "$QWEN_PID"))"; return 0; fi
  cd "$ROOT/qwen"
  nohup env HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 QWEN_TTS_HOST="$QWEN_TTS_HOST" QWEN_TTS_PORT="$QWEN_TTS_PORT" \
    "$ROOT/benchmark/qwen_env/venv/bin/python" server.py >> "$QWEN_LOG" 2>&1 &
  echo $! > "$QWEN_PID"
  echo "qwen-tts started pid $! -> http://$QWEN_TTS_HOST:$QWEN_TTS_PORT"
}

stop_one() {
  local name="$1" pidfile="$2"
  if is_running "$pidfile"; then
    local pid; pid=$(cat "$pidfile")
    kill "$pid" 2>/dev/null || true
    for i in {1..20}; do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    kill -9 "$pid" 2>/dev/null || true
    rm -f "$pidfile"
    echo "$name stopped"
  else
    rm -f "$pidfile"
    echo "$name not running"
  fi
}

status_one() {
  local name="$1" pidfile="$2" url="$3"
  if is_running "$pidfile"; then
    echo "$name: RUNNING pid $(cat "$pidfile") $url"
  else
    echo "$name: STOPPED $url"
  fi
}

cmd="${1:-status}"
case "$cmd" in
  start)
    start_pincerx
    start_qwen
    ;;
  start-pincerx) start_pincerx ;;
  start-qwen) start_qwen ;;
  stop)
    stop_one "pincerx" "$PINCERX_PID"
    stop_one "qwen-tts" "$QWEN_PID"
    ;;
  stop-pincerx) stop_one "pincerx" "$PINCERX_PID" ;;
  stop-qwen) stop_one "qwen-tts" "$QWEN_PID" ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    status_one "pincerx" "$PINCERX_PID" "http://$HOST:$PORT"
    status_one "qwen-tts" "$QWEN_PID" "http://$QWEN_TTS_HOST:$QWEN_TTS_PORT"
    ;;
  logs)
    echo "=== pincerx log (tail) ==="; tail -n 40 "$PINCERX_LOG" 2>/dev/null || true
    echo "=== qwen-tts log (tail) ==="; tail -n 40 "$QWEN_LOG" 2>/dev/null || true
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|start-pincerx|start-qwen|stop-pincerx|stop-qwen|logs}"
    exit 1
    ;;
esac

#!/bin/sh
# Jaden AI News 실행 프로그램 (Linux/VM용, start-news.ps1과 동일 동작)
# 이미 켜져 있으면 그대로 두고, 아니면 node bridge/server.mjs를 백그라운드로 시작한다.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
RUNTIME="$ROOT/.runtime"
mkdir -p "$RUNTIME"
# VM에 npm으로 설치한 새 Codex가 있으면 그것을 쓴다 (이미지 기본 Codex는 구버전일 수 있다).
if [ -z "${JADEN_CODEX_BIN:-}" ] && [ -x "$HOME/.local/codex/bin/codex" ]; then
  export JADEN_CODEX_BIN="$HOME/.local/codex/bin/codex"
fi
if curl -fsS --max-time 3 http://127.0.0.1:1455/health 2>/dev/null | grep -q '"service":"jaden-ai-news"'; then
  echo 'Jaden AI News 실행 프로그램이 이미 켜져 있습니다. 사이트에서 연결 확인을 누르세요.'
  exit 0
fi
nohup node "$ROOT/bridge/server.mjs" > "$RUNTIME/bridge.log" 2> "$RUNTIME/bridge-error.log" &
echo "Jaden AI News 실행 프로그램을 시작했습니다. PID: $!"
echo '저장된 설정으로 사이트에 자동 연결합니다. 사이트에서 연결 확인을 누른 뒤 데이터 수집하기를 누르세요.'

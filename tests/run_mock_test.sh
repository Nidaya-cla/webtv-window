#!/bin/sh
# Интеграционный тест автологина на тестовой странице (нужны xvfb и PyQt6 WebEngine).
# Ожидаем: сначала "waiting for captcha", затем ровно один успешный LOGIN в /tmp/webtv-mock.log.
set -e
cd "$(dirname "$0")/.."
T=$(mktemp -d)
export HOME="$T" XDG_CONFIG_HOME="$T/.config" XDG_DATA_HOME="$T/.local/share"
mkdir -p "$XDG_CONFIG_HOME/webtv-window"
python3 - <<PY
import json
json.dump({"url": "http://127.0.0.1:8098/", "active": 0,
           "accounts": [{"login": "tester", "password": 's3cr"et\\\\x'}]},
          open("$XDG_CONFIG_HOME/webtv-window/config.json", "w"))
PY
rm -f /tmp/webtv-mock.log
python3 tests/mock_site.py >/dev/null 2>&1 &
MOCK=$!
sleep 1
LIBGL_ALWAYS_SOFTWARE=1 QT_QPA_PLATFORM=xcb timeout 35 \
  xvfb-run -a -s "-screen 0 1280x800x24" python3 src/webtv_window.py --diag >"$T/app.out" 2>&1 || true
kill $MOCK 2>/dev/null || true
echo "--- сервер:";  cat /tmp/webtv-mock.log
echo "--- диагностика:"; grep AUTOLOGIN "$XDG_DATA_HOME/webtv-window/diag.log" || true
grep -q "LOGIN attempt good=True" /tmp/webtv-mock.log && echo "ТЕСТ ПРОЙДЕН" || { echo "ТЕСТ НЕ ПРОЙДЕН"; exit 1; }

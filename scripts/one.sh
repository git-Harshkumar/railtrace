#!/bin/bash
# One screenshot only: ./scripts/one.sh <out.png> <url>
set -e
OUT="$1"; URL="$2"
cd /workspace/rail
export PATH="$PATH:/home/sandbox/.local/bin"
pkill -f "uvicorn src.api:app" 2>/dev/null || true
sleep 1
python3 -m uvicorn src.api:app --host 127.0.0.1 --port 8099 --log-level warning > /tmp/api.log 2>&1 &
SRV=$!
for i in $(seq 1 40); do
  if curl -sf localhost:8099/health > /dev/null; then break; fi
  sleep 0.5
done
rm -rf /tmp/chrome-prof
google-chrome --headless=new --no-sandbox --disable-gpu \
  --use-gl=swiftshader --enable-unsafe-swiftshader --hide-scrollbars \
  --window-size=1400,1050 --user-data-dir=/tmp/chrome-prof \
  --virtual-time-budget=25000 --screenshot="$OUT" "$URL" 2> /tmp/chrome.log || true
ls -l "$OUT"
kill $SRV 2>/dev/null || true
wait $SRV 2>/dev/null || true

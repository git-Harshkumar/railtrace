#!/bin/bash
# Prove the page polls the API on its own clock: count position requests over one page load.
set -e
cd /workspace/rail
export PATH="$PATH:/home/sandbox/.local/bin"
python3 -m uvicorn src.api:app --host 127.0.0.1 --port 8099 --log-level info > /tmp/api-live.log 2>&1 &
SRV=$!
for i in $(seq 1 40); do
  if curl -sf localhost:8099/health > /dev/null; then break; fi
  sleep 0.5
done
rm -rf /tmp/chrome-prof
google-chrome --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --window-size=1400,1050 --user-data-dir=/tmp/chrome-prof \
  --virtual-time-budget=12000 --screenshot=/tmp/ui-live.png \
  "http://127.0.0.1:8099/ui/?train=12951" 2> /tmp/chrome.log || true
echo "position requests during one page load:"
grep -c 'GET /trains/12951/position' /tmp/api-live.log || true
echo "clock line in the rendered page:"
rm -rf /tmp/chrome-prof2
google-chrome --headless=new --no-sandbox --disable-gpu --window-size=1400,1050 \
  --user-data-dir=/tmp/chrome-prof2 --virtual-time-budget=12000 --dump-dom \
  "http://127.0.0.1:8099/ui/?train=12951" 2>/dev/null | grep -o 'id="clockShown">[^<]*' || true
echo "position requests total:"
grep -c 'GET /trains/12951/position' /tmp/api-live.log || true
kill $SRV 2>/dev/null || true
wait $SRV 2>/dev/null || true

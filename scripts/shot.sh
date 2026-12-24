#!/bin/bash
# Render one view headless: screenshot(s) + DOM dump(s), then compare the panel with the API.
#   ./scripts/shot.sh 2d|3d
set -e
MODE="${1:-2d}"
AT="${2:-19:50}"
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

shoot() {  # $1 out.png  $2 url  $3 out.html ("" to skip the dump)
  rm -rf /tmp/chrome-prof
  google-chrome --headless=new --no-sandbox --disable-gpu \
    --use-gl=swiftshader --enable-unsafe-swiftshader --hide-scrollbars \
    --window-size=1400,1050 --user-data-dir=/tmp/chrome-prof \
    --virtual-time-budget=15000 --screenshot="$1" "$2" 2> /tmp/chrome.log || true
  if [ -n "$3" ]; then
    rm -rf /tmp/chrome-prof
    google-chrome --headless=new --no-sandbox --disable-gpu \
      --use-gl=swiftshader --enable-unsafe-swiftshader --window-size=1400,1050 \
      --user-data-dir=/tmp/chrome-prof --virtual-time-budget=15000 --dump-dom "$2" > "$3" 2>> /tmp/chrome.log || true
  fi
}

BASE="http://127.0.0.1:8099/ui/?train=12951&freeze=1&at=${AT}&view=${MODE}"
if [ "$MODE" = "2d" ]; then
  shoot /tmp/ui2d-0.png  "${BASE}&delay=0"  /tmp/ui2d-0.html
  shoot /tmp/ui2d-45.png "${BASE}&delay=45" /tmp/ui2d-45.html
else
  shoot /tmp/ui3d-0.png  "${BASE}&delay=0"  ""
  shoot /tmp/ui3d-45.png "${BASE}&delay=45" ""
fi

for tag in 0 45; do
  curl -s "localhost:8099/trains/12951/position?at=${AT}&delay_minutes=${tag}" > "/tmp/pos${tag}.json"
done

python3 - "$MODE" <<'PY'
import json, re, sys
mode = sys.argv[1]
for tag in ('0', '45'):
    pos = json.load(open(f'/tmp/pos{tag}.json'))
    path = f'/tmp/ui{mode}-{tag}.html'
    try:
        html = open(path, encoding='utf-8').read()
    except FileNotFoundError:
        print(f'delay {tag} {mode}: screenshot only (no DOM dump)')
        continue
    def grab(eid):
        m = re.search(rf'id="{eid}"[^>]*>(.*?)<', html, re.S)
        return re.sub(r'<[^>]+>', '', m.group(1)).strip() if m else None
    shown = {k: grab(k) for k in ('nextName', 'schedArr', 'expArr', 'remaining', 'progressText')}
    want = {
        'nextName': pos['next_station']['name'],
        'schedArr': pos['next_station']['scheduled'],
        'expArr': pos['next_station']['expected'],
        'remaining': str(pos['remaining_distance_km']),
    }
    ok = all(shown[k] and shown[k].startswith(want[k]) for k in want)
    print(f'delay {tag}: page {shown}')
    print(f'          api  {want}  agree={ok}')
PY

ls -l /tmp/ui${MODE}-0.png /tmp/ui${MODE}-45.png
kill $SRV 2>/dev/null || true
wait $SRV 2>/dev/null || true

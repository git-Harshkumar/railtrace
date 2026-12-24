#!/bin/bash
# Start the API, hit every endpoint, print the responses, stop it.
cd /workspace/rail || exit 1
export PATH="$PATH:/home/sandbox/.local/bin"
python3 -m uvicorn src.api:app --host 127.0.0.1 --port 8099 --log-level warning > /tmp/api.log 2>&1 &
SRV=$!
for i in $(seq 1 30); do
  if curl -sf localhost:8099/health > /dev/null; then break; fi
  sleep 0.5
done

show() {
  echo "### $1"
  code=$(curl -s -o /tmp/body.json -w '%{http_code}' "localhost:8099$2")
  echo "HTTP $code"
  python3 -m json.tool /tmp/body.json 2>/dev/null | head -${3:-40}
  echo
}

show "GET /health" "/health" 5
show "GET /meta" "/meta" 25
show "GET /trains/12951" "/trains/12951" 30
show "GET /trains/99999 (unknown train)" "/trains/99999" 15
show "GET /between?from=NDLS&to=BCT" "/between?from=NDLS&to=BCT&limit=2" 40
show "GET /between?from=NDLS&to=NDLS (same station)" "/between?from=NDLS&to=NDLS" 12
show "GET /between?from=QQQ&to=BCT (unknown station)" "/between?from=QQQ&to=BCT" 12
show "GET /between?from=BIRL&to=CAMU (no train either way)" "/between?from=BIRL&to=CAMU" 20
show "GET /stations/NDLS" "/stations/NDLS" 25
show "GET /stations/MMCC (no coordinates)" "/stations/MMCC" 15
show "GET /stations?q=delhi" "/stations?q=delhi" 30
show "GET /stations/ZZZZ" "/stations/ZZZZ" 12
show "GET /search?q=rajdhani" "/search?q=rajdhani&limit=3" 30
show "GET /search?q=mumbai rajdhani" "/search?q=mumbai%20rajdhani&limit=2" 25
show "GET /search?q=12951" "/search?q=12951" 18
show "GET /search?q=zzz" "/search?q=zzz" 12

echo "### server log"
head -20 /tmp/api.log
kill $SRV 2>/dev/null
wait $SRV 2>/dev/null
exit 0

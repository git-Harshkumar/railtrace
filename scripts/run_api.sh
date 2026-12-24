#!/bin/bash
cd /workspace/rail || exit 1
pkill -f "uvicorn src.api:app" 2>/dev/null
sleep 1
export PATH="$PATH:/home/sandbox/.local/bin"
nohup python3 -m uvicorn src.api:app --host 127.0.0.1 --port 8099 --log-level warning > /tmp/api.log 2>&1 &
sleep 6
curl -s localhost:8099/health
echo

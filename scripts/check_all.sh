#!/bin/bash
# Full check: rebuild, verify against source, prove idempotency, smoke the API.
set -e
cd /workspace/rail
echo "=========== 1. import"
rm -f var/timetable.db
python3 src/import_data.py
echo
echo "=========== 2. verify four trains row by row against the CSV"
python3 scripts/verify_trains.py 2>/dev/null | tail -3
echo
echo "=========== 3. idempotency"
python3 scripts/check_idempotent.py
echo
echo "=========== 4. coordinate check"
python3 scripts/check_coords.py 2>&1 | head -6
echo
echo "=========== 5. API smoke"
bash scripts/smoke_api.sh > /tmp/smoke.txt 2>&1 || true
grep -c '^###' /tmp/smoke.txt
grep '^HTTP' /tmp/smoke.txt | sort | uniq -c

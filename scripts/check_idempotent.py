"""Import twice and prove the second run leaves the database identical."""
import hashlib
import sqlite3
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "var" / "timetable.db"


def fingerprint(db: Path) -> dict:
    conn = sqlite3.connect(db)
    out = {}
    for table in ("stations", "trains", "stops"):
        rows = conn.execute(f"SELECT * FROM {table} ORDER BY 1, 2").fetchall()
        out[table] = (len(rows), hashlib.sha256(repr(rows).encode()).hexdigest()[:16])
    conn.close()
    return out


def run_import():
    r = subprocess.run([sys.executable, str(ROOT / "src" / "import_data.py")],
                       capture_output=True, text=True, cwd=ROOT)
    if r.returncode != 0:
        print(r.stdout, r.stderr)
        raise SystemExit("import failed")
    return r.stdout


first = run_import()
fp1 = fingerprint(DB)
second = run_import()
fp2 = fingerprint(DB)
print("first run :", fp1)
print("second run:", fp2)
print("identical :", fp1 == fp2)
sys.exit(0 if fp1 == fp2 else 1)

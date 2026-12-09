#!/usr/bin/env bash
# Logs current Radio Thermostat reading to data/history.csv for 1-day and 7-day graphs.
# Usage: ./scripts/log_thermostat.sh [THERMOSTAT_IP]
# Cron example (every 5 minutes):
#   */5 * * * * THERMOSTAT_IP=192.168.1.101 /path/to/RadioThermostatWebApp/scripts/log_thermostat.sh

set -euo pipefail

THERMOSTAT_IP="${1:-${THERMOSTAT_IP:-192.168.1.101}}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$SCRIPT_DIR")"
DATA_DIR="$APP_DIR/data"
CSV_FILE="$DATA_DIR/history.csv"

mkdir -p "$DATA_DIR"

if [ ! -f "$CSV_FILE" ]; then
  echo "timestamp,temp,set_temp,tmode,tstate" > "$CSV_FILE"
fi

JSON_PAYLOAD="$(curl -fsS --max-time 6 "http://${THERMOSTAT_IP}/tstat")"

python3 - "$CSV_FILE" "$JSON_PAYLOAD" <<'PY'
import json
import sys
import time

csv_path = sys.argv[1]
data = json.loads(sys.argv[2])

temp = data.get("temp", -1)
if not isinstance(temp, (int, float)) or temp < 0:
    sys.exit(0)

tmode = data.get("tmode", 0)
tstate = data.get("tstate", 0)
set_temp = ""
if tmode == 1:
    set_temp = data.get("t_heat", "")
elif tmode == 2:
    set_temp = data.get("t_cool", "")
elif tmode == 3:
    if data.get("ttarget") == 2:
        set_temp = data.get("it_cool", data.get("t_cool", ""))
    else:
        set_temp = data.get("it_heat", data.get("t_heat", ""))

now = int(time.time())
cutoff = now - (7 * 24 * 60 * 60)

with open(csv_path, "r", encoding="utf-8") as f:
    lines = f.read().splitlines()

header = "timestamp,temp,set_temp,tmode,tstate"
kept = [header]
for line in lines[1:]:
    if not line.strip():
        continue
    ts_part = line.split(",", 1)[0]
    try:
        if int(ts_part) >= cutoff:
            kept.append(line)
    except ValueError:
        continue

kept.append(f"{now},{temp},{set_temp},{tmode},{tstate}")

with open(csv_path, "w", encoding="utf-8") as f:
    f.write("\n".join(kept) + "\n")
PY

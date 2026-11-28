#!/usr/bin/env bash
# Watchdog for the poller. Prints one of:
#   OK             -> nothing to do (poller alive, no unclaimed alerts)
#   NEED_START     -> poller is not running; host agent must start monitor.sh
#   ALERT ...      -> a new-listing alert was recorded but never reported
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDF="$DIR/monitor.pid"
PENDING="$DIR/pending"
REPORTED="$DIR/reported"
mkdir -p "$PENDING" "$REPORTED"

status=""
if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF" 2>/dev/null)" 2>/dev/null; then
  status="alive:$(cat "$PIDF")"
fi

if ls "$PENDING"/*.alert >/dev/null 2>&1; then
  for f in "$PENDING"/*.alert; do
    echo "ALERT_FILE=$(basename "$f")"
    cat "$f"
    mv "$f" "$REPORTED/" 2>/dev/null
  done
  exit 0
fi

if [ -z "$status" ]; then
  echo "NEED_START"
  echo "last_log=$(tail -n 2 "$DIR/log.txt" 2>/dev/null | tr '\n' ' | ')"
  exit 0
fi

echo "OK $status"

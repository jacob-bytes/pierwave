#!/usr/bin/env bash
# Long-lived poller for the WHMCS "festive offer" store page.
# Prints + exits (code 0) as soon as a new product is detected, so the host
# agent gets a job-completion notification and can tell the user immediately.
# Exits with code 2 after 10 consecutive fetch failures (needs attention).
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INTERVAL="${INTERVAL:-120}"
PIDF="$DIR/monitor.pid"
LOG="$DIR/log.txt"
PENDING="$DIR/pending"
mkdir -p "$PENDING"

echo $$ > "$PIDF"
echo "START $(date '+%F %T') pid=$$ interval=${INTERVAL}s" >> "$LOG"

errors=0
beats=0
cleanup() { rm -f "$PIDF"; echo "STOP $(date '+%F %T')" >> "$LOG"; }
trap cleanup EXIT INT TERM

while true; do
  out="$(python3 "$DIR/watch.py" 2>&1)"
  rc=$?

  if [ "$rc" -ne 0 ]; then
    errors=$((errors + 1))
    echo "$out" | grep -q '^NOTE=' && echo "WARN $(date '+%F %T') rc=$rc $(echo "$out" | grep '^NOTE=' | tr '\n' ' ')" >> "$LOG"
    if [ "$errors" -ge 10 ]; then
      echo "FATAL=10 consecutive fetch/parse failures"
      echo "$out"
      exit 2
    fi
    sleep $((INTERVAL + errors * 30))
    continue
  fi
  errors=0

  if echo "$out" | grep -q '^ALERT='; then
    stamp="$(date '+%Y%m%d-%H%M%S')"
    printf '%s\n' "$out" | grep -E '^(ALERT|NOTE)=' > "$PENDING/$stamp.alert"
    echo "=== NEW LISTING DETECTED $(date '+%F %T') ==="
    cat "$PENDING/$stamp.alert"
    exit 0
  fi

  beats=$((beats + 1))
  if [ $((beats % 15)) -eq 0 ]; then
    echo "HBEAT $(date '+%F %T') checks=$beats status=empty" >> "$LOG"
  fi
  sleep $((INTERVAL + RANDOM % 15))
done

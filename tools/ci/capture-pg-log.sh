#!/bin/sh
# Copies the PostgreSQL server log written during the test run into the telemetry capture directory, so the
# privacy scan (tools/checks/privacy-scan.ts, proof A11) can read it. Usage: capture-pg-log.sh [since]
# Without Docker or without a container on the database port the channel stays "NOT COVERED" (exit 0);
# CI makes it mandatory with PRIVACY_SCAN_REQUIRE=postgres.
DIR=${TELEMETRY_CAPTURE_DIR:-test-output/telemetry}
PORT=${CRM_DB_PORT:-54318}
ID=$(docker ps -q --filter "publish=$PORT" 2>/dev/null | head -n1)
if [ -n "$ID" ]; then
  mkdir -p "$DIR"
  docker logs ${1:+--since "$1"} "$ID" >"$DIR/postgres.log" 2>&1
  exit 0
fi
# No Docker — try the local-postgres.sh log file (tools/local-postgres.sh writes to <PG18_DATA>/../log.txt,
# and system-managed clusters log to /var/log/postgresql/).
PG_DATA=${PG18_DATA:-/var/lib/pg18/data}
LOCAL_LOG="$(dirname "$PG_DATA")/log.txt"
if [ ! -f "$LOCAL_LOG" ]; then
  LOCAL_LOG=$(ls -t /var/log/postgresql/postgresql-*-main.log 2>/dev/null | head -n1)
fi
if [ -z "$LOCAL_LOG" ] || [ ! -f "$LOCAL_LOG" ]; then
  echo "capture-pg-log: no PostgreSQL container on port $PORT and no local log found (postgres channel not covered)"
  exit 0
fi
mkdir -p "$DIR"
if [ -n "$1" ]; then
  # Extract lines at or after the given ISO timestamp (PG log lines start with "YYYY-MM-DD HH:MM:SS")
  SINCE=$(echo "$1" | sed 's/T/ /;s/\..*//')
  awk -v since="$SINCE" '/^[0-9]{4}-/{ts=substr($0,1,19); if(ts>=since) p=1} p' "$LOCAL_LOG" >"$DIR/postgres.log"
else
  cp "$LOCAL_LOG" "$DIR/postgres.log"
fi

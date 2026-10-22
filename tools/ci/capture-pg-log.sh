#!/bin/sh
# Copies the PostgreSQL server log written during the test run into the telemetry capture directory, so the
# privacy scan (tools/checks/privacy-scan.ts, proof A11) can read it. Usage: capture-pg-log.sh [since]
# Without Docker or without a container on the database port the channel stays "NOT COVERED" (exit 0);
# CI makes it mandatory with PRIVACY_SCAN_REQUIRE=postgres.
DIR=${TELEMETRY_CAPTURE_DIR:-test-output/telemetry}
PORT=${CRM_DB_PORT:-54318}
ID=$(docker ps -q --filter "publish=$PORT" 2>/dev/null | head -n1)
if [ -z "$ID" ]; then
  echo "capture-pg-log: no PostgreSQL container on port $PORT (postgres channel not covered)"
  exit 0
fi
mkdir -p "$DIR"
docker logs ${1:+--since "$1"} "$ID" >"$DIR/postgres.log" 2>&1

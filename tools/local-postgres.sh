#!/bin/sh
# Local PostgreSQL 18 for this workspace (no Docker Hub access here). Developers with Docker use
# compose.yaml instead. Cluster locale libc en_US.UTF-8, close to the RDS default (PADR-053 note).
set -e
PG=${PG18_HOME:-/opt/pg18/native}
DATA=${PG18_DATA:-/var/lib/pg18/data}
PORT=${PG18_PORT:-54318}
RUNAS=${PG18_USER:-claude}
# no row values in the server log (05e §2.7 fix 4, proof A11)
LOGOPTS="-c log_error_verbosity=terse -c log_min_error_statement=panic -c log_statement=none -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0 -c max_connections=200"
if [ ! -d "$DATA" ]; then
  mkdir -p "$(dirname "$DATA")" && chown "$RUNAS" "$(dirname "$DATA")"
  runuser -u "$RUNAS" -- "$PG/bin/initdb" -D "$DATA" -U postgres --auth=trust --encoding=UTF8 \
    --locale-provider=libc --locale=en_US.UTF-8 >/dev/null
fi
runuser -u "$RUNAS" -- "$PG/bin/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp $LOGOPTS" -l "$(dirname "$DATA")/log.txt" status >/dev/null 2>&1 \
  || runuser -u "$RUNAS" -- "$PG/bin/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp $LOGOPTS" -l "$(dirname "$DATA")/log.txt" -w start
echo "PostgreSQL 18 on /tmp:$PORT"

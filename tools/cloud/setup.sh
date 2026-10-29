#!/bin/sh
# Setup script for a Claude Code cloud session (Ubuntu 24.04, root). NOT tested in the cloud yet: run it once in a
# throwaway session first and read docs/build/CLOUD.md. Installs PostgreSQL 18 from the PGDG apt repository (the
# image ships 16), starts it on the same socket and port as tools/local-postgres.sh, then installs packages.
# It fails loudly: a wrong PostgreSQL version must never pass quietly.
set -eu
PORT=${PG18_PORT:-54318}
if ! dpkg -s postgresql-18 >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates gnupg lsb-release
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list
  apt-get update -qq
  apt-get install -y -qq postgresql-18
fi
# Own cluster for this project, same log settings as tools/local-postgres.sh (no row values in the server log, proof A11)
if ! pg_lsclusters | grep -q " crm "; then
  pg_createcluster 18 crm -p "$PORT" -s /tmp -- --auth=trust --encoding=UTF8 --locale=C.UTF-8
  cat >> /etc/postgresql/18/crm/postgresql.conf <<CONF
log_error_verbosity = terse
log_min_error_statement = panic
log_statement = none
log_parameter_max_length = 0
log_parameter_max_length_on_error = 0
CONF
fi
pg_ctlcluster 18 crm start 2>/dev/null || true
ver=$(psql -h /tmp -p "$PORT" -U postgres -Atc 'show server_version_num')
case "$ver" in 18*) ;; *) echo "FAIL: expected PostgreSQL 18, got $ver" >&2; exit 1;; esac
echo "PostgreSQL 18 ready on /tmp:$PORT"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22||(a===22&&b<18)){console.error("FAIL: Node "+process.versions.node+" is older than 22.18");process.exit(1)}'
npm ci

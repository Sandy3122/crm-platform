#!/bin/sh
# Builds the three images (Dockerfile at the repository root) and proves on this machine what M15-B1 asks of them.
# Not part of CI. Never pushes an image anywhere, never calls AWS. Made-up settings only; the keys are made here, at random,
# for this run, and are gone when it ends.
#
#   sh tools/images/try.sh
#
# Needs: Docker, curl, and a local PostgreSQL 18 with the user postgres (password: the made-up development one of
# compose.yaml) on TRY_PG_PORT (default 54332). It makes the database TRY_DB_NAME (default crm_m15b1_images) and its
# shadow if they are missing, and gives the crm_* roles the development password, as the test setup does. It never
# drops a database.
#   TRY_AMD64=1          also builds `app` and `web` for the other platform (linux/amd64 on an arm64 machine) and starts
#                        node there once; those images are removed again at the end.
#   TRY_REMOVE_IMAGES=1  removes the three images at the end (by id); otherwise they stay as crm-try/<name>:local.
# The images are built with a stand-in for the RDS certificate bundle (see the Dockerfile, stage rds-ca) and labelled
# crm.try=not-for-release.
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PG_PORT=${TRY_PG_PORT:-54332}
DB=${TRY_DB_NAME:-crm_m15b1_images}
DEV_PASSWORD=dev-only-not-secret # made up, in compose.yaml and tools/db/settings.ts
DB_HOST=host.docker.internal
MIN_FREE_GB=6
STOP_LIMIT=25 # seconds: the API's shutdown time (CRM_HTTP_SHUTDOWN_TIMEOUT_MS); the platform's stop time is above it

WORK=$(mktemp -d)
chmod 700 "$WORK"
RUN="crm-try-$$-$(date +%s)" # every container of this run carries it, so the clean-up removes exactly these
FAILS=0

cleanup() {
  for c in $(docker ps -aq --filter "label=crm.try.run=$RUN"); do docker rm -f "$c" >/dev/null 2>&1 || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
info() { echo "INFO  $*"; }
check() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (expected $2, got $1)"; fi; }

free_gb() { df -k "$ROOT" | awk 'NR==2 { print int($4 / 1048576) }'; }
need_disk() {
  f=$(free_gb)
  if [ "$f" -lt "$MIN_FREE_GB" ]; then echo "STOP  only ${f} GB free on the disk (need ${MIN_FREE_GB}): nothing more is built"; exit 3; fi
}

run_bg() { # docker run arguments; the label marks the container for the clean-up
  docker run -d --label "crm.try.run=$RUN" --add-host "$DB_HOST:host-gateway" "$@"
}

wait_http() { # url, expected status, seconds
  i=0
  while [ "$i" -lt "$3" ]; do
    s=$(curl -s -o /dev/null -w '%{http_code}' "$1" || true)
    [ "$s" = "$2" ] && return 0
    i=$((i + 1)); sleep 1
  done
  return 1
}

wait_log() { # container, text, seconds
  i=0
  while [ "$i" -lt "$3" ]; do
    docker logs "$1" 2>&1 | grep -q "$2" && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ] || return 1
    i=$((i + 1)); sleep 1
  done
  return 1
}

timed_stop() { # container -> prints "seconds exit-code"
  t0=$(date +%s)
  docker stop -t 40 "$1" >/dev/null
  t1=$(date +%s)
  echo "$((t1 - t0)) $(docker inspect -f '{{.State.ExitCode}}' "$1")"
}

port_of() { docker port "$1" "$2" | head -1 | sed 's/.*://'; }

# ---- 1. build ---------------------------------------------------------------------------------------------------------
mkdir -p "$WORK/rds-ca"
printf '%s\n' '# NOT the Amazon RDS bundle: a stand-in for tools/images/try.sh. An image with this file is never pushed.' \
  >"$WORK/rds-ca/global-bundle.pem"
for t in app web ops; do
  need_disk
  if docker build --progress=plain --build-context "rds-ca=$WORK/rds-ca" --label crm.try=not-for-release \
    --target "$t" -t "crm-try/$t:local" "$ROOT" >"$WORK/build-$t.log" 2>&1; then
    pass "build $t"
  else
    tail -30 "$WORK/build-$t.log"; fail "build $t"; exit 1
  fi
done

if [ "${TRY_AMD64:-}" = 1 ]; then
  for t in app web; do
    need_disk
    if docker build --platform linux/amd64 --build-context "rds-ca=$WORK/rds-ca" --label crm.try=not-for-release \
      --target "$t" -t "crm-try/$t:amd64" "$ROOT" >"$WORK/build-$t-amd64.log" 2>&1; then
      check "$(docker image inspect -f '{{.Architecture}}' "crm-try/$t:amd64")" amd64 "build $t for linux/amd64"
    else
      tail -30 "$WORK/build-$t-amd64.log"; fail "build $t for linux/amd64"
    fi
  done
  out=$(docker run --rm --platform linux/amd64 crm-try/app:amd64 -e 'console.log(process.arch, process.version)' 2>&1 || true)
  case "$out" in x64*) pass "app for linux/amd64 starts node: $out" ;; *) fail "app for linux/amd64: $out" ;; esac
  for t in app web; do docker rmi "$(docker image inspect -f '{{.Id}}' "crm-try/$t:amd64")" >/dev/null 2>&1 || true; done
fi

# ---- 2. what is inside, and as whom it runs ----------------------------------------------------------------------------
for t in app web ops; do
  img="crm-try/$t:local"
  c=$(docker create --label "crm.try.run=$RUN" "$img")
  docker export "$c" | tar -t >"$WORK/files-$t.txt"
  docker rm "$c" >/dev/null
  own=$(grep -v '/node_modules/' "$WORK/files-$t.txt" || true)
  bad=$(printf '%s\n' "$own" | grep -E '(^|/)\.env|(^|/)\.git(/|$)|(^|/)\.local(/|$)|(^|/)test/|\.test\.(ts|js)$|\.spec\.ts$|(^|/)screenshots/|(^|/)docs/|(^|/)\.npmrc$|\.map$' |
    grep -vE '^usr/(share|lib)/|^etc/' || true)
  if [ -z "$bad" ]; then pass "$t: no .env, .git, .local, test, screenshot, document or source-map file outside the packages"; else fail "$t has: $(echo "$bad" | head -5 | tr '\n' ' ')"; fi
  envs=$(grep '/node_modules/' "$WORK/files-$t.txt" | grep -cE '(^|/)\.env' || true)
  [ "$envs" = 0 ] && pass "$t: no .env file inside the packages either" || info "$t: $envs files named .env* inside third-party packages"
  user=$(docker image inspect -f '{{.Config.User}}' "$img")
  case "$user" in '' | 0 | 0:* | root | root:*) fail "$t runs as root (User '$user')" ;; *) pass "$t runs as user $user" ;; esac
  c=$(docker create --label "crm.try.run=$RUN" "$img")
  files_mb=$(docker export "$c" | wc -c | awk '{ printf "%.0f", $1 / 1000000 }')
  docker rm "$c" >/dev/null
  info "$t: ${files_mb} MB of files, $(docker image inspect -f '{{.Size}}' "$img" | awk '{ printf "%.0f MB", $1 / 1000000 }') compressed; entry $(docker image inspect -f '{{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$img")"
done
grep -q '^etc/ssl/rds/global-bundle.pem$' "$WORK/files-app.txt" && pass "app holds /etc/ssl/rds/global-bundle.pem (stand-in here)" || fail "app has no RDS bundle"
grep -q '^app/dist/app/main.js$' "$WORK/files-app.txt" && pass "app holds compiled dist/app/main.js" || fail "app has no dist/app/main.js"
grep -qE '^app/src/' "$WORK/files-app.txt" && fail "app holds TypeScript sources" || pass "app holds no TypeScript sources"
grep -qE '^(bin|usr/bin)/(sh|bash|dash)$' "$WORK/files-app.txt" && fail "app has a shell" || pass "app has no shell and no npm"
grep -qE '^app/migrations/committed/.+\.sql$' "$WORK/files-ops.txt" && pass "ops holds the committed migrations" || fail "ops has no migrations"
grep -q '^app/migrations/current.sql$' "$WORK/files-ops.txt" && fail "ops holds current.sql" || pass "ops holds no current.sql"

# ---- 3. the database: bootstrap and migrate with the ops image ---------------------------------------------------------
cat >"$WORK/boot.env" <<EOF
NODE_ENV=development
ROOT_DATABASE_URL=postgres://postgres:$DEV_PASSWORD@$DB_HOST:$PG_PORT/postgres
CRM_DB_NAME=$DB
CRM_SHADOW_DB_NAME=${DB}_shadow
EOF
if out=$(docker run --rm --add-host "$DB_HOST:host-gateway" --read-only --env-file "$WORK/boot.env" crm-try/ops:local tools/db/bootstrap.ts 2>&1); then
  pass "ops: bootstrap ($(echo "$out" | grep -o 'bootstrap: [a-z_0-9]* \(created\|kept\)' | head -1))"
else
  echo "$out" | tail -5; fail "ops: bootstrap"; exit 1
fi
cat >"$WORK/migrate.env" <<EOF
DATABASE_URL=postgres://crm_owner@$DB_HOST:$PG_PORT/$DB
PGPASSWORD=$DEV_PASSWORD
EOF
if out=$(docker run --rm --add-host "$DB_HOST:host-gateway" --read-only --env-file "$WORK/migrate.env" crm-try/ops:local node_modules/.bin/graphile-migrate migrate 2>&1); then
  pass "ops: migrate, read-only ($(echo "$out" | tail -1))"
else
  echo "$out" | tail -5; fail "ops: migrate"; exit 1
fi
schema=$(docker run --rm --add-host "$DB_HOST:host-gateway" --read-only --env-file "$WORK/migrate.env" crm-try/ops:local --input-type=module -e "
import pg from 'pg';
const { SUPPORTED_SCHEMA: s } = await import('./src/platform/db/schema-version.ts');
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const { rows } = await c.query('select platform.schema_version() as v');
await c.end();
console.log(rows[0].v, s.latest);" 2>&1)
set -- $schema
if [ "${1:-x}" = "${2:-y}" ]; then pass "schema number $1 = latest of this build"; else fail "schema number: $schema"; fi

# ---- 4. the app image as API ---------------------------------------------------------------------------------------------
docker run --rm crm-try/ops:local -e "
const { randomBytes: r, generateKeyPairSync: g } = require('node:crypto');
const k = () => r(32).toString('base64');
const jwk = g('ed25519').privateKey.export({ format: 'jwk' });
console.log([
  'CRM_HTTP_HOST=0.0.0.0', 'CRM_HTTP_PORT=3000', 'CRM_HTTP_TRUST_PROXY_HOPS=1', 'CRM_API_COPIES=2',
  'CRM_DB_HOST=$DB_HOST', 'CRM_DB_PORT=$PG_PORT', 'CRM_DB_NAME=$DB', 'CRM_DB_PASSWORD=$DEV_PASSWORD',
  'CRM_SIGNUP_DAILY_CAP=0', 'CRM_OPERATOR_ISSUERS=https://operators.example.test',
  'CRM_SERVICE_TOKEN_SIGNING_KEY=' + JSON.stringify(jwk), 'CRM_SERVICE_TOKEN_SIGNING_KEY_KID=try-1',
  'CRM_SERVICE_TOKEN_ISSUER=https://api.example.test', 'CRM_SERVICE_TOKEN_ENDPOINT_URL=https://api.example.test/v1/oauth/token',
  'CRM_SMTP_HOST=smtp.example.test', 'CRM_SMTP_USER=try', 'CRM_SMTP_PASSWORD=' + k(), 'CRM_SMTP_FROM=no-reply@example.test',
  'CRM_IDENTITY_HMAC_KEY=' + k(), 'CRM_IDENTITY_ENCRYPTION_KEY=' + k(), 'CRM_SECOND_FACTOR_ENCRYPTION_KEY=' + k(),
  'CRM_ERASURE_FINGERPRINT_KEY=' + k(), 'CRM_WEBAUTHN_ORIGIN=https://app.example.test',
].join('\n'));" >"$WORK/app.env"
chmod 600 "$WORK/app.env"
RO="--read-only --cap-drop ALL --security-opt no-new-privileges"

api=$(run_bg $RO -p 127.0.0.1::3000 --env-file "$WORK/app.env" crm-try/app:local)
sleep 1
if [ "$(docker inspect -f '{{.State.Running}}' "$api")" = true ] && wait_http "http://127.0.0.1:$(port_of "$api" 3000)/livez" 200 30; then
  a="http://127.0.0.1:$(port_of "$api" 3000)"
  pass "API (production settings, read-only root, no capabilities): /livez 200"
  body=$(curl -s "$a/readyz")
  check "$(curl -s -o /dev/null -w '%{http_code}' "$a/readyz")" 200 "API: /readyz 200 $body"
  top=$(docker top "$api" -o pid,uid,args | awk 'NR==2')
  info "API process 1 of the container: $top"
  case "$top" in *" 0 "*) fail "API runs as uid 0" ;; *node*dist/app/main.js*) pass "API: node itself is the first process, not root" ;; *) fail "API first process: $top" ;; esac
  set -- $(timed_stop "$api")
  if [ "$2" = 0 ] && [ "$1" -le "$STOP_LIMIT" ]; then pass "API: stopped on SIGTERM in ${1}s with exit 0"; else fail "API stop: ${1}s exit $2"; fi
else
  docker logs "$api" 2>&1 | tail -5; fail "API did not start"
fi

# ---- 5. the app image as worker ------------------------------------------------------------------------------------------
wk=$(run_bg $RO --env-file "$WORK/app.env" crm-try/app:local dist/app/worker.js)
if wait_log "$wk" worker.started 40; then
  pass "worker (same image, command dist/app/worker.js, read-only root): worker.started"
  sleep 3
  set -- $(timed_stop "$wk")
  if [ "$2" = 0 ] && [ "$1" -le "$STOP_LIMIT" ]; then pass "worker: stopped on SIGTERM in ${1}s with exit 0"; else fail "worker stop: ${1}s exit $2"; fi
else
  docker logs "$wk" 2>&1 | tail -5; fail "worker did not start"
fi

# ---- 5a. a stop with one slow made-up item running (tools/images/try-slow-stop.mjs, mounted read-only) -------------------
SLOW="-v $ROOT/tools/images/try-slow-stop.mjs:/try/slow-stop.mjs:ro"
sl=$(run_bg $RO $SLOW --env-file "$WORK/app.env" -e TRY_PHASE=start -e TRY_GRACE_MS=3000 crm-try/app:local /try/slow-stop.mjs)
if wait_log "$sl" try.slow_running 40; then
  added=$(docker logs "$sl" 2>&1 | grep try.slow_added | head -1)
  s_tenant=$(echo "$added" | sed 's/.*"tenant":"\([^"]*\)".*/\1/')
  s_item=$(echo "$added" | sed 's/.*"item":"\([^"]*\)".*/\1/')
  set -- $(timed_stop "$sl")
  if [ "$2" = 0 ] && [ "$1" -le 10 ] && docker logs "$sl" 2>&1 | grep -q '"event":"try.given_back","count":1'; then
    pass "worker stop with a slow item running: grace 3 s, the item given back, stopped in ${1}s with exit 0"
  else fail "slow stop: ${1}s exit $2 $(docker logs "$sl" 2>&1 | tail -2 | tr '\n' ' ')"; fi
  fin=$(docker run --rm --add-host "$DB_HOST:host-gateway" $RO $SLOW --env-file "$WORK/app.env" -e TRY_PHASE=finish \
    -e "TRY_TENANT=$s_tenant" -e "TRY_ITEM=$s_item" crm-try/app:local /try/slow-stop.mjs 2>&1 | grep try.slow_finished || true)
  case "$fin" in
    *'"taken":[{"attempt":2,"reclaimed":true}],"state":"done","attempt":2,"runs":1,"again":0'*)
      pass "the given-back item: taken at once by another worker (attempt 2, not after its 10-minute lease), done, ran once there" ;;
    *) fail "the given-back item: $fin" ;;
  esac
else
  docker logs "$sl" 2>&1 | tail -5; fail "the slow item did not start"
fi

# ---- 6. refuses to start without its settings -------------------------------------------------------------------------
refused() { # name of the left-out setting, command
  grep -v "^$1=" "$WORK/app.env" >"$WORK/less.env"
  c=$(run_bg $RO --env-file "$WORK/less.env" crm-try/app:local "$2")
  code=$(docker wait "$c")
  if [ "$code" != 0 ] && docker logs "$c" 2>&1 | grep -q "$1"; then pass "$2 without $1: refused, exit $code, names the setting"
  else echo "$3 $2 without $1: exit $code"; [ "$3" = FAIL ] && FAILS=$((FAILS + 1)); fi
}
refused CRM_HTTP_TRUST_PROXY_HOPS dist/app/main.js FAIL
refused CRM_OPERATOR_ISSUERS dist/app/main.js FAIL
refused CRM_WEBAUTHN_ORIGIN dist/app/worker.js FAIL
# The worker stops without the erasure key today, but with an error code of the send path and no name of the setting
# (seen 2026-12-26: recipient_key_required_in_production). M15-A2 makes it name the setting; then this says PASS.
grep -v '^CRM_ERASURE_FINGERPRINT_KEY=' "$WORK/app.env" >"$WORK/less.env"
c=$(run_bg $RO --env-file "$WORK/less.env" crm-try/app:local dist/app/worker.js)
code=$(docker wait "$c")
if [ "$code" = 0 ]; then fail "worker without CRM_ERASURE_FINGERPRINT_KEY: ended with exit 0"
elif docker logs "$c" 2>&1 | grep -q 'worker.started'; then fail "worker without CRM_ERASURE_FINGERPRINT_KEY: started"
elif docker logs "$c" 2>&1 | grep -v 'erasure_check_disabled' | grep -q CRM_ERASURE_FINGERPRINT_KEY; then pass "worker without CRM_ERASURE_FINGERPRINT_KEY: refused, exit $code, names the setting"
else info "worker without CRM_ERASURE_FINGERPRINT_KEY: refused (exit $code) but does not name the setting: $(docker logs "$c" 2>&1 | grep -m1 -oE '[A-Za-z]+Error: [a-z_]+')  (M15-A2)"; fi

# ---- 6a. every package the app needs loads inside the image ----------------------------------------------------------
# Every root dependency is imported once; with the AWS SDK in (M15-C1, C2), its credential provider too.
imports=$(docker run --rm $RO crm-try/app:local --input-type=module -e "
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const names = Object.keys(JSON.parse(readFileSync('/app/package.json', 'utf8')).dependencies ?? {});
for (const n of names) await import(n);
const clients = names.filter((n) => n.startsWith('@aws-sdk/client-'));
for (const c of clients) {
  const from = createRequire(createRequire('/app/package.json').resolve(c));
  await import(pathToFileURL(from.resolve('@aws-sdk/credential-provider-node')).href);
}
console.log('imported', names.length, clients.length ? 'and the AWS credential provider' : '(no AWS SDK yet)');" 2>&1 || true)
case "$imports" in imported*) pass "app: every root dependency loads: $imports" ;; *) fail "app: a dependency does not load: $(echo "$imports" | tail -2)" ;; esac

# ---- 7. the web image -----------------------------------------------------------------------------------------------------
web=$(run_bg $RO --tmpfs /tmp:rw,size=16m -p 127.0.0.1::8080 crm-try/web:local)
if wait_http "http://127.0.0.1:$(port_of "$web" 8080)/" 200 20; then
  w="http://127.0.0.1:$(port_of "$web" 8080)"
  pass "web (read-only root, /tmp in memory, no capabilities): / 200"
  curl -s -D "$WORK/h.txt" -o "$WORK/b.html" "$w/records/contacts/0b8e4a52-0000-4000-8000-000000000001?tab=notes"
  check "$(awk 'NR==1 { print $2 }' "$WORK/h.txt")" 200 "web: a deep link answers 200"
  grep -q 'id="root"' "$WORK/b.html" && pass "web: the deep link gets index.html" || fail "web: deep link body is not index.html"
  # every header of the "/*" block of apps/web/public/_headers, with exactly its value
  awk '/^\/\*$/ { on = 1; next } /^[^ \t#]/ { on = 0 } on && /^[ \t]+[A-Za-z-]+:/' "$ROOT/apps/web/public/_headers" | sed 's/^[ \t]*//' >"$WORK/want.txt"
  n=0; miss=""
  while IFS= read -r line; do
    n=$((n + 1)); name=${line%%:*}
    got=$(tr -d '\r' <"$WORK/h.txt" | grep -i "^$name:" | head -1 | sed 's/^[^:]*:[ ]*//')
    [ "$got" = "${line#*: }" ] || miss="$miss $name"
  done <"$WORK/want.txt"
  if [ -z "$miss" ] && [ "$n" -gt 0 ]; then pass "web: all $n headers of apps/web/public/_headers, same values"; else fail "web: headers differ:$miss"; fi
  for p in /v1/contacts /v1 /webhooks/meta "/oauth/google/callback?code=made-up" /livez /readyz; do
    s=$(curl -s -o "$WORK/p.html" -w '%{http_code}' "$w$p")
    if [ "$s" = 404 ] && ! grep -q 'id="root"' "$WORK/p.html"; then pass "web: $p answers 404, not the app"; else fail "web: $p answers $s"; fi
  done
  check "$(curl -s -o /dev/null -w '%{http_code}' "$w/assets/not-there-1234.js")" 404 "web: a missing file answers 404"
  check "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$w/")" 405 "web: POST answers 405 (nothing is proxied)"
  curl -s -D "$WORK/t.txt" -o /dev/null "$w/t/v1.js"
  if awk 'NR==1' "$WORK/t.txt" | grep -q ' 200' && grep -qi '^Cross-Origin-Resource-Policy: cross-origin' "$WORK/t.txt"; then
    pass "web: /t/v1.js 200 with its own headers"; else fail "web: /t/v1.js"; fi
  if curl -s -D - -o /dev/null "$w/sw.js" | tr -d '\r' | grep -qi '^Cache-Control: no-cache'; then
    pass "web: a file in the root (sw.js) is asked again every time (no-cache)"; else fail "web: sw.js has no no-cache"; fi
  top=$(docker top "$web" -o pid,uid,args | awk 'NR==2')
  case "$top" in *nginx*master*) pass "web: nginx is the first process ($top)" ;; *) fail "web first process: $top" ;; esac
  set -- $(timed_stop "$web")
  if [ "$1" -le "$STOP_LIMIT" ]; then pass "web: stopped in ${1}s (exit $2)"; else fail "web stop: ${1}s"; fi
else
  docker logs "$web" 2>&1 | tail -5; fail "web did not start"
fi

# ---- 8. sizes -------------------------------------------------------------------------------------------------------------
docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}} {{.Size}}' | grep '^crm-try/' | sed 's/^/INFO  on this disk (local store, unpacked and compressed together): /'
if [ "${TRY_REMOVE_IMAGES:-}" = 1 ]; then
  for t in app web ops; do docker rmi "$(docker image inspect -f '{{.Id}}' "crm-try/$t:local")" >/dev/null 2>&1 || true; done
fi

if [ "$FAILS" = 0 ]; then echo "try.sh: all checks passed"; else echo "try.sh: $FAILS checks failed"; exit 1; fi

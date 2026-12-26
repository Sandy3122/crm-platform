#!/bin/sh
# Release gate "migrations from the previous release" (PADR-057 C, PADR-025).
# Builds a database at the last release tag with that release's migrations, then applies this
# revision's migrations on top, then runs the structural catalog check.
# Needs: ROOT_DATABASE_URL (superuser) and CRM_DB_PASSWORD (or CRM_DB_OWNER_PASSWORD, the owner's own); run from the repository root.
set -eu
PREV=$(git tag --list 'release-*' --sort=-creatordate | head -n 1)
if [ -z "$PREV" ]; then
  echo "migrate-from-previous: no release tag yet; the from-empty migration gate covers this revision"
  exit 0
fi
DB=crm_upgrade_check
node -e "import('./tools/db/bootstrap.ts').then(m => m.createDatabase(process.env.ROOT_DATABASE_URL, '$DB'))"
OWNER_URL=$(node -e "const u=new URL(process.env.ROOT_DATABASE_URL);u.username='crm_owner';u.password=process.env.CRM_DB_OWNER_PASSWORD||process.env.CRM_DB_PASSWORD;u.pathname='/$DB';console.log(u.toString())")
ROOT_DB_URL=$(node -e "const u=new URL(process.env.ROOT_DATABASE_URL);u.pathname='/$DB';console.log(u.toString())")
WT=$(mktemp -d)
git worktree add --detach "$WT" "$PREV" >/dev/null
(cd "$WT" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null && DATABASE_URL="$OWNER_URL" npx graphile-migrate migrate)
git worktree remove --force "$WT"
DATABASE_URL="$OWNER_URL" npx graphile-migrate migrate
CATALOG_DATABASE_URL="$ROOT_DB_URL" node tools/checks/db-catalog.ts
echo "migrate-from-previous: $PREV -> HEAD OK"

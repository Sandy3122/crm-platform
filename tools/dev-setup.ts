// One-time (and safe to repeat) developer setup:  npm run setup:dev
// 1. checks Node.js; 2. creates .env.local from the Docker example if missing; 3. checks the database is up;
// 4. creates roles and the dev databases if missing (never drops existing ones); 5. applies migrations;
// 6. runs the structural isolation check. Synthetic data only.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { checkCatalog } from './checks/db-catalog.ts';
import { bootstrapRoles, ensureDatabase, refuseForeignDatabases } from './db/bootstrap.ts';
import { BootstrapRefused, type BootstrapSettings, bootstrapSettings } from './db/settings.ts';
import {
  ENV_FILE,
  EnvFileRefused,
  ensureDevSignInSettings,
  ensureDevWhatsAppSettings,
  loadLocalEnv,
} from './env.ts';

const ok = (m: string) => console.log(`  ok   ${m}`);
const fail = (m: string, fix: string): never => {
  console.error(`  FAIL ${m}\n       → ${fix}`);
  process.exit(1);
};

console.log('Developer setup');
if (process.env.NODE_ENV === 'production')
  fail('NODE_ENV is production: this command is for development only', 'nothing was changed');

const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  fail(
    `Node.js ${process.versions.node}`,
    'install Node.js 24 LTS (https://nodejs.org) and open a new terminal',
  );
}
ok(`Node.js ${process.versions.node}${major < 24 ? ' (works; Node.js 24 LTS recommended)' : ''}`);

if (!existsSync(ENV_FILE)) {
  copyFileSync(fileURLToPath(new URL('../.env.docker.example', import.meta.url)), ENV_FILE);
  ok(
    'created .env.local from .env.docker.example (Docker settings; edit it if you run PostgreSQL another way)',
  );
} else ok('.env.local found');
const added = ensureDevSignInSettings();
if (added.length) ok(`added dev sign-in settings to .env.local (${added.join(', ')})`);
const whatsapp = ensureDevWhatsAppSettings();
if (whatsapp.length) ok(`added WhatsApp dev settings to .env.local (${whatsapp.join(', ')})`);

let settings: BootstrapSettings;
try {
  loadLocalEnv();
  if (!process.env.ROOT_DATABASE_URL)
    fail('ROOT_DATABASE_URL is not set', 'add it to .env.local (see .env.docker.example)');
  settings = bootstrapSettings(process.env, { developmentCommand: true });
} catch (e) {
  if (!(e instanceof BootstrapRefused || e instanceof EnvFileRefused)) throw e;
  settings = fail(e.message, 'the database was not changed; correct the setting and run this again');
}
const { rootUrl } = settings;
// graphile-migrate takes the database from its own address: both must mean the same one
for (const [address, setting, name] of [
  ['DATABASE_URL', 'CRM_DB_NAME', settings.database],
  ['SHADOW_DATABASE_URL', 'CRM_SHADOW_DB_NAME', settings.shadowDatabase],
] as const) {
  const url = process.env[address];
  if (url && URL.canParse(url) && new URL(url).pathname !== `/${name}`)
    fail(
      `${address} and ${setting} name different databases`,
      'correct .env.local; the database was not changed',
    );
}
const probe = new pg.Client({ connectionString: rootUrl, connectionTimeoutMillis: 5000 });
try {
  await probe.connect();
  const r = (
    await probe.query<{ v: string; n: number }>(
      "select current_setting('server_version') as v, current_setting('server_version_num')::int as n",
    )
  ).rows[0];
  const v = r?.v ?? '?';
  // PostgreSQL 18 only (05f §7.1 #16): uuidv7() and the rest of the schema rely on it.
  if (!r || r.n < 180000)
    fail(`PostgreSQL ${v}`, 'this project needs PostgreSQL 18 or later (docker compose up -d starts it)');
  ok(`PostgreSQL ${v} reachable`);
} catch (e) {
  fail(
    `cannot reach PostgreSQL (${(e as Error).message})`,
    'start it with: docker compose up -d   (wait ~10 seconds, then run this again)',
  );
} finally {
  await probe.end().catch(() => undefined);
}

try {
  await refuseForeignDatabases(settings);
} catch (e) {
  if (!(e instanceof BootstrapRefused)) throw e;
  fail(e.message, 'nothing was changed in the database');
}
await bootstrapRoles(settings);
ok(
  'database roles (crm_owner, crm_app, crm_dispatcher, crm_router, crm_provisioner, crm_eraser, crm_connector, crm_deleter, crm_identity_remover)',
);

for (const name of [settings.database, settings.shadowDatabase]) {
  if (name === undefined) continue;
  const created = await ensureDatabase(rootUrl, name);
  ok(`database ${name}${created ? ' (created)' : ' (kept)'}`);
}

for (const args of [['migrate'], ['watch', '--once']]) {
  const r = spawnSync('npx', ['graphile-migrate', ...args], {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });
  if (r.status !== 0)
    fail(`graphile-migrate ${args.join(' ')}`, 'read the error above; ask Claude Code to fix it');
}
ok(`migrations applied to ${settings.database}`);

const devUrl = new URL(rootUrl);
devUrl.pathname = `/${encodeURIComponent(settings.database)}`;
const problems = await checkCatalog(devUrl.toString());
if (problems.length)
  fail(`isolation catalog check: ${problems.join('; ')}`, 'do not continue; ask Claude Code to investigate');
ok('isolation catalog check');

console.log(`
Ready. Next:
  claude              start Claude Code in this folder (approve the shadcn and playwright MCP servers)
  /gates              inside Claude Code: run every local release gate
Then paste prompt 1 and prompt 2 from docs/claude-code/MASTER_PROMPTS.md.`);

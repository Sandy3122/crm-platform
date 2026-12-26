// Per-test-file database cloned from the migrated template.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { Config } from '../../src/platform/config/index.ts';
import { Database, sql } from '../../src/platform/db/index.ts';
import { provisionTenant } from '../../src/platform/tenancy/index.ts';
import { DB_HOST, DB_PASSWORD, DB_PORT, ROOT_DATABASE_URL, TEMPLATE_DB, urlFor } from './env.ts';

export interface TestDb {
  name: string;
  db: Database;
  config: Config['db'];
  /** a raw client for a role, outside the application's helper (for proofs only) */
  raw(
    role:
      | 'postgres'
      | 'crm_app'
      | 'crm_dispatcher'
      | 'crm_router'
      | 'crm_owner'
      | 'crm_provisioner'
      | 'crm_eraser'
      | 'crm_connector'
      | 'crm_deleter'
      | 'crm_identity_remover',
  ): Promise<pg.Client>;
  dispose(): Promise<void>;
}

export async function createTestDb(
  opts: { appPoolSize?: number; statementTimeoutMs?: number } = {},
): Promise<TestDb> {
  // the fixed letter: a random part of digits only reads like a phone number to the telemetry privacy scan (A11)
  const name = `crm_t_x${randomBytes(6).toString('hex')}`;
  const root = new pg.Client({ connectionString: ROOT_DATABASE_URL });
  await root.connect();
  await root.query(`create database ${name} template ${TEMPLATE_DB} owner crm_owner`);
  await root.end();

  const role = (user: string, poolSize: number) => ({ user, password: DB_PASSWORD, poolSize });
  const config: Config['db'] = {
    host: DB_HOST,
    port: DB_PORT,
    database: name,
    statementTimeoutMs: opts.statementTimeoutMs ?? 10_000,
    app: role('crm_app', opts.appPoolSize ?? 5),
    dispatcher: role('crm_dispatcher', 2),
    router: role('crm_router', 1),
    provisioner: role('crm_provisioner', 1),
    eraser: role('crm_eraser', 1),
    connector: role('crm_connector', 1),
    deleter: role('crm_deleter', 1),
  };
  const db = new Database(config, { identityRemover: role('crm_identity_remover', 1) });
  const clients: pg.Client[] = [];
  return {
    name,
    db,
    config,
    async raw(user) {
      const c = new pg.Client({ connectionString: urlFor(name, user) });
      await c.connect();
      clients.push(c);
      return c;
    },
    async dispose() {
      await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
      await db.close();
      const r = new pg.Client({ connectionString: ROOT_DATABASE_URL });
      await r.connect();
      await r.query(`drop database if exists ${name} with (force)`);
      await r.end();
    },
  };
}

export const UAE_LOCATION = { countryCode: 'AE', timeZone: 'Asia/Dubai', phoneCountry: 'AE' };
export const INDIA_LOCATION = { countryCode: 'IN', timeZone: 'Asia/Kolkata', phoneCountry: 'IN' };

export async function makeTenant(db: Database, name: string, country: 'AE' | 'IN' = 'AE') {
  const loc = country === 'AE' ? UAE_LOCATION : INDIA_LOCATION;
  const tenant = await provisionTenant(db, {
    name,
    countryCode: country,
    locations: [{ name: `${name} main`, ...loc }],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-of-${name}` },
  });
  // M10-06 (PADR-093): provisioning writes platform.field_settings.free_text_default = 'health' for every new tenant.
  // The ~220 files that build their tenant here were written when a new text field was always 'normal' (and many pass
  // `permission: null`, which a health field refuses), so a test tenant keeps today's behaviour: the row provisioning
  // already wrote is UPDATED (never inserted: its primary key exists) to 'normal'. A test that wants the health default
  // sets it itself; the provisioning default is proven separately with provisionTenant called directly
  // (test/field-settings-migration.test.ts). The version stays at 1, as after provisioning.
  await db.withTenant(tenant.tenantId, async ({ db: tx }) => {
    await sql`update platform.field_settings set free_text_default = 'normal'`.execute(tx);
  });
  return tenant;
}

/** A partner's sandbox tenant (M12-19), made the way ops:create-sandbox makes it: the kind is chosen by the insert. */
export const makeSandbox = (db: Database, name: string) =>
  provisionTenant(db, {
    name,
    countryCode: 'AE',
    locations: [{ name: `${name} main`, ...UAE_LOCATION }],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-of-${name}` },
    kind: 'sandbox',
  });

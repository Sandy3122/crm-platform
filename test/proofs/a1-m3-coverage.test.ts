// Proof A1, M3 coverage (M3-03; claude/14 section 2a; PADR-003, 015, 019): every tenant table migration 000034 added
// (the Unite adapter's tables) has row level security enabled and forced with exactly the standard policy, each
// tenant holds rows in it, tenant B cannot see, change or remove tenant A's rows, and a row of tenant B cannot point
// at tenant A's connection, doctor, service, Contact or booking (the composite foreign keys carry the tenant).
// Synthetic data only.
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Side = { tenantId: string; locationId: string; ids: Record<string, string> };
let t: TestDb;
let A: Side;
let B: Side;

const EXPECTED = [
  'platform.unite_connection',
  'platform.unite_doctor_map',
  'platform.unite_visit_type_map',
  'contact.external_ref',
  'platform.booking_external_link',
  'platform.unite_window_state',
  // migration 000035 (M3-08, M3-09)
  'platform.sync_attention_item',
  'platform.external_operation',
];

async function seed(name: string): Promise<Side> {
  const tn = await makeTenant(t.db, name, 'AE');
  const ids: Record<string, string> = {};
  const locationId = tn.locationIds[0] as string;
  await t.db.withTenant(tn.tenantId, async ({ db }) => {
    const one = async <T>(q: ReturnType<typeof sql<T>>) => (await q.execute(db)).rows[0] as T;
    ids.service = (
      await one<{ id: string }>(
        sql`insert into platform.booking_service (name, duration_minutes) values ('Unmapped visit type', 30) returning id`,
      )
    ).id;
    ids.connection = (
      await one<{ id: string }>(
        sql`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
            values (${`${name} Unite`}, 'sec_unite_connection_00000000000000000000000000000000', ${ids.service}) returning id`,
      )
    ).id;
    ids.resource = (
      await one<{ id: string }>(
        sql`insert into platform.bookable_resource (name) values (${`${name} doctor`}) returning id`,
      )
    ).id;
    await sql`insert into platform.unite_doctor_map (unite_connection_id, doctor_id, external_name, resource_id)
              values (${ids.connection}, 'D-1', 'Dr Test', ${ids.resource})`.execute(db);
    await sql`insert into platform.unite_visit_type_map (unite_connection_id, raw_value, service_id)
              values (${ids.connection}, 'Check-up', ${ids.service})`.execute(db);
    ids.contact = (
      await one<{ id: string }>(
        sql`insert into contact.contact (name, created_at, updated_at) values (${`${name} person`}, now(), now()) returning id`,
      )
    ).id;
    await sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
              values (${ids.contact}, ${ids.connection}, 'unite_pin', 'C-1', 'P-100')`.execute(db);
    ids.booking = (
      await one<{ id: string }>(
        sql`insert into platform.booking (location_id, service_id, starts_at, ends_at, capacity)
            values (${locationId}, ${ids.service}, '2026-06-02T09:00:00Z', '2026-06-02T09:30:00Z', 1) returning id`,
      )
    ).id;
    await sql`insert into platform.booking_external_link
                (booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
              values (${ids.booking}, ${ids.connection}, 'C-1', 'A-1', '02-06-2026 09:00', '02-06-2026 09:30', 'AAC', 'f00')`.execute(
      db,
    );
    await sql`insert into platform.unite_window_state (unite_connection_id, location_id, window_kind, next_due_at)
              values (${ids.connection}, ${locationId}, 'near', '2026-06-02T09:00:00Z')`.execute(db);
    await sql`insert into platform.sync_attention_item (unite_connection_id, location_id, kind, appointment_id, booking_id)
              values (${ids.connection}, ${locationId}, 'missing', 'A-1', ${ids.booking})`.execute(db);
    await sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, correlation_id)
              values (${ids.connection}, ${ids.booking}, 'A-1', 'cancel', ${uuidv7()})`.execute(db);
  });
  return { tenantId: tn.tenantId, locationId, ids };
}

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('M3 Tenant A');
  B = await seed('M3 Tenant B');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

describe('A1 M3 tables (migration 000034)', () => {
  it('the tables found in migrations 000034 and 000035 are exactly the eight M3 tables', () => {
    const fromMigration = [
      ...new Set(
        readdirSync('migrations/committed')
          .filter((f) => /^00003[45]-/.test(f))
          .flatMap((f) =>
            [
              ...readFileSync(`migrations/committed/${f}`, 'utf8').matchAll(
                /create table (?:if not exists )?(\w+\.\w+)/gi,
              ),
            ].map((m) => m[1] as string),
          ),
      ),
    ];
    // a migration still pending in current.sql counts too, but only while M3's own last migration (000035) is
    // uncommitted: after that a pending table belongs to a later milestone, which pins it in its own proof
    const m3Committed = readdirSync('migrations/committed').some((f) => /^000035[-.]/.test(f));
    const pending = m3Committed
      ? []
      : [
          ...readFileSync('migrations/current.sql', 'utf8').matchAll(
            /create table (?:if not exists )?(\w+\.\w+)/gi,
          ),
        ].map((m) => m[1] as string);
    const source = [...new Set([...fromMigration, ...pending])];
    expect([...source].sort()).toEqual([...EXPECTED].sort());
  });

  it.each(EXPECTED)(
    '%s: row level security enabled and forced, exactly the standard policy, tenant_id NOT NULL',
    async (table) => {
      const [schema, name] = table.split('.');
      const root = await t.raw('postgres');
      const r = await root.query(
        `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`,
        [schema, name],
      );
      expect(r.rows[0], table).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
        policies: 1,
        polname: 'tenant_isolation',
        expr: '(tenant_id = platform.current_tenant_id())',
        notnull: true,
      });
    },
  );

  it.each(EXPECTED)(
    '%s: each tenant sees its own rows only; tenant B cannot see, change or remove tenant A rows',
    async (table) => {
      const tbl = sql.raw(table);
      const rowsOf = (s: Side) =>
        t.db.withTenant(
          s.tenantId,
          async ({ db }) =>
            (await sql<{ tenant_id: string }>`select tenant_id from ${tbl} x`.execute(db)).rows,
        );
      const a = await rowsOf(A);
      const b = await rowsOf(B);
      expect(a.length, `${table}: tenant A has rows`).toBeGreaterThan(0);
      expect(b.length, `${table}: tenant B has rows`).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenantId]));
      expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenantId]));
      for (const stmt of [
        sql`update ${tbl} set tenant_id = tenant_id where tenant_id = ${A.tenantId}`,
        sql`delete from ${tbl} where tenant_id = ${A.tenantId}`,
      ]) {
        const touched = await t.db
          .withTenant(B.tenantId, async ({ db }) => Number((await stmt.execute(db)).numAffectedRows ?? 0))
          .catch((e: Error) => {
            expect(e.message).toMatch(/permission denied/);
            return 0;
          });
        expect(touched).toBe(0);
      }
      expect((await rowsOf(A)).length).toBe(a.length);
    },
  );

  it('without a tenant context nothing is visible', async () => {
    for (const table of EXPECTED) {
      const n = await t.db.withPlatform(
        async ({ db }) =>
          (await sql<{ n: number }>`select count(*)::int as n from ${sql.raw(table)}`.execute(db)).rows[0]?.n,
      );
      expect(n, table).toBe(0);
    }
  });

  it("a row of tenant B cannot reference tenant A's connection, doctor resource, service, Contact or booking", async () => {
    const cases: [string, ReturnType<typeof sql>][] = [
      [
        'doctor map -> connection',
        sql`insert into platform.unite_doctor_map (unite_connection_id, doctor_id, external_name, resource_id)
            values (${A.ids.connection}, 'D-X', 'Dr X', ${B.ids.resource})`,
      ],
      [
        'doctor map -> resource',
        sql`insert into platform.unite_doctor_map (unite_connection_id, doctor_id, external_name, resource_id)
            values (${B.ids.connection}, 'D-Y', 'Dr Y', ${A.ids.resource})`,
      ],
      [
        'visit type -> service',
        sql`insert into platform.unite_visit_type_map (unite_connection_id, raw_value, service_id)
            values (${B.ids.connection}, 'Other', ${A.ids.service})`,
      ],
      [
        'external ref -> contact',
        sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
            values (${A.ids.contact}, ${B.ids.connection}, 'unite_pin', 'C-9', 'P-9')`,
      ],
      [
        'external ref -> connection',
        sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
            values (${B.ids.contact}, ${A.ids.connection}, 'unite_pin', 'C-9', 'P-8')`,
      ],
      [
        'booking link -> booking',
        sql`insert into platform.booking_external_link
              (booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
            values (${A.ids.booking}, ${B.ids.connection}, 'C-1', 'A-9', 'x', 'y', 'AAC', 'f')`,
      ],
      [
        'window state -> connection',
        sql`insert into platform.unite_window_state (unite_connection_id, location_id, window_kind, next_due_at)
            values (${A.ids.connection}, ${B.locationId}, 'far', '2026-06-02T09:00:00Z')`,
      ],
      [
        'attention item -> connection',
        sql`insert into platform.sync_attention_item (unite_connection_id, location_id, kind, appointment_id)
            values (${A.ids.connection}, ${B.locationId}, 'missing', 'X-1')`,
      ],
      [
        'attention item -> booking',
        sql`insert into platform.sync_attention_item (unite_connection_id, location_id, kind, appointment_id, booking_id)
            values (${B.ids.connection}, ${B.locationId}, 'missing', 'X-2', ${A.ids.booking})`,
      ],
      [
        'operation -> booking',
        sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, correlation_id)
            values (${B.ids.connection}, ${A.ids.booking}, 'X-3', 'cancel', ${uuidv7()})`,
      ],
      [
        'connection -> fallback service',
        sql`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
            values ('Sneaky', 'sec_unite_connection_11111111111111111111111111111111', ${A.ids.service})`,
      ],
    ];
    for (const [name, stmt] of cases) {
      const err = await t.db
        .withTenant(B.tenantId, async ({ db }) => {
          await stmt.execute(db);
          return null;
        })
        .catch((e: Error) => e);
      expect(err, name).toBeInstanceOf(Error);
      expect((err as Error).message, name).toMatch(/foreign key|violates/);
    }
  });

  it('the constraints that make the adapter safe hold: one booking per appointment, one active binding per clinic', async () => {
    const dupAppointment = t.db.withTenant(A.tenantId, async ({ db }) => {
      const booking = (
        await sql<{
          id: string;
        }>`insert into platform.booking (location_id, service_id, starts_at, ends_at, capacity)
          values (${A.locationId}, ${A.ids.service}, '2026-06-03T09:00:00Z', '2026-06-03T09:30:00Z', 1) returning id`.execute(
          db,
        )
      ).rows[0]?.id;
      await sql`insert into platform.booking_external_link
                  (booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
                values (${booking}, ${A.ids.connection}, 'C-1', 'A-1', 'x', 'y', 'AAC', 'f')`.execute(db);
    });
    await expect(dupAppointment).rejects.toThrow(/duplicate key|unique/);
    // the same PIN at the same clinic is one reference; at another clinic it is another
    const samePin = t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
                values (${A.ids.contact}, ${A.ids.connection}, 'unite_pin', 'C-1', 'P-100')`.execute(db);
    });
    await expect(samePin).rejects.toThrow(/duplicate key|unique/);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
                values (${A.ids.contact}, ${A.ids.connection}, 'unite_pin', 'C-2', 'P-100')`.execute(db);
    });
    // a clinic is bound to one Location at a time
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into platform.location_booking_connection (location_id, provider, unite_connection_id, external_clinic_id)
                values (${A.locationId}, 'unite', ${A.ids.connection}, 'C-1')`.execute(db);
    });
    const second = t.db.withTenant(A.tenantId, async ({ db }) => {
      const loc2 = (
        await sql<{ id: string }>`insert into platform.location (name, country_code, time_zone, phone_country)
          values ('Second', 'AE', 'Asia/Dubai', 'AE') returning id`.execute(db)
      ).rows[0]?.id;
      await sql`insert into platform.location_booking_connection (location_id, provider, unite_connection_id, external_clinic_id)
                values (${loc2}, 'unite', ${A.ids.connection}, 'C-1')`.execute(db);
    });
    await expect(second).rejects.toThrow(/duplicate key|unique/);
    // the unused id helper keeps the import honest
    expect(uuidv7()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a Unite PIN is never stored without its clinic (two clinics, one PIN, would be one patient)', async () => {
    const noScope = t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
                values (${A.ids.contact}, ${A.ids.connection}, 'unite_pin', '', 'P-777')`.execute(db);
    });
    await expect(noScope).rejects.toThrow(/check constraint|violates/);
    // another kind may have no scope
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into contact.external_ref (contact_id, connection_id, kind, value)
                values (${A.ids.contact}, ${A.ids.connection}, 'other_ref', 'X-1')`.execute(db);
    });
  });

  it('one open item per (connection, appointment, kind), and one ACTIVE operation per appointment', async () => {
    const dupItem = t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into platform.sync_attention_item (unite_connection_id, location_id, kind, appointment_id)
                values (${A.ids.connection}, ${A.locationId}, 'missing', 'A-1')`.execute(db);
    });
    await expect(dupItem).rejects.toThrow(/duplicate key|unique/);
    // a resolved item does not block a new one
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`update platform.sync_attention_item set state = 'resolved', resolution = 'dismissed', resolved_at = now()
                 where appointment_id = 'A-1'`.execute(db);
      await sql`insert into platform.sync_attention_item (unite_connection_id, location_id, kind, appointment_id)
                values (${A.ids.connection}, ${A.locationId}, 'missing', 'A-1')`.execute(db);
    });
    const twoOps = t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, correlation_id)
                values (${A.ids.connection}, ${A.ids.booking}, 'A-1', 'reschedule', ${uuidv7()})`.execute(db);
    });
    await expect(twoOps).rejects.toThrow(/duplicate key|unique/);
    // once the first is finished, another may start
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`update platform.external_operation set state = 'applied_in_external' where appointment_key = 'A-1'`.execute(
        db,
      );
      await sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, correlation_id)
                values (${A.ids.connection}, ${A.ids.booking}, 'A-1', 'reschedule', ${uuidv7()})`.execute(db);
    });
  });

  it('the sync-state view shows the caller\'s tenant only, and "waiting for Unite" while an operation is open', async () => {
    const stateOf = (s: Side) =>
      t.db.withTenant(
        s.tenantId,
        async ({ db }) =>
          (
            await sql<{
              booking_id: string;
              sync_state: string;
            }>`select booking_id, sync_state from platform.booking_sync_state`.execute(db)
          ).rows,
      );
    const a = await stateOf(A);
    const b = await stateOf(B);
    expect(a.map((r) => r.booking_id)).toEqual([A.ids.booking]);
    expect(b.map((r) => r.booking_id)).toEqual([B.ids.booking]);
    expect(a[0]?.sync_state).toBe('waiting_for_unite'); // the open reschedule from the previous test
    expect(b[0]?.sync_state).toBe('waiting_for_unite'); // B seeded an open cancel
  });
});

describe('the sync schedule columns of a Unite connection (migration 000036, M3-19)', () => {
  /** Tries to set the columns on tenant A's connection; resolves to the constraint that refused it, or null when accepted. */
  async function trySet(set: string): Promise<string | null> {
    const root = await t.raw('postgres');
    await root.query('begin');
    try {
      await root.query(`update platform.unite_connection set ${set} where id = $1`, [A.ids.connection]);
      return null;
    } catch (e) {
      return (e as { constraint?: string }).constraint ?? String(e);
    } finally {
      await root.query('rollback');
    }
  }

  it('a new connection keeps in step all day: continuous, no times, every weekday, no manual sync yet', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select sync_mode, sync_times, sync_days, last_manual_sync_at from platform.unite_connection where id = $1`,
      [A.ids.connection],
    );
    expect(r.rows[0]).toEqual({
      sync_mode: 'continuous',
      sync_times: [],
      sync_days: [1, 2, 3, 4, 5, 6, 7],
      last_manual_sync_at: null,
    });
  });

  it('good values are accepted', async () => {
    expect(
      await trySet(`sync_mode = 'scheduled', sync_times = '{08:00,18:30}', sync_days = '{1,2,3,4,5}'`),
    ).toBeNull();
    expect(await trySet(`sync_mode = 'manual'`)).toBeNull();
    expect(await trySet(`sync_times = '{00:00,23:59}'`)).toBeNull();
  });

  it('the database refuses what the API would never send: a bad mode, bad or hidden times, bad days, an empty schedule', async () => {
    expect(await trySet(`sync_mode = 'weekly'`)).toBe('unite_connection_sync_mode_valid');
    for (const bad of [
      `'{24:00}'`,
      `'{8:00}'`,
      `'{08:60}'`,
      `'{""}'`,
      `'{NULL}'`,
      `'{"08:00,09:00"}'`, // two times hidden in one element
      `'{"08:00",""}'`,
      `'{01:00,02:00,03:00,04:00,05:00,06:00,07:00,08:00,09:00}'`, // nine
    ])
      expect(await trySet(`sync_times = ${bad}`), bad).toBe('unite_connection_sync_times_valid');
    for (const bad of [`'{0}'`, `'{8}'`, `'{1,NULL}'`])
      expect(await trySet(`sync_days = ${bad}`), bad).toBe('unite_connection_sync_days_valid');
    expect(await trySet(`sync_mode = 'scheduled'`)).toBe('unite_connection_scheduled_has_times'); // no time set
    expect(await trySet(`sync_mode = 'scheduled', sync_times = '{08:00}', sync_days = '{}'`)).toBe(
      'unite_connection_scheduled_has_times',
    );
  });

  it('the application role may change the four columns and nothing else of the schedule', async () => {
    const r = await (await t.raw('postgres')).query(
      `select has_column_privilege('crm_app', 'platform.unite_connection', c, 'UPDATE') as can
         from unnest(array['sync_mode', 'sync_times', 'sync_days', 'last_manual_sync_at', 'credential_ref', 'id']) as c`,
    );
    expect(r.rows.map((x) => x.can)).toEqual([true, true, true, true, true, false]);
  });
});

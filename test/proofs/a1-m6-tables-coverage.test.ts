// Proof A1, the five tenant tables M6-10 slice 3 and M6-12 add (claude/14 §2(a); PADR-003, 019, 086, 062):
// contact.tag_definition, contact.contact_tag, platform.notification_type, platform.notification_type_location and
// platform.notification_duplicate_flag. Each one has row level security enabled AND forced with exactly the standard
// policy, `tenant_id` is NOT NULL, both tenants hold rows, neither sees or changes the other's, a row of tenant B
// cannot point at tenant A's Contact, tag, type or Location (the two-column foreign keys carry the tenant), the
// application holds no privilege the design does not give it, and nothing is visible without a tenant context.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = [
  'contact.tag_definition',
  'contact.contact_tag',
  'platform.notification_type',
  'platform.notification_type_location',
  'platform.notification_duplicate_flag',
] as const;

// The application deletes from these three: a tag definition (PADR-107: through the deletion helper), a tag taken off a
// person, and a Location taken out of a type's list. Isolation there is row security alone, so the test asserts B's
// delete reaches no row of A's. On the other two the application has no DELETE privilege at all, which is the stronger
// proof: a type is never deleted and a duplicate flag is never withdrawn.
const DELETABLE: readonly string[] = [
  'contact.tag_definition',
  'contact.contact_tag',
  'platform.notification_type_location',
];

type Side = { tenantId: string; locationId: string; contactId: string; tagId: string };

let t: TestDb;
let A: Side;
let B: Side;

/** One tenant with one of everything the five tables need. Every value is invented. */
async function seed(name: string): Promise<Side> {
  const { tenantId, locationIds } = await makeTenant(t.db, name);
  const locationId = locationIds[0] as string;
  return t.db.withTenant(tenantId, async ({ db }) => {
    const contact = await sql<{ id: string }>`
      insert into contact.contact (name, location_id, created_at, updated_at)
      values (${`${name} person`}, ${locationId}, now(), now())
      returning id`.execute(db);
    const contactId = contact.rows[0]?.id as string;
    const tag = await sql<{ id: string }>`
      insert into contact.tag_definition (code, label)
      values ('needs_call', 'Needs a call')
      returning id`.execute(db);
    const tagId = tag.rows[0]?.id as string;
    await sql`
      insert into contact.contact_tag (contact_id, tag_id, added_at, added_by_origin)
      values (${contactId}, ${tagId}, now(), 'user')`.execute(db);
    await sql`
      insert into platform.notification_type
        (type_code, template_name, template_language, offset_minutes, created_at, updated_at)
      values ('reminder', 'visit_reminder', 'en', -1440, now(), now())`.execute(db);
    await sql`
      insert into platform.notification_type_location (type_code, location_id)
      values ('reminder', ${locationId})`.execute(db);
    await sql`
      insert into platform.notification_duplicate_flag (type_code, conversation_id, flagged_at)
      values ('reminder', ${uuidv7()}, now())`.execute(db);
    return { tenantId, locationId, contactId, tagId };
  });
}

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('A1M6 Tables One');
  B = await seed('A1M6 Tables Two');
}, 180_000);

afterAll(async () => t?.dispose());

describe('A1 coverage: the Contact tag and notification-type tables', () => {
  it.each(TABLES)(
    '%s: row security forced, exactly the standard policy, tenant_id NOT NULL',
    async (table) => {
      const [schema, name] = table.split('.');
      const root = await t.raw('postgres');
      const r = await root.query(
        `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname from pg_policy p where p.polrelid = c.oid limit 1) as polname,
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

  it.each(TABLES)(
    '%s: each tenant sees its own rows only; the other tenant cannot change or remove them',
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
      const attempt = t.db.withTenant(B.tenantId, ({ db }) =>
        sql`delete from ${tbl} where tenant_id = ${A.tenantId}`.execute(db),
      );
      if (DELETABLE.includes(table)) {
        expect(Number((await attempt).numAffectedRows ?? 0)).toBe(0);
      } else {
        await expect(attempt).rejects.toThrow(/permission denied/);
      }
      expect((await rowsOf(A)).length).toBe(a.length);
    },
  );

  it("tenant B cannot tag tenant A's Contact, nor name A's tag, Location or type", async () => {
    // A's Contact with B's own tag, and B's own Contact with A's tag: the two-column key refuses both
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into contact.contact_tag (contact_id, tag_id, added_at, added_by_origin)
            values (${A.contactId}, ${B.tagId}, now(), 'user')`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into contact.contact_tag (contact_id, tag_id, added_at, added_by_origin)
            values (${B.contactId}, ${A.tagId}, now(), 'user')`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
    // a type of B's sending for a Location of A's
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into platform.notification_type_location (type_code, location_id)
            values ('reminder', ${A.locationId})`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('a tag code is unique per tenant, and both tenants may use the same code', async () => {
    // the same code in the other tenant is already proven by the seed (both inserted 'needs_call'); a second one in
    // the SAME tenant is refused, which is what makes a code safe for an automation to name
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`insert into contact.tag_definition (code, label) values ('needs_call', 'A second one')`.execute(
          tx.db,
        ),
      ),
    ).rejects.toThrow(/duplicate key/);
  });

  it('the application cannot rewrite a tag code, only its label and whether it is retired', async () => {
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`update contact.tag_definition set code = 'renamed' where id = ${A.tagId}`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update contact.tag_definition set label = 'Needs a call back', retired = true, updated_at = now()
           where id = ${A.tagId}`.execute(tx.db),
    );
  });

  it('a notification type that is on must know its wording, its start time and that the old sender is off', async () => {
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`update platform.notification_type set enabled = true where type_code = 'reminder'`.execute(tx.db),
      ),
    ).rejects.toThrow(/notification_type_on_is_complete/);
  });

  it('one duplicate flag per type and thread: a second report of the same thread is refused', async () => {
    const conversationId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`insert into platform.notification_duplicate_flag (type_code, conversation_id, flagged_at)
          values ('reminder', ${conversationId}, now())`.execute(tx.db),
    );
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`insert into platform.notification_duplicate_flag (type_code, conversation_id, flagged_at)
            values ('reminder', ${conversationId}, now())`.execute(tx.db),
      ),
    ).rejects.toThrow(/duplicate key/);
  });

  it('without a tenant context none of the five tables is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select (select count(*) from contact.tag_definition)
                            + (select count(*) from contact.contact_tag)
                            + (select count(*) from platform.notification_type)
                            + (select count(*) from platform.notification_type_location)
                            + (select count(*) from platform.notification_duplicate_flag) as n`.execute(
        tx.db,
      ),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});

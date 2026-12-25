// M16-11a (part 1): the PREVIOUS program version runs against the new schema for a while (a rolling release: expand/contract, PADR-025).
// Its statements are written here as main (schema 90) wrote them, as the application role or the erasure role. Each must still be
// accepted by the new schema; a refusal here is a fault in the migration, not in this test. And what the old version leaves behind
// (the records of a person it erased, which it does not know) the new version clears the next time. Real PostgreSQL 18. Synthetic data only.
//   * the map of a form still accepts every kind it accepted (contact, inquiry_field, location, ignore, consent, visit), takes the new
//     kind ad_sharing, and still refuses a kind nobody knows (the check was replaced, not dropped)
//   * the old statements of a consent record and of the merge copying a consent are accepted next to a person who has records in the
//     new table
//   * records the old erasure left for an erased person are deleted by the new program's erasure step, which can be run again
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearErasedContact, contactErasureKind, eraseContact } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { ctxOf, MINUTE, person, type Rig, rowsOf, say } from './support/ad-sharing.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const KEYS = fingerprintKeys(randomBytes(32));
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let rig: Rig;

beforeAll(async () => {
  t = await createTestDb();
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Ad sharing old version A', 'AE');
  rig = { t, clock, registry };
}, 90_000);
afterAll(async () => t?.dispose());

const app = <R = Record<string, unknown>>(query: ReturnType<typeof sql>) =>
  t.db.withTenant(A.tenantId, async (tx: TenantTx) => (await query.execute(tx.db)).rows as R[]);
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

describe('statements of the previous version on the new schema', () => {
  it('the map of a form accepts every kind it accepted, the new kind, and still refuses an unknown one', async () => {
    const routeId = await t.db.withConnector(A.tenantId, (tx) =>
      connectRoute(tx, 'meta_leadgen', `old-version-${uuidv7().slice(-8)}`),
    );
    const insert = (kind: string, field: string) =>
      app(
        sql`insert into inbound.form_field_map (route_id, form_id, field_key, kind, target)
            values (${routeId}, 'form_old_version', ${field}, ${kind}, '{}'::jsonb)`,
      );
    for (const kind of ['contact', 'inquiry_field', 'location', 'ignore', 'consent', 'visit', 'ad_sharing'])
      expect(await code(insert(kind, `box_${kind}`)), kind).toBe('ok');
    // planted: a refusal of the same statement is possible, so "ok" above says something
    expect(await code(insert('nobody_knows_this_kind', 'box_unknown'))).toBe('23514');
    expect(
      (
        await app<{ n: number }>(
          sql`select count(*)::int as n from inbound.form_field_map where form_id = 'form_old_version'`,
        )
      )[0]?.n,
    ).toBe(7);
  });

  it("a consent record and the merge's copy of one are accepted for a person who has records of sharing", async () => {
    const p = await person(rig, A, 'Old Version Person', { phone: true });
    await say(rig, A, p.id, 'no', new Date(clock.now().getTime() - 5 * MINUTE));
    // the insert of recordConsent as main wrote it, and the insert of the merge's copy
    const consentRow = (id: string, source: string) =>
      app(sql`insert into contact.consent (id, contact_point_id, contact_id, channel, purpose, kind, source, evidence_ref, recorded_by, recorded_at)
        values (${id}, ${p.phoneId}, ${p.id}, 'whatsapp', 'marketing', 'opt_out', ${source}, null, null, ${clock.now()})`);
    expect(await code(consentRow(uuidv7(), 'staff'))).toBe('ok');
    expect(await code(consentRow(uuidv7(), 'merge'))).toBe('ok');
    expect(await rowsOf(rig, A, p.id)).toHaveLength(1);
  });
});

describe('what the previous version leaves behind', () => {
  it('records of an erased person that the old erasure did not know are deleted when the new erasure step runs again; a person who was not erased keeps theirs', async () => {
    const victim = await person(rig, A, 'Old Version Victim');
    const keeper = await person(rig, A, 'Old Version Keeper');
    await say(rig, A, victim.id, 'no');
    await say(rig, A, keeper.id, 'no');
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxOf(rig, tx), victim.id, {
        keys: KEYS,
        grants: new Grants(
          [
            'contacts.erase',
            'retention_hold.view',
            'retention.manage',
            'health_data.view',
            'sensitive_data.view',
          ].map((permission) => ({
            permission,
            scope: { type: 'tenant' as const },
          })),
        ),
      }),
    );
    for (let i = 0; i < 10; i++)
      if (
        (
          await new WorkerPool(t.db, registry, clock, {
            pool: 'd',
            workerId: 'old-version',
            concurrency: 2,
          }).runOnce()
        ).length === 0
      )
        break;
    expect(await rowsOf(rig, A, victim.id)).toEqual([]);
    // the old program's erasure ran as well, and knows nothing of the table: a record is left (written here as the owner would see it)
    const owner = await t.raw('postgres');
    await owner.query(`set session_replication_role = replica`);
    await owner.query(
      `insert into contact.ad_sharing (tenant_id, id, contact_id, choice, source, recorded_at) values ($1, $2, $3, 'no', 'staff', $4)`,
      [A.tenantId, uuidv7(), victim.id, clock.now()],
    );
    expect(await rowsOf(rig, A, victim.id)).toHaveLength(1);
    expect(await clearErasedContact(t.db, A.tenantId, victim.id)).toBe('done');
    expect(await rowsOf(rig, A, victim.id)).toEqual([]);
    expect(await rowsOf(rig, A, keeper.id)).toHaveLength(1);
  });
});

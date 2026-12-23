// How long an export and a move of a large clinic take, and how much memory (M12-04). Makes its own database from the test
// template, fills one synthetic clinic, exports it, moves it twice and removes the database. Synthetic data only. The limit
// RESTORE_MAX_ROWS (src/platform/restore/run.ts) comes from this.
//   npm run test -- test/restore-messages.test.ts        (once: it makes the template)
//   node --env-file=.env.local tools/dev/measure-restore.ts [threads, default 20000] [ascii | arabic | hindi] [characters per text] [visits per thread, default 1]
// Per thread: 1 sender row, 5 send attempts and 10 messages (160 characters of ASCII unless told otherwise), and (M12-06a) a
// Contact with one visit still to come: its seat, its doctor and its slot. So 22 rows, and 5 more for each further visit.
// It is the hard case on purpose (M12-06a-F1): the time limit of the running product, and no statistics of the loaded rows.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../../src/app/tenant-export.ts';
import { bookingsToCall } from '../../src/platform/booking/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { EXPORT_PERMISSIONS } from '../../src/platform/export/index.ts';
import { createFiles } from '../../src/platform/files/index.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { rebuildServiceRelationships } from '../../src/platform/relationship/index.ts';
import { exportForMove, moveTenant } from '../../src/platform/restore/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { startMaintenance } from '../../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { grantPermissions } from '../../test/support/api.ts';
import { createTestDb, makeTenant } from '../../test/support/db.ts';
import { testKeys } from '../../test/support/identity.ts';

const threads = Number(process.argv[2] ?? 20_000);
if (!Number.isSafeInteger(threads) || threads < 1) throw new Error('threads must be a whole number');
const TEXTS: Record<string, string> = {
  ascii: 'synthetic words ',
  arabic: 'كلمات للتجربة ',
  hindi: 'परीक्षण के शब्द ',
};
const word = TEXTS[process.argv[3] ?? 'ascii'];
const length = Number(process.argv[4] ?? 160);
const perThread = Number(process.argv[5] ?? 1);
if (!word || !Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(perThread) || perThread < 1)
  throw new Error('text: ascii, arabic or hindi, a length, and the visits per thread');
const visits = threads * perThread;
const rowsMade = threads * 17 + visits * 5;
const clock = new TestClock('2026-12-23T06:00:00Z');
const { registry } = buildRuntime(clock);
const t = await createTestDb({ appPoolSize: 5, statementTimeoutMs: 5000 });
const dir = mkdtempSync(join(tmpdir(), 'crm-measure-restore-'));
const files = createFiles({ dir, encryptionKey: randomBytes(32) });
registerTenantExport(registry, { db: t.db, clock, files });
registerRestoreRebuildKinds(registry);

async function timed<T>(name: string, f: () => Promise<T>): Promise<T> {
  let rss = 0;
  let heap = 0;
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    rss = Math.max(rss, m.rss);
    heap = Math.max(heap, m.heapUsed);
  }, 50);
  const start = Date.now();
  try {
    return await f();
  } finally {
    clearInterval(timer);
    const mb = (n: number) => Math.round(n / 1e6);
    console.log(
      `${name}: ${((Date.now() - start) / 1000).toFixed(1)} s, peak ${mb(rss)} MB, heap ${mb(heap)} MB`,
    );
  }
}

try {
  const from = await makeTenant(t.db, 'Measure source', 'AE');
  const to = await makeTenant(t.db, 'Measure target', 'AE');
  const m = await addStaffMember(t.db, testKeys(), {
    tenantId: from.tenantId,
    email: 'measure@example.invalid',
  });
  const pg = await t.raw('postgres');
  await pg.query('set session_replication_role = replica'); // no foreign keys while it fills the tables
  const id = (part: string, n: string) =>
    `('00000000-0000-7000-${part}-' || lpad((${n})::text, 12, '0'))::uuid`;
  const [tenant, loc, connection] = [from.tenantId, from.locationIds[0], uuidv7()];
  await pg.query(
    `insert into inbound.whatsapp_connection (tenant_id, id, route_id, provider, phone_number_id, waba_id, display_phone, status)
     values ($1, $2, $3, 'meta_cloud', 'measure', 'measure', '+971500000000', 'removed')`,
    [tenant, connection, uuidv7()],
  );
  await pg.query(
    `insert into conversation.conversation (tenant_id, id, channel, identity_state, location_id, created_at, updated_at)
     select $1, ${id('8000', 'i')}, 'whatsapp', 'held_for_staff', $2, now(), now() from generate_series(1, $3::int) i`,
    [tenant, loc, threads],
  );
  await pg.query(
    `insert into inbound.whatsapp_conversation (tenant_id, id, connection_id, contact_wa_id, conversation_id, last_inbound_at, window_expires_at)
     select $1, ${id('8001', 'i')}, $2, '97150' || lpad(i::text, 7, '0'), ${id('8000', 'i')}, now(), now() from generate_series(1, $3::int) i`,
    [tenant, connection, threads],
  );
  await pg.query(
    `insert into inbound.message_attempt (tenant_id, id, connection_id, location_id, category, status, recipient_hash, created_at, updated_at, wa_conversation_id)
     select $1, ${id('8002', '(i - 1) * 5 + j')}, $2, $3, 'reply', 'delivered', md5(i::text), now(), now(), ${id('8001', 'i')}
       from generate_series(1, $4::int) i, generate_series(1, 5) j`,
    [tenant, connection, loc, threads],
  );
  await pg.query(
    `insert into conversation.message_stub (tenant_id, conversation_id, direction, body, sent_at, created_at)
     select $1, ${id('8000', 'i')}, 'inbound', $3, now(), now()
       from generate_series(1, $2::int) i, generate_series(1, 10) j`,
    [tenant, threads, word.repeat(Math.ceil(length / word.length)).slice(0, length)],
  );
  const service = uuidv7();
  await pg.query(
    `insert into platform.booking_service (tenant_id, id, name, duration_minutes) values ($1, $2, 'Check-up', 30)`,
    [tenant, service],
  );
  // 20 doctors, one visit after the other
  await pg.query(
    `insert into platform.bookable_resource (tenant_id, id, location_id, name)
     select $1, ${id('8010', 'd')}, $2, 'Doctor ' || d from generate_series(0, 19) d`,
    [tenant, loc],
  );
  await pg.query(
    `insert into contact.contact (tenant_id, id, name, location_id, created_at, updated_at)
     select $1, ${id('8011', 'i')}, 'Synthetic ' || i, $2, now(), now() from generate_series(1, $3::int) i`,
    [tenant, loc, visits],
  );
  const start = "timestamptz '2027-01-01 00:00Z' + (i / 20) * interval '30 minutes'";
  await pg.query(
    `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity)
     select $1, ${id('8012', 'i')}, $2, $3, ${start}, ${start} + interval '30 minutes', 1 from generate_series(1, $4::int) i`,
    [tenant, loc, service, visits],
  );
  await pg.query(
    `insert into platform.booking_attendee (tenant_id, id, booking_id, contact_id)
     select $1, ${id('8013', 'i')}, ${id('8012', 'i')}, ${id('8011', 'i')} from generate_series(1, $2::int) i`,
    [tenant, visits],
  );
  await pg.query(
    `insert into platform.booking_resource (tenant_id, id, booking_id, resource_id)
     select $1, ${id('8014', 'i')}, ${id('8012', 'i')}, ${id('8010', 'i % 20')} from generate_series(1, $2::int) i`,
    [tenant, visits],
  );
  await pg.query(
    `insert into platform.resource_occupancy (tenant_id, resource_id, kind, booking_resource_id, occupied)
     select $1, ${id('8010', 'i % 20')}, 'booking', ${id('8014', 'i')}, tstzrange(${start}, ${start} + interval '30 minutes', '[)')
       from generate_series(1, $2::int) i`,
    [tenant, visits],
  );
  // no background analyze of what the move loads: whether one comes in time is chance. Never put back: this database is made for
  // the measurement and removed at the end
  for (const name of [
    'platform.booking',
    'platform.booking_attendee',
    'platform.booking_resource',
    'iam.service_relationship',
  ])
    await pg.query(`alter table ${name} set (autovacuum_enabled = false)`);
  await pg.query('analyze');
  console.log(`clinic: ${threads} threads, ${visits} visits, about ${rowsMade} rows`);

  const ops = { operator: 'measure', ticket: 'MEASURE-1' };
  for (const tenantId of [from.tenantId, to.tenantId])
    await startMaintenance(t.db, { tenantId, reason: 'move', ...ops, clock, registry });
  await grantPermissions(t.db, tenant, { kind: 'membership', id: m.membershipId }, [...EXPORT_PERMISSIONS]);
  // the real order (M12-02d): the clinic is closed while its export is written, so this time counts too
  const { exportId } = await exportForMove(
    { db: t.db, clock, registry, files, permissions: buildPermissionCatalogue() },
    { tenantId: from.tenantId, membershipId: m.membershipId, confirm: true, ...ops },
  );
  if (exportId === null) throw new Error('no export was asked for');
  await timed('export', async () => {
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'measure',
      concurrency: 1,
      holdsPermission: () => Promise.resolve(true),
    });
    while ((await pool.runOnce()).length > 0);
  });
  const { rows } = await pg.query<{ entity: string; bytes: string }>(
    `select f->>'entity' as entity, f->>'bytes' as bytes from platform.tenant_export, jsonb_array_elements(manifest->'files') f
      where id = $1 order by (f->>'bytes')::bigint desc limit 3`,
    [exportId],
  );
  for (const f of rows) console.log(`  ${f.entity}: ${Math.round(Number(f.bytes) / 1e6)} MB`);
  for (const name of ['move', 'the same move again'])
    await timed(name, () =>
      moveTenant(
        { db: t.db, clock, registry, files },
        {
          fromTenantId: from.tenantId,
          exportId,
          toTenantId: to.tenantId,
          confirm: true,
          maxRows: rowsMade + threads * 3,
          ...ops,
        },
      ),
    );
  // the two statements over the whole clinic at the end of a move, alone: as in the first run, with every id it loaded
  const loadedIds = async (table: string) =>
    (await pg.query<{ id: string }>(`select id from ${table} where tenant_id = $1`, [to.tenantId])).rows.map(
      (r) => r.id,
    );
  const bookingIds = await loadedIds('platform.booking');
  const attendeeIds = await loadedIds('platform.booking_attendee');
  await timed('who treats whom, again', () =>
    t.db.withTenant(to.tenantId, (tx) => rebuildServiceRelationships(tx, clock)),
  );
  await timed('the bookings to call', () =>
    t.db.withTenant(to.tenantId, (tx) => bookingsToCall(tx, clock, { bookingIds, attendeeIds })),
  );
} finally {
  await t.dispose();
  rmSync(dir, { recursive: true, force: true });
}

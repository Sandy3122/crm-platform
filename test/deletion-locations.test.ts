// M15-DEL1 (PADR-107): deleting a Location through the one deletion helper, over HTTP with the production wiring. What can hurt:
// the isolation (another tenant's Location or replacement answers 404), the permission, a delete that would lose records
// (409 in_use with counts, nothing changed), the move (current records move, versions bump, feed entries with origin
// settings_move, drafts re-pointed, published automations block), the last Location, and the list of what points at a
// Location being complete (a foreign key nobody declared would make every delete of a used Location fail).
// Real PostgreSQL 18; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { LOCATION_REFS, locationDeletable } from '../src/app/deletion.ts';
import { registerLocationDeletionRoutes } from '../src/platform/http/routes/location-deletion.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { type Lab, P, startLab, step, steps, type World, world } from './support/workflow-lead.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let lab: Lab;
let api: ApiHarness;

beforeAll(async () => {
  lab = await startLab();
  api = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: buildPermissionCatalogue(),
    configure: (server) =>
      registerLocationDeletionRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        kind: locationDeletable(),
      }),
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

const MANAGE = ['locations.view', 'locations.manage'];

async function sessionOf(w: World, permissions: string[]): Promise<string> {
  const m = await w.member([]);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), permissions);
}

async function send(
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, etag: res.headers.get('etag'), body: (text ? JSON.parse(text) : {}) as Json };
}

const usage = (cookie: string, id: string) => send(cookie, 'GET', `/v1/locations/${id}/usage`);
const del = (cookie: string, id: string) => send(cookie, 'DELETE', `/v1/locations/${id}`);
const move = (cookie: string, id: string, body: Json) =>
  send(cookie, 'POST', `/v1/locations/${id}/move-and-delete`, body);
const exists = async (id: string) =>
  (await lab.root.query('select 1 from platform.location where id = $1', [id])).rows.length === 1;
const addLocation = async (w: World, name: string) =>
  (
    await lab.root.query(
      `insert into platform.location (tenant_id, name, country_code, time_zone, phone_country)
       values ($1, $2, 'AE', 'Asia/Dubai', 'AE') returning id`,
      [w.tenant.tenantId, name],
    )
  ).rows[0].id as string;
const countOf = (u: Json, kind: string) =>
  (u.usage as { kind: string; count: number }[]).find((x) => x.kind === kind)?.count ?? 0;

describe('the list of what points at a Location', () => {
  it('names every foreign key to platform.location in the database', async () => {
    const fks = await lab.root.query<{ t: string; c: string }>(`
      select c.conrelid::regclass::text as t, a.attname as c
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey) and a.attname <> 'tenant_id'
       where c.contype = 'f' and c.confrelid = 'platform.location'::regclass`);
    const declared = new Set(LOCATION_REFS.map((r) => `${r.table}.${r.column}`));
    const missing = fks.rows.map((r) => `${r.t}.${r.c}`).filter((k) => !declared.has(k));
    expect(missing).toEqual([]);
  });
});

describe('who may delete, and whose Location', () => {
  it('refuses a caller without locations.manage (403) and answers another tenant like an unknown id (404)', async () => {
    const a = await world(lab, 'del-a', { fields: false });
    const b = await world(lab, 'del-b', { fields: false });
    const viewer = await sessionOf(a, ['locations.view']);
    expect((await usage(viewer, a.loc2)).status).toBe(403);
    expect((await del(viewer, a.loc2)).status).toBe(403);
    expect((await move(viewer, a.loc2, { replacement_location_id: a.loc1 })).status).toBe(403);
    expect(await exists(a.loc2)).toBe(true);

    const admin = await sessionOf(a, MANAGE);
    const unknown = await usage(admin, uuidv7());
    const other = await usage(admin, b.loc2);
    expect(other.status).toBe(404);
    expect(other.body).toEqual(unknown.body);
    expect((await del(admin, b.loc2)).status).toBe(404);
    expect((await move(admin, b.loc2, { replacement_location_id: a.loc1 })).status).toBe(404);
    expect(await exists(b.loc2)).toBe(true);
    // a replacement of another tenant is refused like an unknown one, and nothing moves
    await a.lead({ locationId: a.loc2 });
    expect((await move(admin, a.loc2, { replacement_location_id: b.loc1 })).status).toBe(404);
    expect((await move(admin, a.loc2, { replacement_location_id: a.loc2 })).body.code).toBe('target_invalid');
    expect(await exists(a.loc2)).toBe(true);
  });
});

describe('delete', () => {
  it('erases an unused Location with its own settings; the audit row holds ids and codes only', async () => {
    const w = await world(lab, 'del-free', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const spare = await addLocation(w, 'Synthetic spare site');
    expect((await usage(admin, spare)).body.usage).toEqual([]);
    expect((await del(admin, spare)).status).toBe(204);
    expect(await exists(spare)).toBe(false);
    const a = await lab.root.query(
      `select data from platform.audit_log where action = 'location.deleted' and entity_id = $1`,
      [spare],
    );
    expect(a.rows).toHaveLength(1);
    expect(JSON.stringify(a.rows[0].data)).not.toContain('Synthetic spare site');
  });

  it('refuses a used Location with 409 in_use and the counts, and changes nothing', async () => {
    const w = await world(lab, 'del-used', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const lead = await w.lead({ locationId: w.loc2 });
    const r = await del(admin, w.loc2);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('in_use');
    expect(countOf(r.body, 'leads')).toBe(1);
    expect(countOf(r.body, 'contacts')).toBe(1);
    expect(await exists(w.loc2)).toBe(true);
    expect((await w.row(lead)).location_id).toBe(w.loc2);
    // counts and kinds only: the answer carries no Location name and no contact name
    const names = await lab.root.query<{ n: string }>(
      `select name as n from platform.location where id = $1
       union all select name from contact.contact where tenant_id = $2 and name is not null`,
      [w.loc2, w.tenant.tenantId],
    );
    expect(names.rows.length).toBeGreaterThan(1);
    const text = JSON.stringify(r.body);
    for (const { n } of names.rows) expect(text).not.toContain(n);
    for (const u of r.body.usage as Json[])
      expect(Object.keys(u).sort()).toEqual(['action', 'count', 'kind']);
  });

  it('never deletes the last Location (409 last_location)', async () => {
    const w = await world(lab, 'del-last', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    expect((await del(admin, w.loc2)).status).toBe(204);
    const r = await del(admin, w.loc1);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('last_location');
    expect(await exists(w.loc1)).toBe(true);
  });
});

describe('move and delete', () => {
  it('moves current records, re-points a draft automation, writes settings_move feed entries and starts nothing', async () => {
    const w = await world(lab, 'del-move', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const lead = await w.lead({ locationId: w.loc2 });
    const before = await w.row(lead);
    // a draft that sets a lead's Location to the one being deleted
    const draft = await w.draft(w.admin, steps(step('s1', 'change_location', P.location(w.loc2))));
    const events = await lab.root.query(
      'select count(*)::int as n from platform.business_event where tenant_id = $1',
      [w.tenant.tenantId],
    );

    const r = await move(admin, w.loc2, { replacement_location_id: w.loc1 });
    expect(r.status).toBe(200);
    const moved = Object.fromEntries((r.body.moved as Json[]).map((m) => [m.kind, m.count]));
    expect(moved.leads).toBeGreaterThanOrEqual(1);
    expect(moved.contacts).toBe(1);
    expect(moved.draft_automations).toBe(1);
    expect(await exists(w.loc2)).toBe(false);
    const after = await w.row(lead);
    expect(after.location_id).toBe(w.loc1);
    expect(after.version).toBe(before.version + 1);
    const contact = await lab.root.query('select location_id from contact.contact where id = $1', [
      before.contact_id,
    ]);
    expect(contact.rows[0].location_id).toBe(w.loc1);
    const feed = await lab.root.query(
      `select origin from platform.change_entry where entity_id = $1 order by entity_version desc limit 1`,
      [lead],
    );
    expect(feed.rows[0].origin).toBe('settings_move');
    const d = await lab.root.query(
      'select draft_definition::text as t from platform.workflow where id = $1',
      [draft],
    );
    expect(d.rows[0].t).toContain(w.loc1);
    expect(d.rows[0].t).not.toContain(w.loc2);
    // no business event: no automation can start from a move
    const eventsAfter = await lab.root.query(
      'select count(*)::int as n from platform.business_event where tenant_id = $1',
      [w.tenant.tenantId],
    );
    expect(eventsAfter.rows[0].n).toBe(events.rows[0].n);
    const a = await lab.root.query(
      `select data from platform.audit_log where action = 'location.moved_and_deleted' and entity_id = $1`,
      [w.loc2],
    );
    expect(a.rows[0].data.replacement_id).toBe(w.loc1);
  });

  it('blocks on a published automation that names the Location (409 in_use), nothing moved', async () => {
    const w = await world(lab, 'del-pub', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const lead = await w.lead({ locationId: w.loc2 });
    await w.publish(w.admin, steps(step('s1', 'change_location', P.location(w.loc2))));
    const r = await move(admin, w.loc2, { replacement_location_id: w.loc1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('in_use');
    expect(r.body.usage).toEqual([{ kind: 'published_automations', count: 1, action: 'block' }]);
    expect((await w.row(lead)).location_id).toBe(w.loc2);
    expect(await exists(w.loc2)).toBe(true);
  });

  it('removes access rights held only at the Location, and gives them again at the replacement when asked', async () => {
    const w = await world(lab, 'del-access', { fields: false });
    const admin = await sessionOf(w, [...MANAGE, 'roles.assign', 'inquiries.view']);
    const staff = await w.member(['inquiries.view'], w.loc2);
    const r = await move(admin, w.loc2, { replacement_location_id: w.loc1, grant_same_access: true });
    expect(r.status).toBe(200);
    expect(r.body.removed).toEqual([{ kind: 'location_access', count: 1, action: 'remove' }]);
    expect(r.body.regranted).toBe(1);
    const held = await lab.root.query(
      'select location_id from iam.role_assignment where membership_id = $1 and scope_type = $2',
      [staff.id, 'location'],
    );
    expect(held.rows.map((x) => x.location_id)).toEqual([w.loc1]);
  });
});

describe('bookings at the Location', () => {
  it('a coming booking blocks (409 in_use, future_bookings); a past or cancelled one moves and keeps the old name as a label', async () => {
    const w = await world(lab, 'del-book', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const oldName = (await lab.root.query('select name from platform.location where id = $1', [w.loc2]))
      .rows[0].name as string;
    const service = (
      await lab.root.query(
        `insert into platform.booking_service (tenant_id, name, duration_minutes, group_capacity)
         values ($1, 'Synthetic visit', 30, 1) returning id`,
        [w.tenant.tenantId],
      )
    ).rows[0].id as string;
    const book = async (offsetMs: number, status: 'booked' | 'cancelled' = 'booked') => {
      const id = uuidv7();
      const at = new Date(lab.clock.now().getTime() + offsetMs);
      await lab.root.query(
        `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status, cancel_reason)
         values ($1, $2, $3, $4, $5, $6, 1, $7, $8)`,
        [
          w.tenant.tenantId,
          id,
          w.loc2,
          service,
          at,
          new Date(at.getTime() + 1_800_000),
          status,
          status === 'cancelled' ? 'synthetic' : null,
        ],
      );
      return id;
    };
    const past = await book(-3 * 86_400_000);
    const coming = await book(2 * 86_400_000);
    const blocked = await move(admin, w.loc2, { replacement_location_id: w.loc1 });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('in_use');
    expect(blocked.body.usage).toContainEqual({ kind: 'future_bookings', count: 1, action: 'block' });
    expect(JSON.stringify(blocked.body)).not.toContain(oldName);
    expect(await exists(w.loc2)).toBe(true);
    // nothing moved while it blocked
    const still = await lab.root.query('select location_id from platform.booking where id = $1', [past]);
    expect(still.rows[0].location_id).toBe(w.loc2);

    // once the coming booking is cancelled, the move goes through
    await lab.root.query(
      `update platform.booking set status = 'cancelled', cancel_reason = 'synthetic' where id = $1`,
      [coming],
    );
    const ok = await move(admin, w.loc2, { replacement_location_id: w.loc1 });
    expect(ok.status).toBe(200);
    const rows = await lab.root.query(
      'select id, location_id, location_name from platform.booking where id = any($1)',
      [[past, coming]],
    );
    expect(rows.rows).toHaveLength(2);
    for (const row of rows.rows) {
      expect(row.location_id).toBe(w.loc1);
      expect(row.location_name).toBe(oldName);
    }
  });
});

describe('access rights without grant_same_access', () => {
  it('are removed with the Location and not given at the replacement', async () => {
    const w = await world(lab, 'del-noaccess', { fields: false });
    const admin = await sessionOf(w, [...MANAGE, 'roles.assign', 'inquiries.view']);
    const staff = await w.member(['inquiries.view'], w.loc2);
    const r = await move(admin, w.loc2, { replacement_location_id: w.loc1 });
    expect(r.status).toBe(200);
    expect(r.body.regranted ?? 0).toBe(0);
    const held = await lab.root.query(
      'select location_id from iam.role_assignment where membership_id = $1 and scope_type = $2',
      [staff.id, 'location'],
    );
    expect(held.rows).toEqual([]);
  });
});

describe('the size limit', () => {
  it('refuses to move more than 10,000 records at once (409 too_many_to_move, the counts), nothing moved', async () => {
    const w = await world(lab, 'del-cap', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    await lab.root.query(
      `insert into contact.contact (tenant_id, name, location_id, created_at, updated_at)
       select $1, 'Synthetic bulk ' || g, $2, now(), now() from generate_series(1, 10001) g`,
      [w.tenant.tenantId, w.loc2],
    );
    const r = await move(admin, w.loc2, { replacement_location_id: w.loc1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('too_many_to_move');
    expect(countOf(r.body, 'contacts')).toBe(10001);
    expect(await exists(w.loc2)).toBe(true);
  });
});

describe('PATCH a Location', () => {
  it('renames with If-Match, refuses without it (428) and refuses a caller without locations.manage', async () => {
    const w = await world(lab, 'del-patch', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const viewer = await sessionOf(w, ['locations.view']);
    const read = await send(admin, 'GET', `/v1/locations/${w.loc2}`);
    expect(read.etag).toBeTruthy();
    expect((await send(viewer, 'PATCH', `/v1/locations/${w.loc2}`, { name: 'Renamed site' })).status).toBe(
      403,
    );
    expect((await send(admin, 'PATCH', `/v1/locations/${w.loc2}`, { name: 'Renamed site' })).status).toBe(
      428,
    );
    const ok = await send(
      admin,
      'PATCH',
      `/v1/locations/${w.loc2}`,
      { name: 'Renamed site' },
      {
        'if-match': read.etag as string,
      },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('Renamed site');
    const stale = await send(
      admin,
      'PATCH',
      `/v1/locations/${w.loc2}`,
      { name: 'Again' },
      {
        'if-match': read.etag as string,
      },
    );
    expect(stale.status).toBe(412);
  });
});

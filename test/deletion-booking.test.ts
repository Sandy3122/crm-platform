// M15-DEL3 (PADR-107 phase 3): deleting booking services, booking resources and resource types through the one deletion
// helper, over HTTP. What can hurt: the isolation (another tenant's item or replacement answers 404), the permission (a
// resource fixed to a Location needs scheduling.manage there), a delete that would lose records (409 in_use with counts
// only), future bookings (never moved: they block), the slot records of past bookings (the double-booking guard is never
// moved or deleted: a booked resource blocks), the services a resource or type may do (they pass to the replacement, or a
// service limited to it would open to every resource), and the reference lists being complete. Real PostgreSQL 18; synthetic
// data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import {
  BOOKABLE_RESOURCE_REFS,
  BOOKING_SERVICE_REFS,
  RESOURCE_TYPE_REFS,
  settingDeletionRoutes,
} from '../src/app/deletion-settings.ts';
import type { DeletionRef } from '../src/platform/deletion/index.ts';
import { registerSettingDeletionRoutes } from '../src/platform/http/routes/setting-deletion.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { WEBHOOK_CHANGE_TYPES } from '../src/platform/webhooks/subscriptions.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { type Lab, startLab, type World, world } from './support/workflow-lead.ts';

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
      registerSettingDeletionRoutes(
        server.app,
        server.pipeline,
        { clock: lab.clock, registry: lab.api.registry },
        settingDeletionRoutes(),
      ),
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

const MANAGE = ['scheduling.view', 'scheduling.manage'];
const SERVICES = '/v1/scheduling/services';
const RESOURCES = '/v1/scheduling/resources';
const TYPES = '/v1/scheduling/resource-types';

async function sessionOf(w: World, permissions: string[], locationId?: string): Promise<string> {
  const m = await w.member(locationId ? permissions : [], locationId);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), locationId ? [] : permissions);
}

async function send(cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
const usage = (cookie: string, base: string, id: string) => send(cookie, 'GET', `${base}/${id}/usage`);
const del = (cookie: string, base: string, id: string) => send(cookie, 'DELETE', `${base}/${id}`);
const move = (cookie: string, base: string, id: string, replacementId: string) =>
  send(cookie, 'POST', `${base}/${id}/move-and-delete`, { replacement_id: replacementId });
const one = async (sqlText: string, args: unknown[]) => (await lab.root.query(sqlText, args)).rows[0] as Json;
const count = async (table: string, id: string) =>
  (await one(`select count(*)::int as n from ${table} where id = $1`, [id])).n as number;

const addService = async (w: World, name: string) =>
  (
    await one(
      `insert into platform.booking_service (tenant_id, name, duration_minutes, group_capacity)
       values ($1, $2, 30, 1) returning id`,
      [w.tenant.tenantId, name],
    )
  ).id as string;
const addType = async (w: World, name: string) =>
  (
    await one('insert into platform.resource_type (tenant_id, name) values ($1, $2) returning id', [
      w.tenant.tenantId,
      name,
    ])
  ).id as string;
const addResource = async (w: World, name: string, locationId: string | null, typeId: string | null = null) =>
  (
    await one(
      `insert into platform.bookable_resource (tenant_id, location_id, name, resource_type_id)
       values ($1, $2, $3, $4) returning id`,
      [w.tenant.tenantId, locationId, name, typeId],
    )
  ).id as string;
async function book(w: World, serviceId: string, offsetMs: number, resourceId?: string): Promise<string> {
  const id = uuidv7();
  const at = new Date(lab.clock.now().getTime() + offsetMs);
  await lab.root.query(
    `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status)
     values ($1, $2, $3, $4, $5, $6, 1, 'booked')`,
    [w.tenant.tenantId, id, w.loc1, serviceId, at, new Date(at.getTime() + 1_800_000)],
  );
  if (resourceId)
    await lab.root.query(
      'insert into platform.booking_resource (tenant_id, booking_id, resource_id) values ($1, $2, $3)',
      [w.tenant.tenantId, id, resourceId],
    );
  return id;
}
const DAY = 86_400_000;

describe('the reference lists', () => {
  it('name every foreign key to each deletable booking table', async () => {
    const lists: [string, readonly DeletionRef[], string[]][] = [
      ['platform.booking_service', BOOKING_SERVICE_REFS, []],
      // every slot row hangs off a booking resource row or a slot hold, which both block
      ['platform.bookable_resource', BOOKABLE_RESOURCE_REFS, ['platform.resource_occupancy.resource_id']],
      ['platform.resource_type', RESOURCE_TYPE_REFS, []],
    ];
    for (const [table, refs, onPurpose] of lists) {
      const fks = await lab.root.query<{ t: string; c: string }>(
        `select c.conrelid::regclass::text as t, a.attname as c
           from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey) and a.attname <> 'tenant_id'
          where c.contype = 'f' and c.confrelid = $1::regclass`,
        [table],
      );
      const declared = new Set([...refs.map((r) => `${r.table}.${r.column}`), ...onPurpose]);
      expect(fks.rows.map((r) => `${r.t}.${r.c}`).filter((k) => !declared.has(k))).toEqual([]);
    }
    expect(WEBHOOK_CHANGE_TYPES).toContain('deleted');
  });
});

describe('booking services', () => {
  it('refuses a caller without scheduling.manage (403); another tenant’s service or replacement answers 404', async () => {
    const a = await world(lab, 'bsdel-a', { fields: false });
    const b = await world(lab, 'bsdel-b', { fields: false });
    const sa = await addService(a, 'Cleaning A');
    const sb = await addService(b, 'Cleaning B');
    const viewer = await sessionOf(a, ['scheduling.view']);
    expect((await usage(viewer, SERVICES, sa)).status).toBe(403);
    expect((await del(viewer, SERVICES, sa)).status).toBe(403);
    const admin = await sessionOf(a, MANAGE);
    const other = await usage(admin, SERVICES, sb);
    expect(other.status).toBe(404);
    expect(other.body).toEqual((await usage(admin, SERVICES, uuidv7())).body);
    expect((await del(admin, SERVICES, sb)).status).toBe(404);
    expect((await move(admin, SERVICES, sa, sb)).status).toBe(404);
    expect(await count('platform.booking_service', sb)).toBe(1);
    // unused: erased, with a `deleted` feed entry (id only) and an audit row without its name
    expect((await del(admin, SERVICES, sa)).status).toBe(204);
    expect(await count('platform.booking_service', sa)).toBe(0);
    const feed = await one(
      `select op, entity_version from platform.change_entry where entity_type = 'booking_service' and entity_id = $1`,
      [sa],
    );
    expect(feed.op).toBe('deleted');
    const audit = await one(
      `select data from platform.audit_log where action = 'booking_service.deleted' and entity_id = $1`,
      [sa],
    );
    expect(JSON.stringify(audit.data)).not.toContain('Cleaning A');
  });

  it('a future booking blocks (409 with counts only); a past one moves and keeps the old name', async () => {
    const w = await world(lab, 'bsdel-use', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const from = await addService(w, 'Whitening');
    const to = await addService(w, 'Whitening plus');
    const past = await book(w, from, -3 * DAY);
    const coming = await book(w, from, 2 * DAY);
    const r = await move(admin, SERVICES, from, to);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('in_use');
    expect(r.body.usage).toEqual([{ kind: 'future_bookings', count: 1, action: 'block' }]);
    expect(JSON.stringify(r.body)).not.toContain('Whitening');
    expect((await one('select service_id from platform.booking where id = $1', [past])).service_id).toBe(
      from,
    );
    const plain = await del(admin, SERVICES, from);
    expect(plain.status).toBe(409);
    expect(plain.body.usage).toContainEqual({ kind: 'past_bookings', count: 1, action: 'move' });

    await lab.root.query(
      `update platform.booking set status = 'cancelled', cancel_reason = 'synthetic' where id = $1`,
      [coming],
    );
    const ok = await move(admin, SERVICES, from, to);
    expect(ok.status).toBe(200);
    expect(ok.body.moved).toEqual([{ kind: 'past_bookings', count: 2, action: 'move' }]);
    const rows = await lab.root.query(
      'select service_id, service_name from platform.booking where id = any($1)',
      [[past, coming]],
    );
    for (const row of rows.rows) expect(row).toEqual({ service_id: to, service_name: 'Whitening' });
    expect(await count('platform.booking_service', from)).toBe(0);
  });
});

describe('booking resources', () => {
  it('a manager of one Location deletes a resource fixed there, never one elsewhere; the services it may do pass on', async () => {
    const w = await world(lab, 'brdel', { fields: false });
    const local = await sessionOf(w, MANAGE, w.loc1);
    const here = await addResource(w, 'Chair 1', w.loc1);
    const there = await addResource(w, 'Chair 9', w.loc2);
    const person = await addResource(w, 'Roaming hygienist', null);
    // a resource at another Location the caller may not see: the same 404 as an unknown id
    expect((await del(local, RESOURCES, there)).status).toBe(404);
    // a person with no fixed Location needs scheduling.manage for the whole tenant
    expect((await usage(local, RESOURCES, person)).status).toBe(404);
    expect((await move(local, RESOURCES, here, there)).status).toBe(404);

    const service = await addService(w, 'Scaling');
    await lab.root.query(
      'insert into platform.booking_service_eligibility (tenant_id, service_id, resource_id) values ($1, $2, $3)',
      [w.tenant.tenantId, service, here],
    );
    const plain = await del(local, RESOURCES, here);
    expect(plain.status).toBe(409);
    expect(plain.body.usage).toEqual([{ kind: 'service_eligibility', count: 1, action: 'move' }]);
    const other = await addResource(w, 'Chair 2', w.loc1);
    const ok = await move(local, RESOURCES, here, other);
    expect(ok.status).toBe(200);
    expect(
      (
        await one('select resource_id from platform.booking_service_eligibility where service_id = $1', [
          service,
        ])
      ).resource_id,
    ).toBe(other);
    expect(await count('platform.bookable_resource', here)).toBe(0);
    expect(
      (
        await one(
          `select op from platform.change_entry where entity_type = 'bookable_resource' and entity_id = $1`,
          [here],
        )
      ).op,
    ).toBe('deleted');
  });

  it('any booking, past ones too, blocks: its slot record is the double-booking guard', async () => {
    const w = await world(lab, 'brdel-use', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const service = await addService(w, 'Check-up');
    const used = await addResource(w, 'Room 4', w.loc1);
    const spare = await addResource(w, 'Room 5', w.loc1);
    await book(w, service, -2 * DAY, used);
    await book(w, service, 2 * DAY, used);
    const r = await move(admin, RESOURCES, used, spare);
    expect(r.status).toBe(409);
    expect(r.body.usage).toEqual(
      expect.arrayContaining([
        { kind: 'future_bookings', count: 1, action: 'block' },
        { kind: 'past_bookings', count: 1, action: 'block' },
      ]),
    );
    expect(await count('platform.bookable_resource', used)).toBe(1);
  });
});

describe('resource types', () => {
  it('move and delete: the resources and the services limited to the type move to the replacement', async () => {
    const w = await world(lab, 'rtdel', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const from = await addType(w, 'Hygiene chair');
    const to = await addType(w, 'Chair');
    const res = await addResource(w, 'Chair 7', w.loc1, from);
    const service = await addService(w, 'Polish');
    await lab.root.query(
      'insert into platform.booking_service_eligibility (tenant_id, service_id, resource_type_id) values ($1, $2, $3)',
      [w.tenant.tenantId, service, from],
    );
    const before = await one('select version from platform.bookable_resource where id = $1', [res]);
    const blocked = await del(admin, TYPES, from);
    expect(blocked.status).toBe(409);
    expect(blocked.body.usage).toEqual(
      expect.arrayContaining([
        { kind: 'booking_resources', count: 1, action: 'move' },
        { kind: 'service_eligibility', count: 1, action: 'move' },
      ]),
    );
    const ok = await move(admin, TYPES, from, to);
    expect(ok.status).toBe(200);
    const after = await one(
      'select resource_type_id, version from platform.bookable_resource where id = $1',
      [res],
    );
    expect(after).toEqual({ resource_type_id: to, version: before.version + 1 });
    expect(
      (
        await one('select resource_type_id from platform.booking_service_eligibility where service_id = $1', [
          service,
        ])
      ).resource_type_id,
    ).toBe(to);
    const feed = await one(
      `select op, entity_version::int as entity_version from platform.change_entry where entity_type = 'resource_type' and entity_id = $1`,
      [from],
    );
    expect(feed).toEqual({ op: 'deleted', entity_version: 2 });
  });
});

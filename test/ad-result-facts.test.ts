// M16-11b part 2: what the ad-result module reads of a lead and of a visit (read only), and of the business's standing:
//   inquiryResultFacts, inquiriesOfAttendees (Inquiry module), visitsOfSeats, seatsOfBooking (platform booking), tenantOpenIn.
// Each read answers from the business's own rows only: the other business's lead, seat and visit answer like an unknown one, and the
// same call for the business's own gives the real answer (so a test cannot pass by seeing nothing). The values of click ids are only
// returned in memory; this file checks they are there for the owner and gone after an erasure.
// Real PostgreSQL 18, synthetic data, time from the TestClock.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adResultErasureHook } from '../src/modules/adresult/index.ts';
import { type ContactCtx, eraseContact } from '../src/modules/contact/index.ts';
import {
  inquiriesOfAttendees,
  inquiryErasureHook,
  inquiryResultFacts,
} from '../src/modules/inquiry/index.ts';
import { seatsOfBooking, visitsOfSeats } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { tenantOpenIn } from '../src/platform/tenancy/index.ts';
import {
  business,
  HOUR,
  ictx,
  link,
  MINUTE,
  rig as makeRig,
  move,
  newLead,
  type Rig,
  visit,
  type World,
} from './support/ad-events.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-05-03T08:00:00Z');
const KEYS = fingerprintKeys(Buffer.alloc(32, 5));
const ALL = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
let t: TestDb;
let root: Client;
let r: Rig;
let A: World;
let B: World;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  r = makeRig(t, root, clock);
  A = await business(r, 'facts A');
  B = await business(r, 'facts B', 'IN');
}, 120_000);
afterAll(async () => t?.dispose());

const inA = <T>(f: (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) => Promise<T>) =>
  t.db.withTenant(A.tn.tenantId, f);
const inB = <T>(f: (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) => Promise<T>) =>
  t.db.withTenant(B.tn.tenantId, f);

describe('the facts of a lead', () => {
  it('its stage entries (the first at creation, then every move with its origin and time), provenance, click ids and links, as the business has them', async () => {
    const l = await newLead(r, A, { click: 'google' });
    clock.advance(MINUTE);
    await move(r, A, l.id, 'contacted');
    clock.advance(MINUTE);
    await move(r, A, l.id, 'won', 'automation');
    const att = await visit(r, A, l.contactId, new Date(clock.now().getTime() + HOUR), false);
    clock.advance(MINUTE);
    await link(r, A, l.id, att);
    const f = await inA((tx) => inquiryResultFacts(tx, l.id));
    expect(f).toBeDefined();
    expect(f?.contactId).toBe(l.contactId);
    expect(f?.locationId).toBe(A.locationId);
    expect(f?.stageId).toBe(A.stages.won);
    expect(f?.outcome).toBe('won');
    expect(f?.provenance).toBe('captured');
    expect(f?.stageEntries.map((e) => [e.toStageId, e.origin])).toEqual([
      [A.stages.new, 'created'],
      [A.stages.contacted, 'user'],
      [A.stages.won, 'automation'],
    ]);
    const times = f?.stageEntries.map((e) => e.changedAt.getTime()) as number[];
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(times[0]).toBe(f?.createdAt.getTime());
    expect(f?.clickIds?.gclid, 'the click id is there for the owner').toMatch(/^Cj0/);
    expect(f?.clickIds?.metaLeadId).toBeNull();
    expect(f?.links.map((x) => x.attendeeId)).toEqual([att]);
    expect(f?.links[0]?.linkedAt.getTime()).toBe(clock.now().getTime());
  });

  it('an imported lead says so, a lead with no click id has none, and a Meta lead id is a click id of Meta', async () => {
    const imported = await newLead(r, A, { click: 'none', provenance: 'imported:other_crm' });
    const meta = await newLead(r, A, { click: 'meta' });
    const none = await newLead(r, A, { click: 'none' });
    const fi = await inA((tx) => inquiryResultFacts(tx, imported.id));
    expect(fi?.provenance).toBe('imported:other_crm');
    const fm = await inA((tx) => inquiryResultFacts(tx, meta.id));
    expect(fm?.provenance).toBe('captured');
    expect(fm?.clickIds?.metaLeadId).toMatch(/^l/);
    const fn = await inA((tx) => inquiryResultFacts(tx, none.id));
    const ids = fn?.clickIds;
    expect(
      [ids?.gclid, ids?.gbraid, ids?.wbraid, ids?.fbclid, ids?.fbc, ids?.ctwaClid, ids?.metaLeadId].every(
        (v) => v === null || v === undefined,
      ),
    ).toBe(true);
  });

  it("after the person's erasure the click ids are gone (no identifier row, no seed); the lead itself still answers", async () => {
    const l = await newLead(r, A, { click: 'google' });
    expect((await inA((tx) => inquiryResultFacts(tx, l.id)))?.clickIds?.gclid).toBeTruthy();
    await inA((tx) =>
      eraseContact({ ...ictx(r, tx), registry: r.runtime.registry } as unknown as ContactCtx, l.contactId, {
        keys: KEYS,
        grants: ALL,
        hooks: [inquiryErasureHook, adResultErasureHook],
      }),
    );
    const f = await inA((tx) => inquiryResultFacts(tx, l.id));
    const ids = f?.clickIds;
    expect(ids === null || ids === undefined || Object.values(ids).every((v) => v === null)).toBe(true);
  });

  it("another business's lead answers like an unknown one; a made-up id and a text that is no id answer so too", async () => {
    const a = await newLead(r, A, { click: 'google' });
    const b = await newLead(r, B, { click: 'meta' });
    expect(await inA((tx) => inquiryResultFacts(tx, a.id))).toBeDefined();
    expect(await inB((tx) => inquiryResultFacts(tx, b.id))).toBeDefined();
    expect(await inB((tx) => inquiryResultFacts(tx, a.id))).toBeUndefined();
    expect(await inA((tx) => inquiryResultFacts(tx, b.id))).toBeUndefined();
    expect(await inA((tx) => inquiryResultFacts(tx, uuidv7()))).toBeUndefined();
    expect(await inA((tx) => inquiryResultFacts(tx, 'not-an-id'))).toBeUndefined();
  });
});

describe('the visits behind the seats of a lead', () => {
  it('the leads linked to a seat come back by id; the other business sees none of them and the own business sees its own', async () => {
    const l1 = await newLead(r, A);
    const l2 = await newLead(r, A);
    const s1 = await visit(r, A, l1.contactId, new Date(clock.now().getTime() + HOUR), false);
    const s2 = await visit(r, A, l2.contactId, new Date(clock.now().getTime() + 2 * HOUR), false);
    await link(r, A, l1.id, s1);
    await link(r, A, l2.id, s2);
    const own = await inA((tx) => inquiriesOfAttendees(tx, [s2, s1, s1, 'junk']));
    expect(own).toEqual([l1.id, l2.id].sort());
    expect(await inB((tx) => inquiriesOfAttendees(tx, [s1, s2]))).toEqual([]);
    expect(await inA((tx) => inquiriesOfAttendees(tx, []))).toEqual([]);
  });

  it('a seat says whether it is held, attended and when; a cancelled visit or seat is not held; the other business sees no seat', async () => {
    const l = await newLead(r, A);
    const when = new Date(clock.now().getTime() - HOUR);
    const booked = await visit(r, A, l.contactId, new Date(clock.now().getTime() + HOUR), false);
    const attended = await visit(r, A, l.contactId, when, true);
    const cancelledSeat = await visit(r, A, l.contactId, new Date(clock.now().getTime() + 3 * HOUR), false);
    const cancelledVisit = await visit(r, A, l.contactId, new Date(clock.now().getTime() + 4 * HOUR), false);
    await root.query(`update platform.booking_attendee set status = 'cancelled' where id = $1`, [
      cancelledSeat,
    ]);
    await root.query(
      `update platform.booking set status = 'cancelled', cancel_reason = 'planned' where id = (select booking_id from platform.booking_attendee where id = $1)`,
      [cancelledVisit],
    );
    const seats = new Map(
      (await inA((tx) => visitsOfSeats(tx, [booked, attended, cancelledSeat, cancelledVisit]))).map((s) => [
        s.attendeeId,
        s,
      ]),
    );
    expect(seats.get(booked)).toMatchObject({ active: true, attended: false, attendedAt: null });
    expect(seats.get(attended)).toMatchObject({ active: true, attended: true });
    expect(seats.get(attended)?.attendedAt?.getTime()).toBe(when.getTime());
    expect(seats.get(cancelledSeat)).toMatchObject({ active: false, attended: false });
    expect(seats.get(cancelledVisit)).toMatchObject({ active: false });
    expect(await inB((tx) => visitsOfSeats(tx, [booked, attended]))).toEqual([]);
    expect(await inA((tx) => visitsOfSeats(tx, ['junk', uuidv7()]))).toEqual([]);
    // the seats of a visit
    const bookingId = (
      await root.query('select booking_id from platform.booking_attendee where id = $1', [attended])
    ).rows[0].booking_id as string;
    expect(await inA((tx) => seatsOfBooking(tx, bookingId))).toEqual([attended]);
    expect(await inB((tx) => seatsOfBooking(tx, bookingId))).toEqual([]);
  });
});

describe('whether the business may send now', () => {
  it('open for an active business; not open in maintenance, when suspended or when moved out; the moment of the last restore comes with it; each business answers for itself', async () => {
    const tn = await business(r, 'open');
    const open = () => t.db.withTenant(tn.tn.tenantId, (tx) => tenantOpenIn(tx));
    expect(await open()).toEqual({ open: true, lastRestoreAt: null });
    const restoredAt = new Date(clock.now().getTime() - 5 * MINUTE);
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      tn.tn.tenantId,
      restoredAt,
    ]);
    const now = await open();
    expect(now.open).toBe(true);
    expect(now.lastRestoreAt?.getTime()).toBe(restoredAt.getTime());
    // the other businesses are not touched by it
    expect((await inA((tx) => tenantOpenIn(tx))).lastRestoreAt).toBeNull();
    for (const [name, sql] of [
      ['maintenance', `update platform.tenant set mode = 'maintenance' where id = $1`],
      [
        'moved out',
        `update platform.tenant set mode = 'normal', moved_out_at = now(), moved_to = '${B.tn.tenantId}' where id = $1`,
      ],
      [
        'suspended',
        `update platform.tenant set moved_out_at = null, moved_to = null, state = 'suspended' where id = $1`,
      ],
    ] as const) {
      await root.query(sql, [tn.tn.tenantId]);
      expect((await open()).open, name).toBe(false);
      await root.query(
        `update platform.tenant set mode = 'normal', moved_out_at = null, moved_to = null, state = 'active' where id = $1`,
        [tn.tn.tenantId],
      );
      expect((await open()).open, `${name}: back to open`).toBe(true);
    }
  });
});

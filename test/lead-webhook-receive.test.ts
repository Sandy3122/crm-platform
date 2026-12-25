// M16-05 part 05b, the public route `POST /v1/public/lead-sources/{id}`: who may deliver, what is refused, and that a proven
// delivery is stored and answered 202 whatever its shape. Over HTTP, on real PostgreSQL 18, with the real worker. Written from the
// approved plan (the sections "CHANGES AFTER THE PLAN CHECK" and "DECIDED" win) before the code. Synthetic data only; every
// secret is made at run time.
//
// Criteria proved here (the task's, and the plan's tests 4, 5, B1, B6 and the cases of the orchestrator):
//   * "A wrong secret, an unknown source and a paused source are refused and store nothing": one identical 401 for a wrong
//     secret, no proof, an unknown or malformed id, a removed source, a source without a live secret and a paused source that was
//     asked with a wrong secret; a paused source that was asked with the right secret answers 403 `paused`; nothing is stored;
//   * "A new secret works at once and the old one for 24 hours more" (23:59 yes, 24:01 no), "stop the old one now" at once even
//     when the secret was read before; a signature must be valid and fresh (5 minutes either way); a bad signature is never
//     rescued by a right header secret; a secret store that does not answer is 503, never 401;
//   * isolation: the same public id in two businesses after a move (only the one that takes entries receives), in two unrelated
//     businesses (nobody receives), another business's secret; each with the other side's own delivery as the control;
//   * a delivery of any content type spelling, a body exactly at 64 KiB and a body nested far deeper than the reader's cap never
//     give 500, and a proven lead is accounted for (a lead, or listed as stuck), never lost silently;
//   * limits: unproven traffic is limited per address and cannot make a proven delivery answer 429; only proven traffic spends
//     the source's own limit (B1);
//   * a suspended business and one in maintenance still store a proven delivery (B6).
// Not covered here: the duplicate rules, mapping, the purge and the privacy of logs (lead-webhook-process.test.ts); the settings
// routes (05c); the contract file api/openapi.yaml. A NEW Problem code (`paused`, if the builder adds it) trips the oasdiff gate in
// GitHub CI.

import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  changeLeadSource,
  endLeadSourceOverlap,
  lockLeadSource,
  removeLeadSource,
} from '../src/platform/inbound/lead-sources.ts';
import { newWebhookKey } from '../src/platform/webhooks/keys.ts';
import { stable } from './support/api.ts';
import { makeTenant } from './support/db.ts';
import { insertText, keyText } from './support/lead-source.ts';
import {
  DAY,
  type Json,
  type LeadWebhookRig,
  phoneAE,
  SIZE_LIMIT,
  type Source,
  startLeadWebhookRig,
  toolBody,
} from './support/lead-webhook-rig.ts';

const MIN = 60_000;
const json = (r: { body: string }): Json => JSON.parse(r.body);
const header = (r: { headers: [string, string][] }, name: string) => r.headers.find(([k]) => k === name)?.[1];
const wrongSecret = () => newWebhookKey('v1').signingKey;
const unknownId = () => randomBytes(24).toString('base64url');

let rig: LeadWebhookRig;
let a: Source;
let b: Source;
const actor = () => ({ kind: 'service_client' as const, id: uuidv7(), correlationId: uuidv7() });
const deps = () => ({ clock: rig.clock, registry: rig.runtime.registry });

beforeAll(async () => {
  rig = await startLeadWebhookRig();
  a = await rig.addSource(rig.A, { status: 'active' });
  b = await rig.addSource(rig.B, { status: 'active' });
}, 120_000);
afterAll(async () => rig?.stop());

describe('a proven delivery', () => {
  it('is answered 202 and stored byte for byte, by header, by bearer token and by signature; each makes one entry of its own business', async () => {
    const s = await rig.addSource(rig.A);
    // odd bytes on purpose: a non-ASCII name, a double space and a trailing newline must come back as they were sent
    const text = (p: string) =>
      `{"contact": {"phone": "${p}", "name": "Zo\u00eb  Synthetic"},\n "event": {"id": "e-${uuidv7()}"}}\n`;
    const sent: { phone: string; text: string }[] = [];
    for (const auth of ['header', 'bearer', 'signed'] as const) {
      const phone = phoneAE();
      const body = text(phone);
      sent.push({ phone, text: body });
      const r = await rig.deliver(s, body, { auth });
      expect(r.status, `${auth}: ${r.body}`).toBe(202);
      expect(json(r)).toEqual({ status: 'accepted' });
    }
    const entries = await rig.inbox(s);
    expect(entries).toHaveLength(3);
    for (const e of entries) expect(e).toMatchObject({ system: 'lead_webhook', source: 'webhook' });
    const stored = (await rig.rawBodies(rig.A)).map((x) => x.raw_body?.toString('utf8'));
    for (const x of sent) expect(stored, 'the exact bytes').toContain(x.text);
    // the control: business B holds none of it
    expect((await rig.rawBodies(rig.B)).length).toBe(0);
    await rig.drain();
    for (const x of sent) expect(await rig.leadsOf(rig.A, x.phone), x.phone).toHaveLength(1);
  });

  it('the 202 names nothing of the business, sets no cookie and no CORS header (a secret must never be in a browser page)', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const r = await rig.deliver(s, toolBody());
    expect(r.status).toBe(202);
    expect(r.body).not.toContain(rig.A.tenantId);
    expect(r.body).not.toContain(s.id);
    expect(r.body).not.toContain(s.publicId);
    expect(header(r, 'set-cookie')).toBeUndefined();
    expect(
      header(r, 'access-control-allow-origin'),
      'a secret must never be in a browser page',
    ).toBeUndefined();
  });
});

describe('a refused delivery', () => {
  async function refusals(s: Source) {
    const removed = await rig.addSource(rig.A, { status: 'active' });
    await rig.t.db.withTenant(rig.A.tenantId, (tx) => removeLeadSource(tx, deps(), actor(), removed.id));
    const noSecret = await rig.addSource(rig.A, { status: 'active' });
    const pg = await rig.pg();
    await pg.query(`update platform.webhook_key set retire_at = $2 where lead_source_id = $1`, [
      noSecret.id,
      new Date(rig.clock.now().getTime() - MIN),
    ]);
    const paused = await rig.addSource(rig.A, { status: 'paused' });
    return {
      'unknown id': rig.deliver(s, toolBody(), { publicId: unknownId() }),
      'malformed id (short)': rig.deliver(s, toolBody(), { publicId: 'abc' }),
      'malformed id (long)': rig.deliver(s, toolBody(), { publicId: 'x'.repeat(300) }),
      'wrong secret': rig.deliver(s, toolBody(), { secret: wrongSecret() }),
      'wrong bearer': rig.deliver(s, toolBody(), { auth: 'bearer', secret: wrongSecret() }),
      'no proof at all': rig.deliver(s, toolBody(), { secret: null }),
      'signed with another secret': rig.deliver(s, toolBody(), { auth: 'signed', secret: wrongSecret() }),
      'removed source, its old secret': rig.deliver(removed, toolBody()),
      'a source without a live secret': rig.deliver(noSecret, toolBody()),
      'paused source, wrong secret': rig.deliver(paused, toolBody(), { secret: wrongSecret() }),
    };
  }

  it('wrong secret, no proof, unknown or malformed id, removed source, no live secret, paused source with a wrong secret: ONE identical 401, nothing stored', async () => {
    const before = await rig.counts();
    const answers = await refusals(a);
    const got: Record<string, Awaited<(typeof answers)[keyof typeof answers]>> = {};
    for (const [k, p] of Object.entries(answers)) got[k] = await p;
    const reference = stable(got['unknown id'] as never);
    expect(reference.status).toBe(401);
    for (const [k, r] of Object.entries(got)) expect(stable(r), k).toEqual(reference);
    const after = await rig.counts();
    // the refusals made their own sources (no entries, no bodies, no work): only the fixtures' own rows may differ
    expect(after.inbox).toBe(before.inbox);
    expect(after.bodies).toBe(before.bodies);
    // control: the same source still takes a proven delivery, so the refusals did not pass by a dead route
    expect((await rig.deliver(a, toolBody())).status).toBe(202);
  });

  it('a source that is paused answers a PROVEN delivery 403 `paused` and stores nothing; switched on again it takes the same delivery', async () => {
    const s = await rig.addSource(rig.A, { status: 'paused' });
    const before = await rig.counts();
    const body = toolBody();
    const r = await rig.deliver(s, body);
    expect(r.status, r.body).toBe(403);
    expect(json(r).code).toBe('paused');
    expect(await rig.counts()).toEqual(before);
    expect((await rig.sourceRow(s)).last_refused_code, 'a mark for staff, a fixed code').toMatch(
      /^[a-z][a-z0-9_]*$/,
    );
    await rig.t.db.withTenant(rig.A.tenantId, async (tx) => {
      const cur = await lockLeadSource(tx, s.id, rig.clock.now());
      if (cur) await changeLeadSource(tx, deps(), actor(), cur, { status: 'active' });
    });
    expect((await rig.deliver(s, body)).status).toBe(202);
  });

  it('the mark on a source holds a time and a fixed code only, is written at most once a minute, and no refused content is stored anywhere', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const planted = `planted${randomBytes(6).toString('hex')}`;
    const refuse = () => rig.deliver(s, toolBody({ note: planted }), { secret: wrongSecret() });
    expect((await refuse()).status).toBe(401);
    const first = await rig.sourceRow(s);
    expect(first.last_refused_code).toMatch(/^[a-z][a-z0-9_]*$/);
    const t0 = new Date(first.last_refused_at as string).getTime();
    expect(t0).toBe(rig.clock.now().getTime());
    rig.clock.advance(20_000);
    await refuse();
    expect(new Date((await rig.sourceRow(s)).last_refused_at as string).getTime(), 'one write a minute').toBe(
      t0,
    );
    rig.clock.advance(MIN + 1_000);
    await refuse();
    expect(new Date((await rig.sourceRow(s)).last_refused_at as string).getTime()).toBeGreaterThan(t0);
    const hits = await rig.scan(
      ['inbound.lead_source', 'inbound.inbox', 'inbound.hosted_submission'],
      [planted],
    );
    expect(hits, 'no refused content in the tables a delivery writes').toEqual({});
  });

  it('a proven delivery moves last_received_at at most once a minute and never raises the version of the source', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const v0 = (await rig.sourceRow(s)).version;
    expect((await rig.deliver(s, toolBody())).status).toBe(202);
    const t1 = (await rig.sourceRow(s)).last_received_at as string;
    expect(t1).not.toBeNull();
    rig.clock.advance(10_000);
    await rig.deliver(s, toolBody());
    expect((await rig.sourceRow(s)).last_received_at, 'inside the minute').toEqual(t1);
    rig.clock.advance(MIN);
    await rig.deliver(s, toolBody());
    expect(new Date((await rig.sourceRow(s)).last_received_at as string).getTime()).toBeGreaterThan(
      new Date(t1).getTime(),
    );
    expect((await rig.sourceRow(s)).version, 'a delivery is not a change of the source').toBe(v0);
  });
});

describe('the secret, its overlap and the signature', () => {
  it('a new secret works at once and the old one 24 hours more: yes at 23:59, no at 24:01; the one before that never', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const first = s.secret;
    expect((await rig.deliver(s, toolBody(), { secret: first })).status).toBe(202);
    const second = await rig.rotate(s);
    expect((await rig.deliver(s, toolBody(), { secret: second })).status, 'new, at once').toBe(202);
    expect((await rig.deliver(s, toolBody(), { secret: first })).status, 'old, inside the overlap').toBe(202);
    rig.clock.advance(DAY - MIN);
    expect((await rig.deliver(s, toolBody(), { secret: first })).status, 'old at 23:59').toBe(202);
    rig.clock.advance(2 * MIN);
    expect((await rig.deliver(s, toolBody(), { secret: first })).status, 'old at 24:01').toBe(401);
    expect((await rig.deliver(s, toolBody(), { secret: second })).status).toBe(202);
    // a second rotation: the secret before the previous one is gone
    const third = await rig.rotate(s);
    expect((await rig.deliver(s, toolBody(), { secret: first })).status).toBe(401);
    expect((await rig.deliver(s, toolBody(), { secret: second })).status).toBe(202);
    expect((await rig.deliver(s, toolBody(), { secret: third })).status).toBe(202);
  });

  it('"stop the old one now" works at once, although the old secret was read a moment before', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const old = s.secret;
    const fresh = await rig.rotate(s);
    expect((await rig.deliver(s, toolBody(), { secret: old })).status).toBe(202);
    await rig.t.db.withTenant(rig.A.tenantId, (tx) => endLeadSourceOverlap(tx, deps(), actor(), s.id));
    expect((await rig.deliver(s, toolBody(), { secret: old })).status).toBe(401);
    expect((await rig.deliver(s, toolBody(), { secret: fresh })).status).toBe(202);
  });

  it('a signature over the exact bytes, not more than 5 minutes old or ahead, is accepted; older, newer, tampered or from another secret is refused', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const now = rig.clock.now();
    const at = (ms: number) => new Date(now.getTime() + ms);
    const ok = async (ms: number) =>
      (await rig.deliver(s, toolBody(), { auth: 'signed', at: at(ms) })).status;
    expect(await ok(0)).toBe(202);
    expect(await ok(-4 * MIN)).toBe(202);
    expect(await ok(4 * MIN)).toBe(202);
    expect(await ok(-6 * MIN), 'six minutes old').toBe(401);
    expect(await ok(6 * MIN), 'six minutes ahead').toBe(401);
    // tampered: sign one body, send another
    const signedBody = JSON.stringify(toolBody());
    const headers = rig.signed(s.secret, signedBody, uuidv7(), now);
    const tampered = await rig.deliver(s, signedBody.replace('Synthetic', 'Changed'), {
      secret: null,
      headers,
    });
    expect(tampered.status, 'a signature over other bytes').toBe(401);
    const untouched = await rig.deliver(s, signedBody, { secret: null, headers });
    expect(untouched.status, 'the same signature over the right bytes').toBe(202);
  });

  it('a signature header that is not valid is refused even when the right secret is in the header (no fallback)', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const before = await rig.counts();
    const r = await rig.deliver(s, toolBody(), { auth: 'header', badSignature: true });
    expect(r.status).toBe(401);
    expect(await rig.counts()).toEqual(before);
    expect((await rig.deliver(s, toolBody(), { auth: 'header' })).status, 'the header alone is fine').toBe(
      202,
    );
  });

  it('a secret store that does not answer is 503 with Retry-After, never 401, and stores nothing; with the store back the same delivery works', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const body = toolBody();
    const before = await rig.counts();
    rig.secrets.down = true;
    try {
      const r = await rig.deliver(s, body);
      expect(r.status, r.body).toBe(503);
      expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
      const wrong = await rig.deliver(s, body, { secret: wrongSecret() });
      expect(wrong.status, 'also for a wrong secret: it cannot be judged').toBe(503);
      // an unknown id needs no secret: it is still the one 401
      expect((await rig.deliver(s, body, { publicId: unknownId() })).status).toBe(401);
    } finally {
      rig.secrets.down = false;
    }
    expect(await rig.counts()).toEqual(before);
    expect((await rig.deliver(s, body)).status).toBe(202);
  });
});

describe('test mode', () => {
  it('a source that is testing makes no entry and no lead: it keeps the names and types of the fields and counts the test', async () => {
    const s = await rig.addSource(rig.A, { status: 'testing' });
    const phone = phoneAE();
    const before = await rig.counts();
    const items = async () =>
      (
        await (
          await rig.pg()
        ).query('select kind, count(*)::int as n from platform.work_item group by kind order by kind')
      ).rows as { kind: string; n: number }[];
    const kindsBefore = await items();
    const r = await rig.deliver(s, toolBody({ extra: { nested: [1, 2] } }, phone));
    expect(r.status, r.body).toBe(202);
    const after = await rig.counts();
    expect({ inbox: after.inbox, bodies: after.bodies }).toEqual({
      inbox: before.inbox,
      bodies: before.bodies,
    });
    // the one thing that is added: the job that deletes the values of this test after 24 hours (and nothing else)
    expect(after.work - before.work).toBe(1);
    const kindsAfter = await items();
    const added = kindsAfter
      .map((k) => ({ kind: k.kind, n: k.n - (kindsBefore.find((b) => b.kind === k.kind)?.n ?? 0) }))
      .filter((k) => k.n !== 0);
    expect(added).toEqual([{ kind: 'inbound.lead_source_test_values_expire', n: 1 }]);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone)).toHaveLength(0);
    const row = await rig.sourceRow(s);
    expect(row.tests_received).toBe(1);
    expect(JSON.stringify(row.test_fields)).toContain('contact.phone');
  });

  it('an ACTIVE source takes a delivery as a lead; only the header X-Webhook-Test: true makes it a test', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const real = phoneAE();
    const test = phoneAE();
    expect((await rig.deliver(s, toolBody({}, real))).status).toBe(202);
    expect((await rig.deliver(s, toolBody({}, test), { headers: { 'x-webhook-test': 'true' } })).status).toBe(
      202,
    );
    await rig.drain();
    expect(await rig.leadsOf(rig.A, real), 'the plain delivery is a lead').toHaveLength(1);
    expect(await rig.leadsOf(rig.A, test), 'the marked one is a test').toHaveLength(0);
    expect((await rig.sourceRow(s)).tests_received).toBe(1);
  });

  it('a field name that looks like an e-mail address or a phone number is not kept in the test fields', async () => {
    const s = await rig.addSource(rig.A, { status: 'testing' });
    const email = `${randomBytes(4).toString('hex')}@example.invalid`;
    const number = '+971500009999';
    await rig.deliver(s, { [email]: 'x', [number]: 'y', contact: { phone: phoneAE() } });
    const row = await rig.sourceRow(s);
    const kept = JSON.stringify(row.test_fields);
    expect(kept).toContain('contact.phone');
    expect(kept).not.toContain(email);
    expect(kept).not.toContain(number);
  });
});

describe('two businesses and one public id (isolation)', () => {
  it('another business\u2019s secret opens nothing, and each business receives only through its own source', async () => {
    const before = await rig.counts();
    const crossed = await rig.deliver(a, toolBody(), { secret: b.secret });
    const crossedBack = await rig.deliver(b, toolBody(), { secret: a.secret });
    expect(crossed.status).toBe(401);
    expect(crossedBack.status).toBe(401);
    expect(await rig.counts()).toEqual(before);
    // the controls: each side's own secret works, and the entry lands in its own business
    const pa = phoneAE();
    const pb = phoneAE();
    expect((await rig.deliver(a, toolBody({}, pa))).status).toBe(202);
    expect((await rig.deliver(b, toolBody({}, pb))).status).toBe(202);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, pa)).toHaveLength(1);
    expect(await rig.leadsOf(rig.B, pa)).toHaveLength(0);
    expect(await rig.leadsOf(rig.B, pb)).toHaveLength(1);
    expect(await rig.leadsOf(rig.A, pb)).toHaveLength(0);
    expect((await rig.inbox(a)).every((e) => e.system === 'lead_webhook')).toBe(true);
    expect((await rig.rawBodies(rig.B)).every((x) => x.raw_body === null || !x.raw_body.includes(pa))).toBe(
      true,
    );
  });

  /** the source of `from` as a move leaves it: the same id and public id in `to`, with a secret of its own */
  async function moved(opened: boolean) {
    const from = await makeTenant(rig.t.db, `Move From ${uuidv7().slice(-6)}`, 'AE');
    const to = await makeTenant(rig.t.db, `Move To ${uuidv7().slice(-6)}`, 'AE');
    const old = await rig.addSource(from, { status: 'active' });
    const pg = await rig.pg();
    await pg.query(
      `insert into inbound.lead_source (tenant_id, id, name, public_id, location_id, source_category, status, rate_limit_per_minute)
       select $1, id, name, public_id, $2, source_category, 'active', rate_limit_per_minute
         from inbound.lead_source where id = $3 and tenant_id = $4`,
      [to.tenantId, to.locationIds[0], old.id, from.tenantId],
    );
    const keyId = uuidv7();
    const secret = newWebhookKey('v1').signingKey;
    await pg.query(keyText(to.tenantId, { id: keyId, source: old.id }));
    await rig.secrets.putAt(to.tenantId, `sec_webhook_key_${keyId.replaceAll('-', '')}` as never, secret);
    for (const [path, field] of [['contact.phone', 'phone']] as const)
      await pg.query(
        insertText('inbound.form_field_map', {
          tenant_id: to.tenantId,
          id: uuidv7(),
          lead_source_id: old.id,
          form_id: old.id,
          field_key: path,
          kind: 'contact',
          target: { field },
        }),
      );
    // the marks of a move, written as the superuser: the old business is marked as moved out; the new one names its source and,
    // once it was opened, has left maintenance (the move tool itself is tested in restore-forms-history.test.ts)
    await pg.query('set session_replication_role = replica');
    await pg.query(
      'update platform.tenant set moved_out_at = now(), moved_to = $2, moved_target_changes = 1 where id = $1',
      [from.tenantId, to.tenantId],
    );
    await pg.query(
      'update platform.tenant set move_source = $2, move_loaded_at = now(), mode_changes = $3 where id = $1',
      [to.tenantId, from.tenantId, opened ? 2 : 1],
    );
    await pg.query('set session_replication_role = origin');
    const asTo: Source = { ...old, tenant: to, secret, keyId };
    return { from, to, old, asTo };
  }

  it('after a move only the business that takes entries receives: its own secret is accepted there, the old business\u2019s secret is refused, the old business gets nothing', async () => {
    const m = await moved(true);
    const phone = phoneAE();
    const r = await rig.deliver(m.asTo, toolBody({}, phone));
    expect(r.status, r.body).toBe(202);
    expect((await rig.inbox(m.asTo)).filter((e) => e.system === 'lead_webhook')).toHaveLength(1);
    const pg = await rig.pg();
    const inFrom = await pg.query('select count(*)::int as n from inbound.inbox where tenant_id = $1', [
      m.from.tenantId,
    ]);
    expect(inFrom.rows[0].n, 'the old business received nothing').toBe(0);
    const withOld = await rig.deliver(m.old, toolBody({}, phoneAE()));
    expect(withOld.status, 'the old business\u2019s own secret is not the new business\u2019s').toBe(401);
    await rig.drain();
    expect(await rig.leadsOf(m.to, phone)).toHaveLength(1);
    expect(await rig.leadsOf(m.from, phone)).toHaveLength(0);
  });

  it('before the new business was opened neither copy takes entries: 503 `moving` with Retry-After (never 401, never 202) for either secret, and nothing is stored', async () => {
    const m = await moved(false);
    const before = await rig.counts();
    for (const s of [m.old, m.asTo]) {
      const r = await rig.deliver(s, toolBody());
      expect(r.status, r.body).toBe(503);
      expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
    }
    expect(await rig.counts()).toEqual(before);
  });

  it('a public id held by two UNRELATED businesses is unclear, so unknown: nobody receives, for either secret; a third source still does', async () => {
    const x = await rig.addSource(rig.A, { status: 'active' });
    const pg = await rig.pg();
    await pg.query(
      `insert into inbound.lead_source (tenant_id, id, name, public_id, location_id, status)
       values ($1, $2, 'Copy', $3, $4, 'active')`,
      [rig.B.tenantId, uuidv7(), x.publicId, rig.B.locationIds[0]],
    );
    const before = await rig.counts();
    expect((await rig.deliver(x, toolBody())).status).toBe(401);
    expect((await rig.deliver({ ...x, tenant: rig.B }, toolBody(), { secret: b.secret })).status).toBe(401);
    expect(await rig.counts()).toEqual(before);
    expect((await rig.deliver(a, toolBody())).status).toBe(202);
  });
});

describe('every spelling of the content type, and bodies at and beyond the limits', () => {
  const form = (p: string) => `phone=${encodeURIComponent(p)}&name=Synthetic+Form+Person`;
  const multipart = (p: string) =>
    `--XyZ\r\ncontent-disposition: form-data; name="phone"\r\n\r\n${p}\r\n--XyZ\r\ncontent-disposition: form-data; name="name"\r\n\r\nSynthetic Multi Person\r\n--XyZ--\r\n`;

  it('JSON in any spelling, form data, multipart and JSON sent as text are stored (202) and become a lead, each with its own phone', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const cases: [string, (p: string) => string, string | null][] = [
      ['capitals', (p) => JSON.stringify(toolBody({}, p)), 'Application/JSON'],
      ['upper case with charset', (p) => JSON.stringify(toolBody({}, p)), 'APPLICATION/JSON;charset=UTF-8'],
      ['charset with a space', (p) => JSON.stringify(toolBody({}, p)), 'application/json; charset=utf-8'],
      ['form data with charset', form, 'application/x-www-form-urlencoded; charset=UTF-8'],
      ['multipart', multipart, 'multipart/form-data; boundary=XyZ'],
      ['JSON as text', (p) => JSON.stringify(toolBody({}, p)), 'text/plain; charset=utf-8'],
    ];
    const phones: [string, string][] = [];
    for (const [name, make, contentType] of cases) {
      const phone = phoneAE();
      phones.push([name, phone]);
      const r = await rig.deliver(s, make(phone), { contentType });
      expect(r.status, `${name}: ${r.body}`).toBe(202);
    }
    await rig.drain();
    for (const [name, phone] of phones) expect(await rig.leadsOf(rig.A, phone), name).toHaveLength(1);
  });

  it('a content type with a TAB, or none at all, never gives 500: the delivery is stored (202) and accounted for', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const phone = phoneAE();
    const url = new URL(`${rig.api.base}/v1/public/lead-sources/${s.publicId}`);
    const body = Buffer.from(JSON.stringify(toolBody({}, phone)));
    const tab = await new Promise<number>((resolve, reject) => {
      const req = request(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json;\tcharset=utf-8',
            'content-length': body.length,
            'x-webhook-secret': s.secret,
            'x-forwarded-for': '100.64.200.1',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    expect(tab, 'a TAB in the content type').toBe(202);
    const none = await rig.deliver(s, toolBody({}, phoneAE()), { contentType: null });
    expect(none.status, 'no content type').toBe(202);
    await rig.settle(3, MIN);
    for (const e of await rig.inbox(s)) {
      if (e.processed) expect(e.lead_outcome, 'processed means an outcome').not.toBeNull();
    }
    expect(await rig.leadsOf(rig.A, phone), 'the TAB delivery is a lead').toHaveLength(1);
  });

  /** a tool body whose JSON is exactly `target` bytes: the phone, then notes of 1,900 characters and one pad */
  function fitted(phone: string, target: number): string {
    const make = (notes: number, pad: number) =>
      JSON.stringify({
        contact: { phone },
        notes: Array.from({ length: notes }, () => 'x'.repeat(1_900)),
        pad: 'y'.repeat(pad),
      });
    let k = 0;
    while (Buffer.byteLength(make(k + 1, 0)) <= target) k += 1;
    const text = make(k, target - Buffer.byteLength(make(k, 0)));
    if (Buffer.byteLength(text) !== target) throw new Error('could not fit the body');
    return text;
  }

  it('a body of exactly 64 KiB is stored in full (202) and becomes a lead; one byte more is a 400 and stores nothing', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const phone = phoneAE();
    const exact = fitted(phone, SIZE_LIMIT);
    const ok = await rig.deliver(s, exact);
    expect(ok.status, ok.body.slice(0, 200)).toBe(202);
    const stored = (await rig.rawBodies(rig.A)).find((x) => x.raw_body?.length === SIZE_LIMIT);
    expect(stored, 'the whole body is held').toBeDefined();
    await rig.drain();
    expect(await rig.leadsOf(rig.A, phone)).toHaveLength(1);

    const before = await rig.counts();
    const over = await rig.deliver(s, fitted(phoneAE(), SIZE_LIMIT + 1));
    expect(over.status, 'proven and too large').toBe(400);
    expect(await rig.counts()).toEqual(before);
    expect(
      (await rig.sourceRow(s)).last_refused_code,
      'a proven delivery that was refused leaves a mark',
    ).not.toBeNull();
  });

  it('a body that is too large and NOT proven is the same 401 as any stranger (the size tells a stranger nothing)', async () => {
    const reference = stable(await rig.deliver(a, toolBody(), { secret: wrongSecret() }));
    const big = await rig.deliver(a, fitted(phoneAE(), SIZE_LIMIT + 1), { secret: wrongSecret() });
    expect(stable(big)).toEqual(reference);
    expect(big.status).toBe(401);
  });

  it('JSON nested far deeper than the reader reads never gives 500; the lead whose phone is at the top is made, a body with nothing to read is listed, none is lost', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    const phone = phoneAE();
    const deepObject = `{"a":`.repeat(8_000) + '1' + '}'.repeat(8_000);
    const deepArray = '['.repeat(30_000) + ']'.repeat(30_000);
    const withPhone = `{"contact":{"phone":"${phone}"},"deep":${deepObject}}`;
    for (const body of [withPhone, deepArray, deepObject]) {
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(SIZE_LIMIT);
      const r = await rig.deliver(s, body);
      expect(r.status, r.body.slice(0, 200)).toBe(202);
    }
    await rig.settle();
    expect(await rig.leadsOf(rig.A, phone), 'the shallow phone still makes the lead').toHaveLength(1);
    const pg = await rig.pg();
    for (const e of await rig.inbox(s)) {
      if (e.processed) {
        expect(e.lead_outcome).not.toBeNull();
        continue;
      }
      const w = await pg.query(
        'select state from platform.work_item where ref_id = $1 order by created_at desc limit 1',
        [e.id],
      );
      expect(['dead', 'ready', 'failed', 'claimed'], `entry ${e.id} is listed`).toContain(w.rows[0]?.state);
    }
    expect((await rig.inbox(s)).length, 'all three are held').toBe(3);
  });
});

describe('limits: strangers can never take a proven delivery\u2019s place (B1)', () => {
  let tight: LeadWebhookRig;
  beforeAll(async () => {
    tight = await startLeadWebhookRig({
      limiter: (clock) =>
        new RateLimiter(clock, {
          copies: 1,
          partnerPerMinute: 30,
          clientShare: 0.5,
          uiPerMinute: 30,
          preAuthPerMinute: 20,
        }),
    });
  }, 120_000);
  afterAll(async () => tight?.stop());

  it('a flood of wrong secrets from one address is limited (429 with Retry-After) after a while; a proven delivery from that address and from another is still 202', async () => {
    const s = await tight.addSource(tight.A, { status: 'active' });
    const flood = '100.64.250.7';
    let limited = false;
    for (let i = 0; i < 1_500 && !limited; i += 1) {
      const r = await tight.deliver(s, toolBody(), { secret: wrongSecret(), ip: flood });
      if (r.status === 429) {
        limited = true;
        expect(Number(header(r, 'retry-after'))).toBeGreaterThan(0);
      } else expect(r.status).toBe(401);
    }
    expect(limited, 'unproven traffic from one address is limited').toBe(true);
    const phoneSame = phoneAE();
    const phoneOther = phoneAE();
    const same = await tight.deliver(s, toolBody({}, phoneSame), { ip: flood });
    const other = await tight.deliver(s, toolBody({}, phoneOther), { ip: '100.64.250.8' });
    expect(other.status, 'a proven delivery from another address').toBe(202);
    expect(
      same.status,
      'a proven delivery from the flooded address (interpretation of B1: "can never cause a proven delivery to get 429")',
    ).toBe(202);
    await tight.drain();
    expect(await tight.leadsOf(tight.A, phoneSame)).toHaveLength(1);
    expect(await tight.leadsOf(tight.A, phoneOther)).toHaveLength(1);
  });

  it('strangers do not spend the source\u2019s own limit: after 60 wrong secrets from 60 addresses a source limited to 5 a minute takes 5 proven deliveries, and the sixth is 429', async () => {
    const s = await tight.addSource(tight.B, { status: 'active', rate: 5 });
    for (let i = 0; i < 60; i += 1) {
      const r = await tight.deliver(s, toolBody(), { secret: wrongSecret(), ip: `100.64.251.${i + 1}` });
      expect(r.status).toBe(401);
    }
    const answers: number[] = [];
    for (let i = 0; i < 6; i += 1)
      answers.push((await tight.deliver(s, toolBody(), { ip: '100.64.252.1' })).status);
    expect(answers.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
    expect(answers[5]).toBe(429);
    // a minute later the source takes deliveries again
    tight.clock.advance(MIN + 1_000);
    expect((await tight.deliver(s, toolBody(), { ip: '100.64.252.1' })).status).toBe(202);
  });
});

describe('a business that is suspended or in maintenance still has its proven deliveries stored (B6)', () => {
  it('suspended: stored, answered 202 and still processed into a lead (the work runs while suspended)', async () => {
    const t = await rig.addSource(rig.B, { status: 'active' });
    const pg = await rig.pg();
    const at = rig.clock.now();
    await pg.query(
      "update platform.tenant set state = 'suspended', suspended_at = $1, state_changed_at = $1 where id = $2",
      [at, rig.B.tenantId],
    );
    try {
      const phone = phoneAE();
      const r = await rig.deliver(t, toolBody({}, phone));
      expect(r.status, r.body).toBe(202);
      expect(await rig.inbox(t)).toHaveLength(1);
      await rig.drain();
      expect(await rig.leadsOf(rig.B, phone)).toHaveLength(1);
    } finally {
      await pg.query(
        "update platform.tenant set state = 'active', suspended_at = null, state_changed_at = $1 where id = $2",
        [rig.clock.now(), rig.B.tenantId],
      );
    }
  });

  it('in maintenance: stored and answered 202, held while it lasts, and processed exactly once when it ends', async () => {
    const t = await rig.addSource(rig.B, { status: 'active' });
    const pg = await rig.pg();
    await pg.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1",
      [rig.B.tenantId],
    );
    const phone = phoneAE();
    try {
      const r = await rig.deliver(t, toolBody({}, phone));
      expect(r.status, r.body).toBe(202);
      await rig.drain();
      expect(await rig.inbox(t)).toHaveLength(1);
      expect(await rig.leadsOf(rig.B, phone), 'held, not processed').toHaveLength(0);
    } finally {
      await pg.query("update platform.tenant set mode = 'normal', maintenance_since = null where id = $1", [
        rig.B.tenantId,
      ]);
    }
    await rig.drain();
    await rig.drain();
    expect(await rig.leadsOf(rig.B, phone), 'processed once after the reopening').toHaveLength(1);
  });
});

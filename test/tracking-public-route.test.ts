// M16-04a: `GET /v1/public/websites/{key}/tracking`, the settings the tracking script asks for. Over HTTP, on real PostgreSQL 18, written
// from the task's criteria and the approved plan (three sections on top win) before the code. Synthetic data only.
//
// Criteria proved here:
//   * the route answers `{ consent, values, clicks }` of the business that owns the key, with an echoed Origin, `Vary: Origin` and
//     `Cache-Control: private, max-age=600`; another business's names never appear (isolation, with the other business's own answer
//     as the control so nothing passes by seeing nothing); a click id is never in `values`;
//   * another business's key, a wrong or missing origin, a paused website, an ambiguous key and a malformed key answer ONE 404:
//     byte-identical, `no-store`, no CORS headers; a moved business answers from the business that takes entries only;
//   * "nothing about a visitor reaches our server before a form": the request carries the key only; the route writes no row, sets no
//     cookie and no log line, metric or audit row names the visitor (address, Referer, Origin, key, cookie);
//   * `last_seen_at`: moved at most once an hour (really concurrent, repeated), only while the business takes entries, `version` kept;
//     the route still answers when that write fails;
//   * the route has its own limit per source and website.
// Not covered: the static script and its headers (04b); the order of the checks relative to the source limit (the form route has the
// same shape in hosted-form-public-limits.test.ts); the contract file (api/openapi.yaml, where a new Problem code would trip the
// oasdiff gate in GitHub CI: this route adds no code, it answers `not_found` and `rate_limited`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUrlValue, setUrlValue } from '../src/modules/inquiry/tracking.ts';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { updateWebsite } from '../src/platform/inbound/websites.ts';
import { lifecycleLock } from '../src/platform/tenancy/lifecycle-lock.ts';
import { stable } from './support/api.ts';
import { makeTenant } from './support/db.ts';
import { corsHeaders, header, varyTokens } from './support/hosted-form-rig.ts';
import {
  ORIGIN_A,
  ORIGIN_B,
  startTrackingRig,
  type TrackingRig,
  trackingCtx,
} from './support/tracking-rig.ts';

let rig: TrackingRig;
let siteA: Awaited<ReturnType<TrackingRig['addSite']>>;
let siteB: Awaited<ReturnType<TrackingRig['addSite']>>;
const unknownKey = () => uuidv7().replaceAll('-', '').padEnd(32, 'x').slice(0, 32);
const json = (r: { body: string }) => JSON.parse(r.body);

beforeAll(async () => {
  rig = await startTrackingRig();
  siteA = await rig.addSite(rig.A, { origins: [ORIGIN_A], consent: 'immediate' });
  siteB = await rig.addSite(rig.B, { origins: [ORIGIN_B], consent: 'wait' });
  // business B keeps its own name, ignores a standard URL name and ignores a click id; business A has none of this
  await rig.t.db.withTenant(rig.B.tenantId, async (tx) => {
    const c = trackingCtx(tx, rig.clock);
    await addUrlValue(c, { name: 'promo_code_b' });
    await setUrlValue(c, 'utm_term', { state: 'ignored' });
    await setUrlValue(c, 'gclid', { state: 'ignored' });
  });
}, 90_000);
afterAll(async () => rig?.stop());

describe('the settings of the business that owns the key', () => {
  it('answers consent, the kept URL names and the kept click ids, with the origin echoed and a ten minute private cache', async () => {
    const r = await rig.tracking(siteA.publicKey, { origin: ORIGIN_A });
    expect(r.status, r.body).toBe(200);
    const a = json(r);
    expect(Object.keys(a).sort()).toEqual(['clicks', 'consent', 'values']);
    expect(a.consent).toBe('immediate');
    // before any set-up has run the standard names answer
    expect(a.values).toEqual(
      expect.arrayContaining(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']),
    );
    expect(a.clicks).toEqual(expect.arrayContaining(['gclid', 'gbraid', 'wbraid', 'fbclid']));
    // a click id is never a value: it would be stored where reports read it
    for (const click of a.clicks) expect(a.values, click).not.toContain(click);
    expect(header(r, 'access-control-allow-origin')).toBe(ORIGIN_A);
    expect(varyTokens(r)).toContain('origin');
    expect(header(r, 'cache-control')).toBe('private, max-age=600');
    expect(header(r, 'access-control-allow-credentials')).toBeUndefined();
    expect(header(r, 'set-cookie')).toBeUndefined();
    for (const [, v] of corsHeaders(r)) expect(v).not.toBe('*');
    expect(r.body).not.toContain(rig.A.tenantId);
    expect(r.body).not.toContain(siteA.id);
    expect(r.body).not.toContain(siteA.publicKey);
  });

  it("isolation: each business gets its own names; B's own answer proves the route reads them (A has none of B's, B none of A's)", async () => {
    const a = json(await rig.tracking(siteA.publicKey, { origin: ORIGIN_A }));
    const b = json(await rig.tracking(siteB.publicKey, { origin: ORIGIN_B }));
    expect(b.consent).toBe('wait');
    expect(b.values).toContain('promo_code_b');
    expect(b.values, 'B ignores it').not.toContain('utm_term');
    expect(b.clicks, 'B ignores gclid').not.toContain('gclid');
    expect(b.clicks).toContain('fbclid');
    expect(a.values).not.toContain('promo_code_b');
    expect(a.values).toContain('utm_term');
    expect(a.clicks).toContain('gclid');
  });
});

describe('every refusal is the one 404', () => {
  const NEAR_MISSES: [string, string][] = [
    ['another site', 'https://evil.example.invalid'],
    ["another business's origin", ORIGIN_B],
    ['a trailing slash', `${ORIGIN_A}/`],
    ['http instead of https', 'http://clinic-a.example.com'],
    ['another port', 'https://clinic-a.example.com:8443'],
    ['a prefix subdomain', 'https://evil.clinic-a.example.com'],
    ['the string null', 'null'],
  ];

  async function expectOne404(r: Awaited<ReturnType<TrackingRig['tracking']>>, name: string) {
    const reference = await rig.tracking(unknownKey(), { origin: ORIGIN_A });
    expect(reference.status, 'the reference is a 404').toBe(404);
    expect(json(reference).code).toBe('not_found');
    expect(stable(r), name).toEqual(stable(reference));
    expect(corsHeaders(r), `${name}: no CORS headers`).toEqual([]);
    expect(header(r, 'cache-control'), name).toBe('no-store');
    for (const secret of [
      rig.A.tenantId,
      rig.B.tenantId,
      siteA.id,
      siteB.id,
      siteA.publicKey,
      siteB.publicKey,
    ])
      expect(r.body, name).not.toContain(secret);
  }

  it("another business's key from the other business's origin, from its own origin of a third site, and with no origin", async () => {
    await expectOne404(await rig.tracking(siteA.publicKey, { origin: ORIGIN_B }), "A's key from B's origin");
    await expectOne404(await rig.tracking(siteB.publicKey, { origin: ORIGIN_A }), "B's key from A's origin");
    await expectOne404(await rig.tracking(siteA.publicKey), 'no Origin');
    // control: both keys answer from their own origin, so none of the above is "everything is a 404"
    expect((await rig.tracking(siteA.publicKey, { origin: ORIGIN_A })).status).toBe(200);
    expect((await rig.tracking(siteB.publicKey, { origin: ORIGIN_B })).status).toBe(200);
  });

  it.each(NEAR_MISSES)('a wrong origin (%s) answers like an unknown key', async (name, origin) => {
    await expectOne404(await rig.tracking(siteA.publicKey, { origin }), name);
  });

  it('a malformed key, another letter case of a real key and an unknown key answer alike', async () => {
    const swapped = [...siteA.publicKey]
      .map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
      .join('');
    expect(swapped, 'the key has both cases, so the swap is another key').not.toBe(siteA.publicKey);
    for (const key of ['short', 'x'.repeat(200), '../etc/passwd', `${siteA.publicKey}%00`, swapped])
      await expectOne404(await rig.tracking(key, { origin: ORIGIN_A }), key.slice(0, 12));
  });

  it('a paused website answers like an unknown key, and answers again when it is switched on (the status, not luck)', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Paused Site' });
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A })).status).toBe(200);
    const set = (status: 'active' | 'paused') =>
      rig.t.db.withTenant(rig.A.tenantId, (tx) =>
        updateWebsite(trackingCtx(tx, rig.clock) as never, site.id, {
          name: site.name,
          allowedOrigins: [ORIGIN_A],
          status,
        }),
      );
    await set('paused');
    await expectOne404(await rig.tracking(site.publicKey, { origin: ORIGIN_A }), 'paused');
    await set('active');
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A })).status).toBe(200);
  });

  it('a key that two unrelated businesses hold is unclear, so unknown, from either origin; with a third key still answering', async () => {
    const shared = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Shared Key Site' });
    const pg = await rig.pg();
    await pg.query(
      `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, created_at, updated_at)
       values ($1, $2, 'Copy', $3, array['https://copy.example.com'], now(), now())`,
      [rig.B.tenantId, uuidv7(), shared.publicKey],
    );
    await expectOne404(await rig.tracking(shared.publicKey, { origin: ORIGIN_A }), 'A origin');
    await expectOne404(
      await rig.tracking(shared.publicKey, { origin: 'https://copy.example.com' }),
      'copy origin',
    );
    expect((await rig.tracking(siteA.publicKey, { origin: ORIGIN_A })).status).toBe(200);
  });
});

describe('after a move of the business', () => {
  /** the website's row in a second business, as a move leaves it: the same id and key, other settings */
  async function moved(opts: { opened: boolean }) {
    const from = await makeTenant(rig.t.db, `Move From ${uuidv7().slice(-6)}`, 'AE');
    const to = await makeTenant(rig.t.db, `Move To ${uuidv7().slice(-6)}`, 'AE');
    const old = await rig.addSite(from, { origins: [ORIGIN_A], consent: 'immediate', name: 'Moved Site' });
    const pg = await rig.pg();
    await pg.query(
      `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, consent_mode, created_at, updated_at)
       select $1, id, name, public_key, allowed_origins, 'wait', created_at, updated_at from inbound.website where id = $2 and tenant_id = $3`,
      [to.tenantId, old.id, from.tenantId],
    );
    // the marks of a move, written as the superuser (the move tool itself is tested in restore-forms-history.test.ts):
    // the old business is marked as moved out; the new one names its source and, once it was opened, has left maintenance
    await pg.query('set session_replication_role = replica');
    await pg.query(
      'update platform.tenant set moved_out_at = now(), moved_to = $2, moved_target_changes = 1 where id = $1',
      [from.tenantId, to.tenantId],
    );
    await pg.query(
      'update platform.tenant set move_source = $2, move_loaded_at = now(), mode_changes = $3 where id = $1',
      [to.tenantId, from.tenantId, opts.opened ? 2 : 1],
    );
    await pg.query('set session_replication_role = origin');
    return { from, to, key: old.publicKey, id: old.id };
  }
  const lastSeen = async (tenantId: string, id: string) =>
    (
      await rig.t.db.withTenant(tenantId, (tx) =>
        tx.db.selectFrom('inbound.website').select('last_seen_at').where('id', '=', id).executeTakeFirst(),
      )
    )?.last_seen_at;

  it("the new business answers once it was opened (its own settings, not the old business's); the old one never again and never gets a last_seen_at", async () => {
    const m = await moved({ opened: true });
    const r = await rig.tracking(m.key, { origin: ORIGIN_A });
    expect(r.status, r.body).toBe(200);
    expect(
      json(r).consent,
      'the answer is the new business\'s copy ("wait"), not the old one\'s ("immediate")',
    ).toBe('wait');
    expect(await lastSeen(m.from.tenantId, m.id), 'the old business').toBeNull();
    expect(await lastSeen(m.to.tenantId, m.id), 'the new business').not.toBeNull();
  });

  it('before the new business was opened neither takes entries, so the key is unknown and nothing is written', async () => {
    const m = await moved({ opened: false });
    const r = await rig.tracking(m.key, { origin: ORIGIN_A });
    expect(r.status).toBe(404);
    expect(await lastSeen(m.from.tenantId, m.id)).toBeNull();
    expect(await lastSeen(m.to.tenantId, m.id)).toBeNull();
  });
});

describe('nothing about the visitor reaches us before a form', () => {
  const rowCounts = async () => {
    const pg = await rig.pg();
    const tables = (
      await pg.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') order by 1`,
      )
    ).rows;
    const out: Record<string, number> = {};
    for (const { name } of tables)
      out[name] = Number(
        (await pg.query<{ n: string }>(`select count(*)::text as n from ${name}`)).rows[0]?.n,
      );
    return out;
  };

  it('a page view with a hostile Referer, a cookie and a visitor address writes no row, sets no cookie and is in no log, metric or audit row', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Privacy Site' });
    const ip = '203.0.113.88';
    const referer =
      'https://news.example.com/article?gclid=RefererLeakQuillZq1&email=visitor%40example.invalid#top';
    const cookie = 'visitor=CookieLeakQuillZq2';
    // the first request may move last_seen_at (an update, no new row): do it once, then compare
    await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '203.0.113.87' });
    const rowsBefore = await rowCounts();
    const logsBefore = rig.logLines.length;
    const r = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip, referer, cookie });
    expect(r.status).toBe(200);
    expect(header(r, 'set-cookie')).toBeUndefined();
    expect(await rowCounts(), 'no row anywhere').toEqual(rowsBefore);
    const audit = await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      tx.db.selectFrom('platform.audit_log').selectAll().execute(),
    );
    const text = JSON.stringify([rig.logLines.slice(logsBefore), rig.metrics.snapshot(), audit]);
    for (const secret of [
      ip,
      'RefererLeakQuillZq1',
      'visitor%40example',
      'CookieLeakQuillZq2',
      'news.example.com',
      ORIGIN_A,
      site.publicKey,
    ])
      expect(text, secret).not.toContain(secret);
    // the answer does not echo the page either
    for (const secret of [ip, 'RefererLeakQuillZq1', 'news.example.com', 'CookieLeakQuillZq2'])
      expect(r.body, secret).not.toContain(secret);
    expect(JSON.stringify(rig.logLines), 'no log line at all names the visitor').not.toContain(ip);
  });
});

describe('last_seen_at', () => {
  /** counts every change of last_seen_at in a table the test makes, from a trigger, so a "once an hour" claim is counted and not guessed */
  async function counter() {
    const pg = await rig.pg();
    await pg.query(
      `create table if not exists public.zz_seen_writes (site_id uuid not null, seen timestamptz)`,
    );
    await pg.query(`create or replace function public.zz_seen_count() returns trigger language plpgsql security definer set search_path = public, pg_catalog as $$
      begin
        if new.last_seen_at is distinct from old.last_seen_at then insert into public.zz_seen_writes values (new.id, new.last_seen_at); end if;
        return new;
      end $$`);
    await pg.query('drop trigger if exists zz_seen_count on inbound.website');
    await pg.query(
      'create trigger zz_seen_count after update on inbound.website for each row execute function public.zz_seen_count()',
    );
    return async (id: string) =>
      Number(
        (
          await pg.query<{ n: string }>(
            'select count(*)::text as n from public.zz_seen_writes where site_id = $1',
            [id],
          )
        ).rows[0]?.n,
      );
  }
  const rowOf = (id: string) =>
    rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.website')
        .select(['last_seen_at', 'version'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );
  const ipOf = (n: number) => `198.51.100.${(n % 250) + 1}`;

  it('is set by the first answer from the platform clock, does not raise the version, and a refused request sets nothing', async () => {
    const writes = await counter();
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Seen Site' });
    expect((await rowOf(site.id)).last_seen_at).toBeNull();
    await rig.tracking(site.publicKey, { origin: 'https://evil.example.invalid' });
    await rig.tracking(site.publicKey);
    expect((await rowOf(site.id)).last_seen_at, 'a refused request writes nothing').toBeNull();
    expect(await writes(site.id)).toBe(0);
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A })).status).toBe(200);
    const row = await rowOf(site.id);
    expect(row.last_seen_at && new Date(row.last_seen_at).getTime()).toBe(rig.clock.now().getTime());
    expect(row.version, 'a page view is not a change of the settings').toBe(site.version);
    expect(await writes(site.id)).toBe(1);
  });

  it('moves at most once an hour: ten more views in the hour change nothing; after the hour it moves once', async () => {
    const writes = await counter();
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Hourly Site' });
    await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: ipOf(1) });
    const first = (await rowOf(site.id)).last_seen_at;
    for (let i = 0; i < 10; i += 1) {
      rig.clock.advance(5 * 60_000); // up to 50 minutes later
      expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: ipOf(i + 2) })).status).toBe(200);
    }
    expect(await writes(site.id)).toBe(1);
    expect((await rowOf(site.id)).last_seen_at).toEqual(first);
    rig.clock.advance(11 * 60_000); // 61 minutes after the first
    await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: ipOf(20) });
    expect(await writes(site.id)).toBe(2);
    expect(new Date((await rowOf(site.id)).last_seen_at as Date).getTime()).toBe(rig.clock.now().getTime());
  });

  it('really concurrent page views write once an hour, over several hours', async () => {
    const writes = await counter();
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Busy Site' });
    for (let round = 1; round <= 5; round += 1) {
      rig.clock.advance(61 * 60_000);
      const rs = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: ipOf(round * 20 + i) }),
        ),
      );
      for (const r of rs) expect(r.status, r.body).toBe(200);
      expect(await writes(site.id), `after hour ${round}`).toBe(round);
    }
  });

  it('is not written for a business that does not take entries: a paused website sets nothing', async () => {
    const writes = await counter();
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Paused Seen Site' });
    await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      updateWebsite(trackingCtx(tx, rig.clock) as never, site.id, {
        name: site.name,
        allowedOrigins: [ORIGIN_A],
        status: 'paused',
      }),
    );
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A })).status).toBe(404);
    expect(await writes(site.id)).toBe(0);
    expect((await rowOf(site.id)).last_seen_at).toBeNull();
  });

  it('the route still answers, with the same answer, when that write fails', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Write Fails Site' });
    const reference = json(await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: ipOf(40) }));
    rig.clock.advance(2 * 3_600_000); // the next view is due to write
    const pg = await rig.pg();
    await pg.query(`create or replace function public.zz_seen_fail() returns trigger language plpgsql as $$
      begin raise exception 'simulated write fault' using errcode = 'XX000'; end $$`);
    await pg.query('drop trigger if exists zz_seen_fail on inbound.website');
    await pg.query(
      'create trigger zz_seen_fail before update on inbound.website for each row execute function public.zz_seen_fail()',
    );
    try {
      // the fault is real: the same update by hand is refused
      await expect(
        pg.query('update inbound.website set last_seen_at = now() where id = $1', [site.id]),
      ).rejects.toThrow(/simulated write fault/);
      const before = (await rowOf(site.id)).last_seen_at;
      const r = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: ipOf(41) });
      expect(r.status, r.body).toBe(200);
      expect(json(r)).toEqual(reference);
      expect((await rowOf(site.id)).last_seen_at, 'nothing was written').toEqual(before);
      expect(
        JSON.stringify(rig.logLines),
        'the fault is not logged with the key or the origin',
      ).not.toContain(site.publicKey);
    } finally {
      await pg.query('drop trigger if exists zz_seen_fail on inbound.website');
    }
  });
});

describe('the limit per source and website', () => {
  it('the 121st view a minute from one address is a 429 with Retry-After; another address is answered; the clock refills it', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Limited Site' });
    const ip = '192.0.2.50';
    for (let i = 0; i < 120; i += 1) {
      const r = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip });
      if (r.status !== 200) throw new Error(`request ${i + 1} answered ${r.status}`);
    }
    const limited = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip });
    expect(limited.status).toBe(429);
    expect(json(limited).code).toBe('rate_limited');
    expect(Number(header(limited, 'retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '192.0.2.51' })).status).toBe(200);
    // another website of the same business from the same address is not limited by this one's bucket
    const other = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Other Limited Site' });
    expect((await rig.tracking(other.publicKey, { origin: ORIGIN_A, ip })).status).toBe(200);
    rig.clock.advance(61_000);
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip })).status).toBe(200);
  });
});

describe('the answer is held for 60 seconds per business and website', () => {
  const change = (site: { id: string; name: string }, patch: Record<string, unknown>) =>
    rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      updateWebsite(trackingCtx(tx, rig.clock) as never, site.id, {
        name: site.name,
        allowedOrigins: [ORIGIN_A],
        status: 'active',
        ...patch,
      } as never),
    );

  it('a change of mode or names is seen after 60 seconds on the clock, not before; a pause shows at once', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Held Site' });
    const first = json(await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.201' }));
    expect(first.consent).toBe('immediate');
    expect(first.values).not.toContain('held_name_zq');
    await change(site, { consentMode: 'wait' });
    await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      addUrlValue(trackingCtx(tx, rig.clock), { name: 'held_name_zq' }),
    );
    rig.clock.advance(30_000);
    const early = json(await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.202' }));
    expect(early, 'the answer held is given inside the 60 seconds').toEqual(first);
    rig.clock.advance(31_000);
    const late = json(await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.203' }));
    expect(late.consent, 'the new mode after 60 seconds').toBe('wait');
    expect(late.values, 'the new name after 60 seconds').toContain('held_name_zq');
    // a pause shows at once: nothing is advanced, and the answer held is not given
    await change(site, { status: 'paused' });
    const reference = await rig.tracking(unknownKey(), { origin: ORIGIN_A });
    const paused = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.204' });
    expect(stable(paused)).toEqual(stable(reference));
    expect(corsHeaders(paused)).toEqual([]);
  });

  it('a flood from many sources never refuses a visitor: 150 sources are all answered, and so is a new one while the website-wide read bucket is empty', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Flooded Site' });
    const mine = { origin: ORIGIN_A, ip: '203.0.113.150' };
    const first = json(await rig.tracking(site.publicKey, mine));
    for (let i = 0; i < 150; i += 1) {
      const r = await rig.tracking(site.publicKey, {
        origin: ORIGIN_A,
        ip: `100.64.${Math.floor(i / 250)}.${(i % 250) + 1}`,
      });
      if (r.status !== 200) throw new Error(`source ${i + 1} answered ${r.status}`);
    }
    // the held answer is old and a change is waiting; the bucket that guards the database reads is drained
    await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
      updateWebsite(trackingCtx(tx, rig.clock) as never, site.id, {
        name: site.name,
        allowedOrigins: [ORIGIN_A],
        status: 'active',
        consentMode: 'wait',
      } as never),
    );
    rig.clock.advance(61_000);
    let drained = false;
    for (let i = 0; i < 7_000 && !drained; i += 1) drained = !rig.limiter.websiteRead(site.id);
    expect(drained, 'the bucket really is empty (planted)').toBe(true);
    const visitor = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '192.0.2.200' });
    expect(visitor.status, visitor.body).toBe(200);
    expect(json(visitor), 'the answer held stands, never a 429').toEqual(first);
    // the bucket refills with the clock, and then the change is read
    rig.clock.advance(61_000);
    expect(json(await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '192.0.2.201' })).consent).toBe(
      'wait',
    );
  });
});

describe('a 429 before the key is read', () => {
  it('has no CORS headers, also for a key and origin that would be answered; another source is unaffected', async () => {
    const limited = await startTrackingRig({
      limiter: (clock) =>
        new RateLimiter(clock, {
          copies: 1,
          partnerPerMinute: 60,
          clientShare: 0.5,
          uiPerMinute: 600,
          preAuthPerMinute: 3,
        }),
    });
    try {
      const site = await limited.addSite(limited.A, { origins: [ORIGIN_A] });
      const ip = '198.51.100.77';
      for (let i = 0; i < 3; i += 1)
        expect(
          (await limited.tracking(site.publicKey, { origin: ORIGIN_A, ip })).status,
          `request ${i + 1}`,
        ).toBe(200);
      for (const key of [site.publicKey, unknownKey()]) {
        const r = await limited.tracking(key, { origin: ORIGIN_A, ip });
        expect(r.status).toBe(429);
        expect(json(r).code).toBe('rate_limited');
        expect(Number(header(r, 'retry-after'))).toBeGreaterThanOrEqual(1);
        expect(corsHeaders(r), 'no CORS headers before the key is read').toEqual([]);
        expect(varyTokens(r)).not.toContain('origin');
      }
      expect((await limited.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.78' })).status).toBe(
        200,
      );
    } finally {
      await limited.stop();
    }
  }, 90_000);
});

describe('while a lifecycle command holds the lock', () => {
  it('a page view is answered at once and writes no last_seen_at; the write is not lost for good', async () => {
    const site = await rig.addSite(rig.A, { origins: [ORIGIN_A], name: 'Locked Site' });
    const seenAt = async () =>
      (
        await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.website')
            .select('last_seen_at')
            .where('id', '=', site.id)
            .executeTakeFirstOrThrow(),
        )
      ).last_seen_at;
    let release: () => void = () => undefined;
    let locked: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gotLock = new Promise<void>((r) => {
      locked = r;
    });
    // another transaction holds the exclusive lock to the end of its work (held state: nothing here waits for a time)
    const holder = rig.t.db.withTenant(rig.A.tenantId, async (tx) => {
      await lifecycleLock(tx, rig.A.tenantId, 'exclusive');
      locked();
      await gate;
    });
    await gotLock;
    try {
      const r = await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.220' });
      expect(r.status, r.body).toBe(200);
      expect(json(r).consent).toBe('immediate');
      expect(await seenAt(), 'nothing was written while the lock was held').toBeNull();
    } finally {
      release();
      await holder;
    }
    rig.clock.advance(61 * 60_000);
    expect((await rig.tracking(site.publicKey, { origin: ORIGIN_A, ip: '198.51.100.221' })).status).toBe(200);
    expect(await seenAt(), 'a later view writes it').not.toBeNull();
  });
});

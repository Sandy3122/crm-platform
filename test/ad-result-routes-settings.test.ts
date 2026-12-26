// M16-12b part 1, the screens "What is sent" and "Log" (outline m16-12b1; points 4 to 6 of "the most important" and section 10):
//   * everything is off for a new business; nothing is sent until the business says so;
//   * switches, Locations and the test mode are saved at the version the person read (428, 412, two at once: one 412);
//   * "Go live" needs `confirmed: true`, only what happens after it is sent, and no warning ever blocks;
//   * rules: make, change, delete; a warning never blocks;
//   * the log: newest first, pages, filters, a cursor that cannot be read is refused;
//   * "Send again": only a refused result, pressed twice is one change, after an opt-out nothing leaves, the four refusals.
// Written from the outline, not from the code. Synthetic data only; time from the test clock.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkBeforeSending } from '../src/modules/adresult/index.ts';
import { insertConnection } from './support/ad-connection.ts';
import { drain, newLead, results } from './support/ad-events.ts';
import { insertResult, insertRule } from './support/ad-result.ts';
import {
  DAY,
  eventsRig,
  HOUR,
  letters,
  MANAGE,
  MINUTE,
  PATHS,
  plant,
  platformEntry,
  problems,
  type Rig,
  type Side,
  setMode,
  startRig,
  switchOn,
  VIEW,
  versionOf,
  warningCodes,
} from './support/ad-result-routes-rig.ts';
import { say } from './support/ad-sharing.ts';
import { grantPermissions } from './support/api.ts';
import { createContractValidator, deref, spec } from './support/contract-world.ts';

let r: Rig;
beforeAll(async () => {
  r = await startRig();
}, 180_000);
afterAll(async () => r?.stop());

const RULE = {
  platform: 'meta',
  channel: 'main',
  event: 'lead_received',
  target: 'Lead',
  wait_minutes: 0,
  value_mode: 'none',
};
const patch = async (s: Side, body: object, platform = 'meta', etag?: string) =>
  r.call(s.admin, 'PATCH', `${PATHS.platforms}/${platform}`, {
    body,
    etag: etag ?? versionOf(await platformEntry(r, s.admin, platform as 'meta')),
  });
const auditCount = async (s: Side, action: string) =>
  Number(
    (
      await r.root.query(
        'select count(*)::int as n from platform.audit_log where tenant_id = $1 and action = $2',
        [s.tn.tenantId, action],
      )
    ).rows[0].n,
  );

// ---- a new business ---------------------------------------------------------------------------------------------------------
describe('everything is off for a new business', () => {
  it('both platforms off with no switch on, no connection, no rule, no result, and a lead of the business is sent nowhere', async () => {
    const s = await r.side('Off');
    const platforms = await r.call(s.admin, 'GET', PATHS.platforms);
    expect(platforms.status, platforms.text).toBe(200);
    expect((platforms.json.data as { platform: string }[]).map((x) => x.platform).sort()).toEqual([
      'google',
      'meta',
    ]);
    for (const x of platforms.json.data) {
      expect(x).toMatchObject({
        mode: 'off',
        live_since: null,
        test_since: null,
        automation_stages: false,
        send_phone_hash: false,
        send_email_hash: false,
        send_website_leads: false,
        connections: [],
        waiting: 0,
        checking: 0,
      });
      expect(x.locations.length).toBeGreaterThan(0);
      // whether this system can send at all is told on the answer, never taken for granted
      expect(typeof x.sending_available, 'sending_available').toBe('boolean');
    }
    expect((await r.call(s.admin, 'GET', PATHS.rules)).json).toEqual({ data: [] });
    expect((await r.call(s.admin, 'GET', PATHS.log)).json).toEqual({ data: [], next_cursor: null });
    // a lead of this business, through the real consumers: nothing waits, nothing is sent
    const ev = eventsRig(r);
    const l = await newLead(ev, s.w, { click: 'meta' });
    await drain(ev);
    const rows = await results(ev, l.id);
    expect(
      rows.filter((x) => ['waiting', 'sending', 'checking', 'accepted', 'tested'].includes(x.state)),
    ).toEqual([]);
  });
});

// ---- switches, Locations, test mode -----------------------------------------------------------------------------------------------
describe('switches, Locations and the test mode', () => {
  it('saved at the version read: 200 with a new ETag and the new setting; no version 428; an old one 412; the other business is untouched', async () => {
    const s = await r.side('Switches');
    const other = await r.side('Switches other');
    const before = await platformEntry(r, s.admin);
    const ok = await patch(s, { send_phone_hash: true, automation_stages: true }, 'meta', versionOf(before));
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toMatchObject({
      send_phone_hash: true,
      automation_stages: true,
      send_email_hash: false,
      mode: 'off',
    });
    expect(ok.json.version).toBeGreaterThan(before.version);
    expect(ok.headers.get('etag')).toBe(`"${ok.json.version}"`);
    expect(await platformEntry(r, s.admin)).toMatchObject({ send_phone_hash: true });
    const stale = await patch(s, { send_email_hash: true }, 'meta', versionOf(before));
    expect(stale.status, stale.text).toBe(412);
    const missing = await r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
      body: { send_email_hash: true },
    });
    expect(missing.status).toBe(428);
    expect(await platformEntry(r, s.admin)).toMatchObject({ send_email_hash: false });
    // the other business has its own, unchanged
    expect(await platformEntry(r, other.admin)).toMatchObject({
      send_phone_hash: false,
      version: before.version,
    });
    // and it can save its own
    expect((await patch(other, { send_phone_hash: true })).status).toBe(200);
  });

  it('the test mode and the Location switches are saved; going live is not a PATCH; a wrong body names its field', async () => {
    const s = await r.side('Modes');
    const second = s.w.location2;
    const testMode = await patch(s, { mode: 'test' });
    expect(testMode.status, testMode.text).toBe(200);
    expect(testMode.json).toMatchObject({ mode: 'test' });
    expect(testMode.json.test_since).not.toBeNull();
    const moved = await patch(s, { locations: [{ location_id: second, enabled: false }] });
    expect(moved.status, moved.text).toBe(200);
    expect(moved.json.locations.find((x: { location_id: string }) => x.location_id === second)).toMatchObject(
      { enabled: false },
    );
    expect(moved.json.version, 'a change of a Location moves the version').toBeGreaterThan(
      testMode.json.version,
    );
    const off = await patch(s, { mode: 'off' });
    expect(off.json).toMatchObject({ mode: 'off' });
    const bad: [string, object, string][] = [
      ['live is only by go-live', { mode: 'live' }, 'mode'],
      ['an unknown word', { mode: 'sometimes' }, 'mode'],
      ['a switch that is not true or false', { send_phone_hash: 'yes' }, 'send_phone_hash'],
      ['a field that does not exist', { send_everything: true }, 'send_everything'],
    ];
    for (const [what, body, field] of bad) {
      const x = await patch(s, body);
      expect(x.status, `${what}: ${x.text}`).toBe(400);
      expect(JSON.stringify(x.json.errors), what).toContain(field);
    }
    const noLocation = await patch(s, {
      locations: [{ location_id: '0194c1de-0000-7000-8000-000000000001', enabled: true }],
    });
    expect(noLocation.status).toBe(404);
    expect(
      (await r.call(s.admin, 'PATCH', `${PATHS.platforms}/facebook`, { body: { mode: 'off' }, etag: '"1"' }))
        .status,
    ).toBe(404);
    expect(await platformEntry(r, s.admin)).toMatchObject({ mode: 'off' });
  });

  it('two people saving at the same version, six times: one is saved, the other is 412 and sees the new version', async () => {
    const s = await r.side('Save race');
    for (let round = 0; round < 6; round++) {
      const entry = await platformEntry(r, s.admin);
      // each one really changes something, so a request that arrives second is stale and cannot pass as "nothing to do"
      const both = await Promise.all([
        r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
          body: { send_phone_hash: !entry.send_phone_hash },
          etag: versionOf(entry),
        }),
        r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
          body: { send_email_hash: !entry.send_email_hash },
          etag: versionOf(entry),
        }),
      ]);
      expect(both.map((x) => x.status).sort(), both.map((x) => x.text).join(' | ')).toEqual([200, 412]);
      expect((await platformEntry(r, s.admin)).version, 'the saved one moved the version').toBeGreaterThan(
        entry.version,
      );
    }
  });

  it.each([
    ['website leads to Meta', 'meta', { send_website_leads: true }, 'meta_website_leads'],
    ['a hashed phone to Google', 'google', { send_phone_hash: true }, 'google_hash_medical'],
    ['the test mode with no test connection', 'meta', { mode: 'test' }, 'meta_test_without_test_connection'],
  ])('a warning, never a block: %s', async (_what, platform, body, code) => {
    const s = await r.side('Warn');
    const x = await patch(s, body, platform);
    expect(x.status, x.text).toBe(200);
    expect(warningCodes(x.json)).toContain(code);
    expect(await platformEntry(r, s.admin, platform as 'meta')).toMatchObject(body);
  });

  it('turning a hashed phone or e-mail ON needs a signed-in person with a fresh second factor; turning it OFF does not; a service client is refused', async () => {
    const s = await r.side('Hashes');
    const stale = await s.as([VIEW, MANAGE], { fresh: false });
    const fresh = await s.as([VIEW, MANAGE]);
    const client = await s.client([VIEW, MANAGE]);
    const save = async (who: 'stale' | 'fresh' | 'client', body: object, etag?: string) => {
      const o = { body, etag: etag ?? versionOf(await platformEntry(r, s.admin)) };
      return who === 'client'
        ? r.bearer(client, 'PATCH', `${PATHS.platforms}/meta`, o)
        : r.call((who === 'stale' ? stale : fresh).cookie, 'PATCH', `${PATHS.platforms}/meta`, o);
    };
    for (const field of ['send_phone_hash', 'send_email_hash'] as const) {
      const before = await platformEntry(r, s.admin);
      expect(before[field], `${field} starts off`).toBe(false);
      const noFactor = await save('stale', { [field]: true });
      expect(noFactor.status, `${field}: ${noFactor.text}`).toBe(403);
      expect(noFactor.json).toMatchObject({ code: 'second_factor_required' });
      const byClient = await save('client', { [field]: true });
      expect(byClient.status, `${field}: ${byClient.text}`).toBe(403);
      expect(await platformEntry(r, s.admin), 'nothing changed').toEqual(before);
      // other switches need no second factor: the demand is for the hash switches only
      const other = await save('stale', { automation_stages: !before.automation_stages });
      expect(other.status, other.text).toBe(200);
      // a fresh factor turns it on; off needs neither a fresh factor nor a person
      const on = await save('fresh', { [field]: true });
      expect(on.status, on.text).toBe(200);
      expect(on.json[field]).toBe(true);
      const off = await save('stale', { [field]: false });
      expect(off.status, off.text).toBe(200);
      expect(off.json[field]).toBe(false);
      expect((await save('fresh', { [field]: true })).status).toBe(200);
      const offByClient = await save('client', { [field]: false });
      expect(offByClient.status, offByClient.text).toBe(200);
      expect(offByClient.json[field]).toBe(false);
    }
  });
});

// ---- go live ----------------------------------------------------------------------------------------------------------------------
describe('Go live', () => {
  it('without `confirmed: true` it is refused and nothing changes; with a missing or old version 428 and 412', async () => {
    const s = await r.side('Live refused');
    const entry = await platformEntry(r, s.admin);
    const before = await auditCount(s, 'ad_result_setting.go_live');
    for (const body of [{}, { confirmed: false }, { confirmed: 'true' }, { confirmed: 1 }, undefined]) {
      const x = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
        body,
        etag: versionOf(entry),
      });
      expect(x.status, `${JSON.stringify(body)}: ${x.text}`).toBe(400);
      // no body at all is refused as a bad request; every other body names the field that is wrong
      if (body !== undefined) expect(problems(x.json).join(' '), JSON.stringify(body)).toContain('confirmed');
    }
    expect(
      (await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, { body: { confirmed: true } }))
        .status,
    ).toBe(428);
    expect(
      (
        await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
          body: { confirmed: true },
          etag: '"99"',
        })
      ).status,
    ).toBe(412);
    expect(await platformEntry(r, s.admin)).toMatchObject({ mode: 'off', live_since: null });
    expect(await auditCount(s, 'ad_result_setting.go_live')).toBe(before);
  });

  it('confirmed: it is live from now, with the warnings of a platform that has no connection and no sender; it is written to the audit once; pressed again changes nothing', async () => {
    const s = await r.side('Live');
    await insertRule(
      r.root,
      s.tn.tenantId,
      { channel: 'main', event: 'lead_received', target: 'Lead' },
      r.clock.now(),
    );
    const entry = await platformEntry(r, s.admin);
    const x = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: versionOf(entry),
    });
    expect(x.status, x.text).toBe(200);
    expect(x.json).toMatchObject({ mode: 'live', live_since: r.clock.now().toISOString() });
    // live with a rule and no connection is allowed, and says so (a business with no rule at all is told `no_rule`: edges file)
    expect(warningCodes(x.json)).toContain('no_connection_main');
    expect(warningCodes(x.json)).not.toContain('no_rule');
    if (entry.sending_available === false) expect(warningCodes(x.json)).toContain('sending_not_available');
    else expect(warningCodes(x.json)).not.toContain('sending_not_available');
    expect(await auditCount(s, 'ad_result_setting.go_live')).toBe(1);
    const row = (
      await r.root.query(
        `select data from platform.audit_log where tenant_id = $1 and action = 'ad_result_setting.go_live'`,
        [s.tn.tenantId],
      )
    ).rows[0];
    expect(JSON.stringify(row.data)).toContain('meta');
    expect(JSON.stringify(row.data)).toContain('confirmed');
    r.clock.advance(MINUTE);
    const again = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: x.headers.get('etag') as string,
    });
    expect(again.status, again.text).toBe(200);
    expect(again.json.live_since).toBe(x.json.live_since);
    expect(await auditCount(s, 'ad_result_setting.go_live')).toBe(1);
  });

  it('with a working connection the warning about no connection is gone; the other platform is still off', async () => {
    const s = await r.side('Live connected');
    const p = await plant(r, s, { mode: 'off' });
    expect(p.connectionId).toBeDefined();
    const entry = await platformEntry(r, s.admin);
    const x = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: versionOf(entry),
    });
    expect(x.status, x.text).toBe(200);
    expect(warningCodes(x.json)).not.toContain('no_connection_main');
    expect(warningCodes(x.json)).not.toContain('no_rule');
    expect(await platformEntry(r, s.admin, 'google')).toMatchObject({ mode: 'off' });
  });

  it('a connection that cannot send (blocked, access expired, token to enter again) warns `connection_not_working`, never beside `no_connection_main`; not_checked does not', async () => {
    const s = await r.side('Live not working');
    const p = await plant(r, s);
    const codes = async () => warningCodes(await platformEntry(r, s.admin));
    const set = (sql: string) =>
      r.root.query(`update adresult.connection set ${sql} where id = $1`, [p.connectionId]);
    expect(await codes()).not.toContain('connection_not_working');
    await set(`health_code = 'not_checked'`);
    expect(await codes()).not.toContain('connection_not_working');
    for (const sql of [
      `health = 'blocked', health_code = null`,
      `health = 'access_expired', health_code = 'token_expired'`,
      `status = 'needs_token', secret_ref = null, health = 'ok', health_code = null`,
    ]) {
      await set(sql);
      const c = await codes();
      expect(c, sql).toContain('connection_not_working');
      expect(c, sql).not.toContain('no_connection_main');
    }
  });

  it('the platforms answer says in `Allow` what the person may do: `GET, PATCH` with ad_results.manage, `GET` with only view', async () => {
    const s = await r.side('Allow header');
    const viewer = await s.as([VIEW]);
    const manager = await s.as([VIEW, MANAGE]);
    const v = await r.call(viewer.cookie, 'GET', PATHS.platforms);
    expect(v.status, v.text).toBe(200);
    expect(v.headers.get('allow')).toBe('GET');
    const m = await r.call(manager.cookie, 'GET', PATHS.platforms);
    expect(m.headers.get('allow')).toBe('GET, PATCH');
  });

  it('only what happens after it is sent: a lead made before, whose event is handled after going live, is not sent; one made after is', async () => {
    const s = await r.side('Live later');
    const ev = eventsRig(r);
    await switchOn(r, s);
    await insertRule(
      r.root,
      s.tn.tenantId,
      { event: 'lead_received', target: 'Lead', onSince: new Date(r.clock.now().getTime() - HOUR) },
      r.clock.now(),
    );
    // before: the platform is off; the lead is made, and its event waits in the queue (nothing is drained yet)
    const early = await newLead(ev, s.w, { click: 'meta' });
    r.clock.advance(MINUTE);
    const entry = await platformEntry(r, s.admin);
    const live = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: versionOf(entry),
    });
    expect(live.status, live.text).toBe(200);
    r.clock.advance(MINUTE);
    const later = await newLead(ev, s.w, { click: 'meta' });
    await drain(ev);
    const sentEarly = (await results(ev, early.id)).filter((x) =>
      ['waiting', 'sending', 'checking', 'accepted'].includes(x.state),
    );
    expect(sentEarly, 'what happened before going live is never sent').toEqual([]);
    const waitingLater = (await results(ev, later.id)).filter((x) => x.state === 'waiting');
    expect(waitingLater, 'what happens after it is').toHaveLength(1);
    const meta = await platformEntry(r, s.admin);
    expect(meta.waiting).toBe(1);
  });
});

describe('the warning `whatsapp_after_restore`: Meta only, after a restore, with WhatsApp connected or a WhatsApp rule on', () => {
  const goLive = async (s: Side) => {
    const entry = await platformEntry(r, s.admin);
    return r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: versionOf(entry),
    });
  };
  const restored = (s: Side, at: Date | null) =>
    r.root.query('update platform.tenant set last_restore_at = $2 where id = $1', [s.tn.tenantId, at]);
  const hasIt = async (s: Side, platform: 'meta' | 'google' = 'meta') =>
    warningCodes(await platformEntry(r, s.admin, platform)).includes('whatsapp_after_restore');

  it('restored and a WhatsApp rule that is on: the platforms answer and the go-live answer carry it; the other platform does not', async () => {
    const s = await r.side('Restored rule');
    await restored(s, r.clock.now());
    await insertRule(
      r.root,
      s.tn.tenantId,
      { channel: 'whatsapp', event: 'won', target: 'Purchase' },
      r.clock.now(),
    );
    expect(await hasIt(s)).toBe(true);
    expect(await hasIt(s, 'google')).toBe(false);
    const live = await goLive(s);
    expect(live.status, live.text).toBe(200);
    expect(warningCodes(live.json)).toContain('whatsapp_after_restore');
  });

  it('restored and WhatsApp connected (no rule): it is there; take the connection away and it goes', async () => {
    const s = await r.side('Restored connection');
    await restored(s, r.clock.now());
    await insertConnection(r.root, s.tn.tenantId, { platform: 'meta', purpose: 'whatsapp' });
    expect(await hasIt(s)).toBe(true);
    await r.root.query(`update adresult.connection set status = 'removed' where tenant_id = $1`, [
      s.tn.tenantId,
    ]);
    expect(await hasIt(s)).toBe(false);
  });

  it('never without a restore, never without WhatsApp, never for a rule that is off: each case is its own business', async () => {
    const noRestore = await r.side('No restore');
    await insertRule(
      r.root,
      noRestore.tn.tenantId,
      { channel: 'whatsapp', event: 'won', target: 'Purchase' },
      r.clock.now(),
    );
    await insertConnection(r.root, noRestore.tn.tenantId, { platform: 'meta', purpose: 'whatsapp' });
    expect(await hasIt(noRestore), 'WhatsApp, but never restored').toBe(false);
    expect(warningCodes((await goLive(noRestore)).json)).not.toContain('whatsapp_after_restore');

    const noWhatsApp = await r.side('Restored, no WhatsApp');
    await restored(noWhatsApp, r.clock.now());
    await insertRule(
      r.root,
      noWhatsApp.tn.tenantId,
      { channel: 'main', event: 'lead_received', target: 'Lead' },
      r.clock.now(),
    );
    expect(await hasIt(noWhatsApp), 'restored, but only the main way').toBe(false);

    const off = await r.side('Restored, rule off');
    await restored(off, r.clock.now());
    await insertRule(
      r.root,
      off.tn.tenantId,
      { channel: 'whatsapp', event: 'won', target: 'Purchase', enabled: false },
      r.clock.now(),
    );
    expect(await hasIt(off), 'a WhatsApp rule that is switched off').toBe(false);
  });
});

// ---- rules ------------------------------------------------------------------------------------------------------------------------
describe('rules', () => {
  it('make (201, ETag, warnings), list, change at the version read, delete; a missing or old version is 428 and 412; a wrong body names its field', async () => {
    const s = await r.side('Rules');
    const made = await r.call(s.admin, 'POST', PATHS.rules, { body: RULE });
    expect(made.status, made.text).toBe(201);
    expect(made.headers.get('etag')).toBe(`"${made.json.version}"`);
    expect(made.json).toMatchObject({
      platform: 'meta',
      event: 'lead_received',
      target: 'Lead',
      enabled: true,
    });
    expect(Array.isArray(made.json.warnings)).toBe(true);
    const list = await r.call(s.admin, 'GET', PATHS.rules, { query: '?platform=meta' });
    expect(list.json.data.map((x: { id: string }) => x.id)).toEqual([made.json.id]);
    expect((await r.call(s.admin, 'GET', PATHS.rules, { query: '?platform=google' })).json.data).toEqual([]);
    expect((await r.call(s.admin, 'GET', PATHS.rules, { query: '?platform=nowhere' })).status).toBe(400);
    const changed = await r.call(s.admin, 'PATCH', `${PATHS.rules}/${made.json.id}`, {
      body: { target: 'Contact', enabled: false },
      etag: made.headers.get('etag') as string,
    });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.json).toMatchObject({ target: 'Contact', enabled: false });
    expect(changed.json.version).toBeGreaterThan(made.json.version);
    expect(
      (
        await r.call(s.admin, 'PATCH', `${PATHS.rules}/${made.json.id}`, {
          body: { enabled: true },
          etag: made.headers.get('etag') as string,
        })
      ).status,
    ).toBe(412);
    expect(
      (await r.call(s.admin, 'PATCH', `${PATHS.rules}/${made.json.id}`, { body: { enabled: true } })).status,
    ).toBe(428);
    for (const [body, field] of [
      [{ ...RULE, target: undefined }, 'target'],
      [{ ...RULE, event: 'sneezed' }, 'event'],
      [{ ...RULE, wait_minutes: -5 }, 'wait_minutes'],
      [{ ...RULE, platform: 'nowhere' }, 'platform'],
      [{ ...RULE, event: 'won', value_mode: 'field' }, 'value'],
    ] as const) {
      const x = await r.call(s.admin, 'POST', PATHS.rules, { body });
      expect(x.status, `${field}: ${x.text}`).toBe(400);
      expect(JSON.stringify(x.json.errors), field).toContain(field);
    }
    const gone = await r.call(s.admin, 'DELETE', `${PATHS.rules}/${made.json.id}`, {
      etag: changed.headers.get('etag') as string,
    });
    expect(gone.status, gone.text).toBe(200);
    expect(gone.json).toEqual({ id: made.json.id });
    expect((await r.call(s.admin, 'GET', PATHS.rules)).json.data).toEqual([]);
    expect(
      (
        await r.call(s.admin, 'DELETE', `${PATHS.rules}/${made.json.id}`, {
          etag: changed.headers.get('etag') as string,
        })
      ).status,
    ).toBe(404);
  });

  it('a warning never blocks: a target that looks personal, a purchase with no value, a later stage that is sent sooner', async () => {
    const s = await r.side('Rule warnings');
    const personal = await r.call(s.admin, 'POST', PATHS.rules, {
      body: { ...RULE, target: `Lead 5551234567 ${letters(4)}` },
    });
    expect(personal.status, personal.text).toBe(201);
    expect(warningCodes(personal.json).some((c) => c.startsWith('target_looks_'))).toBe(true);
    const purchase = await r.call(s.admin, 'POST', PATHS.rules, {
      body: { ...RULE, event: 'won', target: 'Purchase', value_mode: 'none' },
    });
    expect(purchase.status, purchase.text).toBe(201);
    expect(warningCodes(purchase.json)).toContain('purchase_without_value');
    // the later stage is judged against the first stage of its own platform and way, so it has a business of its own
    const t = await r.side('Rule warnings later');
    const first = await r.call(t.admin, 'POST', PATHS.rules, {
      body: { ...RULE, wait_minutes: 30, target: 'Lead' },
    });
    const sooner = await r.call(t.admin, 'POST', PATHS.rules, {
      body: { ...RULE, event: 'visit_booked', target: 'Schedule', wait_minutes: 5 },
    });
    expect(first.status).toBe(201);
    expect(sooner.status, sooner.text).toBe(201);
    expect(warningCodes(sooner.json)).toContain('later_stage_shorter_wait');
    expect(warningCodes(first.json)).not.toContain('later_stage_shorter_wait');
    expect((await r.call(s.admin, 'GET', PATHS.rules)).json.data).toHaveLength(2);
    expect((await r.call(t.admin, 'GET', PATHS.rules)).json.data).toHaveLength(2);
  });
});

// ---- the log ----------------------------------------------------------------------------------------------------------------------
describe('the log', () => {
  it('newest first, in pages that follow each other without a gap or a repeat, with filters; a bad filter or a cursor nobody made is refused', async () => {
    const s = await r.side('Log');
    const p = await plant(r, s);
    const states = ['accepted', 'accepted', 'not_sent', 'unknown', 'tested'] as const;
    for (const [i, state] of states.entries())
      await insertResult(
        r.root,
        s.tn.tenantId,
        { inquiryId: p.leadId, state, event: i % 2 ? 'won' : 'lead_received', target: `T${i}`, attempts: 1 },
        new Date(r.clock.now().getTime() + i * 1000),
      );
    const all = await r.call(s.admin, 'GET', PATHS.log, { query: '?limit=100' });
    expect(all.status, all.text).toBe(200);
    const ids = all.json.data.map((x: { id: string }) => x.id);
    expect(ids).toHaveLength(6);
    expect([...ids]).toEqual([...ids].sort().reverse());
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const x = await r.call(s.admin, 'GET', PATHS.log, {
        query: `?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      });
      expect(x.status, x.text).toBe(200);
      seen.push(...x.json.data.map((d: { id: string }) => d.id));
      cursor = x.json.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(ids);
    const accepted = await r.call(s.admin, 'GET', PATHS.log, { query: '?state=accepted' });
    expect(accepted.json.data).toHaveLength(2);
    expect(
      (await r.call(s.admin, 'GET', PATHS.log, { query: '?reason=platform_refused' })).json.data.map(
        (d: { id: string }) => d.id,
      ),
    ).toEqual([p.refusedId]);
    expect((await r.call(s.admin, 'GET', PATHS.log, { query: '?platform=google' })).json.data).toEqual([]);
    for (const q of [
      '?state=sleeping',
      '?reason=because',
      '?platform=nowhere',
      '?limit=0',
      '?limit=101',
      '?limit=abc',
    ])
      expect((await r.call(s.admin, 'GET', PATHS.log, { query: q })).status, q).toBe(400);
    const junk = await r.call(s.admin, 'GET', PATHS.log, { query: '?cursor=not-a-cursor' });
    expect(junk.status).toBe(410);
    expect(junk.json).toMatchObject({ code: 'cursor_expired' });
    // a row shows the closed code of the platform and nothing it said in words
    const refused = all.json.data.find((d: { id: string }) => d.id === p.refusedId);
    expect(refused).toMatchObject({
      state: 'refused',
      reason: 'platform_refused',
      provider_code: 'E100',
      attempts: 1,
    });
    expect(Object.keys(refused).sort()).toEqual(
      [
        'attempts',
        'before_live',
        'can_send_again',
        'channel',
        'created_at',
        'currency_sent',
        'event',
        'finished_at',
        'id',
        'lead_id',
        'next_attempt_at',
        'occurred_at',
        'platform',
        'provider_code',
        'reason',
        'stage_id',
        'state',
        'target',
        'value_sent',
      ].sort(),
    );
  });
});

// ---- send again -------------------------------------------------------------------------------------------------------------------
describe('Send again', () => {
  const again = (s: Side, id: string, key?: string) =>
    r.call(s.admin, 'POST', `${PATHS.log}/${id}/send-again`, key ? { key } : {});
  const row = async (id: string) =>
    (await r.root.query('select * from adresult.ad_result where id = $1', [id])).rows[0];

  it('a refused result goes back to waiting as the same row with the same event id, due now, with nothing of the refusal left; the audit says who', async () => {
    const s = await r.side('Again');
    const p = await plant(r, s);
    const before = await row(p.refusedId);
    expect(before).toMatchObject({ state: 'refused', reason: 'platform_refused', provider_code: 'E100' });
    r.clock.advance(MINUTE);
    const x = await again(s, p.refusedId);
    expect(x.status, x.text).toBe(200);
    // the answer is the id, the state and whether it can go again: no lead, value, reason or code in it
    expect(x.json).toEqual({ id: p.refusedId, state: 'waiting', can_send_again: false });
    const after = await row(p.refusedId);
    expect(after).toMatchObject({
      id: before.id,
      event_id: before.event_id,
      inquiry_id: before.inquiry_id,
      state: 'waiting',
      reason: null,
      provider_code: null,
      finished_at: null,
    });
    expect(new Date(after.next_attempt_at).toISOString()).toBe(r.clock.now().toISOString());
    expect(
      (
        await r.root.query(
          'select count(*)::int as n from adresult.ad_result where inquiry_id = $1 and event = $2 and target = $3',
          [before.inquiry_id, before.event, before.target],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(await auditCount(s, 'ad_result.send_again')).toBe(1);
    // the platform's waiting count now includes it
    expect((await platformEntry(r, s.admin)).waiting).toBe(1);
  });

  it('pressed twice is one change: in turn, and at the same moment, five times', async () => {
    const s = await r.side('Again twice');
    const p = await plant(r, s);
    const one = await again(s, p.refusedId);
    const snapshot = await row(p.refusedId);
    r.clock.advance(MINUTE);
    const two = await again(s, p.refusedId);
    expect(one.status).toBe(200);
    expect(two.status, two.text).toBe(200);
    expect(two.json).toEqual({ ...one.json, can_send_again: two.json.can_send_again });
    expect(await row(p.refusedId)).toEqual(snapshot);
    expect(await auditCount(s, 'ad_result.send_again')).toBe(1);
    for (let i = 0; i < 5; i++) {
      const q = await plant(r, s, {
        withConnection: false,
        rule: { target: `Race${letters(5)}`, event: 'visit_booked' },
      });
      const both = await Promise.all([again(s, q.refusedId), again(s, q.refusedId)]);
      expect(
        both.map((x) => x.status),
        both.map((x) => x.text).join(' | '),
      ).toEqual([200, 200]);
      expect((await row(q.refusedId)).state).toBe('waiting');
    }
    expect(await auditCount(s, 'ad_result.send_again'), 'one audit entry per row, however many presses').toBe(
      6,
    );
  });

  it.each([
    ['accepted', { state: 'accepted', reason: null, providerCode: null }],
    ['tested', { state: 'tested', reason: null, providerCode: null }],
    ['unknown', { state: 'unknown', reason: 'no_answer', providerCode: null }],
    ['not_sent', { state: 'not_sent', reason: 'opted_out', providerCode: null }],
  ] as const)('a %s result cannot be sent again: 400 and the row stays as it is', async (_state, result) => {
    const s = await r.side('Again not refused');
    const p = await plant(r, s, { result: { ...result, attempts: 1 } });
    const before = await row(p.refusedId);
    const x = await again(s, p.refusedId);
    expect(x.status, x.text).toBe(400);
    expect(problems(x.json)).toEqual(['state:not_refused']);
    expect(await row(p.refusedId)).toEqual(before);
    expect(await auditCount(s, 'ad_result.send_again')).toBe(0);
  });

  it('too old, no connection, a connection that does not work, or a platform that is not live: 400 with the reason, and the row stays refused', async () => {
    const old = await r.side('Again too old');
    const tooOldRow = await plant(r, old, {
      result: { occurredAt: new Date(r.clock.now().getTime() - 8 * DAY) },
    });
    const tooOld = await again(old, tooOldRow.refusedId);
    expect(tooOld.status, tooOld.text).toBe(400);
    expect(problems(tooOld.json)).toEqual(['state:too_old']);
    expect((await row(tooOldRow.refusedId)).state).toBe('refused');

    const gone = await r.side('Again no connection');
    const goneRow = await plant(r, gone);
    await r.root.query(
      `update adresult.connection set status = 'removed', version = version + 1 where id = $1`,
      [goneRow.connectionId],
    );
    const none = await again(gone, goneRow.refusedId);
    expect(none.status, none.text).toBe(400);
    expect(problems(none.json)).toEqual(['state:not_connected']);
    expect((await row(goneRow.refusedId)).state).toBe('refused');

    const sick = await r.side('Again expired');
    const sickRow = await plant(r, sick);
    await r.root.query(`update adresult.connection set health = 'access_expired' where id = $1`, [
      sickRow.connectionId,
    ]);
    const dead = await again(sick, sickRow.refusedId);
    expect(problems(dead.json), dead.text).toEqual(['state:not_connected']);
    expect((await row(sickRow.refusedId)).state).toBe('refused');

    const test = await r.side('Again not live');
    const testRow = await plant(r, test, { mode: 'test' });
    const notLive = await again(test, testRow.refusedId);
    expect(problems(notLive.json), notLive.text).toEqual(['state:not_live']);
    expect((await row(testRow.refusedId)).state).toBe('refused');
    for (const x of [old, gone, sick, test]) expect(await auditCount(x, 'ad_result.send_again')).toBe(0);
    // with the platform live and a working connection the same row goes
    await setMode(r, test, 'live');
    expect((await again(test, testRow.refusedId)).status).toBe(200);
    // and the way matters: a WhatsApp row needs a WhatsApp connection, which only a results connection is not
    const wa = await plant(r, test, {
      withConnection: false,
      result: { channel: 'whatsapp' },
      rule: { channel: 'whatsapp', event: 'won', target: 'Purchase' },
    });
    const noWa = await again(test, wa.refusedId);
    expect(problems(noWa.json), noWa.text).toEqual(['state:not_connected']);
  });

  it('after the person said no to sharing, nothing leaves: the check before sending ends the row as opted out; before that it would have gone', async () => {
    const s = await r.side('Again opt out');
    const p = await plant(r, s);
    const rig = { t: r.t, clock: r.clock, registry: r.runtime.registry };
    const check = (id: string) =>
      r.t.db.withTenant(s.tn.tenantId, (tx) => checkBeforeSending(tx, r.clock.now(), id));
    const x = await again(s, p.refusedId);
    expect(x.status, x.text).toBe(200);
    const before = await check(p.refusedId);
    expect(before.kind, `before the "no" it would go: ${JSON.stringify(before)}`).toBe('go');
    r.clock.advance(MINUTE);
    await say(rig, s.tn, p.contactId, 'no');
    expect(await check(p.refusedId)).toEqual({ kind: 'end', reason: 'opted_out' });
    // a person who said no before the press: the press may be refused or accepted, but nothing leaves either way
    const q = await plant(r, s, {
      withConnection: false,
      rule: { target: `Late${letters(5)}`, event: 'won' },
    });
    await say(rig, s.tn, q.contactId, 'no');
    const pressed = await again(s, q.refusedId);
    expect([200, 400]).toContain(pressed.status);
    if (pressed.status === 200)
      expect(await check(q.refusedId)).toEqual({ kind: 'end', reason: 'opted_out' });
    else expect((await row(q.refusedId)).state).toBe('refused');
  });
  it('a replay with the same key after revenue.view and inquiries.view were taken away holds no lead id and no value', async () => {
    const s = await r.side('Again replay');
    const p = await plant(r, s, { result: { valueSent: '1234.5', currencySent: 'AED' } });
    const person = await s.as([VIEW, MANAGE, 'revenue.view', 'inquiries.view']);
    const log = async () =>
      (await r.call(person.cookie, 'GET', PATHS.log)).json.data.find(
        (x: { id: string }) => x.id === p.refusedId,
      );
    // the control: while the person holds both rights, the log does show the lead and the value
    expect(await log()).toMatchObject({ lead_id: p.leadId });
    expect((await log()).value_sent, 'the value is shown to this person').not.toBeNull();
    const key = `again-${letters(12)}`;
    const first = await r.call(person.cookie, 'POST', `${PATHS.log}/${p.refusedId}/send-again`, { key });
    expect(first.status, first.text).toBe(200);
    expect(Object.keys(first.json).sort()).toEqual(['can_send_again', 'id', 'state']);
    // the rights are taken away from the same person, then the same key is sent again
    await r.root.query('delete from iam.role_assignment where tenant_id = $1 and membership_id = $2', [
      s.tn.tenantId,
      person.membershipId,
    ]);
    await grantPermissions(r.t.db, s.tn.tenantId, { kind: 'membership', id: person.membershipId }, [
      VIEW,
      MANAGE,
    ]);
    expect(await log(), 'the rights are really gone').toMatchObject({
      lead_id: null,
      value_sent: null,
      currency_sent: null,
    });
    const replay = await r.call(person.cookie, 'POST', `${PATHS.log}/${p.refusedId}/send-again`, { key });
    expect(replay.status, replay.text).toBe(200);
    expect(replay.json).toEqual(first.json);
    for (const text of [first.text, replay.text]) {
      expect(text).not.toContain(p.leadId);
      expect(text).not.toContain('1234');
    }
    const stored = (
      await r.root.query(
        'select to_jsonb(x)::text as j from platform.idempotency_record x where tenant_id = $1',
        [s.tn.tenantId],
      )
    ).rows
      .map((x: { j: string }) => x.j)
      .join('\n');
    expect(stored).toContain(p.refusedId); // the stored answer is there to be looked at
    expect(stored).not.toContain(p.leadId);
    expect(stored).not.toContain('1234');
  });

  it('a refused row whose event id is gone (an erased person) cannot be sent again, and the log says so', async () => {
    const s = await r.side('Again erased');
    const p = await plant(r, s);
    const erased = await plant(r, s, { withConnection: false, result: { eventId: null } });
    const listed = async (id: string) =>
      (await r.call(s.admin, 'GET', PATHS.log)).json.data.find((x: { id: string }) => x.id === id);
    // the control: the ordinary refused row is offered; the erased one is not
    expect(await listed(p.refusedId)).toMatchObject({ state: 'refused', can_send_again: true });
    expect(await listed(erased.refusedId)).toMatchObject({ state: 'refused', can_send_again: false });
    const before = await row(erased.refusedId);
    expect(before.event_id).toBeNull();
    const x = await again(s, erased.refusedId);
    expect(x.status, x.text).toBe(400);
    expect(JSON.stringify(x.json.errors)).toContain('not_refused');
    expect(await row(erased.refusedId)).toMatchObject({
      state: 'refused',
      event_id: null,
      reason: before.reason,
    });
    expect(await auditCount(s, 'ad_result.send_again')).toBe(0);
    expect((await again(s, p.refusedId)).status).toBe(200);
  });
});

// ---- the contract -----------------------------------------------------------------------------------------------------------------
describe('the answers are what api/openapi.yaml says', () => {
  const validate = createContractValidator();
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON
  const schema = (method: string, path: string, status = '200'): any =>
    // biome-ignore lint/suspicious/noExplicitAny: loose JSON
    deref((spec.paths as any)[path]?.[method.toLowerCase()]?.responses?.[status])?.content?.[
      'application/json'
    ]?.schema;

  it('every route of this task answers a body that fits its schema, and a schema that is not met is seen', async () => {
    const s = await r.side('Contract');
    const p = await plant(r, s, { mode: 'off' });
    const checked: string[] = [];
    const fits = (method: string, path: string, status: number, body: unknown) => {
      const sch = schema(method, path, String(status));
      expect(sch, `${method} ${path} ${status} has a schema in the contract`).toBeDefined();
      expect(validate(sch, body), `${method} ${path}`).toEqual([]);
      checked.push(`${method} ${path}`);
    };
    const platforms = await r.call(s.admin, 'GET', PATHS.platforms);
    fits('GET', '/v1/ad-results/platforms', 200, platforms.json);
    const version = versionOf(platforms.json.data[0]);
    const changed = await r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
      body: { send_phone_hash: true },
      etag: version,
    });
    expect(changed.status, changed.text).toBe(200);
    fits('PATCH', '/v1/ad-results/platforms/{platform}', 200, changed.json);
    const live = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: changed.headers.get('etag') as string,
    });
    expect(live.status, live.text).toBe(200);
    fits('POST', '/v1/ad-results/platforms/{platform}/go-live', 200, live.json);
    const made = await r.call(s.admin, 'POST', PATHS.rules, { body: RULE });
    expect(made.status, made.text).toBe(201);
    fits('POST', '/v1/ad-results/rules', 201, made.json);
    fits('GET', '/v1/ad-results/rules', 200, (await r.call(s.admin, 'GET', PATHS.rules)).json);
    const edited = await r.call(s.admin, 'PATCH', `${PATHS.rules}/${made.json.id}`, {
      body: { enabled: false },
      etag: made.headers.get('etag') as string,
    });
    fits('PATCH', '/v1/ad-results/rules/{id}', 200, edited.json);
    const removed = await r.call(s.admin, 'DELETE', `${PATHS.rules}/${made.json.id}`, {
      etag: edited.headers.get('etag') as string,
    });
    fits('DELETE', '/v1/ad-results/rules/{id}', 200, removed.json);
    fits('GET', '/v1/ad-results', 200, (await r.call(s.admin, 'GET', PATHS.log)).json);
    // the refusal happened after going live (a refusal from before it is not sent again: edges file)
    r.clock.advance(MINUTE);
    await r.root.query('update adresult.ad_result set occurred_at = $2 where id = $1', [
      p.refusedId,
      new Date(r.clock.now().getTime() - 10_000),
    ]);
    const again = await r.call(s.admin, 'POST', `${PATHS.log}/${p.refusedId}/send-again`);
    expect(again.status, again.text).toBe(200);
    fits('POST', '/v1/ad-results/{id}/send-again', 200, again.json);
    const connected = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/test`, {
      body: { account_id: '123-456-789', token: `tok${letters(30)}` },
    });
    expect(connected.status, connected.text).toBe(200);
    fits('PUT', '/v1/ad-results/connections/meta/{purpose}', 200, connected.json);
    const gone = await r.call(s.admin, 'DELETE', `${PATHS.connections}/${connected.json.id}`, {
      etag: connected.headers.get('etag') as string,
    });
    expect(gone.status, gone.text).toBe(200);
    fits('DELETE', '/v1/ad-results/connections/{id}', 200, gone.json);
    expect(checked).toHaveLength(11);
    // the check can fail: a body that does not fit is seen
    expect(validate(schema('GET', '/v1/ad-results/platforms'), { data: 5 })).not.toEqual([]);
    expect(validate(schema('GET', '/v1/ad-results'), { data: [{ id: 'x' }], next_cursor: null })).not.toEqual(
      [],
    );
  });
});

// ---- the sender starts ------------------------------------------------------------------------------------------------------
describe('the sender starts at once, not in the hourly check', () => {
  const woken = async (s: Side): Promise<string[]> =>
    (
      await r.root.query(
        "select ordering_key from platform.work_item where tenant_id = $1 and kind = 'ad_results.send' order by 1",
        [s.tn.tenantId],
      )
    ).rows.map((x: { ordering_key: string }) => x.ordering_key);

  it('Connect, Go live and Send again each wake the sender of that platform, of this business only', async () => {
    const other = await r.side('Not woken');
    const connected = await r.side('Woken by Connect');
    const c = await r.call(connected.admin, 'PUT', `${PATHS.connections}/meta/results`, {
      body: { account_id: '123456789012345', token: letters(40) },
    });
    expect([200, 201], c.text).toContain(c.status);
    expect(await woken(connected)).toEqual(['ad_results:meta']);

    const live = await r.side('Woken by Go live');
    const entry = await platformEntry(r, live.admin);
    expect(entry.sending_available, 'outside production the simulator sends').toBe(true);
    const g = await r.call(live.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: versionOf(entry),
    });
    expect(g.status, g.text).toBe(200);
    expect(await woken(live)).toEqual(['ad_results:meta']);

    const again = await r.side('Woken by Send again');
    const p = await plant(r, again);
    const before = await woken(again);
    const x = await r.call(again.admin, 'POST', `${PATHS.log}/${p.refusedId}/send-again`, {});
    expect(x.status, x.text).toBe(200);
    expect(before).toEqual([]);
    expect(await woken(again)).toEqual(['ad_results:meta']);
    expect(await woken(other)).toEqual([]);
  });

  it('switching a platform off wakes nobody', async () => {
    const s = await r.side('Off again');
    await setMode(r, s, 'live');
    const x = await r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
      body: { mode: 'off' },
      etag: versionOf(await platformEntry(r, s.admin)),
    });
    expect(x.status, x.text).toBe(200);
    expect(await woken(s)).toEqual([]);
  });
});

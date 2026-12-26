// M16-12b part 1, the points the independent review of the routes raised (outline m16-12b1; one test each, each with a control that
// can fail the other way):
//   (1) a refused row from before the last go-live or the last restore is not offered for Send again, and pressing it answers 400
//       `before_live` / `restored`, leaving the row (and its provider code) as it was;
//   (2) the missing-connection warnings follow the ways the rules use: WhatsApp rules need the WhatsApp connection, the main way
//       needs `results` (`no_connection_main`, `no_connection_whatsapp`, and `no_rule` when no rule is on);
//   (3) a Google target of digits (a conversion action id) is not a contact detail; the same digits on Meta are;
//   (4) removing the `results` connection while the platform is in test mode leaves the mode on test;
//   (5) a connection that needs a token takes a new one with its version, and is then the working connection.
// Written from the review notes, not from the code. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { updateStage } from '../src/modules/inquiry/index.ts';
import { insertConnection } from './support/ad-connection.ts';
import { ictx } from './support/ad-events.ts';
import { insertRule } from './support/ad-result.ts';
import {
  cleanUp,
  connectionRows,
  connOf,
  datasetId,
  eventsRig,
  HOUR,
  letters,
  MINUTE,
  namedRefs,
  again as newSession,
  PATHS,
  plant,
  platformEntry,
  type Rig,
  type Side,
  setMode,
  startRig,
  switchOn,
  versionOf,
  warningCodes,
} from './support/ad-result-routes-rig.ts';

let r: Rig;
beforeAll(async () => {
  r = await startRig();
}, 180_000);
afterAll(async () => r?.stop());

const row = async (id: string) =>
  (await r.root.query('select * from adresult.ad_result where id = $1', [id])).rows[0];
const listed = async (s: Side, id: string) =>
  (await r.call(s.admin, 'GET', PATHS.log)).json.data.find((x: { id: string }) => x.id === id);
const again = (s: Side, id: string) => r.call(s.admin, 'POST', `${PATHS.log}/${id}/send-again`);

describe('Send again for a row from before the last go-live or the last restore', () => {
  it('before the last go-live: not offered, 400 before_live, the row and its provider code unchanged; a row from after it is offered', async () => {
    const s = await r.side('Edge before live');
    const old = await plant(r, s); // refused 10 minutes ago, live since an hour
    expect(await listed(s, old.refusedId), 'control: offered while it is after the go-live').toMatchObject({
      can_send_again: true,
    });
    // live, off, live: the business was switched off and went live again 5 minutes later; the refused row is from the time before
    const off = await r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
      body: { mode: 'off' },
      etag: versionOf(await platformEntry(r, s.admin)),
    });
    expect(off.status, off.text).toBe(200);
    r.clock.advance(5 * MINUTE);
    const live = await r.call(s.admin, 'POST', `${PATHS.platforms}/meta/go-live`, {
      body: { confirmed: true },
      etag: versionOf(await platformEntry(r, s.admin)),
    });
    expect(live.status, live.text).toBe(200);
    const before = await row(old.refusedId);
    expect(await listed(s, old.refusedId)).toMatchObject({
      state: 'refused',
      reason: 'platform_refused',
      provider_code: 'E100',
      before_live: true,
      can_send_again: false,
    });
    const x = await again(s, old.refusedId);
    expect(x.status, x.text).toBe(400);
    expect(x.json.errors?.[0]).toEqual({ field: 'state', code: 'before_live' });
    expect(await row(old.refusedId)).toEqual(before);
    expect(await row(old.refusedId)).toMatchObject({
      state: 'refused',
      reason: 'platform_refused',
      provider_code: 'E100',
    });
    // `before_live` is true only while the platform is live: it is false in off and in test mode
    for (const mode of ['off', 'test']) {
      const moved = await r.call(s.admin, 'PATCH', `${PATHS.platforms}/meta`, {
        body: { mode },
        etag: versionOf(await platformEntry(r, s.admin)),
      });
      expect(moved.status, moved.text).toBe(200);
      expect(await listed(s, old.refusedId), `in ${mode} mode`).toMatchObject({ before_live: false });
    }
  });

  it('before the last restore: not offered, 400 restored, the row and its provider code unchanged; the same row is offered again when there was no restore', async () => {
    const s = await r.side('Edge restored');
    const p = await plant(r, s);
    expect(await listed(s, p.refusedId), 'control: no restore yet').toMatchObject({ can_send_again: true });
    await r.root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      s.tn.tenantId,
      new Date(r.clock.now().getTime() - 5 * MINUTE),
    ]);
    const before = await row(p.refusedId);
    expect(await listed(s, p.refusedId)).toMatchObject({
      state: 'refused',
      reason: 'platform_refused',
      provider_code: 'E100',
      can_send_again: false,
    });
    const x = await again(s, p.refusedId);
    expect(x.status, x.text).toBe(400);
    expect(x.json.errors?.[0]).toEqual({ field: 'state', code: 'restored' });
    expect(await row(p.refusedId)).toEqual(before);
    expect(await row(p.refusedId)).toMatchObject({ state: 'refused', provider_code: 'E100' });
  });

  it('a refused row whose rule, or whose Location, was switched off since: not offered, 400 switched_off, the row and its provider code unchanged', async () => {
    const byRule = await r.side('Edge rule off');
    const a = await plant(r, byRule);
    expect(await listed(byRule, a.refusedId), 'control: offered while the rule is on').toMatchObject({
      can_send_again: true,
    });
    const rules = (await r.call(byRule.admin, 'GET', PATHS.rules)).json.data;
    const mine = rules.find((x: { id: string }) => x.id === a.ruleId);
    const off = await r.call(byRule.admin, 'PATCH', `${PATHS.rules}/${a.ruleId}`, {
      body: { enabled: false },
      etag: `"${mine.version}"`,
    });
    expect(off.status, off.text).toBe(200);

    const byLocation = await r.side('Edge location off');
    const b = await plant(r, byLocation);
    expect(await listed(byLocation, b.refusedId), 'control: offered while the Location is on').toMatchObject({
      can_send_again: true,
    });
    const moved = await r.call(byLocation.admin, 'PATCH', `${PATHS.platforms}/meta`, {
      body: { locations: [{ location_id: byLocation.w.locationId, enabled: false }] },
      etag: versionOf(await platformEntry(r, byLocation.admin)),
    });
    expect(moved.status, moved.text).toBe(200);

    for (const [side, p] of [
      [byRule, a],
      [byLocation, b],
    ] as const) {
      const before = await row(p.refusedId);
      expect(await listed(side, p.refusedId)).toMatchObject({ state: 'refused', provider_code: 'E100' });
      const x = await again(side, p.refusedId);
      expect(x.status, x.text).toBe(400);
      expect(x.json.errors?.[0]).toEqual({ field: 'state', code: 'switched_off' });
      expect(await row(p.refusedId)).toEqual(before);
      expect(await row(p.refusedId)).toMatchObject({ state: 'refused', provider_code: 'E100' });
    }
  });
});

describe('the warnings about a missing connection follow the way each rule sends over', () => {
  const warnings = async (s: Side) => warningCodes(await platformEntry(r, s.admin));

  it('only a WhatsApp rule needs only the WhatsApp connection; a main rule needs `results` (a WhatsApp connection does not stand in); no rule at all says no_rule', async () => {
    const wa = await r.side('Edge wa only');
    await setMode(r, wa, 'live');
    await switchOn(r, wa);
    expect(await warnings(wa), 'live with no rule').toContain('no_rule');
    await insertRule(
      r.root,
      wa.tn.tenantId,
      { channel: 'whatsapp', event: 'won', target: 'Purchase' },
      r.clock.now(),
    );
    const without = await warnings(wa);
    expect(without, 'a WhatsApp rule, no WhatsApp connection').toContain('no_connection_whatsapp');
    expect(without).not.toContain('no_connection_main');
    expect(without).not.toContain('no_rule');
    await insertConnection(r.root, wa.tn.tenantId, {
      platform: 'meta',
      purpose: 'whatsapp',
      status: 'active',
    });
    const withIt = await warnings(wa);
    for (const code of ['no_connection_whatsapp', 'no_connection_main', 'no_rule'])
      expect(withIt, `WhatsApp rule and WhatsApp connection: ${code}`).not.toContain(code);

    // a rule that is on but not in force (its stage was retired) does not count: only such a rule says no_rule
    const gone = await r.side('Edge retired stage');
    await setMode(r, gone, 'live');
    await switchOn(r, gone);
    const stage = gone.w.stages.booked as string;
    await insertRule(
      r.root,
      gone.tn.tenantId,
      { channel: 'main', event: 'stage_entered', stageId: stage, target: 'Booked' },
      r.clock.now(),
    );
    expect(await warnings(gone), 'a rule in force with no results connection').toContain(
      'no_connection_main',
    );
    await r.t.db.withTenant(gone.tn.tenantId, async (tx) => {
      await updateStage(ictx(eventsRig(r), tx), stage, { label: `Stage ${letters(6)}` });
      await updateStage(ictx(eventsRig(r), tx), stage, { retired: true });
    });
    const retired = await warnings(gone);
    expect(retired, 'the only rule has no stage any more').toContain('no_rule');
    expect(retired).not.toContain('no_connection_main');

    const main = await r.side('Edge main only');
    await setMode(r, main, 'live');
    await switchOn(r, main);
    await insertRule(
      r.root,
      main.tn.tenantId,
      { channel: 'main', event: 'lead_received', target: 'Lead' },
      r.clock.now(),
    );
    expect(await warnings(main), 'main rule, no results connection').toContain('no_connection_main');
    await insertConnection(r.root, main.tn.tenantId, {
      platform: 'meta',
      purpose: 'whatsapp',
      status: 'active',
    });
    expect(await warnings(main), 'only a WhatsApp connection').toContain('no_connection_main');
    await insertConnection(r.root, main.tn.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'active',
    });
    expect(await warnings(main), 'with the results connection').not.toContain('no_connection_main');
  });
});

describe('a target of digits', () => {
  it('on Google (a conversion action id) it is no contact detail; a phone number written out on Meta and an e-mail address still are', async () => {
    const s = await r.side('Edge digits');
    const make = (platform: string, target: string) =>
      r.call(s.admin, 'POST', PATHS.rules, {
        body: {
          platform,
          channel: 'main',
          event: 'lead_received',
          target,
          wait_minutes: 0,
          value_mode: 'none',
        },
      });
    const google = await make('google', '9876543210');
    expect(google.status, google.text).toBe(201);
    expect(google.json.warnings).not.toContain('target_looks_contact');
    // the controls: a phone number as people write it and an e-mail address are still told
    const phone = await make('meta', '+971 50 123 4567');
    expect(phone.status, phone.text).toBe(201);
    expect(phone.json.warnings, 'control: a phone number on Meta').toContain('target_looks_contact');
    const mail = await make('meta', `${letters(6)}@example.invalid`);
    expect(mail.status, mail.text).toBe(201);
    expect(mail.json.warnings, 'control: an e-mail address on Meta').toContain('target_looks_contact');
  });
});

describe('connections that change state', () => {
  it('removing the results connection while the platform is in test mode leaves the mode on test; in live mode it still switches off', async () => {
    const s = await r.side('Edge test mode');
    // a results connection with its token, a waiting main row, and a working test connection
    const p = await plant(r, s, {
      mode: 'test',
      result: {
        state: 'waiting',
        reason: null,
        providerCode: undefined,
        attempts: 0,
        firstAttemptAt: undefined,
      },
    });
    const testConn = await insertConnection(r.root, s.tn.tenantId, {
      platform: 'meta',
      purpose: 'test',
      status: 'active',
    });
    await r.store.putAt(s.tn.tenantId, testConn.secretRef as never, `tok${letters(30)}`);
    expect((await row(p.refusedId)).state).toBe('waiting');
    const gone = await r.call(s.admin, 'DELETE', `${PATHS.connections}/${p.connectionId}`, { etag: '"1"' });
    expect(gone.status, gone.text).toBe(200);
    expect(gone.json).toMatchObject({ removed: true, results_ended: 0, mode: 'test' });
    expect(await platformEntry(r, s.admin)).toMatchObject({ mode: 'test' });
    expect(await row(p.refusedId), 'the main row is not ended').toMatchObject({ state: 'waiting' });
    expect((await connectionRows(r, s)).find((c) => c.id === testConn.id)).toMatchObject({
      status: 'active',
    });

    // the control: with the platform live, the same removal switches it off
    const live = await r.side('Edge live mode');
    await setMode(r, live, 'live');
    const conn = await insertConnection(r.root, live.tn.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'active',
    });
    await r.store.putAt(live.tn.tenantId, conn.secretRef as never, `tok${letters(30)}`);
    const off = await r.call(live.admin, 'DELETE', `${PATHS.connections}/${conn.id}`, { etag: '"1"' });
    expect(off.status, off.text).toBe(200);
    expect(off.json).toMatchObject({ mode: 'off' });
    expect(await platformEntry(r, live.admin)).toMatchObject({ mode: 'off' });
  });

  it('a connection that needs a token takes a new one with its version: a wrong version is 412, the right one makes it work and stores the token', async () => {
    const s = await r.side('Edge needs token');
    await setMode(r, s, 'test');
    const old = await insertConnection(r.root, s.tn.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'needs_token',
    });
    const shown = (await platformEntry(r, s.admin)).connections.find((c: { id: string }) => c.id === old.id);
    expect(shown, 'the screen lists it').toMatchObject({ status: 'needs_token', token_set: false });
    const fresh = `tok${letters(30)}`;
    const body = { account_id: datasetId(), token: fresh };
    const stored = r.store.calls.putAt;
    const stale = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/results`, {
      body,
      etag: `"${shown.version + 5}"`,
    });
    expect(stale.status, stale.text).toBe(412);
    expect(r.store.calls.putAt, 'nothing stored for a refused swap').toBe(stored);
    const ok = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/results`, {
      body,
      etag: `"${shown.version}"`,
    });
    expect(ok.status, ok.text).toBe(200);
    expect(connOf(ok.json)).toMatchObject({ purpose: 'results', status: 'active', token_set: true });
    expect(ok.headers.get('etag')).toBe(`"${connOf(ok.json).version}"`);
    expect(connOf(ok.json).connected_at, 'a new connection is made now').toBe(r.clock.now().toISOString());
    expect(typeof shown.connected_at).toBe('string');
    const rows = await connectionRows(r, s);
    expect(rows.filter((c) => c.purpose === 'results' && c.status === 'active')).toHaveLength(1);
    expect(rows.find((c) => c.id === old.id)).toMatchObject({ status: 'removed' });
    const working = rows.find((c) => c.status === 'active' && c.purpose === 'results');
    expect(r.store.given.get(working?.secret_ref as string)).toBe(fresh);
    expect(r.store.live.has(working?.secret_ref as string)).toBe(true);
  });

  it('a Connect whose reservation was ended between the store and the second pass answers 412 connection / connect_ended, and leaves no secret behind', async () => {
    const s = await r.side('Edge connect ended');
    await setMode(r, s, 'test');
    const token = `tok${letters(30)}`;
    // the second pass is the second write of the request (the first one found it must reserve): just before it, the reservation
    // is ended, as the hourly clean-up or another Connect would
    let writes = 0;
    r.hooks.beforeWrite = async () => {
      if (++writes !== 2) return;
      await r.root.query(
        "update adresult.connection set status = 'removed' where tenant_id = $1 and status = 'pending'",
        [s.tn.tenantId],
      );
    };
    const x = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/results`, {
      body: { account_id: datasetId(), token },
    });
    r.hooks.beforeWrite = undefined;
    expect(writes, 'the plant was reached: two writes').toBe(2);
    expect(x.status, x.text).toBe(412);
    expect(x.json.errors?.[0]).toEqual({ field: 'connection', code: 'connect_ended' });
    expect(x.text).not.toContain(token);
    expect((await connectionRows(r, s)).filter((c) => c.status === 'active')).toHaveLength(0);
    r.clock.advance(2 * HOUR);
    await cleanUp(r, s);
    const named = await namedRefs(r);
    expect(
      [...r.store.live].filter((ref) => !named.has(ref)),
      'no secret without a row',
    ).toEqual([]);
    expect(
      (await connectionRows(r, s)).filter((c) => c.status === 'removed').length,
      'the ended reservation is a removed row',
    ).toBeGreaterThan(0);
    expect(
      [...r.store.live].filter((ref) => r.store.given.get(ref) === token),
      'its token is gone from the store',
    ).toEqual([]);
    // the control: the same Connect without the interruption works (a new session: the old one ended with the two hours)
    const later = await newSession(r, s);
    const ok = await r.call(later, 'PUT', `${PATHS.connections}/meta/results`, {
      body: { account_id: datasetId(), token },
    });
    expect(ok.status, ok.text).toBe(200);
  });
});

describe('WhatsApp after a restore, and the event of a WhatsApp rule', () => {
  it('whatsapp_after_restore is shown for 30 days after the restore and not after: 29 days yes, 31 days no', async () => {
    const s = await r.side('Edge restore age');
    await insertRule(
      r.root,
      s.tn.tenantId,
      { channel: 'whatsapp', event: 'lead_received', target: 'Lead' },
      r.clock.now(),
    );
    const restoredDaysAgo = (days: number) =>
      r.root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
        s.tn.tenantId,
        new Date(r.clock.now().getTime() - days * 24 * HOUR),
      ]);
    await restoredDaysAgo(29);
    expect(warningCodes(await platformEntry(r, s.admin))).toContain('whatsapp_after_restore');
    await restoredDaysAgo(31);
    expect(warningCodes(await platformEntry(r, s.admin))).not.toContain('whatsapp_after_restore');
  });

  it('a Meta WhatsApp rule for `won` is saved with whatsapp_event_not_named; lead_received, a stage and a main rule for `won` are not told so', async () => {
    const s = await r.side('Edge whatsapp event');
    const make = (channel: string, event: string, extra: object = {}) =>
      r.call(s.admin, 'POST', PATHS.rules, {
        body: {
          platform: 'meta',
          channel,
          event,
          target: `T${letters(5)}`,
          wait_minutes: 0,
          value_mode: 'none',
          ...extra,
        },
      });
    const won = await make('whatsapp', 'won');
    expect(won.status, won.text).toBe(201);
    expect(won.json.warnings).toContain('whatsapp_event_not_named');
    expect((await r.call(s.admin, 'GET', PATHS.rules)).json.data.map((x: { id: string }) => x.id)).toContain(
      won.json.id,
    );
    for (const [channel, event, extra] of [
      ['whatsapp', 'lead_received', {}],
      ['whatsapp', 'stage_entered', { stage_id: s.w.stages.booked }],
      ['main', 'won', {}],
    ] as [string, string, object][]) {
      const x = await make(channel, event, extra);
      expect(x.status, `${channel} ${event}: ${x.text}`).toBe(201);
      expect(x.json.warnings, `${channel} ${event}`).not.toContain('whatsapp_event_not_named');
    }
  });
});

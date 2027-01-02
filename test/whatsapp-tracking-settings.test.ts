// M15-S7 S7-1 (PADR-105, accepted 2026-12-30): the WhatsApp settings of a website, the pattern test box, the switch for
// leads from new chats, and the WhatsApp part of the script's settings answer. Over HTTP on real PostgreSQL 18 through the
// composed server. Synthetic data only: the storage name and the ids below are made up.
//
// What it proves
//   * a new website is `marked` with no numbers and no place; a manager sets `site_id` with a place and reads it back
//   * a refused setting is a 400 naming the field: `site_id` mode without a place, a pattern that could backtrack, a cookie
//     name that is not a cookie name; nothing is saved
//   * another business's website answers like an unknown one to a WhatsApp change, and its settings stay as they were
//   * the test box needs tracking.manage (integrations.view is 403), says why a pattern is refused and finds the ids of a
//     sample in the order the inbox tries them; neither the sample nor the pattern reaches a log line or a row
//   * the chat-lead switch is on by default, a manager turns it off, a viewer may read but not change it
//   * the script's answer has no `whatsapp` part for a `marked` website and has it, with the checked pattern, for `site_id`
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { addWebsite } from '../src/platform/inbound/websites.ts';
import { makeTenant } from './support/db.ts';
import { ORIGIN_A, startTrackingRig, type TrackingRig, trackingCtx } from './support/tracking-rig.ts';
import { type Person, type Rig, rowsHolding, startRig, type Tenant } from './support/tracking-routes-rig.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const PLACE = {
  source: 'local_storage',
  name: '_synthetic_vid',
  pattern: '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b',
};
const ID_ONE = 'v_mb1x2y3z_abc123def';
const ID_TWO = 'v_mc4d5e6f_zz9';

let rig: Rig;
let A: Tenant;
let B: Tenant;
let admin: Person;
let viewer: Person; // integrations.view only
let adminB: Person;
const call = (who: Person, method: string, path: string, body?: unknown, extra?: Record<string, string>) =>
  rig.send(method, who.cookie, path, body, extra);
const ifm = (version: number) => ({ 'if-match': `"${version}"` });

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'WhatsApp tracking A', 'AE');
  B = await makeTenant(rig.t.db, 'WhatsApp tracking B', 'IN');
  admin = await rig.member(A.tenantId, ['locations.view', 'tracking.manage', 'integrations.manage']);
  viewer = await rig.member(A.tenantId, ['locations.view', 'integrations.view']);
  adminB = await rig.member(B.tenantId, ['locations.view', 'tracking.manage']);
}, 90_000);
afterAll(async () => rig?.stop());

async function website(who: Person, name: string, extra: Record<string, unknown> = {}) {
  const res = await call(who, 'POST', '/v1/tracking/websites', {
    name,
    allowed_origins: ['https://shop.example.com'],
    ...extra,
  });
  return {
    res,
    body: res.status === 201 ? ((await res.json()) as { id: string; version: number }) : undefined,
  };
}
const read = async (who: Person, id: string) =>
  (await call(who, 'GET', `/v1/tracking/websites/${id}`)).json() as Promise<Record<string, unknown>>;

describe('the WhatsApp settings of a website', () => {
  it('a new website is marked; a manager sets site_id with its place and reads it back', async () => {
    const { body: w } = await website(admin, 'Settings site');
    expect(w).toBeDefined();
    const before = await read(admin, w?.id as string);
    expect(before.whatsapp).toEqual({ mode: 'marked', numbers: [], site_id: null });
    expect(before.last_whatsapp_click_at).toBeNull();

    const res = await call(
      admin,
      'PATCH',
      `/v1/tracking/websites/${w?.id}`,
      { whatsapp: { mode: 'site_id', numbers: ['971500000001'], site_id: PLACE } },
      ifm(w?.version as number),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await read(admin, w?.id as string);
    expect(after.whatsapp).toEqual({ mode: 'site_id', numbers: ['971500000001'], site_id: PLACE });
    // a change of something else keeps the WhatsApp settings
    const renamed = await call(
      admin,
      'PATCH',
      `/v1/tracking/websites/${w?.id}`,
      { name: 'Settings site renamed' },
      ifm((after.version as number) ?? 0),
    );
    expect(renamed.status).toBe(200);
    expect((await read(admin, w?.id as string)).whatsapp).toEqual(after.whatsapp);
  });

  it('a refused setting is a 400 naming the field, and nothing is saved', async () => {
    const refused: [Record<string, unknown>, string][] = [
      [{ mode: 'site_id' }, 'whatsapp/site_id'],
      [{ site_id: { ...PLACE, pattern: '[a-z]{1,64}[a-z]{1,64}' } }, 'whatsapp/site_id/pattern'],
      [{ site_id: { ...PLACE, pattern: '(v_)+[a-z0-9]{6}' } }, 'whatsapp/site_id/pattern'],
      [{ site_id: { ...PLACE, source: 'cookie', name: 'site vid' } }, 'whatsapp/site_id/name'],
      [{ site_id: { ...PLACE, source: 'global', name: 'tracker.__proto__.x' } }, 'whatsapp/site_id/name'],
      [{ numbers: ['+971500000001'] }, 'whatsapp/numbers/0'],
    ];
    for (const [whatsapp, field] of refused) {
      const { res } = await website(admin, `Refused ${field}`, { whatsapp });
      expect(res.status, field).toBe(400);
      const p = (await res.json()) as { code: string; errors?: { field: string }[] };
      expect(p.code).toBe('bad_request');
      expect(p.errors?.[0]?.field, JSON.stringify(whatsapp)).toBe(field);
    }
    const list = (await (await call(admin, 'GET', '/v1/tracking/websites')).json()) as {
      data: { name: string }[];
    };
    expect(list.data.filter((w) => w.name.startsWith('Refused'))).toEqual([]);
  });

  it("another business's website answers like an unknown one to a WhatsApp change, and stays as it was", async () => {
    const { body: mine } = await website(admin, 'Isolated site');
    const change = { whatsapp: { mode: 'auto' } };
    const foreign = await rig.whole(
      await call(adminB, 'PATCH', `/v1/tracking/websites/${mine?.id}`, change, ifm(1)),
    );
    const unknown = await rig.whole(
      await call(adminB, 'PATCH', `/v1/tracking/websites/${uuidv7()}`, change, ifm(1)),
    );
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(unknown);
    expect((await read(admin, mine?.id as string)).whatsapp).toEqual({
      mode: 'marked',
      numbers: [],
      site_id: null,
    });
    // control: B changes its own
    const { body: own } = await website(adminB, 'B own site');
    expect(
      (await call(adminB, 'PATCH', `/v1/tracking/websites/${own?.id}`, change, ifm(own?.version as number)))
        .status,
    ).toBe(200);
  });
});

describe('the audit of a website change', () => {
  it('names the mode only: never the pattern, the storage name or the numbers', async () => {
    const { body: w } = await website(admin, 'Audited site', {
      whatsapp: { mode: 'site_id', numbers: ['971500000077'], site_id: PLACE },
    });
    expect(w).toBeDefined();
    const changed = await call(
      admin,
      'PATCH',
      `/v1/tracking/websites/${w?.id}`,
      { whatsapp: { numbers: ['971500000078'], site_id: { ...PLACE, name: '_synthetic_vid_two' } } },
      ifm(w?.version as number),
    );
    expect(changed.status).toBe(200);
    const root = await rig.t.raw('postgres');
    const rows = (
      await root.query<{ action: string; data: unknown }>(
        `select action, data from platform.audit_log where tenant_id = $1 and entity_id = $2 order by 1`,
        [A.tenantId, w?.id],
      )
    ).rows;
    // the rows are there (so the check below is not passed by finding nothing) and carry the mode
    expect(rows.map((r) => r.action)).toEqual(['tracking.website_created', 'tracking.website_updated']);
    for (const r of rows) expect((r.data as { whatsapp_mode?: string }).whatsapp_mode).toBe('site_id');
    const text = JSON.stringify(rows);
    for (const needle of ['_synthetic_vid', '[0-9a-z]', '971500000077', '971500000078', 'local_storage'])
      expect(text, needle).not.toContain(needle);
  });
});

describe('the pattern test box', () => {
  it('needs tracking.manage; refuses an unsafe pattern with its reason; finds the ids of a sample, start first; logs and stores nothing', async () => {
    const path = '/v1/tracking/websites/pattern-check';
    expect((await call(viewer, 'POST', path, { pattern: PLACE.pattern })).status).toBe(403);

    const bad = await call(admin, 'POST', path, { pattern: '[a-z]{1,64}[a-z]{1,64}' });
    expect(bad.status).toBe(200);
    expect(await bad.json()).toEqual({ valid: false, problem: 'parts_not_apart', found: [] });

    // a sign a stored id cannot hold is refused, so the box never shows an id the inbox would drop
    expect(await (await call(admin, 'POST', path, { pattern: 'ab=cdefgh' })).json()).toMatchObject({
      valid: false,
      problem: 'not_allowed',
    });

    const sample = `Hi, I would like to book ${ID_TWO} an appointment. ${ID_ONE}`;
    const good = await call(admin, 'POST', path, { pattern: PLACE.pattern, sample: `${ID_ONE} ${sample}` });
    expect(await good.json()).toEqual({ valid: true, problem: null, found: [ID_ONE, ID_TWO] });

    expect(rig.logged.filter((l) => l.includes(ID_ONE) || l.includes(ID_TWO))).toEqual([]);
    expect(await rowsHolding(rig.t, [ID_ONE, ID_TWO], () => true)).toEqual({});
  });
});

describe('leads from new WhatsApp chats', () => {
  it('is on by default; a manager turns it off; a viewer reads it but may not change it', async () => {
    const path = '/v1/integrations/whatsapp/chat-leads';
    expect(await (await call(viewer, 'GET', path)).json()).toEqual({ make_leads: true });
    expect((await call(viewer, 'PUT', path, { make_leads: false })).status).toBe(403);
    const off = await call(admin, 'PUT', path, { make_leads: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ make_leads: false });
    expect(await (await call(viewer, 'GET', path)).json()).toEqual({ make_leads: false });
    // another business keeps its own default
    const viewerB = await rig.member(B.tenantId, ['locations.view', 'integrations.view']);
    expect(await (await call(viewerB, 'GET', path)).json()).toEqual({ make_leads: true });
  });

  it('isolation: another business keeps its own setting, both ways; Allow says what the caller may do', async () => {
    const path = '/v1/integrations/whatsapp/chat-leads';
    const managerB = await rig.member(B.tenantId, [
      'locations.view',
      'integrations.view',
      'integrations.manage',
    ]);
    const viewerB = await rig.member(B.tenantId, ['locations.view', 'integrations.view']);
    // A is off (the case above); B turns its own off and on again: A's stays off, and B's read is B's alone
    expect((await call(managerB, 'PUT', path, { make_leads: false })).status).toBe(200);
    expect(await (await call(viewerB, 'GET', path)).json()).toEqual({ make_leads: false });
    expect((await call(admin, 'PUT', path, { make_leads: true })).status).toBe(200);
    expect(await (await call(viewerB, 'GET', path)).json()).toEqual({ make_leads: false });
    expect((await call(managerB, 'PUT', path, { make_leads: true })).status).toBe(200);
    expect((await call(admin, 'PUT', path, { make_leads: false })).status).toBe(200);
    expect(await (await call(viewerB, 'GET', path)).json()).toEqual({ make_leads: true });
    expect(await (await call(viewer, 'GET', path)).json()).toEqual({ make_leads: false });
    // the header names what the caller may do
    expect((await call(viewer, 'GET', path)).headers.get('allow')).toBe('GET');
    expect((await call(managerB, 'GET', path)).headers.get('allow')).toBe('GET, PUT');
  });
});

describe("the script's settings answer", () => {
  let t: TrackingRig;
  beforeAll(async () => {
    t = await startTrackingRig();
  }, 90_000);
  afterAll(async () => t?.stop());

  it('has no whatsapp part for a marked website, and the checked pattern for a site_id website', async () => {
    const marked = await t.addSite(t.A, { origins: [ORIGIN_A], name: 'Marked site' });
    const siteId = await t.t.db.withTenant(t.A.tenantId, (tx) =>
      addWebsite(trackingCtx(tx, t.clock) as never, {
        name: 'Site id site',
        allowedOrigins: [ORIGIN_A],
        whatsapp: { mode: 'site_id', numbers: [], siteId: PLACE as never },
      }),
    );
    const a = JSON.parse((await t.tracking(marked.publicKey, { origin: ORIGIN_A })).body);
    expect(Object.keys(a).sort()).toEqual(['clicks', 'consent', 'values']);
    const b = JSON.parse((await t.tracking(siteId.publicKey, { origin: ORIGIN_A })).body);
    expect(b.whatsapp).toEqual({
      mode: 'site_id',
      numbers: [],
      site_id: {
        source: 'local_storage',
        name: '_synthetic_vid',
        pattern: '\\bv_[0-9a-z]{6,64}_[0-9a-z]{1,9}\\b',
      },
    });
  });
});

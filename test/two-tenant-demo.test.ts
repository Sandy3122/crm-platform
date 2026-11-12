// M1-19: two synthetic tenants, one in the UAE and one in India, run through the real API. The same input must give
// each of them its own country's phones, calendar day and age of majority, and neither may see the other's data.
// The clock stands at 2026-11-12 20:30 UTC: that is already 13 November in Dubai (UTC+4) and in Kolkata (UTC+5:30),
// but still 12 November in UTC, so a rule that used the server's day instead of the Location's day would fail here.
// Synthetic data only (reserved example numbers and names).
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  findPack,
  PACK_AE,
  PACK_IN,
  saveLocationLocale,
  seedSettings,
} from '../src/platform/locale/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

let t: TestDb;
let api: ApiHarness;
let AE: Awaited<ReturnType<typeof makeTenant>>;
let IN: Awaited<ReturnType<typeof makeTenant>>;
let cookieAE: string;
let cookieIN: string;
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const valid = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-12T20:30:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  AE = await makeTenant(t.db, 'Demo UAE (synthetic)', 'AE');
  IN = await makeTenant(t.db, 'Demo India (synthetic)', 'IN');
  cookieAE = await makeSession(t.db, AE.tenantId, AE.adminMembershipId as string, api.clock.now(), ALL);
  cookieIN = await makeSession(t.db, IN.tenantId, IN.adminMembershipId as string, api.clock.now(), ALL);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const read = (cookie: string, path: string) => fetch(url(path), withSession(cookie));
const post = (cookie: string, path: string, body: unknown) =>
  fetch(url(path), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });
/** Creates a Contact and reads it back (a write answers only the id and version). */
async function contact(cookie: string, body: Record<string, unknown>) {
  const res = await post(cookie, '/v1/contacts', body);
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const got = await read(cookie, `/v1/contacts/${id}`);
  expect(got.status).toBe(200);
  const json = await got.json();
  expect(valid('Contact', json)).toBe(true);
  return json as Record<string, any>;
}
const phoneOf = (c: Record<string, any>) => c.contact_points.find((p: any) => p.kind === 'phone');

describe('Locations carry their country values', () => {
  it('the UAE Location reads 21, en-AE, AED and Asia/Dubai; the India Location reads 18, en-IN, INR and Asia/Kolkata', async () => {
    const ae = await (await read(cookieAE, '/v1/locations')).json();
    const inn = await (await read(cookieIN, '/v1/locations')).json();
    expect(valid('LocationPage', ae)).toBe(true);
    expect(valid('LocationPage', inn)).toBe(true);
    expect(ae.data).toHaveLength(1);
    expect(inn.data).toHaveLength(1);
    expect(ae.data[0]).toMatchObject({
      country_code: 'AE',
      time_zone: 'Asia/Dubai',
      phone_country: 'AE',
      format_locale: PACK_AE.defaults.formatLocale,
      currency: 'AED',
      age_of_majority: 21,
    });
    expect(inn.data[0]).toMatchObject({
      country_code: 'IN',
      time_zone: 'Asia/Kolkata',
      phone_country: 'IN',
      format_locale: PACK_IN.defaults.formatLocale,
      currency: 'INR',
      age_of_majority: 18,
    });
    // one Location read answers the same values as the list
    const one = await (await read(cookieIN, `/v1/locations/${IN.locationIds[0]}`)).json();
    expect(valid('Location', one)).toBe(true);
    expect(one.age_of_majority).toBe(18);
  });

  it('the values come from the packs (so the demo shows what the packs hold)', () => {
    expect(findPack('AE')?.defaults.ageOfMajority).toBe(21);
    expect(findPack('IN')?.defaults.ageOfMajority).toBe(18);
  });

  it('a Location without a settings row shows its country pack values, and the Contact flag agrees', async () => {
    // the application role cannot delete settings, so a superuser client removes the row and puts it back
    const root = await t.raw('postgres');
    const locationId = IN.locationIds[0] as string;
    const { rows } = await root.query(
      'select tenant_id, location_id, pack_code, pack_version, settings, updated_at from platform.location_locale where location_id = $1',
      [locationId],
    );
    const saved = rows[0];
    expect(saved).toBeDefined();
    await root.query('delete from platform.location_locale where location_id = $1', [locationId]);
    try {
      const one = await (await read(cookieIN, `/v1/locations/${locationId}`)).json();
      expect(valid('Location', one)).toBe(true);
      expect([one.format_locale, one.currency, one.age_of_majority]).toEqual(['en-IN', 'INR', 18]);
      const noRules = await contact(cookieIN, {
        name: 'Null Rules',
        date_of_birth: '1990-01-01',
        location_id: locationId,
      });
      expect(noRules.is_minor).toBe(false); // adult at 18 by the pack, the same value the Location shows
      const young = await contact(cookieIN, {
        name: 'Young No Row',
        date_of_birth: '2015-01-01',
        location_id: locationId,
      });
      expect(young.is_minor).toBe(true);
    } finally {
      await root.query(
        'insert into platform.location_locale (tenant_id, location_id, pack_code, pack_version, settings, updated_at) values ($1, $2, $3, $4, $5, $6)',
        [
          saved.tenant_id,
          saved.location_id,
          saved.pack_code,
          saved.pack_version,
          saved.settings,
          saved.updated_at,
        ],
      );
      await root.end();
    }
  });
});

describe('phones follow the Location country', () => {
  it('the same local-style number is read and shown in each country', async () => {
    const dubai = await contact(cookieAE, {
      name: 'Layla Demo',
      location_id: AE.locationIds[0],
      contact_points: [{ kind: 'phone', value: '050 123 4567', primary: true }],
    });
    const mumbai = await contact(cookieIN, {
      name: 'Rohan Demo',
      location_id: IN.locationIds[0],
      contact_points: [{ kind: 'phone', value: '98765 43210', primary: true }],
    });
    expect(phoneOf(dubai)).toMatchObject({ value: '+971501234567', display: '050 123 4567' });
    expect(phoneOf(mumbai)).toMatchObject({ value: '+919876543210', display: '098765 43210' });
  });

  it('a number from the other country is shown in international form, in both tenants', async () => {
    const dubai = await contact(cookieAE, {
      name: 'Visitor From India',
      location_id: AE.locationIds[0],
      contact_points: [{ kind: 'phone', value: '+91 98765 43211' }],
    });
    const mumbai = await contact(cookieIN, {
      name: 'Visitor From The UAE',
      location_id: IN.locationIds[0],
      contact_points: [{ kind: 'phone', value: '+971 50 123 4568' }],
    });
    expect(phoneOf(dubai)).toMatchObject({ value: '+919876543211', display: '+91 98765 43211' });
    expect(phoneOf(mumbai)).toMatchObject({ value: '+971501234568', display: '+971 50 123 4568' });
  });

  it('the list shows each Contact with its own Location format', async () => {
    const ae = await (await read(cookieAE, '/v1/contacts')).json();
    const inn = await (await read(cookieIN, '/v1/contacts')).json();
    expect(valid('ContactPage', ae)).toBe(true);
    expect(valid('ContactPage', inn)).toBe(true);
    const shown = (page: any) => page.data.flatMap((c: any) => c.contact_points.map((p: any) => p.display));
    expect(shown(ae)).toContain('050 123 4567');
    expect(shown(ae)).not.toContain('098765 43210');
    expect(shown(inn)).toContain('098765 43210');
    expect(shown(inn)).not.toContain('050 123 4567');
  });
});

describe('age of majority follows the Location, on the Location calendar day', () => {
  it('a 20-year-old is a minor in the UAE (21) and an adult in India (18)', async () => {
    const dubai = await contact(cookieAE, {
      name: 'Twenty UAE',
      date_of_birth: '2006-03-01',
      location_id: AE.locationIds[0],
    });
    const mumbai = await contact(cookieIN, {
      name: 'Twenty India',
      date_of_birth: '2006-03-01',
      location_id: IN.locationIds[0],
    });
    expect(dubai.is_minor).toBe(true);
    expect(mumbai.is_minor).toBe(false);
  });

  it('turning 21 on 13 November is already adult at 20:30 UTC on 12 November in Dubai (the Location day, not the server day)', async () => {
    const turned = await contact(cookieAE, {
      name: 'Birthday UAE',
      date_of_birth: '2005-11-13',
      location_id: AE.locationIds[0],
    });
    const tomorrow = await contact(cookieAE, {
      name: 'Tomorrow UAE',
      date_of_birth: '2005-11-14',
      location_id: AE.locationIds[0],
    });
    expect(turned.is_minor).toBe(false);
    expect(tomorrow.is_minor).toBe(true);
  });

  it('the same edge in India: turning 18 on 13 November is adult, on 14 November a minor', async () => {
    const turned = await contact(cookieIN, {
      name: 'Birthday India',
      date_of_birth: '2008-11-13',
      location_id: IN.locationIds[0],
    });
    const tomorrow = await contact(cookieIN, {
      name: 'Tomorrow India',
      date_of_birth: '2008-11-14',
      location_id: IN.locationIds[0],
    });
    expect(turned.is_minor).toBe(false);
    expect(tomorrow.is_minor).toBe(true);
  });

  it('no date of birth, or no Location, is unknown (null), never adult', async () => {
    const noDob = await contact(cookieAE, { name: 'No Birthday', location_id: AE.locationIds[0] });
    const noLocation = await contact(cookieAE, { name: 'No Location', date_of_birth: '2015-01-01' });
    expect(noDob.is_minor).toBeNull();
    expect(noLocation.is_minor).toBeNull();
  });

  it('the list and the single read agree', async () => {
    const list = await (await read(cookieAE, '/v1/contacts?limit=200')).json();
    const flagged = list.data.filter((c: any) => c.name === 'Twenty UAE');
    expect(flagged).toHaveLength(1);
    expect(flagged[0].is_minor).toBe(true);
  });

  it('when the tenant changes its Location age of majority, the flag follows', async () => {
    await t.db.withTenant(AE.tenantId, async ({ db }) => {
      const { settings } = (await db
        .selectFrom('platform.location_locale')
        .select('settings')
        .where('location_id', '=', AE.locationIds[0] as string)
        .executeTakeFirstOrThrow()) as { settings: Record<string, unknown> };
      await saveLocationLocale(
        db,
        AE.locationIds[0] as string,
        { ...settings, timeZone: 'Asia/Dubai', phoneCountry: 'AE', ageOfMajority: 18 },
        api.clock,
      );
    });
    try {
      const list = await (await read(cookieAE, '/v1/contacts?limit=200')).json();
      expect(list.data.find((c: any) => c.name === 'Twenty UAE').is_minor).toBe(false);
      const loc = await (await read(cookieAE, `/v1/locations/${AE.locationIds[0]}`)).json();
      expect(loc.age_of_majority).toBe(18);
    } finally {
      await t.db.withTenant(AE.tenantId, ({ db }) =>
        saveLocationLocale(db, AE.locationIds[0] as string, seedSettings(PACK_AE), api.clock),
      );
    }
  });
});

describe('the two tenants do not see each other', () => {
  it("each tenant lists only its own Locations and Contacts; the other tenant's ids answer 404", async () => {
    const aeContacts = await (await read(cookieAE, '/v1/contacts?limit=200')).json();
    const inContacts = await (await read(cookieIN, '/v1/contacts?limit=200')).json();
    const names = (p: any) => p.data.map((c: any) => c.name as string);
    expect(names(aeContacts)).toContain('Twenty UAE');
    expect(names(aeContacts)).not.toContain('Twenty India');
    expect(names(inContacts)).toContain('Twenty India');
    expect(names(inContacts)).not.toContain('Twenty UAE');
    const get = (id: string) => capture(url(`/v1/locations/${id}`), withSession(cookieAE));
    const foreign = await get(IN.locationIds[0] as string);
    const unknown = await get(uuidv7());
    expect(foreign.status).toBe(404);
    // byte-identical to an id that does not exist (the problem body names no id)
    expect(stable(foreign)).toEqual(stable(unknown));
    const contact = (await (await read(cookieIN, '/v1/contacts?limit=1')).json()).data[0];
    expect((await read(cookieAE, `/v1/contacts/${contact.id}`)).status).toBe(404);
  });
});

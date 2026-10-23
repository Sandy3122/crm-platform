// Locale settings in the database: seeded from the pack at onboarding, then owned and edited by the tenant.
// Tenant isolation for platform.location_locale is covered here (A1: every new table adds its cases).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  getLocationLocale,
  LocaleValidationError,
  PACK_AE,
  PACK_IN,
  saveLocationLocale,
} from '../src/platform/locale/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-10-23T08:00:00Z');

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Locale A', 'AE');
  B = await makeTenant(t.db, 'Locale B', 'IN');
});
afterAll(async () => t?.dispose());

const read = (tenantId: string, locationId: string) =>
  t.db.withTenant(tenantId, async ({ db }) => getLocationLocale(db, locationId));

describe('onboarding seeds the settings from the country pack', () => {
  it('a UAE tenant starts with the UAE values, an Indian tenant with the Indian ones', async () => {
    const a = await read(A.tenantId, A.locationIds[0] as string);
    expect(a?.packCode).toBe('AE');
    expect(a?.packVersion).toBe(PACK_AE.version);
    expect(a?.settings).toEqual(PACK_AE.defaults);
    const b = await read(B.tenantId, B.locationIds[0] as string);
    expect(b?.settings).toEqual(PACK_IN.defaults);
  });

  it('time zone and phone country can be left out: they start from the pack', async () => {
    const p = await provisionTenant(t.db, {
      name: 'Defaults only',
      countryCode: 'IN',
      locations: [{ name: 'Main', countryCode: 'IN' }],
    });
    const l = await read(p.tenantId, p.locationIds[0] as string);
    expect(l?.settings.timeZone).toBe('Asia/Kolkata');
    expect(l?.settings.phoneCountry).toBe('IN');
  });

  it('a country without a pack needs explicit values and gets no seeded row', async () => {
    await expect(
      provisionTenant(t.db, {
        name: 'No pack',
        countryCode: 'DE',
        locations: [{ name: 'M', countryCode: 'DE' }],
      }),
    ).rejects.toThrow(/no country pack for DE/);
    const p = await provisionTenant(t.db, {
      name: 'No pack, explicit',
      countryCode: 'DE',
      locations: [{ name: 'M', countryCode: 'DE', timeZone: 'Europe/Berlin', phoneCountry: 'DE' }],
    });
    expect(await read(p.tenantId, p.locationIds[0] as string)).toBeNull();

    // its first save creates the row, marked custom, and changes the Location together with it
    const id = p.locationIds[0] as string;
    const own = { ...PACK_IN.defaults, timeZone: 'Europe/Berlin', phoneCountry: 'DE', currency: 'EUR' };
    expect(await t.db.withTenant(p.tenantId, ({ db }) => saveLocationLocale(db, id, own, clock))).toBe(true);
    const saved = await read(p.tenantId, id);
    expect(saved?.packVersion).toBe('custom');
    expect(saved?.settings).toEqual(own);
  });
});

describe('a tenant edits its own settings', () => {
  it('saves every value, including time zone and phone country, and reads them back', async () => {
    const id = A.locationIds[0] as string;
    const edited = {
      ...PACK_AE.defaults,
      timeZone: 'Asia/Muscat',
      currency: 'OMR',
      emergencyNumber: '9999',
      holidays: [{ date: '2026-11-18', name: 'Clinic closed' }],
      businessHours: [{ day: 1, open: '10:00', close: '16:00' }],
    };
    const ok = await t.db.withTenant(A.tenantId, ({ db }) => saveLocationLocale(db, id, edited, clock));
    expect(ok).toBe(true);
    const after = await read(A.tenantId, id);
    expect(after?.settings).toEqual(edited);
    expect(after?.packCode).toBe('AE');
    expect(after?.updatedAt).toEqual(clock.now());
    const loc = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.location').select('time_zone').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(loc.time_zone).toBe('Asia/Muscat');
  });

  it('an invalid save changes nothing', async () => {
    const id = B.locationIds[0] as string;
    await expect(
      t.db.withTenant(B.tenantId, ({ db }) =>
        saveLocationLocale(db, id, { ...PACK_IN.defaults, timeZone: 'Mars/Base' }, clock),
      ),
    ).rejects.toThrow(LocaleValidationError);
    expect((await read(B.tenantId, id))?.settings).toEqual(PACK_IN.defaults);
  });
});

describe('tenant isolation of location_locale', () => {
  it("another tenant's Location answers like an unknown one, for reading and for saving", async () => {
    const aId = A.locationIds[0] as string;
    expect(await read(B.tenantId, aId)).toBeNull();
    expect(await read(B.tenantId, '0198a2b0-0000-7000-8000-000000000000')).toBeNull();
    const before = await read(A.tenantId, aId);
    const saved = await t.db.withTenant(B.tenantId, ({ db }) =>
      saveLocationLocale(db, aId, { ...PACK_IN.defaults, currency: 'USD' }, clock),
    );
    expect(saved).toBe(false);
    expect(await read(A.tenantId, aId)).toEqual(before);
  });

  it('the provisioner can add the first rows but cannot read or change them', async () => {
    const prov = await t.raw('crm_provisioner');
    await expect(prov.query('select 1 from platform.location_locale')).rejects.toThrow(/permission denied/);
    await expect(prov.query("update platform.location_locale set pack_version = 'x'")).rejects.toThrow(
      /permission denied/,
    );
  });

  it('no tenant context sees nothing, and cannot write', async () => {
    const app = await t.raw('crm_app');
    expect((await app.query('select count(*)::int as n from platform.location_locale')).rows[0].n).toBe(0);
    await expect(
      app.query(
        `insert into platform.location_locale (location_id, pack_code, pack_version, settings, updated_at)
         values (gen_random_uuid(), 'AE', 'x', '{}', now())`,
      ),
    ).rejects.toThrow();
  });

  it("a row cannot point at another tenant's Location", async () => {
    const owner = await t.raw('crm_owner');
    await owner.query('begin');
    await owner.query("select set_config('app.tenant_id', $1, true)", [B.tenantId]);
    await expect(
      owner.query(
        `insert into platform.location_locale (tenant_id, location_id, pack_code, pack_version, settings, updated_at)
         values ($1, $2, 'AE', 'x', '{}', now())`,
        [B.tenantId, A.locationIds[0]],
      ),
    ).rejects.toThrow(/foreign key/);
    await owner.query('rollback');
  });
});

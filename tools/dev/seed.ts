// Development seed (M1-18d, M1-19): two SYNTHETIC tenants, one in the UAE and one in India. Each has three Locations,
// one staff user who can sign in, and a few records of every type, all made through the modules' own commands (so the
// rules, versions, audit rows and feed entries are the real ones). Every name, address and number here is invented;
// nothing is copied from a clinic. The two tenants have the same shape on purpose, so the same screen can be compared
// across countries: the person who is 19 years and 6 months old is a minor in the UAE (21) and an adult in India (18).
// Safe to repeat: a tenant that is already there is left alone. Not atomic (provisioning, the person and the role
// are separate transactions): if a run stops half-way, reset the dev database. Development databases only.
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { inactivity } from '../../src/app/inquiry-config.ts';
import { createCompany, linkContact } from '../../src/modules/company/index.ts';
import { addContactPoint, type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import { closeDeal, createDeal, type DealCtx } from '../../src/modules/deal/index.ts';
import {
  createInquiry,
  createReferrer,
  ensureInquirySetup,
  type InquiryCtx,
  listLostReasons,
  listSources,
  listStages,
  moveStage,
  setReferrer,
} from '../../src/modules/inquiry/index.ts';
import { completeTask, createTask, type TaskCtx } from '../../src/modules/task/index.ts';
import type { Clock } from '../../src/platform/clock/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys, tenantsForEmail } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { ensureTenantAdminRole } from '../../src/platform/policy/index.ts';
import { provisionTenant } from '../../src/platform/tenancy/index.ts';

/** One demo person: every market lists exactly eight, in the same order (the records below refer to them by place). */
export interface DemoPerson {
  name: string;
  /** which of the market's three Locations (0, 1 or 2) */
  location: 0 | 1 | 2;
  /** a calendar day, or a number of years: that many years and six months before the seed's clock */
  dob?: string | { yearsAndHalfAgo: number };
  language?: string;
  /** as a person would type it in that country */
  phone?: string;
  email?: string;
}

export interface DemoMarket {
  key: 'ae' | 'in';
  tenantName: string;
  /** reserved test domain: no mail can ever reach it, and the dev mail file holds the code anyway */
  staffEmail: string;
  /** the second seeded person: holds the "Tenant admin" role (every permission), for the Settings and Scheduling pages */
  adminEmail: string;
  countryCode: 'AE' | 'IN';
  locations: [string, string, string];
  currency: 'AED' | 'INR';
  companies: [string, string, string];
  /** amounts in minor units (fils or paise) for the three deals */
  dealAmounts: [number, number, number];
  people: [DemoPerson, DemoPerson, DemoPerson, DemoPerson, DemoPerson, DemoPerson, DemoPerson, DemoPerson];
}

export const SEED_TENANT_NAME = 'Demo Dental Group (synthetic)';
/** reserved test domain: no mail can ever reach it, and the dev mail file holds the code anyway */
export const SEED_STAFF_EMAIL = 'dev.staff@example.invalid';
export const SEED_STAFF_EMAIL_IN = 'dev.staff.india@example.invalid';
export const SEED_ADMIN_EMAIL = 'dev.admin@example.invalid';
export const SEED_ADMIN_EMAIL_IN = 'dev.admin.india@example.invalid';

/** The UAE tenant (the original M1-18d seed): Dubai clinics, 050 numbers, AED, age of majority 21. */
export const MARKET_AE: DemoMarket = {
  key: 'ae',
  tenantName: SEED_TENANT_NAME,
  staffEmail: SEED_STAFF_EMAIL,
  adminEmail: SEED_ADMIN_EMAIL,
  countryCode: 'AE',
  locations: ['Marina clinic', 'Downtown clinic', 'Jumeirah clinic'],
  currency: 'AED',
  companies: ['Harbour Health Insurance', 'Al Noor Corporate Wellness', 'Palm Coast Dental Supplies'],
  dealAmounts: [450_000, 1_200_000, 280_000],
  people: [
    {
      name: 'Amira Haddad',
      location: 0,
      dob: '1988-03-14',
      language: 'ar',
      phone: '050 123 4501',
      email: 'amira.haddad@example.invalid',
    },
    { name: 'Rohan Mehta', location: 0, dob: '1992-11-02', language: 'en', phone: '050 123 4502' },
    {
      name: 'Layla Farouk',
      location: 1,
      dob: '1979-07-23',
      language: 'ar',
      phone: '050 123 4503',
      email: 'layla.farouk@example.invalid',
    },
    { name: 'Tomas Berg', location: 1, dob: '1985-01-30', language: 'en', phone: '050 123 4504' },
    // a minor in both countries, so the age-of-majority rules show on a real record
    { name: 'Priya Nair', location: 2, dob: '2010-05-09', language: 'en', phone: '050 123 4505' },
    { name: 'Yusuf Karim', location: 2, dob: '1967-09-18', language: 'ar', phone: '050 123 4506' },
    // 19 years and 6 months old: a minor here (21), an adult in the India tenant (18)
    {
      name: 'Mei Tanaka',
      location: 0,
      dob: { yearsAndHalfAgo: 19 },
      language: 'en',
      email: 'mei.tanaka@example.invalid',
    },
    { name: 'Hana Suleiman', location: 1, language: 'ar', phone: '050 123 4508' },
  ],
};

/** The India tenant: Indian clinics, mobile numbers in the national form, INR, age of majority 18. */
export const MARKET_IN: DemoMarket = {
  key: 'in',
  tenantName: 'Demo Dental Group India (synthetic)',
  staffEmail: SEED_STAFF_EMAIL_IN,
  adminEmail: SEED_ADMIN_EMAIL_IN,
  countryCode: 'IN',
  locations: ['Bandra clinic', 'Banjara Hills clinic', 'Indiranagar clinic'],
  currency: 'INR',
  companies: ['Bharat Health Insurance', 'Kaveri Corporate Wellness', 'Deccan Dental Supplies'],
  dealAmounts: [4_500_000, 12_000_000, 2_800_000],
  people: [
    {
      name: 'Ananya Kulkarni',
      location: 0,
      dob: '1988-03-14',
      language: 'en',
      phone: '98765 43501',
      email: 'ananya.kulkarni@example.invalid',
    },
    { name: 'Rohan Mehta', location: 0, dob: '1992-11-02', language: 'en', phone: '98765 43502' },
    {
      name: 'Lakshmi Reddy',
      location: 1,
      dob: '1979-07-23',
      language: 'te',
      phone: '98765 43503',
      email: 'lakshmi.reddy@example.invalid',
    },
    { name: 'Tomas Berg', location: 1, dob: '1985-01-30', language: 'en', phone: '98765 43504' },
    { name: 'Priya Nair', location: 2, dob: '2010-05-09', language: 'en', phone: '98765 43505' },
    { name: 'Imran Qureshi', location: 2, dob: '1967-09-18', language: 'hi', phone: '98765 43506' },
    // 19 years and 6 months old: an adult here (18), a minor in the UAE tenant (21)
    {
      name: 'Meera Iyer',
      location: 0,
      dob: { yearsAndHalfAgo: 19 },
      language: 'en',
      email: 'meera.iyer@example.invalid',
    },
    { name: 'Hana Suleiman', location: 1, language: 'hi', phone: '98765 43508' },
  ],
};

export const DEMO_MARKETS = [MARKET_AE, MARKET_IN] as const;

/**
 * What the seeded person may do: look at and change the five record types, and see Locations. Not roles, retention,
 * erasure or any other admin key (an admin needs the stronger sign-in of 05f 7.2, which does not exist yet).
 */
export const SEED_PERMISSIONS = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'companies.view',
  'companies.manage',
  'inquiries.view',
  'inquiries.manage',
  'deals.view',
  'deals.manage',
  'tasks.view',
  'tasks.manage',
] as const;

export interface SeedResult {
  seeded: boolean;
  tenantId: string;
  counts: Record<string, number>;
}

const DAY = 86_400_000;

/** The calendar day that was `years` years and six months before `now` (UTC day: this is demo data, not a rule). */
function yearsAndHalfAgo(now: Date, years: number): string {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCMonth(d.getUTCMonth() - 6);
  return d.toISOString().slice(0, 10);
}

/** Both demo tenants, UAE first. Each is skipped when it is already there. */
export async function seedAllDemos(deps: {
  db: Database;
  clock: Clock;
  keys: IdentityKeys;
}): Promise<(SeedResult & { market: DemoMarket['key'] })[]> {
  const out: (SeedResult & { market: DemoMarket['key'] })[] = [];
  for (const market of DEMO_MARKETS) out.push({ ...(await seedDemo(deps, market)), market: market.key });
  return out;
}

export async function seedDemo(
  deps: {
    db: Database;
    clock: Clock;
    keys: IdentityKeys;
  },
  market: DemoMarket = MARKET_AE,
): Promise<SeedResult> {
  const { db, clock, keys } = deps;

  // The seeded person's address belongs to the demo tenant only, so "can already sign in somewhere" means "seeded".
  const [existing] = await tenantsForEmail(db, keys, market.staffEmail);
  if (existing) return { seeded: false, tenantId: existing, counts: {} };

  const { tenantId, locationIds } = await provisionTenant(
    db,
    {
      name: market.tenantName,
      countryCode: market.countryCode,
      locations: market.locations.map((name) => ({ name, countryCode: market.countryCode })),
    },
    clock,
  );
  const places = locationIds as [string, string, string];

  // the person who signs in: a real identity with an e-mail row (the sign-in provider finds it by the address)
  const staff = await addStaffMember(db, keys, { tenantId, email: market.staffEmail });
  // Nobody holds `roles.manage` in a new tenant, so the first role is written directly, here and only here (dev data:
  // unlike createRole it writes no audit row).
  await db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx
      .insertInto('iam.role')
      .values({ name: 'Front desk (dev seed)' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('iam.role_permission')
      .values(SEED_PERMISSIONS.map((permission) => ({ role_id: role.id, permission })))
      .execute();
    await tx
      .insertInto('iam.role_assignment')
      .values({
        role_id: role.id,
        membership_id: staff.membershipId,
        scope_type: 'tenant',
        location_id: null,
      })
      .execute();
  });

  // The tenant admin (M2-03a): the first holder of `roles.manage` and every other permission, written through the one
  // bootstrap path the real provisioning will use (the seeded front-desk person above stays non-administrative).
  const admin = await addStaffMember(db, keys, { tenantId, email: market.adminEmail });
  await ensureTenantAdminRole(db, {
    tenantId,
    membershipId: admin.membershipId,
    catalogue: buildPermissionCatalogue(),
  });

  const runtime = composeRuntime(db, clock);
  const base = {
    clock,
    registry: runtime.registry,
    actor: { actorType: 'membership' as const, actorId: staff.membershipId },
    origin: 'user' as const,
  };
  const run = <R>(fn: (c: ContactCtx & InquiryCtx & DealCtx & TaskCtx) => Promise<R>): Promise<R> =>
    db.withTenant(tenantId, (tx) =>
      fn({
        ...base,
        tx,
        actor: { ...base.actor, correlationId: uuidv7() },
        bus: runtime.bus,
        reporting: runtime.reporting,
        inactivity,
      } as ContactCtx & InquiryCtx & DealCtx & TaskCtx),
    );

  await run((c) => ensureInquirySetup(c, undefined, inactivity));
  const { stages, lostReasons, sources } = await run(async (c) => ({
    stages: await listStages(c.tx),
    lostReasons: await listLostReasons(c.tx),
    sources: await listSources(c.tx),
  }));
  const stage = (key: string) => {
    const s = stages.find((x) => x.key === key);
    if (!s) throw new Error(`seed: stage "${key}" is not in the template`);
    return s.id;
  };
  const reason = (key: string) => {
    const r = lostReasons.find((x) => x.key === key);
    if (!r) throw new Error(`seed: lost reason "${key}" is not in the template`);
    return r.id;
  };
  const source = (key: string) => {
    const s = sources.find((x) => x.key === key);
    if (!s) throw new Error(`seed: source "${key}" is not in the template`);
    return s;
  };

  // ---- companies ---------------------------------------------------------------------------------------------------
  const company = (name: string) => run((c) => createCompany(c, { name }));
  const [harbour, alNoor, palm] = [
    await company(market.companies[0]),
    await company(market.companies[1]),
    await company(market.companies[2]),
  ];

  // ---- contacts (invented people; phones typed the way people write them in that country) ----------------------------
  const person = async (spec: DemoPerson) => {
    const p = await run((c) =>
      createContact(c, {
        name: spec.name,
        locationId: places[spec.location],
        ...(spec.dob
          ? {
              dateOfBirth:
                typeof spec.dob === 'string'
                  ? spec.dob
                  : yearsAndHalfAgo(clock.now(), spec.dob.yearsAndHalfAgo),
            }
          : {}),
        ...(spec.language ? { preferredLanguage: spec.language } : {}),
      }),
    );
    if (spec.phone)
      await run((c) =>
        addContactPoint(c, p.id, { kind: 'phone', value: spec.phone as string, primary: true }),
      );
    if (spec.email)
      await run((c) =>
        addContactPoint(c, p.id, { kind: 'email', value: spec.email as string, primary: true }),
      );
    return p;
  };
  const [amira, rohan, layla, tomas, priya, yusuf, mei, hana] = [
    await person(market.people[0]),
    await person(market.people[1]),
    await person(market.people[2]),
    await person(market.people[3]),
    await person(market.people[4]),
    await person(market.people[5]),
    await person(market.people[6]),
    await person(market.people[7]),
  ];
  const where = (spec: DemoPerson) => places[spec.location];

  // ---- company links -----------------------------------------------------------------------------------------------
  await run((c) => linkContact(c, harbour.id, amira.id, 'member'));
  await run((c) => linkContact(c, harbour.id, tomas.id, 'member'));
  await run((c) => linkContact(c, alNoor.id, layla.id, 'employee'));
  await run((c) => linkContact(c, alNoor.id, rohan.id, 'employee'));
  await run((c) => linkContact(c, palm.id, yusuf.id, 'owner'));

  // ---- leads (Inquiries) ---------------------------------------------------------------------------------------------
  const lead = (contactId: string, locationId: string, sourceKey: string) => {
    const s = source(sourceKey);
    return run((c) =>
      createInquiry(c, {
        contactId,
        locationId,
        sourceCategory: s.category,
        sourceId: s.id,
        patientKind: 'new',
      }),
    );
  };
  const leadAmira = await lead(amira.id, where(market.people[0]), 'whatsapp_ad');
  const leadRohan = await lead(rohan.id, where(market.people[1]), 'website');
  const leadLayla = await lead(layla.id, where(market.people[2]), 'meta_ads');
  const leadTomas = await lead(tomas.id, where(market.people[3]), 'referral');
  const leadPriya = await lead(priya.id, where(market.people[4]), 'walk_in');
  const leadYusuf = await lead(yusuf.id, where(market.people[5]), 'phone');
  await lead(hana.id, where(market.people[7]), 'unknown'); // stays "New"

  await run((c) => moveStage(c, leadAmira.id, { stageId: stage('contacted') }));
  await run((c) => moveStage(c, leadAmira.id, { stageId: stage('booked') }));
  await run((c) => moveStage(c, leadRohan.id, { stageId: stage('contacted') }));
  await run((c) => moveStage(c, leadLayla.id, { stageId: stage('won') }));
  await run((c) => moveStage(c, leadTomas.id, { stageId: stage('lost'), lostReasonId: reason('price') }));
  await run((c) => moveStage(c, leadPriya.id, { stageId: stage('contacted') }));

  // a Referrer: Layla (a Contact) credited for Tomas's lead
  const referrer = await run((c) => createReferrer(c, { contactId: layla.id }));
  await run((c) => setReferrer(c, leadTomas.id, { referrerId: referrer.id }));

  // ---- deals ---------------------------------------------------------------------------------------------------------
  const deal = (inquiryId: string, amountMinor: number) =>
    run((c) => createDeal(c, { inquiryId, amountMinor, currency: market.currency }));
  await deal(leadAmira.id, market.dealAmounts[0]); // stays open
  const dealLayla = await deal(leadLayla.id, market.dealAmounts[1]);
  const dealYusuf = await deal(leadYusuf.id, market.dealAmounts[2]);
  await run((c) => closeDeal(c, dealLayla.id, { outcome: 'won' }));
  await run((c) => closeDeal(c, dealYusuf.id, { outcome: 'lost', lostReason: 'price' }));

  // ---- activities (Tasks) --------------------------------------------------------------------------------------------
  const now = clock.now().getTime();
  const task = (
    title: string,
    contactId: string,
    inquiryId: string | null,
    dueInDays: number,
    assignee: string | null = staff.membershipId,
  ) =>
    run((c) =>
      createTask(c, {
        typeCode: 'manual',
        title,
        contactId,
        inquiryId,
        assigneeMembershipId: assignee,
        dueAt: new Date(now + dueInDays * DAY),
      }),
    );
  await task('Call to confirm the first appointment', amira.id, leadAmira.id, 1.08);
  await task('Send the treatment plan', rohan.id, leadRohan.id, 2.31);
  await task('Ask about insurance cover', tomas.id, leadTomas.id, -2.17); // overdue
  const done = await task('Welcome call after booking', layla.id, leadLayla.id, -5.4);
  await run((c) => completeTask(c, done.id, { note: 'Spoke to the patient; all set.' }));
  await task('Check the parent consent form', priya.id, leadPriya.id, 3.22);
  await task('Follow up on the quote', yusuf.id, null, 7.5, null);
  await task('Update the contact details', mei.id, null, 10.12);

  return {
    seeded: true,
    tenantId,
    counts: { locations: 3, companies: 3, contacts: 8, leads: 7, deals: 3, activities: 7 },
  };
}

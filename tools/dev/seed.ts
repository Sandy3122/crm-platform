// Development seed (M1-18d): one SYNTHETIC tenant with three Locations, one staff user who can sign in, and a few
// records of every type, all made through the modules' own commands (so the rules, versions, audit rows and feed
// entries are the real ones). Every name, address and number here is invented; nothing is copied from a clinic.
// Safe to repeat: when the tenant is already there, it does nothing. Not atomic (provisioning, the person and the role
// are separate transactions): if a run stops half-way, reset the dev database. Development databases only.
import { composeRuntime } from '../../src/app/compose.ts';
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
import { provisionTenant } from '../../src/platform/tenancy/index.ts';

export const SEED_TENANT_NAME = 'Demo Dental Group (synthetic)';
/** reserved test domain: no mail can ever reach it, and the dev mail file holds the code anyway */
export const SEED_STAFF_EMAIL = 'dev.staff@example.invalid';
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

export async function seedDemo(deps: {
  db: Database;
  clock: Clock;
  keys: IdentityKeys;
}): Promise<SeedResult> {
  const { db, clock, keys } = deps;

  // The seeded person's address belongs to the demo tenant only, so "can already sign in somewhere" means "seeded".
  const [existing] = await tenantsForEmail(db, keys, SEED_STAFF_EMAIL);
  if (existing) return { seeded: false, tenantId: existing, counts: {} };

  const { tenantId, locationIds } = await provisionTenant(
    db,
    {
      name: SEED_TENANT_NAME,
      countryCode: 'AE',
      locations: [
        { name: 'Marina clinic', countryCode: 'AE' },
        { name: 'Downtown clinic', countryCode: 'AE' },
        { name: 'Jumeirah clinic', countryCode: 'AE' },
      ],
    },
    clock,
  );
  const [marina, downtown, jumeirah] = locationIds as [string, string, string];

  // the person who signs in: a real identity with an e-mail row (the sign-in provider finds it by the address)
  const staff = await addStaffMember(db, keys, { tenantId, email: SEED_STAFF_EMAIL });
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
  const harbour = await company('Harbour Health Insurance');
  const alNoor = await company('Al Noor Corporate Wellness');
  const palm = await company('Palm Coast Dental Supplies');

  // ---- contacts (invented people; phones in the 050 123 xxxx style the tests use) ------------------------------------
  const person = async (
    name: string,
    locationId: string,
    extra: { dob?: string; language?: string; phone?: string; email?: string } = {},
  ) => {
    const p = await run((c) =>
      createContact(c, {
        name,
        locationId,
        ...(extra.dob ? { dateOfBirth: extra.dob } : {}),
        ...(extra.language ? { preferredLanguage: extra.language } : {}),
      }),
    );
    if (extra.phone)
      await run((c) =>
        addContactPoint(c, p.id, { kind: 'phone', value: extra.phone as string, primary: true }),
      );
    if (extra.email)
      await run((c) =>
        addContactPoint(c, p.id, { kind: 'email', value: extra.email as string, primary: true }),
      );
    return p;
  };
  const amira = await person('Amira Haddad', marina, {
    dob: '1988-03-14',
    language: 'ar',
    phone: '050 123 4501',
    email: 'amira.haddad@example.invalid',
  });
  const rohan = await person('Rohan Mehta', marina, {
    dob: '1992-11-02',
    language: 'en',
    phone: '050 123 4502',
  });
  const layla = await person('Layla Farouk', downtown, {
    dob: '1979-07-23',
    language: 'ar',
    phone: '050 123 4503',
    email: 'layla.farouk@example.invalid',
  });
  const tomas = await person('Tomas Berg', downtown, {
    dob: '1985-01-30',
    language: 'en',
    phone: '050 123 4504',
  });
  const priya = await person('Priya Nair', jumeirah, {
    dob: '2010-05-09', // a minor, so the age-of-majority rules show on a real record
    language: 'en',
    phone: '050 123 4505',
  });
  const yusuf = await person('Yusuf Karim', jumeirah, {
    dob: '1967-09-18',
    language: 'ar',
    phone: '050 123 4506',
  });
  const mei = await person('Mei Tanaka', marina, {
    dob: '1995-12-05',
    language: 'en',
    email: 'mei.tanaka@example.invalid',
  });
  const hana = await person('Hana Suleiman', downtown, { language: 'ar', phone: '050 123 4508' });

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
  const leadAmira = await lead(amira.id, marina, 'whatsapp_ad');
  const leadRohan = await lead(rohan.id, marina, 'website');
  const leadLayla = await lead(layla.id, downtown, 'meta_ads');
  const leadTomas = await lead(tomas.id, downtown, 'referral');
  const leadPriya = await lead(priya.id, jumeirah, 'walk_in');
  const leadYusuf = await lead(yusuf.id, jumeirah, 'phone');
  await lead(hana.id, downtown, 'unknown'); // stays "New"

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
    run((c) => createDeal(c, { inquiryId, amountMinor, currency: 'AED' }));
  await deal(leadAmira.id, 450_000); // stays open
  const dealLayla = await deal(leadLayla.id, 1_200_000);
  const dealYusuf = await deal(leadYusuf.id, 280_000);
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

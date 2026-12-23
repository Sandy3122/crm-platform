// The made-up records of a partner's sandbox (M12-19): a few of every type a partner reads through the API, made through the
// modules' own commands, so versions, audit rows and feed entries are the real ones. Not tools/dev/seed.ts: that is for
// local databases, and its phone numbers could belong to somebody.
//
//  * Every person is invented. Phones are +1 202 555 0100 to 0199, the range kept for made-up use; the UAE and India keep no
//    such range. E-mail addresses are under example.invalid, which can never exist (RFC 2606).
//  * One transaction under a lock, with its own audit row: it is loaded whole or not at all, and never twice.
//  * It refuses a clinic, and a sandbox that already has a Contact, so it can never mix into records somebody works with.
import { createCompany, linkContact } from '../modules/company/index.ts';
import { addContactPoint, createContact } from '../modules/contact/index.ts';
import { closeDeal, createDeal } from '../modules/deal/index.ts';
import { createInquiry, ensureInquirySetup, listStages, moveStage } from '../modules/inquiry/index.ts';
import { createResource, createService, recordBookingWrite } from '../modules/scheduling/index.ts';
import { completeTask, createTask } from '../modules/task/index.ts';
import { audit } from '../platform/audit/index.ts';
import { createBooking } from '../platform/booking/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type Database, sql } from '../platform/db/index.ts';
import { uuidv7 } from '../platform/ids.ts';
import { createAccess } from '../platform/policy/index.ts';
import { tenantKindIn } from '../platform/tenancy/outside.ts';
import { buildPermissionCatalogue, composeRuntime } from './compose.ts';
import { inactivity } from './inquiry-config.ts';

export const SANDBOX_DATA_LOADED = 'tenant.sandbox_data_loaded';
const DAY = 86_400_000;

const PEOPLE = [
  {
    name: 'Sample Person One',
    dob: '1988-03-14',
    phone: '+12025550101',
    email: 'person.one@example.invalid',
  },
  { name: 'Sample Person Two', dob: '1992-11-02', phone: '+12025550102' },
  { name: 'Sample Person Three', dob: '1979-07-23', email: 'person.three@example.invalid' },
  // a child, so a partner meets a record with a guardian's phone: the same number as Sample Person One
  { name: 'Sample Child Four', dob: '2018-05-09', phone: '+12025550101' },
  { name: 'Sample Person Five', phone: '+12025550105', email: 'person.five@example.invalid' },
  { name: 'Sample Person Six', dob: '1967-09-18', phone: '+12025550106' },
] as const;

export class SandboxDataRefused extends Error {
  readonly code: 'tenant_not_empty' | 'not_a_sandbox';
  constructor(code: 'tenant_not_empty' | 'not_a_sandbox') {
    super(
      code === 'not_a_sandbox'
        ? 'made-up records are only loaded into a sandbox'
        : 'the tenant already has Contacts: made-up records are only loaded into an empty one',
    );
    this.code = code;
  }
}

/** Loads the records; false when an earlier run already did. The actor of every write is the sandbox's first admin. */
export async function loadSandboxData(
  deps: { db: Database; clock: Clock },
  input: { tenantId: string; membershipId: string; currency: 'AED' | 'INR' },
): Promise<boolean> {
  const { db, clock } = deps;
  const runtime = composeRuntime(db, clock);
  return db.withTenant(input.tenantId, async (tx) => {
    if ((await tenantKindIn(tx)) !== 'sandbox') throw new SandboxDataRefused('not_a_sandbox');
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sandbox-data:${input.tenantId}`}, 0))`.execute(
      tx.db,
    );
    const loaded = await tx.db
      .selectFrom('platform.audit_log')
      .select('id')
      .where('action', '=', SANDBOX_DATA_LOADED)
      .limit(1)
      .executeTakeFirst();
    if (loaded) return false;
    if (await tx.db.selectFrom('contact.contact').select('id').limit(1).executeTakeFirst())
      throw new SandboxDataRefused('tenant_not_empty');
    const { id: locationId } = await tx.db
      .selectFrom('platform.location')
      .select('id')
      .orderBy('id')
      .limit(1)
      .executeTakeFirstOrThrow();

    const correlationId = uuidv7();
    const actor = { actorType: 'membership' as const, actorId: input.membershipId, correlationId };
    const c = {
      tx,
      clock,
      registry: runtime.registry,
      bus: runtime.bus,
      reporting: runtime.reporting,
      inactivity,
      actor,
      origin: 'user' as const,
    };

    const people: string[] = [];
    for (const p of PEOPLE) {
      const made = await createContact(c, {
        name: p.name,
        locationId,
        preferredLanguage: 'en',
        ...('dob' in p ? { dateOfBirth: p.dob } : {}),
      });
      if ('phone' in p) await addContactPoint(c, made.id, { kind: 'phone', value: p.phone, primary: true });
      if ('email' in p) await addContactPoint(c, made.id, { kind: 'email', value: p.email, primary: true });
      people.push(made.id);
    }
    const person = (n: number): string => people[n - 1] as string;

    const insurer = await createCompany(c, { name: 'Sample Insurance Company' });
    const employer = await createCompany(c, { name: 'Sample Employer' });
    await linkContact(c, insurer.id, person(1), 'member');
    await linkContact(c, employer.id, person(5), 'employee');

    await ensureInquirySetup(c, undefined, inactivity);
    const stages = await listStages(tx);
    const stage = (key: string): string => {
      const s = stages.find((x) => x.key === key);
      if (!s) throw new Error(`sandbox data: no stage "${key}"`);
      return s.id;
    };
    const lead = (n: number, sourceCategory: string) =>
      createInquiry(c, { contactId: person(n), locationId, sourceCategory, patientKind: 'new' });
    const booked = await lead(1, 'website');
    await moveStage(c, booked.id, { stageId: stage('contacted') });
    await moveStage(c, booked.id, { stageId: stage('booked') });
    const won = await lead(3, 'referral');
    await moveStage(c, won.id, { stageId: stage('won') });
    await lead(6, 'walk_in');

    await createDeal(c, { inquiryId: booked.id, amountMinor: 45_000, currency: input.currency });
    const deal = await createDeal(c, { inquiryId: won.id, amountMinor: 120_000, currency: input.currency });
    await closeDeal(c, deal.id, { outcome: 'won' });

    const now = clock.now().getTime();
    const task = (title: string, n: number, days: number) =>
      createTask(c, {
        typeCode: 'manual',
        title,
        contactId: person(n),
        assigneeMembershipId: input.membershipId,
        dueAt: new Date(now + days * DAY),
      });
    await task('Sample task: call back', 1, 2);
    const done = await task('Sample task: finished', 3, -1);
    await completeTask(c, done.id, { note: 'Sample note' });

    const service = await createService(c, { name: 'Sample check-up', durationMinutes: 30 });
    const chair = await createResource(c, { name: 'Sample chair', locationId });
    const access = createAccess({
      tx,
      catalogue: buildPermissionCatalogue(),
      actor: { kind: 'membership', id: input.membershipId },
      clock,
    });
    for (const [i, n] of [1, 4, 6].entries()) {
      const day = new Date(now + (i + 2) * DAY).toISOString().slice(0, 10);
      const made = await createBooking(
        tx,
        { clock, access, events: { bus: runtime.bus, origin: 'user', correlationId } },
        {
          locationId,
          serviceId: service.id,
          startsAt: new Date(`${day}T07:30:00Z`), // 11:30 in the UAE, 13:00 in India
          resourceIds: [chair.id],
          contactIds: [person(n)],
        },
      );
      await recordBookingWrite(
        tx,
        { registry: runtime.registry, clock },
        {
          actor,
          origin: 'user',
          bookingId: made.id,
          action: 'booking.created',
          op: 'created',
          data: { overbooked: false },
        },
      );
    }

    await audit(tx, {
      ...actor,
      action: SANDBOX_DATA_LOADED,
      entityType: 'tenant',
      entityId: input.tenantId,
      data: { contacts: people.length },
    });
    return true;
  });
}

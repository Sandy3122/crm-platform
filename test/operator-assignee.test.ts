// M10-02 (PADR-023): a platform operator's Membership is temporary, read-only support access, so it never OWNS work: a Deal,
// a Task or an Inquiry cannot be created for it or handed to it (create and update both), while a staff Membership can.
// Written to pin the `kind = 'staff'` check in the three assignee lookups (deal, task and inquiry commands), which no
// other test exercised. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createDeal, type DealCtx, updateDeal } from '../src/modules/deal/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  updateInquiry,
} from '../src/modules/inquiry/index.ts';
import { createTask, type TaskCtx, updateTask } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createReporting, createReportingRegistry, reportingImpls } from '../src/platform/reporting/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-12-14T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const reporting = createReporting({
  clock,
  registry,
  bus,
  rollups: createReportingRegistry(),
  impls: reportingImpls,
});

let t: TestDb;
let A: Tenant;
let operatorId: string;

// one context serves the three modules (as the module tests do)
const ctx = (tx: TenantTx) =>
  ({
    tx,
    clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as unknown as ContactCtx & InquiryCtx & DealCtx & TaskCtx;
const run = <R>(fn: (c: ContactCtx & InquiryCtx & DealCtx & TaskCtx) => Promise<R>) =>
  t.db.withTenant(A.tenantId, (tx) => fn(ctx(tx)));
const loc = () => A.locationIds[0] as string;
/** the refusal's code and field codes, or 'ok' */
const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof ProblemError) return `${e.code}:${JSON.stringify(e.extra?.errors)}`;
    throw e;
  }
};
const REFUSED = 'bad_request:[{"field":"assignee_membership_id","code":"unknown"}]';

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  A = await makeTenant(t.db, 'Operator assignee', 'AE');
  await run((c) => ensureInquirySetup(c));
  // a LIVE operator Membership (active, with an end date), so only its kind can be the reason for a refusal
  const pg = await t.raw('postgres');
  const ident = await pg.query<{ id: string }>(
    `insert into iam.identity (issuer, subject) values ('https://ops.example.invalid/realms/support', $1) returning id`,
    [`operator-${uuidv7()}`],
  );
  const m = await pg.query<{ id: string }>(
    `insert into iam.membership (tenant_id, identity_id, kind, expires_at) values ($1, $2, 'operator', '2099-01-01T00:00:00Z') returning id`,
    [A.tenantId, ident.rows[0]?.id],
  );
  operatorId = m.rows[0]?.id as string;
});
afterAll(async () => {
  await t?.dispose();
});

describe('an operator Membership cannot be a record assignee', () => {
  it('Inquiry: create and update refuse an operator assignee and accept the tenant admin (staff)', async () => {
    const p = await run((c) => createContact(c, { name: 'Assignee Probe One', locationId: loc() }));
    expect(
      await outcome(
        run((c) =>
          createInquiry(c, { contactId: p.id, locationId: loc(), assigneeMembershipId: operatorId }),
        ),
      ),
    ).toBe(REFUSED);
    const own = await run((c) =>
      createInquiry(c, {
        contactId: p.id,
        locationId: loc(),
        assigneeMembershipId: A.adminMembershipId as string,
      }),
    );
    expect(await outcome(run((c) => updateInquiry(c, own.id, { assigneeMembershipId: operatorId })))).toBe(
      REFUSED,
    );
    expect(
      await outcome(
        run((c) => updateInquiry(c, own.id, { assigneeMembershipId: A.adminMembershipId as string })),
      ),
    ).toBe('ok');
  });

  it('Task: create and update refuse an operator assignee and accept the tenant admin (staff)', async () => {
    expect(
      await outcome(
        run((c) =>
          createTask(c, { typeCode: 'follow_up', title: 'Probe', assigneeMembershipId: operatorId }),
        ),
      ),
    ).toBe(REFUSED);
    const own = await run((c) =>
      createTask(c, {
        typeCode: 'follow_up',
        title: 'Probe',
        assigneeMembershipId: A.adminMembershipId as string,
      }),
    );
    expect(await outcome(run((c) => updateTask(c, own.id, { assigneeMembershipId: operatorId })))).toBe(
      REFUSED,
    );
    expect(
      await outcome(
        run((c) => updateTask(c, own.id, { assigneeMembershipId: A.adminMembershipId as string })),
      ),
    ).toBe('ok');
  });

  it('Deal: create and update refuse an operator assignee and accept the tenant admin (staff)', async () => {
    const p = await run((c) => createContact(c, { name: 'Assignee Probe Two', locationId: loc() }));
    const inq = await run((c) => createInquiry(c, { contactId: p.id, locationId: loc() }));
    const deal = (extra: Record<string, unknown>) =>
      run((c) =>
        createDeal(c, { inquiryId: inq.id, amountMinor: 450_000, currency: 'AED', ...extra } as never),
      );
    expect(await outcome(deal({ assigneeMembershipId: operatorId }))).toBe(REFUSED);
    const own = await deal({ assigneeMembershipId: A.adminMembershipId as string });
    expect(
      await outcome(run((c) => updateDeal(c, own.id, { assigneeMembershipId: operatorId } as never))),
    ).toBe(REFUSED);
    expect(
      await outcome(
        run((c) => updateDeal(c, own.id, { assigneeMembershipId: A.adminMembershipId as string } as never)),
      ),
    ).toBe('ok');
  });
});

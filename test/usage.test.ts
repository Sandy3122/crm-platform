// M11-04 (PADR-022, 082 point 2): the usage answer, the notices at 80 / 95 / 100 %, the 7-day grace, WhatsApp volume.
// Written from the task's criteria (docs/build/TASKS-M11.md, M11-04) and the approved plan
// (.orchestration/M11-04/03-plan.md), BEFORE the migration or the code exist: every test is red until
// `platform.usage_counter.last_notice_on`, `usage.view`, GET /v1/usage, `Mailer.sendAdminNotice` and the work kind
// `usage.daily_notice` exist. Real PostgreSQL 18; synthetic data only; time from the TestClock.
//
// Interfaces assumed (the plan names the pieces, not the exact signatures; see .orchestration/M11-04/05-tests.md):
//   src/platform/automation/usage-notice.ts exports
//     USAGE_DAILY_NOTICE_KIND = 'usage.daily_notice'
//     usageNoticeKinds({ clock, registry: () => WorkRegistry, mailer, keys, appOrigin, notifyAdmins }): WorkKind[]
//         the daily sweep kind AND the kind that sends the 80 / 95 e-mail (the "outbox work item"); `keys` is the identity
//         keys (a recipient's address is read at send time); notifyAdmins(tx, { code, key, data? }) makes the admin_alert Task
//     enqueueUsageLevelMail(tx, registry, clock, { level: 80 | 95 | 100, correlationId })
//         what the engine calls in the action's transaction when recordAutomationAction returns a crossed level: 80 / 95
//         enqueue the e-mail item; 100 arms the daily sweep for now
//     armUsageDailyNotice(tx, registry, clock, correlationId, notBefore?)   per-tenant, coalesced like armHistoryPrune
//   Mailer.sendAdminNotice({ to, kind: 'usage_80' | 'usage_95' | 'usage_100', facts }), fake in test/support/identity.ts
//   GET /v1/usage (permission usage.view): { plan, period, limits: [{ name, kind, plan_value, override, effective, ...}],
//     whatsapp: { by_category: { transactional, marketing, service } } }; an allowance entry also has used, period, warned,
//     over_since, grace_ends_at; a cap entry has current.
//
// Criteria (TASKS-M11.md, M11-04), each with its tests below:
//   1. controllable clock: 80 % and 95 % once each; at 100 % one notice per day for three days; none after the counter
//      drops below the limit or the month turns
//   2. after 7 days of grace non-transactional steps stop; a transactional step still runs (plan 1 and plan 2)
//   3. GET /v1/usage answers only the caller's tenant (isolation triple) and is refused without usage.view
//   4. no personal data in the notice e-mail, the work payload or the audit row
// Not covered here: the engine calling enqueueUsageLevelMail from the action's transaction (the wiring), the screen (M11-05).
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createContact, createTagDefinition } from '../src/modules/contact/index.ts';
import { ADMIN_ALERT_TASK_TYPE, createTask } from '../src/modules/task/commands.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import {
  AUTOMATION_ACTIONS,
  checkAutomationAllowance,
  periodOf,
  recordAutomationAction,
} from '../src/platform/automation/usage.ts';
import {
  armUsageDailyNotice,
  enqueueUsageLevelMail,
  USAGE_DAILY_NOTICE_KIND,
  USAGE_NOTICE_MAIL_KIND,
  usageNoticeKinds,
} from '../src/platform/automation/usage-notice.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection } from '../src/platform/inbound/index.ts';
import { setTenantPlan } from '../src/platform/limits/admin.ts';
import { LIMITS, type LimitName, PLANS } from '../src/platform/limits/index.ts';
import { createPlanResolver, limitsIn } from '../src/platform/limits/resolver.ts';
import { createAccess, ensureTenantAdminRole, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { createLocation } from '../src/platform/tenancy/locations.ts';
import { enqueue, WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const DAY = 86_400_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-5004' };
const LIMIT_NAMES = Object.keys(LIMITS) as LimitName[];
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let root: Awaited<ReturnType<TestDb['raw']>>;
const clock = new TestClock('2026-12-10T09:00:00Z');
const registry = buildRuntime(clock).registry;
const mail = new OutboxMailer();
let resolver: ReturnType<typeof createPlanResolver>;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  root = await t.raw('postgres');
  resolver = createPlanResolver(t.db);
  for (const kind of usageNoticeKinds({
    clock,
    registry: () => registry,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
    // the platform's one Task path: an admin_alert Task, one per execution key
    notifyAdmins: async (tx, n) => {
      await createTask(
        {
          tx,
          clock,
          registry,
          actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
          origin: 'system',
        },
        { typeCode: ADMIN_ALERT_TASK_TYPE, title: n.code, locationId: null, executionKey: n.key },
      );
    },
  }))
    registry.register(kind);
  api = await startApi(t.db, clock, { registry, permissions: platformPermissions() });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
interface World {
  tenant: Tenant;
  name: string;
  /** the two administrators' addresses (they hold usage.view) */
  admins: string[];
  /** a member without usage.view: must never be told */
  bystander: string;
}

/** A tenant on plan 1 with a small automation allowance, two administrators and one bystander. */
async function world(label: string, limit = 20, plan: 'plan1' | 'plan2' = 'plan1'): Promise<World> {
  const name = `Usage ${label} ${++seq} Clinic`;
  const tenant = await makeTenant(t.db, name, 'AE');
  await setTenantPlan(t.db, {
    tenantId: tenant.tenantId,
    plan,
    overrides: { automation_actions_month: limit },
    actor: OPS,
    confirm: true,
    clock,
  });
  const make = async (who: string, perms: string[]) => {
    const email = `${label.toLowerCase().replace(/\W/g, '')}-${who}-${seq}@example.invalid`;
    const m = await addStaffMember(t.db, keys, { tenantId: tenant.tenantId, email });
    await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    return email;
  };
  return {
    tenant,
    name,
    admins: [await make('admin1', ['usage.view']), await make('admin2', ['usage.view'])],
    bystander: await make('bystander', ['locations.view']),
  };
}

/** `n` performed automation actions, counted as the engine counts them; each crossed level goes to the notice path. */
async function act(w: World, n: number, notify = true): Promise<(80 | 95 | 100)[]> {
  const crossed: (80 | 95 | 100)[] = [];
  for (let i = 0; i < n; i++) {
    await t.db.withTenant(w.tenant.tenantId, async (tx) => {
      const plan = await limitsIn(tx);
      const level = await recordAutomationAction(tx, plan, clock.now());
      if (level !== null) {
        crossed.push(level);
        if (notify) await enqueueUsageLevelMail(tx, registry, clock, { level, correlationId: uuidv7() });
      }
    });
  }
  return crossed;
}

/** the daily sweep for the tenant, asked for now (the sweep's own re-arming, if any, is not relied on) */
const armDaily = (w: World) =>
  t.db.withTenant(w.tenant.tenantId, (tx) => armUsageDailyNotice(tx, registry, clock, uuidv7(), clock.now()));

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, { pool, workerId: `usage-${pool}`, concurrency: 4 }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

const noticesFor = (w: World, kind?: string) =>
  mail.adminNotices.filter((m) => [...w.admins, w.bystander].includes(m.to) && (!kind || m.kind === kind));
const alertTasks = async (w: World): Promise<number> =>
  t.db.withTenant(w.tenant.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*) as n from task.task where type_code = ${ADMIN_ALERT_TASK_TYPE}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const setAllowance = (w: World, limit: number) =>
  setTenantPlan(t.db, {
    tenantId: w.tenant.tenantId,
    plan: 'plan1',
    overrides: { automation_actions_month: limit },
    actor: OPS,
    confirm: true,
    clock,
  });

describe('criterion 1: the notices on a controllable clock', () => {
  it('80 % and 95 % each send one e-mail, to the administrators only, and nothing else sends until 100 %', async () => {
    const w = await world('Warn', 20);
    expect(await act(w, 15)).toEqual([]);
    await drain();
    expect(noticesFor(w)).toHaveLength(0); // 15 of 20 is 75 %: nothing yet
    expect(await act(w, 1)).toEqual([80]); // 16 = 80 %
    await drain();
    expect(
      noticesFor(w)
        .map((m) => [m.kind, m.to])
        .sort(),
    ).toEqual(w.admins.map((a) => ['usage_80', a]).sort());
    expect(await act(w, 2)).toEqual([]); // 17, 18: the level is raised once
    expect(await act(w, 1)).toEqual([95]); // 19 = 95 %
    await drain();
    await drain(); // a second pass of the queue sends nothing more
    expect(
      noticesFor(w, 'usage_95')
        .map((m) => m.to)
        .sort(),
    ).toEqual([...w.admins].sort());
    expect(noticesFor(w)).toHaveLength(4);
    // the member without usage.view was never told (the mail test cannot pass by sending to everybody)
    expect(noticesFor(w).some((m) => m.to === w.bystander)).toBe(false);
    // no 100 % notice and no Task yet
    expect(noticesFor(w, 'usage_100')).toHaveLength(0);
    expect(await alertTasks(w)).toBe(0);
  });

  it('at 100 % one Task and one e-mail per administrator each day for three days, none twice in a day, and the sender is the daily work', async () => {
    const w = await world('Daily', 20);
    await act(w, 19, false); // below 100 %, no notices of 80 / 95 wanted here
    expect(await act(w, 1)).toEqual([100]); // the 20th reaches the limit
    await drain();
    expect(noticesFor(w, 'usage_100')).toHaveLength(2); // day 1: one per administrator
    expect(await alertTasks(w)).toBe(1);

    // the same day again: the sweep asked twice sends nothing more (last_notice_on)
    await armDaily(w);
    await drain();
    await armDaily(w);
    await drain();
    expect(noticesFor(w, 'usage_100')).toHaveLength(2);
    expect(await alertTasks(w)).toBe(1);

    for (const day of [2, 3]) {
      clock.advance(DAY);
      await armDaily(w);
      await drain();
      expect(noticesFor(w, 'usage_100'), `day ${day}`).toHaveLength(2 * day);
      expect(await alertTasks(w), `day ${day}`).toBe(day);
    }
    // each day's notice went once to each administrator, nobody else
    const perAddress = new Map<string, number>();
    for (const m of noticesFor(w, 'usage_100')) perAddress.set(m.to, (perAddress.get(m.to) ?? 0) + 1);
    expect([...perAddress.entries()].sort()).toEqual(w.admins.map((a) => [a, 3]).sort());
  });

  it('stops when the counter drops below the limit and when the month turns, while a tenant still over keeps getting its notice', async () => {
    const stays = await world('Over', 20);
    const drops = await world('Drops', 20);
    const months = await world('Months', 20);
    for (const w of [stays, drops, months]) {
      await act(w, 20);
    }
    await drain();
    for (const w of [stays, drops, months]) expect(noticesFor(w, 'usage_100')).toHaveLength(2);

    // the next day: the limit of one tenant is raised (the counter is now below it); another is still over
    clock.advance(DAY);
    await setAllowance(drops, 100);
    for (const w of [stays, drops]) await armDaily(w);
    await drain();
    expect(noticesFor(stays, 'usage_100')).toHaveLength(4); // still over: its second notice
    expect(noticesFor(drops, 'usage_100')).toHaveLength(2); // below the limit: nothing new
    expect(await alertTasks(stays)).toBe(2);
    expect(await alertTasks(drops)).toBe(1);

    // the month turns: the counter of the new month is empty, so nobody is over any more
    clock.set(new Date('2027-01-01T09:00:00Z'));
    for (const w of [stays, drops, months]) await armDaily(w);
    await drain();
    expect(noticesFor(stays, 'usage_100')).toHaveLength(4);
    // `months` was over on 2026-12-11 too (its sweep was not asked that day): its notice count is still the first day's
    expect(noticesFor(months, 'usage_100')).toHaveLength(2);
    expect(await alertTasks(stays)).toBe(2);
  });

  it("two sweeps of one tenant running at the same moment send the day's notice once (repeated)", async () => {
    for (let round = 0; round < 3; round++) {
      const w = await world(`Race${round}`, 20);
      await act(w, 20, false); // over the limit, nothing queued yet
      // two items of the same kind with different dedupe keys, so the queue's own coalescing cannot hide a race
      await t.db.withTenant(w.tenant.tenantId, async (tx) => {
        for (const k of ['race-a', 'race-b'])
          await enqueue(tx, registry, clock, {
            kind: USAGE_DAILY_NOTICE_KIND,
            correlationId: uuidv7(),
            dedupeKey: k,
            notBefore: clock.now(),
          });
      });
      await Promise.all(
        [0, 1].flatMap((i) =>
          POOLS.map((pool) =>
            new WorkerPool(t.db, registry, clock, {
              pool,
              workerId: `race-${i}-${pool}`,
              concurrency: 4,
            }).runOnce(),
          ),
        ),
      );
      await drain();
      expect(noticesFor(w, 'usage_100'), `round ${round}`).toHaveLength(2);
      expect(await alertTasks(w), `round ${round}`).toBe(1);
      clock.advance(DAY);
    }
  });
});

describe('criterion 2: after the 7-day grace only the transactional step still runs', () => {
  it.each(['plan1', 'plan2'] as const)(
    'on %s: allowed through day 6, stopped at 7 days, a transactional step never stopped',
    async (plan) => {
      const w = await world(`Grace ${plan}`, 20, plan);
      const t0 = new Date('2026-08-03T10:00:00Z'); // its own month, away from the other tests' clock
      const limits = await resolver.limitsFor(w.tenant.tenantId);
      expect(limits[AUTOMATION_ACTIONS]).toBe(20);
      expect(limits.locations).toBe(PLANS[plan].locations); // the plan is the one asked for, not plan 1 by accident
      await t.db.withTenant(w.tenant.tenantId, async (tx) => {
        for (let i = 0; i < 20; i++) await recordAutomationAction(tx, limits, t0);
      });
      const check = (at: Date, transactional: boolean) =>
        t.db.withTenant(w.tenant.tenantId, (tx) => checkAutomationAllowance(tx, limits, at, transactional));
      const inGrace = new Date(t0.getTime() + 7 * DAY - 1000);
      const afterGrace = new Date(t0.getTime() + 7 * DAY);
      expect((await check(inGrace, false)).ok).toBe(true);
      expect((await check(afterGrace, false)).ok).toBe(false);
      expect((await check(new Date(t0.getTime() + 20 * DAY), false)).ok).toBe(false);
      expect((await check(afterGrace, true)).ok).toBe(true); // a booking reminder still goes
      expect((await check(new Date(t0.getTime() + 20 * DAY), true)).ok).toBe(true);
      expect(periodOf(afterGrace)).toBe('2026-08-01'); // the grace ran inside one month
    },
  );
});

describe('criterion 3: GET /v1/usage', () => {
  interface Limit {
    name: string;
    kind: string;
    plan_value: number;
    override: number | null;
    effective: number;
    used?: number;
    period?: string;
    warned?: number;
    over_since?: string | null;
    grace_ends_at?: string | null;
    current?: number;
  }
  type Usage = { plan: string; limits: Limit[]; whatsapp: { by_category: Record<string, number> } };

  const cookieOf = async (tn: Tenant, perms: string[], label = 'viewer') => {
    const m = await addStaffMember(t.db, keys, {
      tenantId: tn.tenantId,
      email: `${label}-${++seq}@example.invalid`,
    });
    return makeSession(t.db, tn.tenantId, m.membershipId, clock.now(), perms);
  };
  const get = (cookie: string | null, path = '/v1/usage') =>
    fetch(`${api.base}${path}`, { ...(cookie ? withSession(cookie) : {}), redirect: 'manual' });
  const limitOf = (u: Usage, name: string) => {
    const l = u.limits.find((x) => x.name === name);
    if (!l) throw new Error(`no limit entry for ${name}`);
    return l;
  };
  async function seedAttempts(tn: Tenant, counts: Record<'transactional' | 'reply' | 'deferrable', number>) {
    const connId = await t.db.withConnector(tn.tenantId, async (tx) => {
      const routeId = await connectRoute(tx, 'gallabox', `usage-${uuidv7()}`);
      return createWhatsAppConnection(tx, {
        routeId,
        phoneNumberId: `pn_${seq}_${uuidv7()}`.slice(0, 60),
        displayPhone: '+971500000000',
        wabaId: `waba_${seq}_${uuidv7()}`.slice(0, 60),
      });
    });
    const insert = (category: string, at: Date) =>
      root.query(
        `insert into inbound.message_attempt (tenant_id, id, connection_id, category, status, recipient_hash, created_at, updated_at)
         values ($1, $2, $3, $4, 'sent', $5, $6, $6)`,
        [tn.tenantId, uuidv7(), connId, category, 'ab'.repeat(16), at],
      );
    for (const [category, n] of Object.entries(counts))
      for (let i = 0; i < n; i++) await insert(category, new Date(clock.now().getTime() - i * 1000));
    // last month's sends are not "this month's volume"
    await insert('transactional', new Date(clock.now().getTime() - 45 * DAY));
  }

  it("answers the caller's tenant: plan, each limit with its plan value, override and effective value, the allowance state, the caps and WhatsApp volume", async () => {
    const w = await world('Answer', 20);
    const viewer = await cookieOf(w.tenant, ['usage.view']);
    await act(w, 17, false); // 85 %: warned 80
    await seedAttempts(w.tenant, { transactional: 3, reply: 1, deferrable: 2 });
    const res = await get(viewer);
    expect(res.status).toBe(200);
    const u = (await res.json()) as Usage;
    expect(u.plan).toBe('plan1');
    // every limit is there with the numbers the resolver gives
    const eff = await resolver.limitsFor(w.tenant.tenantId);
    for (const name of LIMIT_NAMES) {
      const l = limitOf(u, name);
      expect(l.kind, name).toBe(LIMITS[name].kind);
      expect(l.plan_value, name).toBe(PLANS.plan1[name]);
      expect(l.effective, name).toBe(eff[name]);
    }
    expect(limitOf(u, 'automation_actions_month')).toMatchObject({
      override: 20,
      effective: 20,
      plan_value: 10_000,
      used: 17,
      warned: 80,
      period: periodOf(clock.now()),
      over_since: null,
      grace_ends_at: null,
    });
    expect(limitOf(u, 'locations').override).toBeNull();
    // caps: the live counts (a provisioned tenant has one Location; staff = the active staff Memberships)
    const staff = await t.db.withTenant(w.tenant.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*) as n from iam.membership where kind = 'staff' and status = 'active'`.execute(
            tx.db,
          )
        ).rows[0]?.n,
      ),
    );
    expect(limitOf(u, 'locations').current).toBe(1);
    expect(limitOf(u, 'staff').current).toBe(staff);
    expect(limitOf(u, 'contact_tag_definitions').current).toBe(0);
    // this month's WhatsApp volume by category, counted from the stored outbound attempts (last month's is not in it)
    expect(u.whatsapp.by_category).toMatchObject({ transactional: 3, marketing: 2, service: 1 });
    // crossing 100 % starts the grace: it ends 7 days after over_since
    await act(w, 3, false);
    const over = limitOf((await (await get(viewer)).json()) as Usage, 'automation_actions_month');
    expect(over.warned).toBe(100);
    expect(over.over_since).toBeTruthy();
    expect(new Date(over.grace_ends_at as string).getTime()).toBe(
      new Date(over.over_since as string).getTime() + 7 * DAY,
    );
  });

  it("isolation: another tenant's counter, caps and WhatsApp volume never appear in the answer, and each tenant sees its own", async () => {
    const A = await world('IsoA', 20);
    const B = await world('IsoB', 30);
    const a = await cookieOf(A.tenant, ['usage.view']);
    const b = await cookieOf(B.tenant, ['usage.view']);
    await act(A, 5, false);
    await seedAttempts(A.tenant, { transactional: 2, reply: 0, deferrable: 0 });
    const before = (await (await get(a)).json()) as Usage;

    // B gets busy: a counter at 100 %, two more Locations, more WhatsApp sends
    await act(B, 30, false);
    for (const nm of ['Second branch', 'Third branch'])
      await t.db.withTenant(B.tenant.tenantId, (tx) =>
        createLocation(tx, { name: nm, countryCode: 'AE' }, clock),
      );
    await seedAttempts(B.tenant, { transactional: 7, reply: 4, deferrable: 1 });
    // two contact tag definitions in B only (the cap's current count is per tenant)
    const bPlan = await resolver.limitsFor(B.tenant.tenantId);
    for (const code of ['usage_tag_one', 'usage_tag_two'])
      await t.db.withTenant(B.tenant.tenantId, (tx) =>
        createTagDefinition(
          {
            tx,
            clock,
            registry,
            actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
            origin: 'user',
            plan: bPlan,
          },
          { code, label: `Label ${code}` },
        ),
      );

    const after = (await (await get(a)).json()) as Usage;
    expect({ limits: after.limits, whatsapp: after.whatsapp }).toEqual({
      limits: before.limits,
      whatsapp: before.whatsapp,
    });
    expect(limitOf(after, 'automation_actions_month')).toMatchObject({ used: 5, effective: 20 });
    expect(limitOf(after, 'locations').current).toBe(1);
    expect(limitOf(after, 'contact_tag_definitions').current).toBe(0);
    expect(after.whatsapp.by_category.transactional).toBe(2);

    // and B's own answer shows B's data, so the check above cannot pass by an empty answer
    const own = (await (await get(b)).json()) as Usage;
    expect(limitOf(own, 'automation_actions_month')).toMatchObject({ used: 30, effective: 30, warned: 100 });
    expect(limitOf(own, 'locations').current).toBe(3);
    expect(limitOf(own, 'contact_tag_definitions').current).toBe(2);
    expect(own.whatsapp.by_category).toMatchObject({ transactional: 7, marketing: 1, service: 4 });

    // the tenant comes from the session: naming the other tenant in the query changes nothing (refused or ignored)
    const sneaky = await get(a, `/v1/usage?tenant_id=${B.tenant.tenantId}`);
    if (sneaky.status === 200) {
      const s = (await sneaky.json()) as Usage;
      expect(limitOf(s, 'automation_actions_month').used).toBe(5);
    } else {
      expect(sneaky.status).toBe(400);
    }
  });

  it('is refused 403 without usage.view (and 401 without a session), while a holder of usage.view is answered', async () => {
    const w = await world('Perm', 20);
    const without = await cookieOf(w.tenant, ['locations.view', 'integrations.view']);
    const with_ = await cookieOf(w.tenant, ['usage.view']);
    const refused = await get(without);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBeTruthy();
    expect((await get(null)).status).toBe(401);
    expect((await get(with_)).status).toBe(200);
    // the contract carries the path (the oasdiff gate in GitHub CI sees it: new path and schemas, additive)
    expect(spec.paths['/v1/usage']?.get).toBeDefined();
  });

  it("a new tenant's Tenant admin role holds usage.view", async () => {
    const tn = await makeTenant(t.db, `Usage Template ${++seq}`, 'AE');
    await ensureTenantAdminRole(t.db, {
      tenantId: tn.tenantId,
      membershipId: tn.adminMembershipId as string,
      catalogue: platformPermissions(),
    });
    const r = await root.query(
      `select count(*)::int as n
         from iam.role_permission rp
         join iam.role_assignment ra on ra.role_id = rp.role_id and ra.tenant_id = rp.tenant_id
        where rp.tenant_id = $1 and rp.permission = 'usage.view' and ra.membership_id is not null`,
      [tn.tenantId],
    );
    expect(r.rows[0].n).toBeGreaterThanOrEqual(1);
  });
});

describe('criterion 4: no personal data in the notice, the work item or the audit row', () => {
  it('the e-mail facts, the work items and the audit data carry no tenant name, name or address (besides the to address)', async () => {
    const w = await world('Pii', 20);
    await act(w, 20); // 80, 95 and 100 notices all go
    await drain();
    expect(
      noticesFor(w)
        .map((m) => m.kind)
        .sort(),
    ).toEqual(['usage_100', 'usage_100', 'usage_80', 'usage_80', 'usage_95', 'usage_95']);
    const personal = [
      w.name,
      'Pii',
      ...[...w.admins, w.bystander].flatMap((e) => [e, e.split('@')[0] as string]),
    ];
    const clean = (what: string, text: string) => {
      for (const p of personal) expect(text, `${what} holds "${p}"`).not.toContain(p);
      expect(text, `${what} holds an address`).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]+/i);
    };
    // the e-mail: the facts hold the product, the limit, the percentage, the grace end and a link, never a person or a tenant
    for (const m of noticesFor(w)) {
      expect(typeof m.facts).toBe('object');
      expect(Object.keys(m.facts).length).toBeGreaterThan(0);
      clean(`${m.kind} facts`, JSON.stringify(m.facts));
    }
    // the work items of this tenant (every column; there is no free-form payload) and the notice Tasks
    const items = await root.query(`select * from platform.work_item where tenant_id = $1`, [
      w.tenant.tenantId,
    ]);
    expect(items.rows.some((r) => r.kind === USAGE_DAILY_NOTICE_KIND)).toBe(true); // the scan saw the daily item
    clean('work items', JSON.stringify(items.rows));
    const tasks = await root.query(`select * from task.task where tenant_id = $1`, [w.tenant.tenantId]);
    expect(tasks.rows.length).toBeGreaterThanOrEqual(1);
    clean('tasks', JSON.stringify(tasks.rows));
    // the audit rows of the usage notices: ids and codes only (and at least one exists)
    const audit = await root.query(
      `select action, data, actor_id, entity_id from platform.audit_log where tenant_id = $1 and action like 'usage.%'`,
      [w.tenant.tenantId],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);
    clean('audit', JSON.stringify(audit.rows));
  });
});

describe('the production wiring: a real engine run crossing a level queues the notice (composeRuntime)', () => {
  it('real workflow runs on the composed runtime queue the e-mail item at 80 %, again at 95 %, and arm the daily sweep at 100 %', async () => {
    // the composed runtime is what the API and the worker build: its engine's crossing must reach enqueueUsageLevelMail
    const runtime = composeRuntime(t.db, clock);
    const w = await world('Wiring', 10); // limit 10: 8 actions are 80 %, 9 are 90 % (no new level), 10 are 100 %
    const actor = { kind: 'membership' as const, id: '' };
    const m = await addStaffMember(t.db, keys, {
      tenantId: w.tenant.tenantId,
      email: `wiring-publisher-${++seq}@example.invalid`,
    });
    actor.id = m.membershipId;
    await grantPermissions(t.db, w.tenant.tenantId, actor, [
      'workflows.manage',
      'workflows.publish',
      'tasks.manage',
    ]);
    const catalogue = buildPermissionCatalogue();
    const deps = (tx: TenantTx) => ({
      access: createAccess({ tx, catalogue, actor, clock }),
      automation: runtime.automation,
    });
    const { id } = await t.db.withTenant(w.tenant.tenantId, (tx) =>
      createDraft(tx, deps(tx), clock, {
        name: `usage-wiring-${uuidv7()}`,
        triggerEvent: 'contact.created',
        definition: {
          steps: [
            { id: 's1', type: 'action', action: 'notify_staff', params: { notice: 'new_contact_alert' } },
          ],
        },
      }),
    );
    await t.db.withTenant(w.tenant.tenantId, (tx) =>
      publishDraft(tx, { clock, ...deps(tx), actor, correlationId: uuidv7() }, id),
    );
    const location = w.tenant.locationIds[0] as string;
    const rowsOf = async (kind: string): Promise<number> =>
      Number(
        (
          await root.query(
            `select count(*) as n from platform.work_item where tenant_id = $1 and kind = $2`,
            [w.tenant.tenantId, kind],
          )
        ).rows[0].n,
      );
    const used = async (): Promise<number> =>
      t.db.withTenant(w.tenant.tenantId, async (tx) =>
        Number(
          (
            await sql<{
              used: string;
            }>`select used::text as used from platform.usage_counter where name = ${AUTOMATION_ACTIONS}`.execute(
              tx.db,
            )
          ).rows[0]?.used ?? 0,
        ),
      );
    const oneRun = async () => {
      await t.db.withTenant(w.tenant.tenantId, (tx) =>
        createContact(
          {
            tx,
            clock,
            registry: runtime.registry,
            actor: { actorType: 'membership', actorId: m.membershipId, correlationId: uuidv7() },
            origin: 'user',
            events: { bus: runtime.bus },
          },
          { name: `Wiring Probe ${++seq}`, locationId: location },
        ),
      );
      // run everything the contact started (the event, the run, its action); the mail item may end dead here, because
      // the composed API runtime has no mailer: the point is that it was queued, in any state
      for (let i = 0; i < 50; i++) {
        const rounds = await Promise.all(
          POOLS.map((pool) =>
            new WorkerPool(t.db, runtime.registry, clock, {
              pool,
              workerId: `wiring-${pool}`,
              concurrency: 4,
            }).runOnce(),
          ),
        );
        if (rounds.every((r) => r.length === 0)) return;
      }
      throw new Error('queue did not drain');
    };

    for (let i = 0; i < 7; i++) await oneRun();
    expect(await used()).toBe(7); // the real engine counted each run's action
    expect(await rowsOf(USAGE_NOTICE_MAIL_KIND)).toBe(0); // 70 %: nothing queued
    expect(await rowsOf(USAGE_DAILY_NOTICE_KIND)).toBe(0);
    await oneRun(); // 8 of 10 = 80 %
    expect(await used()).toBe(8);
    expect(await rowsOf(USAGE_NOTICE_MAIL_KIND)).toBe(1);
    await oneRun(); // 9 of 10 = 90 %: no new level
    expect(await rowsOf(USAGE_NOTICE_MAIL_KIND)).toBe(1);
    expect(await rowsOf(USAGE_DAILY_NOTICE_KIND)).toBe(0);
    await oneRun(); // 10 of 10 = 100 %: the daily sweep is armed
    expect(await used()).toBe(10);
    expect(await rowsOf(USAGE_DAILY_NOTICE_KIND)).toBeGreaterThanOrEqual(1);
    expect(await rowsOf(USAGE_NOTICE_MAIL_KIND)).toBeGreaterThanOrEqual(1);
  });
});

// M11-08 (PADR-031, 021, 098): the tenant lifecycle commands: suspend, reactivate, extend, maintenance start and end.
// Written from the task's criteria (docs/build/TASKS-M11.md, M11-08) and the approved plan
// (.orchestration/M11-08/03-plan.md), BEFORE the migration or the code exist: every test is red until
// `src/platform/tenancy/lifecycle.ts`, platform.tenant.decision_due_on / maintenance_since and the restrictive
// `provisioner_lifecycle` policy exist. Real PostgreSQL 18, the real work pools and send path; synthetic data only
// (.invalid addresses, reserved phone range 97150000xxxx); time from the TestClock (it only moves forward, so the
// tests below run in time order and the day-30 test, which jumps months ahead, is last).
//
// Interfaces assumed (the plan names the pieces, not the signatures; see .orchestration/M11-08/05-tests.md):
//   src/platform/tenancy/lifecycle.ts exports
//     class TransitionRefused { code: 'illegal_transition' | 'clinic_phone_missing' | ... }
//     previewImpact(db, tenantId, clock) -> { remindersDueNext7Days, openConversations, queuedSends } (numbers only)
//     suspend(db, { tenantId, reason, operator, ticket, clock, registry })        active -> suspended
//     reactivate(db, { ...same })                                                  suspended -> active
//     extendSuspension(db, { ...same, days })                                      suspended -> suspended, decision_due_on += days
//     startMaintenance(db, { ...same }) / endMaintenance(db, { ...same })          active <-> maintenance
//     lifecycleKinds({ clock, registry: () => WorkRegistry, mailer, keys, appOrigin, notifyAdmins }): WorkKind[]
//        the notice work kind(s): admin_alert Task (title = notice code) + Mailer.sendAdminNotice kinds
//        tenant_suspended / tenant_reactivated / maintenance_started / maintenance_ended, to the tenant's administrators
//   reason, operator and ticket are short codes (letters, digits, . _ : -); a free-text reason is refused.
//   The audit row of a command carries data { operator, ticket, reason } (+ from/to for suspend and reactivate).
//   listDecisionDue (billing/renewal.ts) also lists suspended tenants whose decision_due_on is today or earlier.
//   "maintenance" is read as state = 'maintenance' OR mode = 'maintenance' (the schema has both a state check and a
//   `mode` column today; the plan's matrix names it as a state: the tests accept either representation).
//
// Criteria (docs/build/TASKS-M11.md, M11-08):
//   1. every illegal transition is refused (the command AND the database policy); every legal one: one audit row + reason
//   2. the preview shows counts only
//   3. after 30 days: on the decision-due list, nothing changes by itself, reminders still send
//   + suspend dates, clinic phone refusal, admin notices, maintenance, isolation (isolation of a new command)
// Not covered here: the CLI (tools/ops/tenant-lifecycle.ts, its dry run and --confirm), the --clinic-phone subcommand,
// the worker's daily `billing.decision_due` log line, behaviour inside maintenance (M11-09: 503 and held kinds).
// HTTP: no new route and no new Problem code, so the oasdiff gate has nothing to flag.

import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { lifecycleImpactPorts } from '../src/app/lifecycle-notices.ts';
import { addContactPoint, type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { ADMIN_ALERT_TASK_TYPE, createTask } from '../src/modules/task/commands.ts';
import { listDecisionDue } from '../src/platform/billing/renewal.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind, sendSweepKind } from '../src/platform/messaging/send.ts';
import { ensureTenantAdminRole, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import {
  endMaintenance,
  extendSuspension,
  lifecycleKinds,
  previewImpact,
  reactivate,
  startMaintenance,
  suspend,
  TransitionRefused,
} from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const CLINIC_PHONE = '+97145550142';
const OPERATOR = 'ops.handle';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Phase = 'provisioning' | 'active' | 'suspended' | 'maintenance' | 'offboarding' | 'deleted';
const PHASES: Phase[] = ['provisioning', 'active', 'suspended', 'maintenance', 'offboarding', 'deleted'];

const clock = new TestClock('2026-12-22T06:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const mail = new OutboxMailer();
let t: TestDb;
let keys: IdentityKeys;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
let ticketSeq = 0;
let phone = 7000;

// ---- the send path (as test/suspension.test.ts builds it): the only fake is the consent port -----------------------------
const sims = new Map<string, SimulatedChannel>();
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({ clock, destination: { write: () => true } as never }),
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
  consent: { canSend: async () => true },
  locations: {
    connectionForLocation: async (tx: TenantTx, locationId: string) =>
      (
        await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        )
      ).rows[0]?.connection_id,
  },
  outbox: {
    keep: async (_tx: TenantTx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outbox.set(attemptId, p);
    },
    load: async (_tx: TenantTx, attemptId: string) => {
      const p = outbox.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
    discard: async (_tx: TenantTx, attemptId: string) => {
      outbox.delete(attemptId);
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
  stepStillValid: async () => true,
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
registry.register(sendKind(sendDeps));
registry.register(sendSweepKind(sendDeps));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  root = await t.raw('postgres');
  for (const kind of lifecycleKinds({
    clock,
    registry: () => registry,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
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
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  // a test starts clean: nothing left ready from an earlier one can be claimed by the next
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

// ---- worlds ---------------------------------------------------------------------------------------------------------------
interface World {
  tenant: Tenant;
  tenantId: string;
  name: string;
  locationId: string;
  /** two tenant administrators (the system Tenant admin role): the people a lifecycle notice goes to */
  admins: string[];
  /** a member without the admin role: must never be told */
  bystander: string;
  connection?: string;
  channel?: SimulatedChannel;
}

async function world(label: string, o: { clinicPhone?: string | null } = {}): Promise<World> {
  const n = ++seq;
  const name = `Lifecycle ${label} ${n} Clinic`;
  const tenant = await makeTenant(t.db, name, 'AE');
  const make = async (who: string) => {
    const email = `life-${label.toLowerCase().replace(/\W/g, '')}-${who}-${n}@example.invalid`;
    const m = await addStaffMember(t.db, keys, { tenantId: tenant.tenantId, email });
    return { email, membershipId: m.membershipId };
  };
  const admins: string[] = [];
  for (const who of ['admin1', 'admin2']) {
    const a = await make(who);
    await ensureTenantAdminRole(t.db, {
      tenantId: tenant.tenantId,
      membershipId: a.membershipId,
      catalogue: platformPermissions(),
    });
    admins.push(a.email);
  }
  const by = await make('bystander');
  await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: by.membershipId }, [
    'locations.view',
  ]);
  const locationId = (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow(),
    )
  ).id;
  // the clinic phone is a setting an operator tool writes as the provisioning role; here the owner role stands in
  const phoneValue = o.clinicPhone === undefined ? CLINIC_PHONE : o.clinicPhone;
  await root.query('update platform.tenant set clinic_phone = $1 where id = $2', [
    phoneValue,
    tenant.tenantId,
  ]);
  return { tenant, tenantId: tenant.tenantId, name, locationId, admins, bystander: by.email };
}

/** the world plus a WhatsApp connection with an approved transactional template, so the real send path can run */
async function sendWorld(label: string): Promise<World & { connection: string; channel: SimulatedChannel }> {
  const w = await world(label);
  const channel = createSimulatedChannel({ clock });
  const { connection } = await t.db.withConnector(w.tenantId, async (tx) => {
    const rid = await connectRoute(tx, 'gallabox', `digest-life-${seq}-${uuidv7()}`);
    const id = await createWhatsAppConnection(tx, {
      routeId: rid,
      phoneNumberId: `pn_life_${seq}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_life_${seq}`.slice(0, 60),
    });
    return { connection: id };
  });
  sims.set(connection, channel);
  await t.db.withTenant(w.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${w.locationId})`.execute(tx.db);
    channel.controls.setTemplate({
      providerTemplateId: 'tp_appointment_reminder',
      name: 'appointment_reminder',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await registerTemplate(
      tx,
      {
        connection_id: connection,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
  });
  return Object.assign(w, { connection, channel });
}

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function patient(w: World, name: string) {
  const digits = `97150000${phone++}`;
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name, locationId: w.locationId });
    const pt = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${digits}` });
    return { contactId: c.id, pointId: pt.id, digits, name };
  });
}
function request(
  w: World,
  p: { contactId: string; pointId: string; digits: string },
  extra: { notBefore?: Date } = {},
) {
  return t.db.withTenant(w.tenantId, (tx) =>
    send.requestSend(tx, {
      category: 'transactional',
      locationId: w.locationId,
      contactId: p.contactId,
      contactPointId: p.pointId,
      senderKey: p.digits,
      to: { kind: 'phone', digits: p.digits },
      content: {
        kind: 'template',
        templateName: 'appointment_reminder',
        language: 'en',
        bodyValues: { name: 'Synthetic' },
      },
      ...extra,
    } as never),
  );
}
const templatesSent = (w: World) =>
  (w.channel?.controls.messages ?? [])
    .map((m) => m.request.content)
    .filter((c) => c.kind === 'template')
    .map((c) => (c.kind === 'template' ? c.templateName : ''));

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, { pool, workerId: `life-${pool}`, concurrency: 4 }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

// ---- the tenant row, placed and read as the owner (a fixture); the commands are what the tests exercise ----------------
interface Row {
  state: string;
  mode: string;
  suspended_at: Date | null;
  decision_due_on: string | null;
  maintenance_since: Date | null;
  state_changed_at: Date;
}
const rowOf = async (id: string): Promise<Row> =>
  (
    await root.query(
      `select state, mode, suspended_at, decision_due_on::text as decision_due_on, maintenance_since, state_changed_at
         from platform.tenant where id = $1`,
      [id],
    )
  ).rows[0] as Row;
const phaseOf = async (id: string): Promise<Phase> => {
  const r = await rowOf(id);
  return (r.state === 'maintenance' || r.mode === 'maintenance' ? 'maintenance' : r.state) as Phase;
};
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
async function place(id: string, phase: Phase): Promise<void> {
  const now = clock.now();
  if (phase === 'maintenance') {
    try {
      await root.query(
        "update platform.tenant set state = 'maintenance', mode = 'normal', suspended_at = null, decision_due_on = null, maintenance_since = $1, state_changed_at = $1 where id = $2",
        [now, id],
      );
      return;
    } catch {
      // the state check does not name 'maintenance': the schema's `mode` column carries it instead
      await root.query(
        "update platform.tenant set state = 'active', mode = 'maintenance', suspended_at = null, decision_due_on = null, maintenance_since = $1, state_changed_at = $1 where id = $2",
        [now, id],
      );
      return;
    }
  }
  await root.query(
    `update platform.tenant set state = $2, mode = 'normal', suspended_at = $3, decision_due_on = $4,
            maintenance_since = null, state_changed_at = $1 where id = $5`,
    [
      now,
      phase,
      phase === 'suspended' ? now : null,
      phase === 'suspended' ? dayOf(new Date(now.getTime() + 30 * DAY)) : null,
      id,
    ],
  );
}

// ---- the commands, called the way the operator tool calls them ---------------------------------------------------------------
type Command = 'suspend' | 'reactivate' | 'extend' | 'startMaintenance' | 'endMaintenance';
const LEGAL_FROM: Record<Command, Phase> = {
  suspend: 'active',
  reactivate: 'suspended',
  extend: 'suspended',
  startMaintenance: 'active',
  endMaintenance: 'maintenance',
};
const nextTicket = () => `OPS-5008-${++ticketSeq}`;
function call(
  name: Command,
  tenantId: string,
  over: { ticket?: string; reason?: string; operator?: string; days?: number } = {},
) {
  const input = {
    tenantId,
    reason: over.reason ?? 'non_payment',
    operator: over.operator ?? OPERATOR,
    ticket: over.ticket ?? nextTicket(),
    clock,
    registry,
  };
  switch (name) {
    case 'suspend':
      return suspend(t.db, input);
    case 'reactivate':
      return reactivate(t.db, input);
    case 'extend':
      return extendSuspension(t.db, { ...input, days: over.days ?? 10 });
    case 'startMaintenance':
      return startMaintenance(t.db, input);
    case 'endMaintenance':
      return endMaintenance(t.db, input);
  }
}
/** M12-02c: the first half of an opening leaves this row besides the command's own one, so that no load begins in between */
const OPENING_MARK = 'tenant.reopening';
const marksOf = async (tenantId: string) =>
  (
    await root.query(
      `select data->>'ticket' as ticket from platform.audit_log where tenant_id = $1 and action = $2`,
      [tenantId, OPENING_MARK],
    )
  ).rows.map((x) => x.ticket);
/** the audit rows of the command itself: found by its ticket, which no other command carries */
const auditsOf = async (tenantId: string, ticket: string) =>
  (
    await root.query(
      `select action, actor_type, data from platform.audit_log where tenant_id = $1 and data->>'ticket' = $2 and action <> $3`,
      [tenantId, ticket, OPENING_MARK],
    )
  ).rows as { action: string; actor_type: string; data: Record<string, unknown> }[];
const allOpsAudits = async (tenantId: string) =>
  Number(
    (
      await root.query(
        `select count(*)::int as n from platform.audit_log where tenant_id = $1 and data ? 'ticket' and action <> $2`,
        [tenantId, OPENING_MARK],
      )
    ).rows[0].n,
  );
const noticesTo = (addresses: string[], kind?: string) =>
  mail.adminNotices.filter(
    (m) => addresses.includes(m.to) && (kind === undefined || String(m.kind) === kind),
  );
const alertTasks = async (w: World, code: string): Promise<number> =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{ n: string }>`select count(*) as n from task.task
                                  where type_code = ${ADMIN_ALERT_TASK_TYPE} and title = ${code}`.execute(
          tx.db,
        )
      ).rows[0]?.n,
    ),
  );

// ====================================================================================================================
describe('criterion 1: the transition matrix', () => {
  it('every illegal transition is refused by the command (illegal_transition), changing nothing and writing nothing', async () => {
    const w = await world('MatrixCmd');
    let refused = 0;
    for (const command of Object.keys(LEGAL_FROM) as Command[]) {
      for (const from of PHASES) {
        if (from === LEGAL_FROM[command]) continue;
        await place(w.tenantId, from);
        const before = await rowOf(w.tenantId);
        const noticesBefore = mail.adminNotices.length;
        const ticket = nextTicket();
        await expect(call(command, w.tenantId, { ticket }), `${command} from ${from}`).rejects.toMatchObject({
          code: 'illegal_transition',
        });
        await expect(call(command, w.tenantId, { ticket }), `${command} from ${from}`).rejects.toBeInstanceOf(
          TransitionRefused,
        );
        expect(await rowOf(w.tenantId), `${command} from ${from}: the row`).toEqual(before);
        expect(await auditsOf(w.tenantId, ticket), `${command} from ${from}: no audit row`).toHaveLength(0);
        await drain();
        expect(mail.adminNotices.length, `${command} from ${from}: no notice`).toBe(noticesBefore);
        refused++;
      }
    }
    expect(refused).toBe(25); // 5 commands x 5 illegal starting phases: the loop did not skip anything

    // the same tenant, in the one phase each command allows, is NOT refused: the matrix is not "refuse everything"
    for (const command of Object.keys(LEGAL_FROM) as Command[]) {
      await place(w.tenantId, LEGAL_FROM[command]);
      await expect(
        call(command, w.tenantId),
        `${command} from ${LEGAL_FROM[command]}`,
      ).resolves.toBeDefined();
    }
  });

  it('the database refuses every illegal transition through the provisioner role, and allows the legal ones (the policy is the second path)', async () => {
    const w = await world('MatrixDb');
    const states = ['provisioning', 'active', 'suspended', 'offboarding', 'deleted'] as const;
    const legal = new Set(['provisioning>active', 'active>suspended', 'suspended>active']);
    const viaProvisioner = async (to: string): Promise<'updated' | 'zero_rows' | 'refused'> => {
      try {
        const n = await t.db.withProvisioner(w.tenantId, async (tx) => {
          const r = await sql`update platform.tenant set state = ${to}, state_changed_at = ${clock.now()}
                               where id = ${w.tenantId} returning id`.execute(tx.db);
          return r.rows.length;
        });
        return n === 1 ? 'updated' : 'zero_rows';
      } catch {
        return 'refused';
      }
    };
    let illegal = 0;
    for (const from of states) {
      for (const to of states) {
        if (from === to) continue;
        await place(w.tenantId, from);
        const outcome = await viaProvisioner(to);
        if (legal.has(`${from}>${to}`)) {
          expect(outcome, `${from} > ${to} is legal`).toBe('updated');
          expect((await rowOf(w.tenantId)).state).toBe(to);
        } else {
          // the restrictive policy: an update that fails WITH CHECK errors; one the USING clause hides changes 0 rows
          expect(['zero_rows', 'refused'], `${from} > ${to} is illegal`).toContain(outcome);
          expect((await rowOf(w.tenantId)).state, `${from} > ${to} left the row alone`).toBe(from);
          illegal++;
        }
      }
    }
    expect(illegal).toBe(17); // 20 ordered pairs of distinct states, 3 legal
    // an extension (suspended stays suspended, the date moves) is the one same-state update the policy admits
    await place(w.tenantId, 'suspended');
    const moved = await t.db.withProvisioner(
      w.tenantId,
      async (tx) =>
        (
          await sql`update platform.tenant set decision_due_on = ${'2027-03-01'}::date where id = ${w.tenantId} returning id`.execute(
            tx.db,
          )
        ).rows.length,
    );
    expect(moved).toBe(1);
    expect((await rowOf(w.tenantId)).decision_due_on).toBe('2027-03-01');

    // the mode pairs: maintenance only from and back to active; never with a suspension, never with a state change
    const viaProvisionerSet = async (set: { state: string; mode: string }): Promise<boolean> => {
      try {
        const n = await t.db.withProvisioner(w.tenantId, async (tx) => {
          const r = await sql`update platform.tenant set state = ${set.state}, mode = ${set.mode}
                               where id = ${w.tenantId} returning id`.execute(tx.db);
          return r.rows.length;
        });
        return n === 1;
      } catch {
        return false;
      }
    };
    const modeOf = async (): Promise<string> =>
      (await root.query<{ mode: string }>('select mode from platform.tenant where id = $1', [w.tenantId]))
        .rows[0]?.mode ?? 'missing';
    await place(w.tenantId, 'suspended');
    expect(
      await viaProvisionerSet({ state: 'suspended', mode: 'maintenance' }),
      'suspended > maintenance',
    ).toBe(false);
    expect(
      await viaProvisionerSet({ state: 'active', mode: 'maintenance' }),
      'suspended > active + maintenance',
    ).toBe(false);
    expect(await modeOf()).toBe('normal');
    await place(w.tenantId, 'active');
    expect(
      await viaProvisionerSet({ state: 'suspended', mode: 'maintenance' }),
      'active > suspended + maintenance',
    ).toBe(false);
    expect(await viaProvisionerSet({ state: 'active', mode: 'maintenance' }), 'active > maintenance').toBe(
      true,
    );
    expect(
      await viaProvisionerSet({ state: 'suspended', mode: 'maintenance' }),
      'maintenance > suspended',
    ).toBe(false);
    expect(
      await viaProvisionerSet({ state: 'suspended', mode: 'normal' }),
      'maintenance > suspended + normal',
    ).toBe(false);
    expect(await modeOf()).toBe('maintenance');
    expect(await viaProvisionerSet({ state: 'active', mode: 'normal' }), 'maintenance > active').toBe(true);
  });

  it('every legal command writes exactly one audit row with the operator, ticket and reason code; a free-text reason or operator is refused', async () => {
    const w = await world('Audit');
    const steps: { command: Command; reason: string; from?: string; to?: string }[] = [
      { command: 'suspend', reason: 'non_payment', from: 'active', to: 'suspended' },
      { command: 'extend', reason: 'payment_promised' },
      { command: 'reactivate', reason: 'paid', from: 'suspended', to: 'active' },
      { command: 'startMaintenance', reason: 'upgrade' },
      { command: 'endMaintenance', reason: 'upgrade_done' },
    ];
    const actions = new Set<string>();
    for (const s of steps) {
      const ticket = nextTicket();
      await call(s.command, w.tenantId, { ticket, reason: s.reason });
      const rows = await auditsOf(w.tenantId, ticket);
      expect(rows, s.command).toHaveLength(1);
      expect(rows[0]?.data, s.command).toMatchObject({ operator: OPERATOR, ticket, reason: s.reason });
      if (s.from) expect(rows[0]?.data, s.command).toMatchObject({ from: s.from, to: s.to });
      // ids, numbers and short codes only (PADR-053): nothing with a space, a name or a phone
      for (const v of Object.values(rows[0]?.data ?? {}))
        if (typeof v === 'string') expect(v, s.command).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
      expect(await marksOf(w.tenantId), s.command).toEqual(s.command === 'endMaintenance' ? [ticket] : []);
      actions.add(rows[0]?.action ?? '');
    }
    expect(actions.size, 'each command has its own audit action').toBe(5);
    expect(await allOpsAudits(w.tenantId)).toBe(5);
    expect(await phaseOf(w.tenantId)).toBe('active');
    await drain();

    // negative: free text in the reason or a bad operator handle is refused before anything is written
    const before = await rowOf(w.tenantId);
    await expect(
      call('suspend', w.tenantId, { reason: 'Amal Test called from +971500000001 about the bill' }),
    ).rejects.toThrow();
    await expect(call('suspend', w.tenantId, { operator: 'ops handle with spaces' })).rejects.toThrow();
    await expect(call('suspend', w.tenantId, { reason: '' })).rejects.toThrow();
    expect(await rowOf(w.tenantId)).toEqual(before);
    expect(await allOpsAudits(w.tenantId)).toBe(5);
  });
});

describe('suspend, extend and reactivate: the dates', () => {
  it('suspend sets suspended_at to now and decision_due_on to +30 days; extend moves the date; reactivate clears both', async () => {
    const w = await world('Dates');
    const t0 = clock.now();
    await call('suspend', w.tenantId);
    let r = await rowOf(w.tenantId);
    expect(r.state).toBe('suspended');
    expect(r.suspended_at).toEqual(t0);
    expect(r.decision_due_on).toBe(dayOf(new Date(t0.getTime() + 30 * DAY))); // 2027-01-21
    expect(r.state_changed_at).toEqual(t0);

    clock.advance(2 * DAY);
    await call('extend', w.tenantId, { days: 14 });
    r = await rowOf(w.tenantId);
    expect(r.state, 'extending is not reactivating').toBe('suspended');
    expect(r.suspended_at, 'the suspension began when it began').toEqual(t0);
    expect(r.decision_due_on).toBe(dayOf(new Date(t0.getTime() + 44 * DAY))); // the old date + 14

    // a bad number of days changes nothing
    for (const days of [0, -3, 1.5, Number.NaN])
      await expect(call('extend', w.tenantId, { days }), `days ${days}`).rejects.toThrow();
    expect((await rowOf(w.tenantId)).decision_due_on).toBe(dayOf(new Date(t0.getTime() + 44 * DAY)));

    await call('reactivate', w.tenantId);
    r = await rowOf(w.tenantId);
    expect(r.state).toBe('active');
    expect(r.suspended_at).toBeNull();
    expect(r.decision_due_on, 'a stale date would put an active tenant on the list').toBeNull();

    // a second suspension starts its own 30 days from its own start
    const t1 = clock.now();
    await call('suspend', w.tenantId);
    r = await rowOf(w.tenantId);
    expect(r.suspended_at).toEqual(t1);
    expect(r.decision_due_on).toBe(dayOf(new Date(t1.getTime() + 30 * DAY)));
    await call('reactivate', w.tenantId);
  });

  it('suspend is refused clinic_phone_missing without a clinic phone: nothing changes, nobody is told; with a phone it goes through', async () => {
    const w = await world('NoPhone', { clinicPhone: null });
    const before = await rowOf(w.tenantId);
    const ticket = nextTicket();
    await expect(call('suspend', w.tenantId, { ticket })).rejects.toMatchObject({
      code: 'clinic_phone_missing',
    });
    await drain();
    expect(await rowOf(w.tenantId)).toEqual(before);
    expect(await auditsOf(w.tenantId, ticket)).toHaveLength(0);
    expect(noticesTo(w.admins)).toHaveLength(0);

    // control: the same tenant with a clinic phone is suspended (so the refusal was the phone, not something else)
    await root.query('update platform.tenant set clinic_phone = $1 where id = $2', [
      CLINIC_PHONE,
      w.tenantId,
    ]);
    await call('suspend', w.tenantId);
    expect(await phaseOf(w.tenantId)).toBe('suspended');
  });
});

describe('criterion 2: the impact preview shows counts only', () => {
  it('returns three numbers (reminders due in 7 days, open conversations, queued sends), no names or phones, and writes nothing', async () => {
    const w = await sendWorld('Preview');
    const empty = await world('PreviewEmpty');
    const p = await patient(w, 'Amal Previewtest');
    await request(w, p, { notBefore: new Date(clock.now().getTime() + 3 * DAY) }); // a reminder due within 7 days
    await request(w, p, { notBefore: new Date(clock.now().getTime() + 10 * DAY) }); // queued, but not within 7 days
    // requestSend queues a transactional send as due now whatever notBefore says, so place the second item 10 days out
    // the way a reminder scheduled for a later appointment sits in the queue
    await t.db.withTenant(w.tenantId, async (tx) => {
      const later =
        await sql`update platform.work_item set not_before = ${new Date(clock.now().getTime() + 10 * DAY)}
                    where id = (select id from platform.work_item where kind = 'messaging.send'
                                order by created_at desc, id desc limit 1)`.execute(tx.db);
      expect(later.numAffectedRows).toBe(1n);
    });
    await t.db.withTenant(w.tenantId, async (tx) => {
      for (const status of ['open', 'open', 'closed'])
        await sql`insert into conversation.conversation
                    (channel, identity_state, location_id, status, created_at, updated_at)
                  values ('whatsapp', 'held_for_staff', ${w.locationId}, ${status}, ${clock.now()}, ${clock.now()})`.execute(
          tx.db,
        );
    });
    const stateBefore = await rowOf(w.tenantId);
    const auditsBefore = await allOpsAudits(w.tenantId);

    const preview = await previewImpact(t.db, w.tenantId, clock, lifecycleImpactPorts);
    expect(preview).toEqual({ remindersDueNext7Days: 1, openConversations: 2, queuedSends: 2 });
    // counts only: every value is a plain number, and nothing a person could be named by is anywhere in the answer
    for (const v of Object.values(preview)) expect(typeof v).toBe('number');
    const text = JSON.stringify(preview);
    for (const secret of [p.name, p.digits, w.name, CLINIC_PHONE, w.admins[0] as string])
      expect(text).not.toContain(secret);

    // reading the preview changed nothing, and it is per tenant: a tenant with nothing queued reads zeros
    expect(await rowOf(w.tenantId)).toEqual(stateBefore);
    expect(await allOpsAudits(w.tenantId)).toBe(auditsBefore);
    expect(await previewImpact(t.db, empty.tenantId, clock, lifecycleImpactPorts)).toEqual({
      remindersDueNext7Days: 0,
      openConversations: 0,
      queuedSends: 0,
    });
  });
});

describe('tenant administrators are told', () => {
  it('suspend and reactivate each create ONE admin_alert Task and mail every administrator once; the bystander and the clinic phone are never in a notice', async () => {
    const w = await world('Notices');
    await call('suspend', w.tenantId);
    await drain();
    await drain(); // a second pass finds nothing more to send: each notice goes once
    expect(
      noticesTo(w.admins, 'tenant_suspended')
        .map((m) => m.to)
        .sort(),
    ).toEqual([...w.admins].sort());
    expect(noticesTo(w.admins, 'tenant_reactivated')).toHaveLength(0);
    expect(await alertTasks(w, 'tenant_suspended')).toBe(1);

    await call('reactivate', w.tenantId);
    await drain();
    expect(
      noticesTo(w.admins, 'tenant_reactivated')
        .map((m) => m.to)
        .sort(),
    ).toEqual([...w.admins].sort());
    expect(noticesTo(w.admins, 'tenant_suspended'), 'the earlier notice is not sent again').toHaveLength(2);
    expect(await alertTasks(w, 'tenant_reactivated')).toBe(1);

    // the member without the admin role was never told (the test cannot pass by mailing everybody)
    expect(noticesTo([w.bystander])).toHaveLength(0);
    // a notice carries no tenant name and no phone
    for (const m of noticesTo(w.admins)) {
      const text = JSON.stringify(m.facts);
      expect(text).not.toContain(w.name);
      expect(text).not.toContain(CLINIC_PHONE.slice(1));
    }
  });
});

describe('maintenance start and end', () => {
  it('start puts the tenant in maintenance, end brings it back to active; each writes one audit row and tells the administrators once', async () => {
    const w = await world('Maint');
    const t0 = clock.now();
    const startTicket = nextTicket();
    await call('startMaintenance', w.tenantId, { ticket: startTicket, reason: 'upgrade' });
    expect(await phaseOf(w.tenantId)).toBe('maintenance');
    expect((await rowOf(w.tenantId)).maintenance_since).toEqual(t0);
    expect(await auditsOf(w.tenantId, startTicket)).toHaveLength(1);
    // maintenance is not suspension: no suspension dates
    expect((await rowOf(w.tenantId)).suspended_at).toBeNull();
    expect((await rowOf(w.tenantId)).decision_due_on).toBeNull();

    clock.advance(HOUR);
    const endTicket = nextTicket();
    await call('endMaintenance', w.tenantId, { ticket: endTicket, reason: 'upgrade_done' });
    const r = await rowOf(w.tenantId);
    expect(await phaseOf(w.tenantId)).toBe('active');
    expect(r.maintenance_since).toBeNull();
    expect(await auditsOf(w.tenantId, endTicket)).toHaveLength(1);
    await drain();
    await drain();
    // no start notice (M11-08 review): a Task written during maintenance would land in a tenant being restored; the
    // maintenance banner tells the administrators instead. The end notice is sent once it has reopened
    expect(noticesTo(w.admins, 'maintenance_started')).toHaveLength(0);
    expect(
      noticesTo(w.admins, 'maintenance_ended')
        .map((m) => m.to)
        .sort(),
    ).toEqual([...w.admins].sort());
    expect(noticesTo([w.bystander])).toHaveLength(0);
  });
});

describe('isolation: a command on tenant B never touches tenant A', () => {
  it("B's suspend, extend, reactivate and maintenance leave A's row, audit log, notices and Tasks alone; B sees its own; a tenant cannot suspend itself", async () => {
    const a = await world('IsoA');
    const b = await world('IsoB');
    await call('suspend', a.tenantId); // A is itself suspended: its dates are what B's commands must not move
    await drain();
    const aRow = await rowOf(a.tenantId);
    const aAudits = await allOpsAudits(a.tenantId);
    const aNotices = noticesTo(a.admins).length;
    const aTasks = await alertTasks(a, 'tenant_suspended');
    expect(aAudits).toBe(1);
    expect(aNotices).toBe(2);

    clock.advance(HOUR);
    const bTickets: string[] = [];
    for (const command of [
      'suspend',
      'extend',
      'reactivate',
      'startMaintenance',
      'endMaintenance',
    ] as const) {
      const ticket = nextTicket();
      bTickets.push(ticket);
      await call(command, b.tenantId, { ticket });
    }
    await drain();

    expect(await rowOf(a.tenantId), "A's row").toEqual(aRow);
    expect(await allOpsAudits(a.tenantId), "A's audit rows").toBe(aAudits);
    expect(noticesTo(a.admins), "A's notices").toHaveLength(aNotices);
    expect(await alertTasks(a, 'tenant_suspended'), "A's Tasks").toBe(aTasks);
    expect(await alertTasks(a, 'tenant_reactivated')).toBe(0);
    // B's own data is there (so none of the above passed by seeing nothing)
    expect(await allOpsAudits(b.tenantId)).toBe(5);
    for (const ticket of bTickets) expect(await auditsOf(b.tenantId, ticket)).toHaveLength(1);
    expect(noticesTo(b.admins, 'tenant_suspended')).toHaveLength(2);
    expect(noticesTo(b.admins, 'tenant_reactivated')).toHaveLength(2);
    expect(noticesTo(b.admins, 'maintenance_ended')).toHaveLength(2);
    expect(await alertTasks(b, 'tenant_suspended')).toBe(1);
    // none of B's notices went to A's people, and none of A's to B's
    expect(noticesTo(a.admins, 'tenant_reactivated')).toHaveLength(0);
    expect(noticesTo(b.admins).length).toBeGreaterThan(0);

    // the application role (a tenant's own session) cannot change its own tenant's state
    await expect(
      t.db.withTenant(b.tenantId, async (tx) => {
        await sql`update platform.tenant set state = 'suspended' where id = ${b.tenantId}`.execute(tx.db);
      }),
    ).rejects.toThrow();
    expect(await phaseOf(b.tenantId)).toBe('active');
  });
});

describe('criterion 3: after 30 days nothing changes by itself, and reminders still send', () => {
  it('a suspended tenant is on the decision-due list from day 30, stays suspended with its dates untouched, and a transactional reminder is still sent', async () => {
    clock.set(new Date('2027-06-01T06:00:00Z')); // later than every test above: the clock only moves forward
    const w = await sendWorld('Day30');
    const active = await world('Day30Active'); // never suspended: must never be listed
    const reactivated = await world('Day30Back'); // suspended then reactivated: its date is cleared, not listed
    const p = await patient(w, 'Amal Daythirty');
    await call('suspend', reactivated.tenantId);
    await call('reactivate', reactivated.tenantId);
    const suspendedAt = clock.now();
    await call('suspend', w.tenantId);
    const afterSuspend = await rowOf(w.tenantId);
    expect(afterSuspend.decision_due_on).toBe(dayOf(new Date(suspendedAt.getTime() + 30 * DAY)));
    const listed = async () => (await listDecisionDue(t.db, clock)).map((r) => r.tenantId);

    // day 29: not yet (the list is not "every suspended tenant")
    clock.set(new Date(suspendedAt.getTime() + 29 * DAY));
    expect(await listed()).not.toContain(w.tenantId);

    // day 30 and beyond: listed
    clock.set(new Date(suspendedAt.getTime() + 30 * DAY));
    expect(await listed()).toContain(w.tenantId);
    clock.set(new Date(suspendedAt.getTime() + 45 * DAY));
    const due = await listed();
    expect(due).toContain(w.tenantId);
    expect(due).not.toContain(active.tenantId);
    expect(due).not.toContain(reactivated.tenantId);

    // nothing changed by itself: the workers ran, the list was read, the state and dates are exactly as set
    await drain();
    const after = await rowOf(w.tenantId);
    expect(after.state).toBe('suspended');
    expect(after.suspended_at).toEqual(afterSuspend.suspended_at);
    expect(after.decision_due_on).toBe(afterSuspend.decision_due_on);
    expect(after.state_changed_at).toEqual(afterSuspend.state_changed_at);

    // and a transactional reminder queued on day 45 of the suspension still goes to the patient
    await request(w, p);
    await drain();
    expect(templatesSent(w)).toEqual(['appointment_reminder']);
    expect((await rowOf(w.tenantId)).state).toBe('suspended');

    // an extension takes it off the list again (a person decided; the list follows the date)
    await call('extend', w.tenantId, { days: 60 });
    expect(await listed()).not.toContain(w.tenantId);
  });
});

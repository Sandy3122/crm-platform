// Test support for M16-08c part 1 (automation actions that change a lead): one lab with the REAL production wiring
// (`composeRuntime` for publishing, `composeWorkerRuntime` for running), a tenant per test, leads made through the real
// commands, and plain readers that look at the tables as the owner role. Synthetic data only.
//
// Nothing here knows the code the builder writes except what the plan names: the action kinds `change_field`,
// `change_stage`, `change_location`, `assign`, their params, and the trigger event `inquiry.stage_changed`.

import type pg from 'pg';
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { composeWorkerRuntime } from '../../src/app/worker.ts';
import { type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  listLostReasons,
  listStages,
  moveStage,
  updateInquiry,
} from '../../src/modules/inquiry/index.ts';
import type { ActionRequest, WorkflowDefinition } from '../../src/platform/automation/engine.ts';
import { createDraft, publishDraft } from '../../src/platform/automation/lifecycle.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../../src/platform/config/index.ts';
import type { TenantTx } from '../../src/platform/db/index.ts';
import {
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
  type NewFieldDefinition,
} from '../../src/platform/fields/index.ts';
import { ProblemError } from '../../src/platform/http/problems.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { setChatLeads } from '../../src/platform/messaging/chat-leads.ts';
import { createAccess, Grants } from '../../src/platform/policy/index.ts';
import type { Runtime } from '../../src/platform/runtime/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { grantPermissions } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { testKeys } from './identity.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
export type Actor = { kind: 'membership'; id: string };
export type Json = Record<string, unknown>;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;

const catalogue = buildPermissionCatalogue();
export const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);

/** What a person who may publish lead automations holds. NOT `contacts.view`, NOT `sensitive_data.view`. */
export const FULL = [
  'workflows.manage',
  'workflows.publish',
  'tasks.manage',
  'inquiries.manage',
  'inquiries.view',
  'locations.view',
];

export interface Lab {
  t: TestDb;
  clock: TestClock;
  api: Runtime;
  worker: Runtime;
  root: pg.Client;
  logLines: string[];
  dispose(): Promise<void>;
}

export async function startLab(at = '2026-12-14T09:00:00Z'): Promise<Lab> {
  const clock = new TestClock(at);
  const t = await createTestDb({ appPoolSize: 12 });
  const logLines: string[] = [];
  const logger = createLogger({
    clock,
    destination: {
      write: (l: string) => {
        logLines.push(l);
        return true;
      },
    } as never,
  });
  const api = composeRuntime(t.db, clock);
  const worker = composeWorkerRuntime({ config: config(), db: t.db, clock, logger });
  const root = await t.raw('postgres');
  return { t, clock, api, worker, root, logLines, dispose: async () => t.dispose() };
}

/** 'accepted', or the first `{ field, code }` the refusal names. Any other error is rethrown. */
export const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted' as const,
    (e: unknown) => {
      if (!(e instanceof ProblemError)) throw e;
      return (e.extra?.errors?.[0] ?? { code: e.code }) as { field?: string; code: string };
    },
  );

export const step = (id: string, action: string, params: Record<string, string> = {}): Json => ({
  id,
  type: 'action',
  action,
  params,
});
export const wait = (id: string, durationMs: number): Json => ({ id, type: 'wait', durationMs });
export const steps = (...s: Json[]): WorkflowDefinition => ({ steps: s }) as unknown as WorkflowDefinition;

/** The params of each action, as the plan names them (`docs`: m16-08c-plan.md section 2). One place to change. */
export const P = {
  field: (f: FieldDefinition, value: string, extra: Record<string, string> = {}) => ({
    field: catalogueId(f),
    from: 'value',
    value,
    ...extra,
  }),
  stage: (stageId: string, extra: Record<string, string> = {}) => ({ stage_id: stageId, ...extra }),
  location: (locationId: string) => ({ location_id: locationId }),
  person: (membershipId: string, extra: Record<string, string> = {}) => ({
    membership_id: membershipId,
    ...extra,
  }),
};

export interface LeadRow {
  id: string;
  stage_id: string;
  stage_key: string;
  outcome: string;
  outcome_reason: string | null;
  outcome_workflow_id: string | null;
  outcome_workflow_version: number | null;
  lost_reason_id: string | null;
  location_id: string;
  assignee_membership_id: string | null;
  custom_values: Record<string, unknown>;
  version: number;
  last_activity_at: Date;
  contact_id: string;
}

export class World {
  stages = new Map<string, string>();
  reasons = new Map<string, string>();
  fields = new Map<string, FieldDefinition>();
  loc2 = '';
  admin!: Actor;
  seq = 0;
  readonly lab: Lab;
  readonly tenant: Tenant;
  constructor(lab: Lab, tenant: Tenant) {
    this.lab = lab;
    this.tenant = tenant;
  }
  get t() {
    return this.lab.t;
  }
  get clock() {
    return this.lab.clock;
  }
  get root() {
    return this.lab.root;
  }
  get loc1() {
    return this.tenant.locationIds[0] as string;
  }
  stage = (key: string) => this.stages.get(key) as string;
  reason = (key: string) => this.reasons.get(key) as string;
  field = (key: string) => this.fields.get(key) as FieldDefinition;

  inTenant<R>(actor: Actor, fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<R>) {
    return this.t.db.withTenant(this.tenant.tenantId, (tx) =>
      fn(tx, createAccess({ tx, catalogue, actor, clock: this.clock })),
    );
  }
  /** a staff member with exactly these permissions (tenant-wide, or at one Location) */
  async member(
    perms: string[],
    locationId?: string,
    status: 'active' | 'removed' = 'active',
  ): Promise<Actor> {
    const m = await addStaffMember(this.t.db, testKeys(), {
      tenantId: this.tenant.tenantId,
      email: `lead-${uuidv7().slice(-10)}@example.invalid`,
    });
    const a: Actor = { kind: 'membership', id: m.membershipId };
    await grantPermissions(this.t.db, this.tenant.tenantId, a, perms, locationId);
    if (status === 'removed')
      await this.root.query("update iam.membership set status = 'removed' where id = $1", [m.membershipId]);
    return a;
  }
  async newField(key: string, o: Partial<NewFieldDefinition> = {}): Promise<FieldDefinition> {
    const def = await this.t.db.withTenant(this.tenant.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        this.clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key,
          label: key,
          type: 'text',
          permission: null,
          filterable: true,
          ...o,
        },
      ),
    );
    this.fields.set(key, def);
    return def;
  }

  // ---- publishing ---------------------------------------------------------------------------------------------------
  async draft(
    actor: Actor,
    definition: WorkflowDefinition,
    o: { trigger?: string; chained?: boolean } = {},
  ): Promise<string> {
    const { id } = await this.inTenant(actor, (tx, access) =>
      createDraft(tx, { access, automation: this.lab.api.automation }, this.clock, {
        name: `lead ${++this.seq} ${uuidv7().slice(-6)}`,
        triggerEvent: o.trigger ?? 'inquiry.created',
        definition,
        allowChained: o.chained === true,
      }),
    );
    return id;
  }
  republish(actor: Actor, id: string) {
    return this.inTenant(actor, (tx, access) =>
      publishDraft(
        tx,
        {
          clock: this.clock,
          access,
          automation: this.lab.api.automation,
          actor,
          correlationId: uuidv7(),
        },
        id,
      ),
    );
  }
  /** draft and publish; a refusal rejects with the ProblemError */
  async publish(
    actor: Actor,
    definition: WorkflowDefinition,
    o: { trigger?: string; chained?: boolean } = {},
  ): Promise<string> {
    const id = await this.draft(actor, definition, o);
    await this.republish(actor, id);
    return id;
  }
  tryPublish(actor: Actor, definition: WorkflowDefinition, o: { trigger?: string; chained?: boolean } = {}) {
    return outcome(this.publish(actor, definition, o));
  }
  /** the stored definition (and its pinned version) replaced below the application, as `storeBelow` does elsewhere */
  async plant(workflowId: string, definition: unknown): Promise<void> {
    const json = JSON.stringify(definition);
    await this.root.query('update platform.workflow set definition = $2::jsonb where id = $1', [
      workflowId,
      json,
    ]);
    await this.root.query(
      'update platform.workflow_version set definition = $2::jsonb where workflow_id = $1',
      [workflowId, json],
    );
  }

  // ---- leads --------------------------------------------------------------------------------------------------------
  ctx(tx: TenantTx, actor = this.admin): ContactCtx & InquiryCtx {
    return {
      tx,
      clock: this.clock,
      registry: this.lab.api.registry,
      actor: { actorType: 'membership', actorId: actor.id, correlationId: uuidv7() },
      origin: 'user' as never,
      events: { bus: this.lab.api.bus },
      bus: this.lab.api.bus,
    } as ContactCtx & InquiryCtx;
  }
  /** a new lead through the real commands (its `inquiry.created` event starts any automation on that trigger) */
  lead(o: { locationId?: string } = {}): Promise<string> {
    return this.t.db.withTenant(this.tenant.tenantId, async (tx) => {
      const c = await createContact(this.ctx(tx), {
        name: `Ottoline Brackenridge-Vasquez ${++this.seq}`,
        locationId: o.locationId ?? this.loc1,
      });
      return (await createInquiry(this.ctx(tx), { contactId: c.id, locationId: o.locationId ?? this.loc1 }))
        .id;
    });
  }
  /** staff writes custom values (field id -> value) through the real update command */
  async write(id: string, changes: [FieldDefinition, unknown][], permissions: string[] = ['locations.view']) {
    await this.t.db.withTenant(this.tenant.tenantId, async (tx) => {
      await updateInquiry(this.ctx(tx), id, {
        custom: {
          changes: Object.fromEntries(changes.map(([d, v]) => [d.id, v])),
          grants: new Grants(
            permissions.map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
          ),
          catalogue: await catalogueFor(tx, catalogue, 'inquiry'),
        },
      });
    });
  }
  /** staff moves the stage through the real command */
  async move(id: string, stageKey: string, lostReasonKey?: string) {
    await this.t.db.withTenant(this.tenant.tenantId, (tx) =>
      moveStage(this.ctx(tx), id, {
        stageId: this.stage(stageKey),
        ...(lostReasonKey ? { lostReasonId: this.reason(lostReasonKey) } : {}),
      }),
    );
  }
  async assignByStaff(id: string, membershipId: string | null) {
    await this.t.db.withTenant(this.tenant.tenantId, (tx) =>
      updateInquiry(this.ctx(tx), id, { assigneeMembershipId: membershipId }),
    );
  }

  // ---- readers (owner role) -----------------------------------------------------------------------------------------
  async row(id: string): Promise<LeadRow> {
    const r = await this.root.query(
      `select i.id, i.stage_id, s.key as stage_key, i.outcome, i.outcome_reason, i.outcome_workflow_id,
              i.outcome_workflow_version, i.lost_reason_id, i.location_id, i.assignee_membership_id, i.custom_values,
              i.version, i.last_activity_at, i.contact_id
         from inquiry.inquiry i join inquiry.stage s on s.id = i.stage_id and s.tenant_id = i.tenant_id
        where i.id = $1 and i.tenant_id = $2`,
      [id, this.tenant.tenantId],
    );
    return r.rows[0] as LeadRow;
  }
  async value(id: string, key: string): Promise<unknown> {
    return (await this.row(id)).custom_values[this.field(key).id];
  }
  async q<R = Record<string, unknown>>(sqlText: string, args: unknown[] = []): Promise<R[]> {
    return (await this.root.query(sqlText, [this.tenant.tenantId, ...args])).rows as R[];
  }
  runs(workflowId: string, entityId?: string) {
    return this.q<{
      id: string;
      state: string;
      reason: string | null;
      setup_id: string | null;
      trigger_event_id: string;
      chain_depth: number;
    }>(
      `select id, state, reason, setup_id, trigger_event_id, chain_depth from platform.workflow_run
        where tenant_id = $1 and workflow_id = $2 ${entityId ? 'and entity_id = $3' : ''} order by id`,
      entityId ? [workflowId, entityId] : [workflowId],
    );
  }
  /** `step:code` lines of every run of the automation on this lead, oldest first */
  async lines(workflowId: string, entityId: string): Promise<string[]> {
    const rows = await this.q<{ step_id: string; outcome_code: string }>(
      `select s.step_id, s.outcome_code from platform.workflow_run_step s
         join platform.workflow_run r on r.id = s.run_id and r.tenant_id = s.tenant_id
        where s.tenant_id = $1 and r.workflow_id = $2 and r.entity_id = $3 order by s.id`,
      [workflowId, entityId],
    );
    return rows.map((r) => `${r.step_id}:${r.outcome_code}`);
  }
  async done(workflowId: string, stepId?: string): Promise<number> {
    const r = await this.q<{ n: number }>(
      `select count(*)::int as n from platform.workflow_action_log where tenant_id = $1 and workflow_id = $2
        ${stepId ? 'and step_id = $3' : ''}`,
      stepId ? [workflowId, stepId] : [workflowId],
    );
    return r[0]?.n ?? 0;
  }
  async notices(workflowId: string): Promise<number> {
    const r = await this.q<{ n: number }>(
      `select count(*)::int as n from task.task where tenant_id = $1 and execution_key like $2`,
      [`wf_run_blocked:${workflowId}:%`],
    );
    return r[0]?.n ?? 0;
  }
  stageChanges(id: string) {
    return this.q<{
      origin: string;
      outcome: string;
      outcome_reason: string | null;
      lost_reason_id: string | null;
    }>(
      `select origin, outcome, outcome_reason, lost_reason_id from inquiry.stage_change
        where tenant_id = $1 and inquiry_id = $2 order by changed_at, id`,
      [id],
    );
  }
  auditOf(id: string) {
    return this.q<{ actor_type: string; actor_id: string | null; action: string; data: Json }>(
      `select actor_type, actor_id, action, data from platform.audit_log
        where tenant_id = $1 and entity_type = 'inquiry' and entity_id = $2 order by id`,
      [id],
    );
  }
  eventsOf(id: string, type?: string) {
    return this.q<{ id: string; type: string; origin: string; chain_depth: number; entity_version: string }>(
      `select id, type, origin, chain_depth, entity_version from platform.business_event
        where tenant_id = $1 and entity_id = $2 ${type ? 'and type = $3' : ''} order by entity_version, id`,
      type ? [id, type] : [id],
    );
  }

  // ---- the worker ---------------------------------------------------------------------------------------------------
  pool(workerId = 'lead-w') {
    return new WorkerPool(this.t.db, this.lab.worker.registry, this.clock, {
      pool: 'b',
      workerId,
      concurrency: 4,
      inflightCapPerTenant: 8,
    });
  }
  async drain(): Promise<void> {
    for (let i = 0; i < 100; i++) if ((await this.pool().runOnce()).length === 0) return;
    throw new Error('the queue did not drain');
  }
  /** two workers at once, until both find nothing */
  async drainTogether(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const [a, b] = await Promise.all([this.pool('lead-w1').runOnce(), this.pool('lead-w2').runOnce()]);
      if (a.length + b.length === 0) return;
    }
    throw new Error('the queue did not drain');
  }
  /** a request as the engine builds it, for calling an action implementation directly (a repeated step key) */
  async request(
    workflowId: string,
    entityId: string,
    action: string,
    params: Record<string, string>,
    key = uuidv7(),
  ): Promise<ActionRequest> {
    const ev = (await this.eventsOf(entityId, 'inquiry.created'))[0];
    const runId = uuidv7();
    return {
      key,
      stepId: 's1',
      dropAfter: null,
      action,
      params,
      run: {
        id: runId,
        workflowId,
        workflowVersion: 1,
        triggerEventId: ev?.id ?? uuidv7(),
        entityType: 'inquiry',
        entityId,
        chainDepth: 0,
        correlationId: uuidv7(),
      },
      emit: (
        etx: TenantTx,
        e: { type: string; entityType: string; entityId: string; entityVersion: number },
      ) =>
        this.lab.worker.bus.emit(etx, {
          type: e.type,
          origin: 'automation',
          entityType: e.entityType,
          entityId: e.entityId,
          entityVersion: e.entityVersion,
          correlationId: uuidv7(),
          chainDepth: 1,
        }),
    } as unknown as ActionRequest;
  }
  async callAction(req: ActionRequest) {
    const impl = this.lab.worker.automation.actionImpl(req.action);
    if (!impl) throw new Error(`no implementation registered for ${req.action}`);
    return this.t.db.withTenant(this.tenant.tenantId, (tx) => impl(tx, req));
  }
}

/** A tenant with the lead setup, its stages, a second Location, a full publisher and two ordinary fields. */
export async function world(lab: Lab, label: string, o: { fields?: boolean } = {}): Promise<World> {
  const tenant = await makeTenant(lab.t.db, `Lead ${label} ${uuidv7().slice(-6)}`);
  const w = new World(lab, tenant);
  const m = await addStaffMember(lab.t.db, testKeys(), {
    tenantId: tenant.tenantId,
    email: `lead-admin-${uuidv7().slice(-10)}@example.invalid`,
  });
  w.admin = { kind: 'membership', id: m.membershipId };
  await grantPermissions(lab.t.db, tenant.tenantId, w.admin, FULL);
  await lab.t.db.withTenant(tenant.tenantId, (tx) => ensureInquirySetup(w.ctx(tx)));
  // "make leads from new WhatsApp chats" (on by default since M15-S7-4) off: these files count leads, runs and messages of
  // their own, and a customer's reply must not make one
  await lab.t.db.withTenant(tenant.tenantId, (tx) => setChatLeads(tx, lab.clock, false, null));
  await lab.t.db.withTenant(tenant.tenantId, async (tx) => {
    for (const s of await listStages(tx)) w.stages.set(s.key, s.id);
    for (const r of await listLostReasons(tx)) w.reasons.set(r.key, r.id);
  });
  w.loc2 = (
    await lab.root.query(
      `insert into platform.location (tenant_id, name, country_code, time_zone, phone_country)
       values ($1, 'Second site', 'AE', 'Asia/Dubai', 'AE') returning id`,
      [tenant.tenantId],
    )
  ).rows[0].id as string;
  if (o.fields !== false) {
    await w.newField('note_a');
    await w.newField('note_b');
  }
  return w;
}

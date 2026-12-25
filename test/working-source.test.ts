// M16-08c part 3: the ready-made choice field "Working source" on leads (src/modules/inquiry/working-source.ts). Written before the
// code, from the task (docs/build/TASKS-M16.md, M16-08c step 4), section 7 and test 13 of the plan (m16-08c-plan.md) and the shape
// of M16-03a (test/tracking-setup.test.ts), not from the implementation. Real PostgreSQL; the worker's real wiring
// (`composeWorkerRuntime`, so the field is set by the same automation action as in production). Synthetic data only; time from the
// TestClock.
//
// Criteria and where each is proved:
//   a new business has no field and nothing is armed; a business with a lead gets it from the hourly check, once, also with two
//   workers at the same moment; its options are that business's own source labels, never another's -> `the field is there`
//   a business that archived it, or made one with that key itself, is left alone                      -> `left alone`
//   a business with the most lead fields: nothing is made, nothing fails, one notice, not one an hour -> `the most fields`
//   no automation starts, no business event; nothing in maintenance or for a business that is leaving; a restore or a move keeps
//   the business's own field and makes no second one (also for a source with 100 lead fields), and nothing dies  -> `starts nothing`, `held`, `restore and move`
//   set by hand and by an automation; the first source and the report by first source do not change  -> `setting it on a lead`
//
// What these tests assume about the code (the plan names the file and says "as ensureTrackingSetup does"):
//   `src/modules/inquiry/working-source.ts` exports `ensureWorkingSourceField(tx, clock, actor)` (makes the field when it is
//   missing; answers whether it made one, or the count) and `ensureWorkingSourceSetup(tx, registry, clock, correlationId)`
//   (the hourly check: answers whether it armed the work item); the work kind's name starts with `inquiry.working_source`;
//   the field's key is `working_source`; the one notice for the administrators is an Admin alert Task (`admin_alert`).
//
// NOT covered here (said so, not hidden): the words of the notice and of the options; the field's look in the screen; the
// run of the hourly timer itself (a check added to the worker is listed in test/worker-hourly.test.ts); a business with no
// the rule of 2026-12-25: the field is made only for a business that has a lead, with no fixed id; an erasure.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { provisionTenantWithAdmin } from '../src/app/provision.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { createInquiry, ensureInquirySetup } from '../src/modules/inquiry/index.ts';
import { createSource } from '../src/modules/inquiry/settings.ts';
import {
  ensureWorkingSourceField,
  ensureWorkingSourceSetup,
  workingSourceSetupKind,
} from '../src/modules/inquiry/working-source.ts';
import { adminAlertTasks } from '../src/modules/task/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import {
  archiveFieldDefinition,
  createFieldDefinition,
  listFieldDefinitions,
} from '../src/platform/fields/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { funnelSourceImpl } from '../src/platform/reporting/source.ts';
import { restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { makeTenant, UAE_LOCATION } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';
import { HOUR, type Lab, P, startLab, step, steps, world } from './support/workflow-lead.ts';

const KEY = 'working_source';
const KIND_LIKE = 'inquiry.working_source%';
const MAX_FIELDS = 100;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1608' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 7));
const catalogue = buildPermissionCatalogue();

let lab: Lab;
let pg: Client;
let files: Files;
let dir: string;
let seq = 0;
// the export, restore and move run on their own registry, as in test/restore-forms-history.test.ts
let exportRegistry: ReturnType<typeof buildRuntime>['registry'];

beforeAll(async () => {
  lab = await startLab('2026-12-25T09:00:00Z');
  pg = lab.root;
  dir = mkdtempSync(join(tmpdir(), 'crm-working-source-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  exportRegistry = buildRuntime(lab.clock).registry;
  registerTenantExport(exportRegistry, { db: lab.t.db, clock: lab.clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(exportRegistry);
  // the kind the hourly check arms, so the workers of the move and restore tests can run it too
  exportRegistry.register(
    workingSourceSetupKind({
      clock: lab.clock,
      notifyAdmins: adminAlertTasks({ clock: lab.clock, registry: exportRegistry }),
    }),
  );
}, 180_000);
afterAll(async () => {
  await lab?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const actor = () => ({ actorType: 'system' as const, actorId: null, correlationId: uuidv7() });
const registry = () => lab.worker.registry;

// ---- businesses -----------------------------------------------------------------------------------------------------------
async function setUpInquiries(tenantId: string, ownSources: { key: string; label: string }[] = []) {
  await lab.t.db.withTenant(tenantId, async (tx) => {
    const c = { tx, clock: lab.clock, registry: registry(), actor: actor(), origin: 'user' } as never;
    await ensureInquirySetup(c);
    for (const s of ownSources) await createSource(c, { ...s, category: 'other' });
  });
}
async function addLead(tenantId: string, locationId: string): Promise<string> {
  return lab.t.db.withTenant(tenantId, async (tx) => {
    const c = { tx, clock: lab.clock, registry: registry(), actor: actor(), origin: 'user' } as never;
    const contact = await createContact(c, { name: `Ottoline Pennyfeather ${++seq}`, locationId });
    return (await createInquiry(c, { contactId: contact.id, locationId })).id;
  });
}
/** a business with its lead setup and, unless said, one lead (the hourly job makes the field for a business that has a lead) */
async function oldBusiness(
  label: string,
  ownSources: { key: string; label: string }[] = [],
  withLead = true,
) {
  const t = await makeTenant(lab.t.db, `Working source ${label} ${++seq}`, 'AE');
  await setUpInquiries(t.tenantId, ownSources);
  if (withLead) await addLead(t.tenantId, t.locationIds[0] as string);
  return t;
}
const arm = (tenantId: string) =>
  lab.t.db.withTenant(tenantId, (tx) => ensureWorkingSourceSetup(tx, registry(), lab.clock, uuidv7()));
const direct = (tenantId: string) =>
  lab.t.db.withTenant(tenantId, (tx) => ensureWorkingSourceField(tx, lab.clock, actor()));
let workerNo = 0;
const pool = () =>
  new WorkerPool(lab.t.db, registry(), lab.clock, {
    pool: 'd',
    workerId: `ws-${++workerNo}`,
    concurrency: 1,
    random: () => 0,
  });
async function drain() {
  for (let i = 0; i < 30; i++) if ((await pool().runOnce()).length === 0) return;
}

// ---- readers (owner role) ------------------------------------------------------------------------------------------------
type FieldRow = {
  id: string;
  key: string;
  label: string;
  field_type: string;
  status: string;
  classification: string;
  permission: string;
  filterable: boolean;
  required: boolean;
  external_owner: string | null;
  version: number;
  options: { id: string; label: string; retired: boolean }[];
};
const fields = async (tenantId: string, key = KEY): Promise<FieldRow[]> =>
  (
    await pg.query(
      `select id, key, label, field_type, status, classification, permission, filterable, required, external_owner, version, options
         from platform.field_definition where tenant_id = $1 and entity_type = 'inquiry' and key = $2 order by created_at`,
      [tenantId, key],
    )
  ).rows;
const leadFieldCount = async (tenantId: string): Promise<number> =>
  (
    await pg.query(
      `select count(*)::int as n from platform.field_definition where tenant_id = $1 and entity_type = 'inquiry'`,
      [tenantId],
    )
  ).rows[0].n;
const sourceLabels = async (tenantId: string): Promise<string[]> =>
  (
    await pg.query(
      'select label from inquiry.source where tenant_id = $1 and retired_at is null order by label',
      [tenantId],
    )
  ).rows.map((r: { label: string }) => r.label);
const optionLabels = (f: FieldRow | undefined) => (f?.options ?? []).map((o) => o.label).sort();
const items = async (tenantId: string, states: string[] = ['ready', 'claimed']): Promise<number> =>
  (
    await pg.query(
      'select count(*)::int as n from platform.work_item where tenant_id = $1 and kind like $2 and state = any($3)',
      [tenantId, KIND_LIKE, states],
    )
  ).rows[0].n;
const ALL_STATES = ['ready', 'claimed', 'done', 'dead', 'dropped', 'expired', 'failed', 'cancelled'];
const itemsEver = (tenantId: string) => items(tenantId, ALL_STATES);
const deadItems = (tenantId: string) => items(tenantId, ['dead']);
const noticesOf = async (tenantId: string): Promise<number> =>
  (
    await pg.query(
      `select count(*)::int as n from task.task where tenant_id = $1 and type_code = 'admin_alert'`,
      [tenantId],
    )
  ).rows[0].n;
const quiet = async (tenantId: string) =>
  (
    await pg.query(
      `select (select count(*)::int from platform.business_event where tenant_id = $1) as events,
              (select count(*)::int from platform.change_entry where tenant_id = $1) as feed,
              (select count(*)::int from platform.workflow_run where tenant_id = $1) as runs,
              (select count(*)::int from platform.workflow_action_log where tenant_id = $1) as actions`,
      [tenantId],
    )
  ).rows[0] as { events: number; feed: number; runs: number; actions: number };
const createdAudits = async (tenantId: string): Promise<number> =>
  (
    await pg.query(
      `select count(*)::int as n from platform.audit_log a
        where a.tenant_id = $1 and a.action = 'field_definition.created'
          and a.entity_id in (select id from platform.field_definition where tenant_id = $1 and key = $2)`,
      [tenantId, KEY],
    )
  ).rows[0].n;

/** `n` ordinary text fields on the lead, made the way the business does (the limit counts archived ones too) */
async function fillFields(tenantId: string, n: number) {
  await lab.t.db.withTenant(tenantId, async (tx) => {
    for (let i = 0; i < n; i++)
      await createFieldDefinition(tx, lab.clock, catalogue, actor(), {
        entityType: 'inquiry',
        key: `filler_${i}`,
        label: `Filler ${i}`,
        type: 'text',
        permission: null,
      });
  });
}

// ===========================================================================================================================
describe('the field is there', () => {
  it('a new business has no field and nothing is armed; after its first lead the next hourly check makes it, once, ordinary and filterable, with its own source labels', async () => {
    const out = await provisionTenantWithAdmin(
      lab.t.db,
      {
        name: `Working source provisioned ${++seq}`,
        countryCode: 'AE',
        locations: [{ name: 'Provisioned main', ...UAE_LOCATION }],
        firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-ws-${seq}` },
      },
      lab.clock,
    );
    expect(await fields(out.tenantId), 'not made with the business').toEqual([]);
    for (let h = 0; h < 3; h++) {
      expect(await arm(out.tenantId), `hour ${h}: no lead, nothing is armed`).toBe(false);
      lab.clock.advance(HOUR);
    }
    expect(await itemsEver(out.tenantId)).toBe(0);
    // its first lead
    await setUpInquiries(out.tenantId);
    await addLead(out.tenantId, out.locationIds[0] as string);
    expect(await fields(out.tenantId), 'a lead alone makes no field').toEqual([]);
    expect(await arm(out.tenantId)).toBe(true);
    const before = await quiet(out.tenantId);
    await drain();
    const rows = await fields(out.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: KEY,
      field_type: 'choice',
      status: 'active',
      classification: 'normal',
      filterable: true,
      required: false,
      external_owner: null,
    });
    expect(optionLabels(rows[0])).toEqual(await sourceLabels(out.tenantId));
    expect((rows[0] as FieldRow).options.length).toBeGreaterThan(0);
    expect(await createdAudits(out.tenantId)).toBe(1);
    // made by the job: no event, no run, no action
    expect(await quiet(out.tenantId)).toEqual(before);
    expect(await arm(out.tenantId), 'never again').toBe(false);
  });

  it('a business with no lead is never armed, hour after hour; the first lead of another business at the same time is', async () => {
    const empty = await oldBusiness('no lead', [], false);
    const withLead = await oldBusiness('lead');
    for (let h = 0; h < 4; h++) {
      expect(await arm(empty.tenantId), `hour ${h}`).toBe(false);
      lab.clock.advance(HOUR);
    }
    expect(await arm(withLead.tenantId), 'the contrast').toBe(true);
    await drain();
    expect(await fields(empty.tenantId)).toEqual([]);
    expect(await itemsEver(empty.tenantId)).toBe(0);
    expect(await fields(withLead.tenantId)).toHaveLength(1);
  });

  it('a business with leads gets it from the hourly job: armed once however often it is asked, made once, then never armed again', async () => {
    const a = await oldBusiness('old', [{ key: 'billboard', label: 'Marina billboard' }]);
    expect(await fields(a.tenantId), 'the old business starts without').toEqual([]);
    expect(await arm(a.tenantId)).toBe(true);
    await arm(a.tenantId);
    await arm(a.tenantId);
    expect(await items(a.tenantId), 'one waiting item, not three').toBe(1);
    await drain();
    expect(await items(a.tenantId)).toBe(0);
    const rows = await fields(a.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      field_type: 'choice',
      status: 'active',
      classification: 'normal',
      filterable: true,
    });
    expect(optionLabels(rows[0])).toContain('Marina billboard');
    expect(optionLabels(rows[0])).toEqual(await sourceLabels(a.tenantId));
    expect(await createdAudits(a.tenantId)).toBe(1);
    // every later hour: nothing is armed, nothing is made
    for (let h = 0; h < 6; h++) {
      lab.clock.advance(HOUR);
      expect(await arm(a.tenantId), `hour ${h}`).toBe(false);
      await drain();
    }
    expect(await fields(a.tenantId)).toHaveLength(1);
    expect(await itemsEver(a.tenantId)).toBe(1);
  });

  it("the options are that business's own labels, never another business's; each business sees its own field and only its own", async () => {
    const a = await oldBusiness('own a', [{ key: 'billboard_a', label: 'Dunes billboard A' }]);
    const b = await oldBusiness('own b', [{ key: 'roadshow_b', label: 'Kochi roadshow B' }]);
    await arm(a.tenantId);
    await arm(b.tenantId);
    await drain();
    const [fa, fb] = [(await fields(a.tenantId))[0], (await fields(b.tenantId))[0]];
    expect(fa, 'A has its field (so the check below cannot pass by seeing nothing)').toBeDefined();
    expect(fb, 'B has its field').toBeDefined();
    expect(optionLabels(fa)).toContain('Dunes billboard A');
    expect(optionLabels(fa)).not.toContain('Kochi roadshow B');
    expect(optionLabels(fb)).toContain('Kochi roadshow B');
    expect(optionLabels(fb)).not.toContain('Dunes billboard A');
    // seen as the business itself through the application role (row level security)
    const seenByA = await lab.t.db.withTenant(a.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.field_definition')
        .select(['id', 'key', 'tenant_id'])
        .where('key', '=', KEY)
        .execute(),
    );
    expect(seenByA.map((r) => r.id)).toEqual([fa?.id]);
    expect(new Set(seenByA.map((r) => r.tenant_id))).toEqual(new Set([a.tenantId]));
    // changing A's list afterwards does not touch B's field
    await pg.query(
      `update inquiry.source set label = 'Renamed in A' where tenant_id = $1 and key = 'billboard_a'`,
      [a.tenantId],
    );
    expect(optionLabels((await fields(b.tenantId))[0])).toContain('Kochi roadshow B');
  });

  it('two workers at the same moment give one field (repeated on fresh businesses, so a lucky order does not pass)', async () => {
    for (let i = 0; i < 6; i++) {
      const a = await oldBusiness(`race${i}`);
      await Promise.all([arm(a.tenantId), arm(a.tenantId)]);
      expect(await items(a.tenantId), `round ${i} items`).toBe(1);
      await Promise.all([pool().runOnce(), pool().runOnce()]);
      await drain();
      expect(await fields(a.tenantId), `round ${i}`).toHaveLength(1);
      expect(await createdAudits(a.tenantId), `round ${i} audit`).toBe(1);
      expect(await deadItems(a.tenantId), `round ${i} dead`).toBe(0);
    }
  });

  it('two writers on the field itself at the same moment give one field and no error', async () => {
    for (let i = 0; i < 6; i++) {
      const a = await oldBusiness(`direct${i}`);
      const [x, y] = await Promise.allSettled([direct(a.tenantId), direct(a.tenantId)]);
      expect([x.status, y.status], `round ${i}`).toEqual(['fulfilled', 'fulfilled']);
      expect(await fields(a.tenantId), `round ${i}`).toHaveLength(1);
      expect(await createdAudits(a.tenantId), `round ${i} audit`).toBe(1);
    }
  });
});

// ===========================================================================================================================
describe('a business that decided is left alone', () => {
  it('one that archived the field never gets it back, and is not armed again', async () => {
    const a = await oldBusiness('archived');
    const control = await oldBusiness('archived control'); // the same hours, no decision: it does get one
    await arm(a.tenantId);
    await arm(control.tenantId);
    await drain();
    const made = (await fields(a.tenantId))[0] as FieldRow;
    expect(made, 'it was made first').toBeDefined();
    await lab.t.db.withTenant(a.tenantId, (tx) => archiveFieldDefinition(tx, lab.clock, actor(), made.id));
    expect((await fields(a.tenantId))[0]).toMatchObject({ id: made.id, status: 'archived' });
    for (let h = 0; h < 4; h++) {
      lab.clock.advance(HOUR);
      expect(await arm(a.tenantId), `hour ${h}`).toBe(false);
      await direct(a.tenantId);
      await drain();
    }
    const after = await fields(a.tenantId);
    expect(after, 'no second one, and the archived one is not revived').toHaveLength(1);
    expect(after[0]).toMatchObject({ id: made.id, status: 'archived' });
    expect(await fields(control.tenantId)).toHaveLength(1);
  });

  it('one that made a field with that key itself keeps it exactly as it is (even another type); the check is not blanket: a neighbour gets one', async () => {
    const a = await oldBusiness('own key');
    const neighbour = await oldBusiness('own key neighbour');
    await lab.t.db.withTenant(a.tenantId, (tx) =>
      createFieldDefinition(tx, lab.clock, catalogue, actor(), {
        entityType: 'inquiry',
        key: KEY,
        label: 'How they found us',
        type: 'text',
        permission: null,
      }),
    );
    const mine = (await fields(a.tenantId))[0] as FieldRow;
    await arm(a.tenantId);
    await arm(neighbour.tenantId);
    await direct(a.tenantId);
    await drain();
    expect(await fields(a.tenantId), 'one field with the key').toEqual([mine]);
    expect(await createdAudits(a.tenantId), 'only its own creation').toBe(1);
    expect(await fields(neighbour.tenantId)).toHaveLength(1);
    expect(await deadItems(a.tenantId)).toBe(0);
  });

  it('a field of another record type with the same key does not count as "done" (the check is per lead field)', async () => {
    const a = await oldBusiness('other type');
    await lab.t.db.withTenant(a.tenantId, (tx) =>
      createFieldDefinition(tx, lab.clock, catalogue, actor(), {
        entityType: 'contact',
        key: KEY,
        label: 'A contact field',
        type: 'text',
        permission: null,
      }),
    );
    await arm(a.tenantId);
    await drain();
    expect(await fields(a.tenantId)).toHaveLength(1);
    expect(
      (
        await pg.query(
          `select 1 from platform.field_definition where tenant_id = $1 and entity_type = 'contact' and key = $2`,
          [a.tenantId, KEY],
        )
      ).rowCount,
    ).toBe(1);
  });

  it('nothing is armed again after a finished run, over several hours, whatever the label of the business’s own field looks like (a tab, a non-breaking space, other capitals)', async () => {
    const labels = [
      'Working source',
      'WORKING SOURCE',
      'working\tsource',
      'Working\u00a0source',
      '\tWorking source\t',
      'Working \u00a0 source',
      '\u00a0Working source\u00a0',
      'Working  source',
    ];
    for (const [i, label] of labels.entries()) {
      const a = await oldBusiness(`label ${i}`);
      await lab.t.db.withTenant(a.tenantId, (tx) =>
        createFieldDefinition(tx, lab.clock, catalogue, actor(), {
          entityType: 'inquiry',
          key: `how_found_${i}`,
          label,
          type: 'text',
          permission: null,
        }),
      );
      const own = await fields(a.tenantId, `how_found_${i}`);
      // the first hour may or may not make a field of its own key (the plan does not say for a look-alike label) ...
      await arm(a.tenantId);
      await drain();
      const everAfterFirst = await itemsEver(a.tenantId);
      expect(await deadItems(a.tenantId), `${JSON.stringify(label)}: nothing dies`).toBe(0);
      // ... but after that run nothing is armed, hour after hour, and nothing is made
      const made = (await fields(a.tenantId)).length;
      expect(made, `${JSON.stringify(label)}: at most one`).toBeLessThanOrEqual(1);
      for (let h = 0; h < 6; h++) {
        lab.clock.advance(HOUR);
        expect(await arm(a.tenantId), `${JSON.stringify(label)}: hour ${h}`).toBe(false);
        await drain();
      }
      expect(await itemsEver(a.tenantId), JSON.stringify(label)).toBe(everAfterFirst);
      expect((await fields(a.tenantId)).length).toBe(made);
      expect(await fields(a.tenantId, `how_found_${i}`), 'the business’s own field is untouched').toEqual(
        own,
      );
    }
  });
});

// ===========================================================================================================================
describe('a business with the most lead fields allowed', () => {
  it('nothing is made, nothing fails, one notice for the administrators, and not one an hour or a day', async () => {
    const a = await oldBusiness('full');
    await fillFields(a.tenantId, MAX_FIELDS);
    expect(await leadFieldCount(a.tenantId)).toBe(MAX_FIELDS);
    const before = await quiet(a.tenantId);
    const noticesBefore = await noticesOf(a.tenantId);
    await arm(a.tenantId);
    await drain();
    expect(await fields(a.tenantId), 'no field').toEqual([]);
    expect(await leadFieldCount(a.tenantId), 'the limit is not passed').toBe(MAX_FIELDS);
    expect(await deadItems(a.tenantId), 'nothing fails').toBe(0);
    expect((await noticesOf(a.tenantId)) - noticesBefore, 'one notice').toBe(1);
    const everAfterFirst = await itemsEver(a.tenantId);
    // 3 days, every hour: nothing is armed again, the notice is not repeated
    for (let h = 0; h < 72; h++) {
      lab.clock.advance(HOUR);
      expect(await arm(a.tenantId), `hour ${h}`).toBe(false);
      if (h % 12 === 0) await drain();
    }
    await drain();
    expect((await noticesOf(a.tenantId)) - noticesBefore, 'still one notice').toBe(1);
    expect(await itemsEver(a.tenantId), 'no new work item').toBe(everAfterFirst);
    expect(await deadItems(a.tenantId)).toBe(0);
    // the notice is a Task (its own change-feed entry); no business event, no automation, no action
    expect(await quiet(a.tenantId)).toEqual({ ...before, feed: before.feed + 1 });
  });

  it('a full business that gets room later gets the field, once, and no second notice', async () => {
    const a = await oldBusiness('room later');
    await fillFields(a.tenantId, MAX_FIELDS);
    await arm(a.tenantId);
    await drain();
    expect(await fields(a.tenantId)).toEqual([]);
    const notices = await noticesOf(a.tenantId);
    for (let h = 0; h < 3; h++) {
      lab.clock.advance(HOUR);
      expect(await arm(a.tenantId)).toBe(false);
    }
    // room: the business removes one of its fields for good (below the application, as a purge does)
    await pg.query(
      `delete from platform.field_definition where tenant_id = $1 and entity_type = 'inquiry' and key = 'filler_0'`,
      [a.tenantId],
    );
    expect(await leadFieldCount(a.tenantId)).toBe(MAX_FIELDS - 1);
    lab.clock.advance(HOUR);
    expect(await arm(a.tenantId), 'the next hourly check sees the room').toBe(true);
    await drain();
    expect(await fields(a.tenantId)).toHaveLength(1);
    expect(await leadFieldCount(a.tenantId)).toBe(MAX_FIELDS);
    expect(await noticesOf(a.tenantId), 'no second notice').toBe(notices);
    for (let h = 0; h < 4; h++) {
      lab.clock.advance(HOUR);
      expect(await arm(a.tenantId), `hour ${h}`).toBe(false);
    }
    expect(await deadItems(a.tenantId)).toBe(0);
  });

  it('with one place left (99 fields) it is made and no notice is raised; at 100 it is not (the edge is exact)', async () => {
    const one = await oldBusiness('ninety nine');
    await fillFields(one.tenantId, MAX_FIELDS - 1);
    const n0 = await noticesOf(one.tenantId);
    await arm(one.tenantId);
    await drain();
    expect(await fields(one.tenantId)).toHaveLength(1);
    expect(await leadFieldCount(one.tenantId)).toBe(MAX_FIELDS);
    expect(await noticesOf(one.tenantId)).toBe(n0);
    expect(await deadItems(one.tenantId)).toBe(0);
  });

  it("a business's full list gives no notice to another business", async () => {
    const full = await oldBusiness('full a');
    const fine = await oldBusiness('fine b');
    await fillFields(full.tenantId, MAX_FIELDS);
    const [nf, nb] = [await noticesOf(full.tenantId), await noticesOf(fine.tenantId)];
    await Promise.all([arm(full.tenantId), arm(fine.tenantId)]);
    await drain();
    expect(await noticesOf(full.tenantId)).toBe(nf + 1);
    expect(await noticesOf(fine.tenantId), 'the other business has no notice').toBe(nb);
    expect(await fields(fine.tenantId), 'and its own field').toHaveLength(1);
    const seenByFine = await lab.t.db.withTenant(fine.tenantId, (tx) =>
      tx.db.selectFrom('task.task').select('tenant_id').where('type_code', '=', 'admin_alert').execute(),
    );
    expect(seenByFine.every((r) => r.tenant_id === fine.tenantId)).toBe(true);
  });
});

// ===========================================================================================================================
describe('making the field starts nothing', () => {
  it('no automation, no business event, no change-feed entry; the audit entry is the field’s own creation (also with an automation waiting for new leads)', async () => {
    const w = await world(lab, 'quiet');
    const a = w.tenant.tenantId;
    // an automation that acts on a new lead is published; the lead runs it; then the field is made
    await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'x'))));
    await w.lead();
    await w.drain();
    const before = await quiet(a);
    expect(before.runs, 'the automation did run for the lead (so the check below is not about nothing)').toBe(
      1,
    );
    await arm(a);
    await drain();
    await w.drain();
    expect(await fields(a)).toHaveLength(1);
    expect(await quiet(a)).toEqual(before);
    expect(await createdAudits(a)).toBe(1);
    // and the same through the direct path of a second business
    const b = await oldBusiness('quiet direct');
    const beforeB = await quiet(b.tenantId);
    await direct(b.tenantId);
    expect(await fields(b.tenantId)).toHaveLength(1);
    expect(await quiet(b.tenantId)).toEqual(beforeB);
  });
});

// ===========================================================================================================================
describe('held in maintenance, suspension and while the business is leaving', () => {
  it('is held in maintenance and while suspended, and made when that ends; a business that is not held gets its field at once (the contrast)', async () => {
    for (const [hold, release] of [
      [`mode = 'maintenance', maintenance_since = now()`, `mode = 'normal', maintenance_since = null`],
      [`state = 'suspended'`, `state = 'active'`],
    ] as const) {
      const held = await oldBusiness('held');
      const free = await oldBusiness('free');
      await arm(held.tenantId);
      await arm(free.tenantId);
      await pg.query(`update platform.tenant set ${hold} where id = $1`, [held.tenantId]);
      await drain();
      expect(await fields(free.tenantId), `${hold}: the contrast`).toHaveLength(1);
      expect(await fields(held.tenantId), hold).toEqual([]);
      expect(await items(held.tenantId), `${hold}: waits`).toBe(1);
      await pg.query(`update platform.tenant set ${release} where id = $1`, [held.tenantId]);
      lab.clock.advance(HOUR);
      await drain();
      expect(await fields(held.tenantId), release).toHaveLength(1);
    }
  });

  it('makes nothing for a business that is leaving, even when the job was armed before', async () => {
    const leaving = await oldBusiness('leaving');
    const staying = await oldBusiness('staying');
    await arm(leaving.tenantId);
    await arm(staying.tenantId);
    const ops = { tenantId: leaving.tenantId, operator: 'ops.handle', ticket: 'OPS-1609', clock: lab.clock };
    await requestOffboarding(lab.t.db, ops);
    await freezeTenant(lab.t.db, ops);
    await drain();
    expect(await fields(staying.tenantId), 'the contrast').toHaveLength(1);
    expect(await fields(leaving.tenantId)).toEqual([]);
    expect(await deadItems(leaving.tenantId)).toBe(0);
  });
});

// ===========================================================================================================================
describe('a restore or a move keeps the business’s own field and makes no second one', () => {
  const command = (tenantId: string) => ({
    tenantId,
    reason: 'move',
    ...OPS,
    clock: lab.clock,
    registry: exportRegistry,
  });
  const enter = (tenantId: string) => startMaintenance(lab.t.db, command(tenantId));
  const leave = (tenantId: string) =>
    pg.query(`update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`, [
      tenantId,
    ]);
  async function drainAll(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      let n = 0;
      for (const p of ['a', 'b', 'c', 'd', 'e'] as const)
        n += (
          await new WorkerPool(lab.t.db, exportRegistry, lab.clock, {
            pool: p,
            workerId: `ws-export-${p}`,
            concurrency: 4,
            holdsPermission: (tx, id, permission, locationId) =>
              createAccess({
                tx,
                catalogue: registerConversationPermissions(platformPermissions()),
                actor: { kind: 'membership', id },
                clock: lab.clock,
              }).can(permission, locationId ?? undefined),
          }).runOnce()
        ).length;
      if (n === 0) return;
    }
    throw new Error('queue did not drain');
  }
  const deps = () => ({ db: lab.t.db, clock: lab.clock, registry: exportRegistry, files, batchSize: 2 });
  async function takeExport(tenantId: string, member: string): Promise<string> {
    const { id } = await lab.t.db.withTenant(tenantId, (tx) =>
      requestExport(
        tx,
        { registry: exportRegistry, clock: lab.clock },
        { membershipId: member, correlationId: uuidv7() },
      ),
    );
    await drainAll();
    return id;
  }
  const arming = (tenantId: string) =>
    lab.t.db.withTenant(tenantId, (tx) => ensureWorkingSourceSetup(tx, exportRegistry, lab.clock, uuidv7()));
  const deadOfAnyKind = async (tenantId: string): Promise<string[]> =>
    (
      await pg.query(`select kind from platform.work_item where tenant_id = $1 and state = 'dead'`, [
        tenantId,
      ])
    ).rows.map((r: { kind: string }) => r.kind);

  type Source = 'made' | 'own' | 'full';
  /**
   * a business with leads, an export member, and (made: the field the job made; own: a choice field of its own with the key;
   * full: 100 lead fields and no field of the key). Its lead carries a chosen value where there is a field of the key.
   */
  async function source(kind: Source) {
    const t = await oldBusiness(`move ${kind}`, [{ key: 'own_walk', label: 'Corner shop flyer' }]);
    const m = await addStaffMember(lab.t.db, testKeys(), {
      tenantId: t.tenantId,
      email: `ws-${++seq}@example.invalid`,
    });
    await grantPermissions(lab.t.db, t.tenantId, { kind: 'membership', id: m.membershipId }, [
      'export.run',
      'health_data.view',
      'sensitive_data.view',
      'revenue.view',
      'conversations.view',
    ]);
    if (kind === 'made') {
      await arm(t.tenantId);
      await drain();
    } else if (kind === 'own') {
      await lab.t.db.withTenant(t.tenantId, (tx) =>
        createFieldDefinition(tx, lab.clock, catalogue, actor(), {
          entityType: 'inquiry',
          key: KEY,
          label: 'Where did they hear',
          type: 'choice',
          permission: null,
          filterable: true,
          options: [{ label: 'Alpha shop' }, { label: 'Beta stall' }, { label: 'Corner shop flyer' }],
        }),
      );
    } else {
      await fillFields(t.tenantId, MAX_FIELDS);
      await arm(t.tenantId);
      await drain();
    }
    const field = (await fields(t.tenantId))[0];
    const option = field?.options.find((o) => o.label === 'Corner shop flyer');
    if (field && option)
      await pg.query(
        `update inquiry.inquiry set custom_values = jsonb_build_object($2::text, $3::text) where tenant_id = $1`,
        [t.tenantId, field.id, option.id],
      );
    return { ...t, member: m.membershipId, hasField: field !== undefined, optionId: option?.id };
  }
  const newEmptyBusiness = async () =>
    (await makeTenant(lab.t.db, `Working source target ${++seq}`, 'AE')).tenantId;

  for (const kind of ['made', 'own', 'full'] as const) {
    it(`a move of a business ${{ made: 'with the field the job made', own: 'with a field of its own with the key', full: 'with 100 lead fields and no such field' }[kind]} into a new empty business: it succeeds, the values name existing options, no second field, never 101, no dead work item of any kind`, async () => {
      const from = await source(kind);
      const fromCount = await leadFieldCount(from.tenantId);
      const exportId = await takeExport(from.tenantId, from.member);
      await enter(from.tenantId);
      const to = await newEmptyBusiness();
      await enter(to);
      await moveTenant(
        deps() as never,
        {
          acceptWaiting: false,
          fromTenantId: from.tenantId,
          exportId,
          toTenantId: to,
          confirm: true,
          ...OPS,
        } as never,
      );
      await drainAll();
      await leave(to);
      // the target works for several hours: the hourly check, the workers, and the index of the moved field
      for (let h = 0; h < 4; h++) {
        lab.clock.advance(HOUR);
        await arming(to);
        await drainAll();
      }
      expect(await deadOfAnyKind(to), 'no dead work item of any kind in the target').toEqual([]);
      const targetFields = await fields(to);
      expect(targetFields.length, 'no second field').toBe(kind === 'full' ? 0 : 1);
      expect(await leadFieldCount(to), 'never more than the limit').toBeLessThanOrEqual(MAX_FIELDS);
      expect(await leadFieldCount(to), 'the same lead fields as the old business had').toBe(fromCount);
      expect(await fields(from.tenantId)).toHaveLength(kind === 'full' ? 0 : 1);
      if (kind !== 'full') {
        const field = targetFields[0] as FieldRow;
        const moved = (await pg.query('select custom_values from inquiry.inquiry where tenant_id = $1', [to]))
          .rows;
        expect(moved.length, 'the lead moved').toBeGreaterThan(0);
        for (const r of moved) {
          const v = r.custom_values[field.id];
          expect(v, 'the moved lead keeps its chosen value').toBe(from.optionId);
          expect(
            field.options.map((o) => o.id),
            'and it names an option that exists',
          ).toContain(v);
        }
      }
      if (kind === 'own') expect(targetFields[0]?.label).toBe('Where did they hear');
    }, 180_000);
  }

  it('a restore in place keeps the business’s own field: its own name, the same id and options; nothing is made again', async () => {
    const c = await source('made');
    await pg.query(
      `update platform.field_definition set label = 'Where did they hear', version = version + 1 where tenant_id = $1 and key = $2`,
      [c.tenantId, KEY],
    );
    const original = (await fields(c.tenantId))[0] as FieldRow;
    const exportId = await takeExport(c.tenantId, c.member);
    await enter(c.tenantId);
    await restoreTenant(deps(), {
      tenantId: c.tenantId,
      exportId,
      confirm: true,
      ...OPS,
      sinks: RESTORE_SINKS,
    } as never);
    await drainAll();
    await leave(c.tenantId);
    for (let h = 0; h < 3; h++) {
      lab.clock.advance(HOUR);
      expect(await arming(c.tenantId), `hour ${h}`).toBe(false);
      await drainAll();
    }
    expect(await fields(c.tenantId), 'one field, the same').toEqual([original]);
    expect(await deadOfAnyKind(c.tenantId)).toEqual([]);
  }, 120_000);

  it('a restore in place when the definition was lost and made again before it: refused loudly, nothing is changed, no value is left without its option', async () => {
    const c = await source('made');
    const old = (await fields(c.tenantId))[0] as FieldRow;
    const exportId = await takeExport(c.tenantId, c.member);
    // the disaster: the definition is gone, and the business made a field of that key again (other id, other option ids) before the
    // restore (the hourly job does not: a finished run is never armed again)
    const wipe = await lab.t.raw('postgres');
    await wipe.query('set session_replication_role = replica');
    await wipe.query('delete from platform.field_definition where tenant_id = $1 and key = $2', [
      c.tenantId,
      KEY,
    ]);
    expect(await arming(c.tenantId), 'the job is not armed again after its finished run').toBe(false);
    await lab.t.db.withTenant(c.tenantId, (tx) =>
      createFieldDefinition(tx, lab.clock, catalogue, actor(), {
        entityType: 'inquiry',
        key: KEY,
        label: 'Made again',
        type: 'choice',
        permission: null,
        filterable: true,
        options: [{ label: 'Alpha shop' }, { label: 'Corner shop flyer' }],
      }),
    );
    const again = (await fields(c.tenantId))[0] as FieldRow;
    expect(again, 'made again').toBeDefined();
    expect(again.id, 'a new definition').not.toBe(old.id);
    const leadsBefore = (
      await pg.query(
        'select id, custom_values, version from inquiry.inquiry where tenant_id = $1 order by id',
        [c.tenantId],
      )
    ).rows;
    await enter(c.tenantId);
    await expect(
      restoreTenant(deps(), {
        tenantId: c.tenantId,
        exportId,
        confirm: true,
        ...OPS,
        sinks: RESTORE_SINKS,
      } as never),
      'the restore is refused, not silently carried on',
    ).rejects.toThrow();
    // nothing was changed by the refused restore: the new definition, and the leads as they were
    expect(await fields(c.tenantId)).toEqual([again]);
    expect(
      (
        await pg.query(
          'select id, custom_values, version from inquiry.inquiry where tenant_id = $1 order by id',
          [c.tenantId],
        )
      ).rows,
    ).toEqual(leadsBefore);
    // and no lead holds a value for a field of the key that has no such option
    for (const r of (
      await pg.query('select custom_values from inquiry.inquiry where tenant_id = $1', [c.tenantId])
    ).rows) {
      const v = r.custom_values[again.id];
      if (v !== undefined) expect(again.options.map((o) => o.id)).toContain(v);
    }
  }, 120_000);
});

// ===========================================================================================================================
describe('setting it on a lead, by hand and by an automation', () => {
  // the clock of this file moves on in the other tests: the month is the one of now
  const period = () => `${lab.clock.now().toISOString().slice(0, 7)}-01`;
  /** the stored first source of the lead and the cells of the report by first source (the report's own computation) */
  async function firstSource(w: Awaited<ReturnType<typeof world>>, leadId: string) {
    const ft = (
      await pg.query(
        `select provenance, source_category, source_id, campaign_id, adset_id, ad_id, form_id, organic, first_touch_at
           from inquiry.first_touch where tenant_id = $1 and inquiry_id = $2`,
        [w.tenant.tenantId, leadId],
      )
    ).rows[0];
    const cells: Record<string, unknown> = {};
    await lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
      for (const dimension of ['google_ads', 'walk_in', 'unknown'])
        cells[dimension] = await funnelSourceImpl.compute(tx, {
          period: period(),
          locationId: w.loc1,
          dimension,
        } as never);
    });
    return { ft, cells };
  }
  async function leadFrom(
    w: Awaited<ReturnType<typeof world>>,
    sourceKey: string,
    category: string,
  ): Promise<string> {
    const sourceId = (
      await pg.query('select id from inquiry.source where tenant_id = $1 and key = $2', [
        w.tenant.tenantId,
        sourceKey,
      ])
    ).rows[0].id as string;
    return lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
      const c = await createContact(w.ctx(tx), { name: `Ottoline Wexcombe ${++seq}`, locationId: w.loc1 });
      return (
        await createInquiry(w.ctx(tx), {
          contactId: c.id,
          locationId: w.loc1,
          sourceId,
          sourceCategory: category,
        } as never)
      ).id;
    });
  }
  async function readyWorld(label: string) {
    const w = await world(lab, label);
    await w.lead();
    await w.drain(); // its own start is over before any automation of the test is published
    await arm(w.tenant.tenantId);
    await drain();
    const def = (await fields(w.tenant.tenantId))[0] as FieldRow;
    expect(def, 'the field was made').toBeDefined();
    const full = (
      await lab.t.db.withTenant(w.tenant.tenantId, (tx) => listFieldDefinitions(tx, 'inquiry'))
    ).find((d) => d.key === KEY);
    if (!full) throw new Error('field not listed');
    w.fields.set(KEY, full);
    const option = (labelText: string) => {
      const o = def.options.find((x) => x.label === labelText);
      if (!o) throw new Error(`no option ${labelText}`);
      return o.id;
    };
    return { w, def, option };
  }

  it('by hand: a person who holds no special right sets it on a lead, and it reads back; a value that is no option is refused (the field judges)', async () => {
    const { w, option } = await readyWorld('hand');
    const lead = await w.lead();
    await w.write(lead, [[w.field(KEY), option('Walk-in')]]);
    expect(await w.value(lead, KEY)).toBe(option('Walk-in'));
    await expect(w.write(lead, [[w.field(KEY), 'a label that is not an option id']])).rejects.toBeDefined();
    expect(await w.value(lead, KEY), 'the refused value left it as it was').toBe(option('Walk-in'));
  });

  it('by an automation: the action "set a lead field" sets it, the history says so, and it is done once', async () => {
    const { w, option } = await readyWorld('auto');
    const wf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', P.field(w.field(KEY), option('Referral')))),
    );
    const lead = await w.lead();
    await w.drain();
    expect(await w.value(lead, KEY)).toBe(option('Referral'));
    expect(await w.lines(wf, lead)).toEqual(['s1:done']);
    expect(await w.done(wf, 's1')).toBe(1);
    const ev = await w.eventsOf(lead, 'inquiry.field_changed');
    expect(ev.map((e) => e.origin)).toEqual(['automation']);
  });

  it('the lead’s first source and the report by first source are the same before and after, set by hand or by an automation', async () => {
    const { w, option } = await readyWorld('first source');
    // by an automation
    await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field(KEY), option('Walk-in')))));
    const leadA = await leadFrom(w, 'google_ads', 'google_ads');
    const beforeA = await firstSource(w, leadA);
    expect(beforeA.ft.source_category, 'the lead came from Google ads').toBe('google_ads');
    expect(
      (beforeA.cells.google_ads as { activity: { inquiries: number } }).activity.inquiries,
    ).toBeGreaterThan(0);
    await w.drain();
    expect(await w.value(leadA, KEY), 'the automation did set it').toBe(option('Walk-in'));
    expect(await firstSource(w, leadA)).toEqual(beforeA);
    // by hand, on a second lead
    const leadB = await leadFrom(w, 'google_ads', 'google_ads');
    await w.drain();
    const beforeB = await firstSource(w, leadB);
    await w.write(leadB, [[w.field(KEY), option('Phone')]]);
    expect(await w.value(leadB, KEY)).toBe(option('Phone'));
    expect(await firstSource(w, leadB)).toEqual(beforeB);
    // the report: the chosen "Walk-in" brought no lead to the walk-in cell
    expect((beforeB.cells.walk_in as { activity: { inquiries: number } }).activity.inquiries).toBe(0);
  });
});

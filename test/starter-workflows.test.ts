// M6-14: the starter automations, seeded as drafts. Criteria:
//   1. every seeded draft passes `validateDefinition` against the live catalogue
//   2. a tenant gets them all, none published, none sending
//   3. no draft holds message text or a patient field outside the approved list
// Isolation: seeding twice for one tenant makes no second copy; tenant B's drafts are invisible to tenant A.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerWorkflowAssign } from '../src/app/workflow-assign.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTags } from '../src/app/workflow-tags.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { registerContactGuards } from '../src/modules/contact/index.ts';
import { registerTaskAutomation } from '../src/modules/task/index.ts';
import { validateDefinition } from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import {
  STARTER_PREFIX,
  STARTER_WORKFLOWS,
  seedStarterWorkflows,
} from '../src/platform/automation/starters.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock(new Date('2026-12-04T09:00:00.000Z'));

/** The catalogue the API and the worker both build (every module's actions, guards and triggers). */
function catalogue(): AutomationRegistry {
  const a = new AutomationRegistry();
  const deps = { clock, registry: new WorkRegistry() };
  registerWorkflowTriggers(a);
  registerTaskAutomation(a, deps);
  registerContactGuards(a);
  registerWorkflowAssign(a, deps);
  registerWorkflowTags(a, deps);
  registerWorkflowMessaging(a, { ...deps, sendPath: () => undefined });
  return a;
}

/** The only patient fields a message variable may be filled from (`05d` 132). */
const APPROVED = new Set(['first_name', 'appointment_date', 'appointment_time', 'location_name']);

describe('M6-14 starter automations', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t.dispose();
  });

  it('every starter passes the catalogue validation', () => {
    const a = catalogue();
    for (const s of STARTER_WORKFLOWS)
      expect(() => validateDefinition(s.definition, s.triggerEvent, a), s.template).not.toThrow();
  });

  it('holds no message text and no field outside the approved list', () => {
    for (const s of STARTER_WORKFLOWS)
      for (const step of s.definition.steps) {
        if (step.type !== 'action') continue;
        for (const [k, v] of Object.entries(step.params ?? {})) {
          // a value is a code, a small number or a language tag; never a sentence
          expect(v, `${s.template}.${k}`).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
          if (k.startsWith('var_')) expect(APPROVED.has(v), `${s.template}.${k}`).toBe(true);
        }
      }
  });

  it('a tenant gets them all as drafts, none active, and a second seed adds nothing', async () => {
    const tenant = await makeTenant(t.db, 'Starters A');
    const first = await t.db.withTenant(tenant.tenantId, (tx) =>
      seedStarterWorkflows(tx, { clock, automation: catalogue() }),
    );
    expect(first).toBe(STARTER_WORKFLOWS.length);
    const again = await t.db.withTenant(tenant.tenantId, (tx) =>
      seedStarterWorkflows(tx, { clock, automation: catalogue() }),
    );
    expect(again).toBe(0);
    const rows = await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.workflow')
        .select(['name', 'status', 'version', 'definition'])
        .where('name', 'like', `${STARTER_PREFIX}%`)
        .execute(),
    );
    expect(rows).toHaveLength(STARTER_WORKFLOWS.length);
    for (const r of rows) {
      expect(r.status).toBe('draft');
      // version 0 and an empty live definition: nothing a run could ever read, so nothing sends
      expect(r.version).toBe(0);
      expect((r.definition as { steps: unknown[] }).steps).toHaveLength(0);
    }
  });

  it("another tenant's starters are invisible", async () => {
    const a = await makeTenant(t.db, 'Starters B');
    const b = await makeTenant(t.db, 'Starters C');
    await t.db.withTenant(a.tenantId, (tx) => seedStarterWorkflows(tx, { clock, automation: catalogue() }));
    const seenByB = await t.db.withTenant(b.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.workflow')
        .select('id')
        .where('name', 'like', `${STARTER_PREFIX}%`)
        .execute(),
    );
    expect(seenByB).toHaveLength(0);
  });
});

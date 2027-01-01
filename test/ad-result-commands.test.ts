// M16-11b part 1: the commands of the ad-result module (rules, settings, Location switches): what they accept, what they refuse, and
// what they keep from changing silently. Commands only: the routes, the permissions and the screen are M16-12b.
//   * a rule is checked field by field; a refusal names the field; a warning (a Purchase without a value) never blocks
//   * `on_since` moves when a rule is switched on, or its event, stage or target changes, and only then
//   * two rules may share a target; a rule removed and added again is found by its target
//   * a stage that is retired or a field that is archived is never refused because a rule names it: the rule counts as switched off
//     and carries a warning, until the business changes it; a new rule cannot name a retired stage
//   * a rule that names another business's stage, Location or field is refused like an unknown one; another business's rule is 404
//   * going live stores the moment and a second "live" keeps it; test stores its own; off clears both; a stale version is refused
//   * no Location row means on; the same value again changes nothing; another business's Location is unknown
//   * the audit holds codes and numbers only: no target, amount, event id or id of a lead, stage, Location or field
// Real PostgreSQL 18, synthetic data, time from the TestClock.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import {
  type AdResultCtx,
  adResultLocationOn,
  createAdRule,
  getAdResultSetting,
  getAdRule,
  listAdResultLocations,
  listAdRules,
  removeAdRule,
  rulesInForce,
  setAdResultLocation,
  setAdResultMode,
  setAdResultSwitches,
  updateAdRule,
} from '../src/modules/adresult/index.ts';
import { type InquiryCtx, updateStage } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { archiveFieldDefinition, createFieldDefinition } from '../src/platform/fields/index.ts';
import type { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import type { WorkRegistry } from '../src/platform/work/index.ts';
import { MINUTE, type World, word, world } from './support/ad-result.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let registry: WorkRegistry;
let A: World;
let B: World;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  pg = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
  A = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result commands A', 'AE'));
  B = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result commands B', 'IN'));
}, 120_000);
afterAll(async () => t?.dispose());

const ctx = (tx: TenantTx): AdResultCtx => ({
  tx,
  clock,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
});
const inquiryCtx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  }) as never;
const run = <R>(w: World, f: (c: AdResultCtx, tx: TenantTx) => Promise<R>): Promise<R> =>
  t.db.withTenant(w.tn.tenantId, (tx) => f(ctx(tx), tx));
/** what a refusal says: `bad_request:<field>:<code>`, or another problem code, or `accepted` */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    const pe = e as ProblemError;
    const first = pe.extra?.errors?.[0] as { field?: string; code?: string } | undefined;
    return first ? `${pe.code}:${first.field}:${first.code}` : String(pe.code ?? e);
  }
}
const rule = (w: World, i: Record<string, unknown>) =>
  run(w, (c) =>
    createAdRule(c, { platform: 'meta', event: 'lead_received', target: `Target ${word()}`, ...i } as never),
  );

describe('a rule is checked field by field', () => {
  it('a new rule is on from now, with the default waiting time, and the audit notes it with codes only', async () => {
    const r = await rule(A, { target: 'Lead' });
    expect(r).toMatchObject({
      enabled: true,
      inForce: true,
      waitMinutes: 1440,
      version: 1,
      channel: 'main',
      warnings: [],
    });
    expect(r.onSince?.getTime()).toBe(clock.now().getTime());
    const [row] = (
      await pg.query(`select action, data from platform.audit_log where tenant_id = $1 and entity_id = $2`, [
        A.tn.tenantId,
        r.id,
      ])
    ).rows;
    expect(row.action).toBe('ad_result.rule_created');
  });

  it('what is wrong is refused and the refusal names the field; a value that is fine next to it is accepted', async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['empty target', { target: '' }, 'bad_request:target:length'],
      ['blank target', { target: '   ' }, 'bad_request:target:length'],
      ['long target', { target: 'x'.repeat(201) }, 'bad_request:target:length'],
      ['control character', { target: 'Lead\nPurchase' }, 'bad_request:target:invalid'],
      ['waiting time below', { waitMinutes: -1 }, 'bad_request:wait_minutes:out_of_range'],
      ['waiting time above', { waitMinutes: 8641 }, 'bad_request:wait_minutes:out_of_range'],
      ['waiting time not whole', { waitMinutes: 1.5 }, 'bad_request:wait_minutes:out_of_range'],
      ['unknown event', { event: 'lead_sold' }, 'bad_request:event:invalid'],
      ['stage rule without a stage', { event: 'stage_entered' }, 'bad_request:stage_id:required'],
      [
        'stage on another event',
        { event: 'won', stageId: A.stages.contacted },
        'bad_request:stage_id:not_allowed',
      ],
      ['unknown platform', { platform: 'tiktok' }, 'bad_request:platform:invalid'],
      [
        'whatsapp channel on Google',
        { platform: 'google', channel: 'whatsapp' },
        'bad_request:channel:meta_only',
      ],
      [
        'fixed value without an amount',
        { valueMode: 'fixed', currency: 'AED' },
        'bad_request:value_amount:invalid',
      ],
      [
        'fixed value without a currency',
        { valueMode: 'fixed', valueAmount: '10.00' },
        'bad_request:currency:invalid',
      ],
      ['an amount with no value mode', { valueAmount: '10.00' }, 'bad_request:value_amount:not_allowed'],
      ['a field with no value mode', { valueFieldId: A.fieldId }, 'bad_request:value_field_id:not_allowed'],
      [
        'a field that does not exist',
        { valueMode: 'field', valueFieldId: uuidv7(), currency: 'AED' },
        'bad_request:value_field_id:unknown',
      ],
      ['an unknown Location', { locationId: uuidv7() }, 'bad_request:location_id:unknown'],
    ];
    for (const [name, input, expected] of cases) expect(await outcome(rule(A, input)), name).toBe(expected);
    // the same without the fault
    expect(await outcome(rule(A, { event: 'stage_entered', stageId: A.stages.contacted }))).toBe('accepted');
    expect(await outcome(rule(A, { valueMode: 'fixed', valueAmount: '10.00', currency: 'AED' }))).toBe(
      'accepted',
    );
    expect(await outcome(rule(A, { valueMode: 'field', valueFieldId: A.fieldId, currency: 'AED' }))).toBe(
      'accepted',
    );
    expect(await outcome(rule(A, { locationId: A.location2 }))).toBe('accepted');
    expect(await outcome(rule(A, { platform: 'meta', channel: 'whatsapp' }))).toBe('accepted');
  });

  it('only a normal number field can give the value: a text field, a sensitive field and a health field are refused', async () => {
    const make = (type: string, classification: string, permission: string | null) =>
      t.db.withTenant(A.tn.tenantId, (tx) =>
        createFieldDefinition(
          tx,
          clock,
          buildPermissionCatalogue(),
          { actorType: 'system', actorId: null, correlationId: uuidv7() },
          {
            entityType: 'inquiry',
            key: `f_${word()}`,
            label: 'f',
            type,
            classification,
            permission,
          } as never,
        ),
      );
    const text = await make('text', 'normal', null);
    const health = await make('number', 'health', 'health_data.view');
    const sensitive = await make('number', 'sensitive', 'sensitive_data.view');
    const named = await make('number', 'normal', 'inquiries.view');
    for (const [name, def] of [
      ['text', text],
      ['health', health],
      ['sensitive', sensitive],
      ['with its own permission', named],
    ] as const)
      expect(
        await outcome(rule(A, { valueMode: 'field', valueFieldId: def.id, currency: 'AED' })),
        name,
      ).toMatch(/^bad_request:value_field_id:/);
  });

  it('a Purchase without a value is a warning and is never refused', async () => {
    const r = await rule(A, { target: 'Purchase', event: 'won', valueMode: 'none' });
    expect(r.warnings).toContain('purchase_without_value');
    expect(r.inForce, 'a warning does not switch it off').toBe(true);
  });
});

describe('on_since and the version', () => {
  it('on_since moves when the rule is switched on again or its event, stage or target changes, and not for anything else; the same change twice writes nothing', async () => {
    const r = await rule(A, { target: 'Qualified', event: 'stage_entered', stageId: A.stages.contacted });
    const t0 = r.onSince?.getTime();
    clock.advance(MINUTE);
    const wait = await run(A, (c) => updateAdRule(c, r.id, { waitMinutes: 30 }));
    expect(wait.onSince?.getTime(), 'a waiting time is not a new rule').toBe(t0);
    expect(wait.version).toBe(2);
    clock.advance(MINUTE);
    const same = await run(A, (c) => updateAdRule(c, r.id, { waitMinutes: 30 }));
    expect(same.version, 'the same change again writes nothing').toBe(2);
    for (const [name, patch] of [
      ['target', { target: 'Qualified lead' }],
      ['stage', { stageId: A.stages.booked }],
      ['event', { event: 'won', stageId: null }],
    ] as const) {
      clock.advance(MINUTE);
      const before = (await run(A, (c) => getAdRule(c.tx, r.id)))?.onSince?.getTime() ?? 0;
      const moved = await run(A, (c) => updateAdRule(c, r.id, patch as never));
      expect(moved.onSince?.getTime(), name).toBe(clock.now().getTime());
      expect(moved.onSince?.getTime(), name).toBeGreaterThan(before);
    }
    clock.advance(MINUTE);
    const off = await run(A, (c) => updateAdRule(c, r.id, { enabled: false }));
    expect(off.enabled).toBe(false);
    const offAt = off.onSince?.getTime();
    clock.advance(MINUTE);
    const on = await run(A, (c) => updateAdRule(c, r.id, { enabled: true }));
    expect(on.onSince?.getTime(), 'switched on again: counts from now').toBe(clock.now().getTime());
    expect(on.onSince?.getTime()).toBeGreaterThan(offAt as number);
  });

  it('a stale version is refused and changes nothing', async () => {
    const r = await rule(A, { target: 'Versioned' });
    await run(A, (c) => updateAdRule(c, r.id, { waitMinutes: 10 }));
    expect(
      await outcome(run(A, (c) => updateAdRule(c, r.id, { waitMinutes: 20 }, { expectedVersion: 1 }))),
    ).toBe('precondition_failed');
    expect((await run(A, (c) => getAdRule(c.tx, r.id)))?.waitMinutes).toBe(10);
    expect(
      await outcome(run(A, (c) => updateAdRule(c, r.id, { waitMinutes: 20 }, { expectedVersion: 2 }))),
    ).toBe('accepted');
  });
});

describe('two rules with one target, a rule removed and added again', () => {
  it('both are kept, both are found by the target, and a rule added again is found the same way', async () => {
    const target = `Shared ${word()}`;
    const one = await rule(A, { target, event: 'won' });
    const two = await rule(A, { target, event: 'won' });
    expect(one.id).not.toBe(two.id);
    const find = () =>
      run(A, (c) => rulesInForce(c.tx, { platform: 'meta', channel: 'main', event: 'won', target }));
    expect((await find()).map((r) => r.id).sort()).toEqual([one.id, two.id].sort());
    await run(A, (c) => removeAdRule(c, one.id));
    await run(A, (c) => removeAdRule(c, two.id));
    expect(await find()).toEqual([]);
    const again = await rule(A, { target, event: 'won' });
    expect((await find()).map((r) => r.id)).toEqual([again.id]);
    expect(await outcome(run(A, (c) => removeAdRule(c, one.id))), 'a rule that is gone is unknown').toBe(
      'not_found',
    );
  });

  it('a disabled rule does not decide, and neither does the other channel, event or target', async () => {
    const target = `Filter ${word()}`;
    const on = await rule(A, { target, event: 'won' });
    await rule(A, { target, event: 'won', enabled: false });
    await rule(A, { target, event: 'visit_attended' });
    await rule(A, { target, event: 'lead_received', channel: 'whatsapp' }); // M16-13b: WhatsApp takes no 'won'
    await rule(A, { target: `${target} other`, event: 'won' });
    await rule(A, { platform: 'google', target, event: 'won' });
    const found = await run(A, (c) =>
      rulesInForce(c.tx, { platform: 'meta', channel: 'main', event: 'won', target }),
    );
    expect(found.map((r) => r.id)).toEqual([on.id]);
  });
});

describe('a stage or a field that goes is never refused, and switches the rule off', () => {
  it('a retired stage: the rule counts as switched off with a warning, can still be changed and removed, a new rule cannot name the stage, and bringing the stage back switches the rule on again', async () => {
    const w = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result commands retire', 'AE'));
    const stage = w.stages.contacted as string;
    const r = await rule(w, { target: 'Contacted', event: 'stage_entered', stageId: stage });
    const other = await rule(w, { target: 'Lead' });
    expect(r.inForce).toBe(true);
    // the business retires the stage: nothing refuses it because a rule names it
    await t.db.withTenant(w.tn.tenantId, (tx) => updateStage(inquiryCtx(tx), stage, { retired: true }));
    const gone = await run(w, (c) => getAdRule(c.tx, r.id));
    expect(gone).toMatchObject({ enabled: true, inForce: false });
    expect(gone?.warnings).toContain('stage_retired');
    expect(
      (await run(w, (c) => rulesInForce(c.tx, { platform: 'meta' }))).map((x) => x.id),
      'only the other rule decides',
    ).toEqual([other.id]);
    expect((await run(w, (c) => listAdRules(c.tx))).map((x) => x.id).sort()).toEqual([r.id, other.id].sort());
    // it can still be changed without naming a new stage, and a new rule cannot name the retired stage
    expect(await outcome(run(w, (c) => updateAdRule(c, r.id, { waitMinutes: 5 })))).toBe('accepted');
    expect(await outcome(rule(w, { event: 'stage_entered', stageId: stage }))).toBe(
      'bad_request:stage_id:retired',
    );
    // the stage comes back: the rule decides again
    await t.db.withTenant(w.tn.tenantId, (tx) => updateStage(inquiryCtx(tx), stage, { retired: false }));
    expect((await run(w, (c) => rulesInForce(c.tx, { platform: 'meta' }))).map((x) => x.id).sort()).toEqual(
      [r.id, other.id].sort(),
    );
    // and a rule of a retired stage is removed without a refusal
    await t.db.withTenant(w.tn.tenantId, (tx) => updateStage(inquiryCtx(tx), stage, { retired: true }));
    expect(await outcome(run(w, (c) => removeAdRule(c, r.id)))).toBe('accepted');
  });

  it('an archived field: the rule counts as switched off with a warning, and it is still changed or removed without a refusal', async () => {
    const w = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result commands archive', 'AE'));
    const r = await rule(w, {
      target: 'Valued',
      event: 'won',
      valueMode: 'field',
      valueFieldId: w.fieldId,
      currency: 'AED',
    });
    expect(r.inForce).toBe(true);
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        w.fieldId,
      ),
    );
    const gone = await run(w, (c) => getAdRule(c.tx, r.id));
    expect(gone).toMatchObject({ enabled: true, inForce: false });
    expect(gone?.warnings).toContain('value_field_gone');
    expect(await run(w, (c) => rulesInForce(c.tx, { platform: 'meta' }))).toEqual([]);
    // the business may fix it by choosing another field or no value, and a new rule cannot name the archived field
    expect(await outcome(rule(w, { valueMode: 'field', valueFieldId: w.fieldId, currency: 'AED' }))).toBe(
      'bad_request:value_field_id:archived',
    );
    const fixed = await run(w, (c) => updateAdRule(c, r.id, { valueMode: 'none' }));
    expect(fixed).toMatchObject({ inForce: true, valueFieldId: null, currency: null });
    expect(await outcome(run(w, (c) => removeAdRule(c, r.id)))).toBe('accepted');
  });
});

describe('one reader of the rules', () => {
  it('only rules.ts reads the rule table to decide, so a rule on a retired stage or an archived field cannot be read as on anywhere else; the rule list and the deciding read agree', async () => {
    const readers: string[] = [];
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
      );
    for (const f of walk(join(import.meta.dirname, '..', 'src')))
      if (/adresult\.rule\b/.test(readFileSync(f, 'utf8'))) readers.push(f.slice(f.indexOf('src/')));
    // the module itself (reading, export and restore of the table), the generated schema, the list of what is not exported,
    // and the delete path for settings (PADR-107), which only counts and moves a rule's Location or stage to the replacement
    expect(readers.sort()).toEqual([
      'src/app/deletion-settings.ts',
      'src/app/deletion.ts',
      'src/modules/adresult/export-sources.ts',
      'src/modules/adresult/rules.ts',
      'src/platform/db/schema.ts',
      'src/platform/export/not-exported.ts',
    ]);
    // in the delete path the table appears only as a "move" usage entry: it never reads a rule to decide anything
    for (const f of ['src/app/deletion.ts', 'src/app/deletion-settings.ts']) {
      const lines = readFileSync(join(import.meta.dirname, '..', f), 'utf8')
        .split('\n')
        .filter((l) => /adresult\.rule\b/.test(l));
      expect(lines.length, f).toBeGreaterThan(0);
      for (const l of lines)
        expect(l, f).toMatch(
          /^\s*\{ kind: 'ad_result_rules', table: 'adresult\.rule', column: '(location_id|stage_id)', role: 'move', versioned: true \},$/,
        );
    }
    // the list and the deciding read give the same answer for a rule on a retired stage and on an archived field
    const w = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result commands reader', 'AE'));
    const onStage = await rule(w, { target: 'S', event: 'stage_entered', stageId: w.stages.contacted });
    const onField = await rule(w, {
      target: 'F',
      event: 'won',
      valueMode: 'field',
      valueFieldId: w.fieldId,
      currency: 'AED',
    });
    const plain = await rule(w, { target: 'P' });
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      updateStage(inquiryCtx(tx), w.stages.contacted as string, { retired: true }),
    );
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        w.fieldId,
      ),
    );
    const listed = (await run(w, (c) => listAdRules(c.tx))).filter((r) => r.inForce).map((r) => r.id);
    const decided = (await run(w, (c) => rulesInForce(c.tx, { platform: 'meta' }))).map((r) => r.id);
    expect(decided).toEqual([plain.id]);
    expect(listed).toEqual(decided);
    expect([onStage.id, onField.id]).not.toContain(decided[0]);
  });
});

describe("isolation: another business's stage, Location, field and rule", () => {
  it("a rule that names the other business's stage, Location or field is refused like an unknown one; the same input with its own is accepted", async () => {
    expect(await outcome(rule(B, { event: 'stage_entered', stageId: A.stages.contacted }))).toBe(
      'bad_request:stage_id:unknown',
    );
    expect(await outcome(rule(B, { locationId: A.locationId }))).toBe('bad_request:location_id:unknown');
    expect(await outcome(rule(B, { valueMode: 'field', valueFieldId: A.fieldId, currency: 'INR' }))).toBe(
      'bad_request:value_field_id:unknown',
    );
    expect(await outcome(rule(B, { event: 'stage_entered', stageId: B.stages.contacted }))).toBe('accepted');
    expect(await outcome(rule(B, { locationId: B.locationId }))).toBe('accepted');
    expect(await outcome(rule(B, { valueMode: 'field', valueFieldId: B.fieldId, currency: 'INR' }))).toBe(
      'accepted',
    );
    expect(
      await outcome(run(B, (c) => setAdResultLocation(c, 'meta', A.locationId, false))),
      "A's Location in a switch",
    ).toBe('bad_request:location_id:unknown');
  });

  it("another business's rule answers like an unknown one on read, change and removal; each business lists only its own", async () => {
    const mine = await rule(A, { target: 'Only A' });
    const theirs = await rule(B, { target: 'Only B' });
    expect(await run(B, (c) => getAdRule(c.tx, mine.id))).toBeUndefined();
    expect(await outcome(run(B, (c) => updateAdRule(c, mine.id, { enabled: false })))).toBe('not_found');
    expect(await outcome(run(B, (c) => removeAdRule(c, mine.id)))).toBe('not_found');
    expect(await run(A, (c) => getAdRule(c.tx, mine.id)), 'A still has it, unchanged').toMatchObject({
      enabled: true,
      version: 1,
    });
    const listA = (await run(A, (c) => listAdRules(c.tx))).map((r) => r.id);
    const listB = (await run(B, (c) => listAdRules(c.tx))).map((r) => r.id);
    expect(listA).toContain(mine.id);
    expect(listB).toContain(theirs.id);
    expect(listA).not.toContain(theirs.id);
    expect(listB).not.toContain(mine.id);
  });
});

describe('the setting of a platform', () => {
  it('a business that never chose has everything off and no row; going live stores the moment, the same mode again keeps it, test has its own moment, off clears both', async () => {
    const w = await world(
      t,
      pg,
      clock,
      registry,
      await makeTenant(t.db, 'Ad result commands settings', 'AE'),
    );
    const none = await run(w, (c) => getAdResultSetting(c.tx, 'meta'));
    expect(none).toMatchObject({ mode: 'off', liveSince: null, testSince: null, version: 0 });
    expect(
      (
        await pg.query('select count(*)::int as n from adresult.setting where tenant_id = $1', [
          w.tn.tenantId,
        ])
      ).rows[0].n,
      'reading makes no row',
    ).toBe(0);
    const live = await run(w, (c) => setAdResultMode(c, 'meta', 'live'));
    expect(live.mode).toBe('live');
    expect(live.liveSince?.getTime()).toBe(clock.now().getTime());
    clock.advance(MINUTE);
    const again = await run(w, (c) => setAdResultMode(c, 'meta', 'live'));
    expect(again.liveSince?.getTime(), 'the moment stays').toBe(live.liveSince?.getTime());
    expect(again.version).toBe(live.version);
    const test = await run(w, (c) => setAdResultMode(c, 'meta', 'test'));
    expect(test).toMatchObject({ mode: 'test', liveSince: null });
    expect(test.testSince?.getTime()).toBe(clock.now().getTime());
    const off = await run(w, (c) => setAdResultMode(c, 'meta', 'off'));
    expect(off).toMatchObject({ mode: 'off', liveSince: null, testSince: null });
    // Google is a setting of its own
    expect((await run(w, (c) => getAdResultSetting(c.tx, 'google'))).mode).toBe('off');
    expect(await outcome(run(w, (c) => setAdResultMode(c, 'meta', 'paused' as never)))).toBe(
      'bad_request:mode:invalid',
    );
    expect(await outcome(run(w, (c) => setAdResultMode(c, 'tiktok' as never, 'live')))).toBe(
      'bad_request:platform:invalid',
    );
    expect(await outcome(run(w, (c) => setAdResultMode(c, 'meta', 'live', { expectedVersion: 1 })))).toBe(
      'precondition_failed',
    );
  });

  it("one business going live leaves another's setting alone", async () => {
    await run(A, (c) => setAdResultMode(c, 'google', 'live'));
    expect((await run(A, (c) => getAdResultSetting(c.tx, 'google'))).mode).toBe('live');
    expect((await run(B, (c) => getAdResultSetting(c.tx, 'google'))).mode).toBe('off');
  });

  it('the switches are booleans, all off at first, and the same value again changes nothing', async () => {
    const w = await world(
      t,
      pg,
      clock,
      registry,
      await makeTenant(t.db, 'Ad result commands switches', 'AE'),
    );
    const first = await run(w, (c) => setAdResultSwitches(c, 'meta', { sendPhoneHash: true }));
    expect(first).toMatchObject({ automationStages: false, sendPhoneHash: true, sendEmailHash: false });
    const again = await run(w, (c) => setAdResultSwitches(c, 'meta', { sendPhoneHash: true }));
    expect(again.version).toBe(first.version);
    expect(
      await outcome(run(w, (c) => setAdResultSwitches(c, 'meta', { automationStages: 'yes' as never }))),
    ).toBe('bad_request:automationStages:invalid');
  });
});

describe('the switch of a Location', () => {
  it("no row means on; off writes a row; the same value again keeps the moment; on again moves it; the other business's Location is unknown", async () => {
    const w = await world(
      t,
      pg,
      clock,
      registry,
      await makeTenant(t.db, 'Ad result commands locations', 'AE'),
    );
    expect(await run(w, (c) => adResultLocationOn(c.tx, 'meta', w.location2))).toEqual({
      enabled: true,
      changedAt: null,
    });
    expect(await run(w, (c) => listAdResultLocations(c.tx, 'meta'))).toEqual([]);
    expect(
      await run(w, (c) => setAdResultLocation(c, 'meta', w.location2, true)),
      'on over "no row": nothing is written',
    ).toMatchObject({ enabled: true });
    expect(await run(w, (c) => listAdResultLocations(c.tx, 'meta'))).toEqual([]);
    const off = await run(w, (c) => setAdResultLocation(c, 'meta', w.location2, false));
    expect(off).toMatchObject({ enabled: false });
    expect(off.changedAt.getTime()).toBe(clock.now().getTime());
    clock.advance(MINUTE);
    expect(
      (await run(w, (c) => setAdResultLocation(c, 'meta', w.location2, false))).changedAt.getTime(),
      'the same value: the moment stays',
    ).toBe(off.changedAt.getTime());
    clock.advance(MINUTE);
    const on = await run(w, (c) => setAdResultLocation(c, 'meta', w.location2, true));
    expect(on.changedAt.getTime(), 'switched on again: counts from now').toBe(clock.now().getTime());
    expect(await run(w, (c) => adResultLocationOn(c.tx, 'meta', w.location2))).toMatchObject({
      enabled: true,
    });
    // the other platform is not touched
    expect(await run(w, (c) => adResultLocationOn(c.tx, 'google', w.location2))).toEqual({
      enabled: true,
      changedAt: null,
    });
    expect(await outcome(run(w, (c) => setAdResultLocation(c, 'meta', A.locationId, false)))).toBe(
      'bad_request:location_id:unknown',
    );
  });
});

describe('the audit of the commands', () => {
  it('holds codes and numbers only: no target, no amount, and no id of a lead, stage, Location or field', async () => {
    const w = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result commands audit', 'AE'));
    const target = 'Secret Conversion Name';
    const r = await rule(w, {
      target,
      event: 'stage_entered',
      stageId: w.stages.contacted,
      locationId: w.location2,
      valueMode: 'fixed',
      valueAmount: '777.77',
      currency: 'AED',
    });
    await run(w, (c) => updateAdRule(c, r.id, { waitMinutes: 12, target: `${target} two` }));
    await run(w, (c) => setAdResultMode(c, 'meta', 'live'));
    await run(w, (c) => setAdResultSwitches(c, 'meta', { sendEmailHash: true }));
    await run(w, (c) => setAdResultLocation(c, 'meta', w.location2, false));
    await run(w, (c) => removeAdRule(c, r.id));
    const rows = (
      await pg.query(
        `select action, data from platform.audit_log where tenant_id = $1 and action like 'ad_result.%' order by at`,
        [w.tn.tenantId],
      )
    ).rows;
    expect(rows.length, 'every command left a note').toBeGreaterThanOrEqual(6);
    const text = JSON.stringify(rows.map((x) => x.data));
    for (const secret of [
      target,
      '777.77',
      w.stages.contacted as string,
      w.location2,
      w.fieldId,
      w.locationId,
    ])
      expect(text, secret).not.toContain(secret);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });
});

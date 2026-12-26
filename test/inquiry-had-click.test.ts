// M16-08d B6-0 (migration 000097, outline .local/m16-plans/m16-08d-b6-outline.md section 4a): the mark of the click ids a lead ever
// held, on `inquiry.first_touch_identifier`. The outline says a boolean `had_click`; the builder made it `had_click_ids text[]` (the
// NAMES held, per click id, null = a row from before the migration). These tests follow the builder's column and also assert the
// per-name consequence (a lead that held a gclid still reads "no fbclid"); if the owner wants one boolean, drop that one assertion. Written before the code, from the outline and the 08b part 2 audit, not from the implementation.
// Real PostgreSQL 18, the real composition on both sides, real `purgeClickIds`, the real erasure; synthetic data only.
//
//   every way a click id arrives turns the mark on (one database trigger, so every writer): a script visit, the WhatsApp click, an
//     other-platform click id, a later fill of the identifier row, a later row of touch_click_id; a lead that never had one stays false
//     the 90-day deletion does not clear it; a click older than the lead is deleted while the lead is young, and "no click id" is then
//     BLOCKED, never "empty"; the mark is never turned back to false; a lead that never had one reads "empty" whatever its age
//     (false); a row from before the migration (null) keeps today's age rule                                   -> `the mark`
//   an erasure removes the mark with the person                                                              -> `erasure`
//   another business's rows are untouched by this business's deletion, and still read their own                -> `isolation`
// The move and the old-format export are in test/restore-forms-history.test.ts (`a purged click id keeps its mark`).
//
// Assumes: the column `had_click_ids text[]` on inquiry.first_touch_identifier (null = row from before 000097 or an older export,
// '{}' for a new row without a click, the names once an id or a touch_click_id row exists; names are only ever added); the blocked code of a doubtful "empty" is
// `blocked_value_expired`, asserted only as "blocked". Not covered: the migration's backfill (a migration test of its own).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eraseContact } from '../src/modules/contact/index.ts';
import { purgeClickIds } from '../src/modules/inquiry/click-id-purge.ts';
import { inquiryErasureHook } from '../src/modules/inquiry/index.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import {
  cond,
  emitCreated,
  flow,
  keepingWorld,
  lastVerdict,
  leadWith,
  utm,
  verdict,
  visit,
} from './support/lead-visit.ts';
import { DAY, type Lab, startLab, type World, world } from './support/workflow-lead.ts';

let lab: Lab;
beforeAll(async () => {
  lab = await startLab('2026-12-14T09:00:00Z');
}, 180_000);
afterAll(async () => lab?.dispose());

const NOW = () => lab.clock.now();
const ago = (days: number) => new Date(NOW().getTime() - days * DAY);
const GCLID = 'GCLIDB6MARKERa1x9';
const keys = fingerprintKeys(randomBytes(32));
const ERASE = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);

/** the mark of a lead: the names, sorted and joined ('' = none held), 'null' (a row from before), or 'no row' */
async function markOf(w: World, id: string): Promise<string> {
  const r = await w.q<{ m: string[] | null }>(
    'select had_click_ids as m from inquiry.first_touch_identifier where tenant_id = $1 and inquiry_id = $2',
    [id],
  );
  return r.length === 0
    ? 'no row'
    : r[0]?.m === null
      ? 'null'
      : [...((r[0]?.m as string[]) ?? [])].sort().join(',');
}
/** a row as an older build left it: the mark is null (no column value), nothing else on it */
async function oldRow(w: World, id: string): Promise<void> {
  await w.root.query('delete from inquiry.first_touch_identifier where tenant_id = $1 and inquiry_id = $2', [
    w.tenant.tenantId,
    id,
  ]);
  await w.root.query(
    'insert into inquiry.first_touch_identifier (tenant_id, inquiry_id, had_click_ids) values ($1, $2, null)',
    [w.tenant.tenantId, id],
  );
}
const idsLeft = async (w: World, id: string) =>
  (
    await w.q<{ n: number }>(
      `select ((select count(*) from inquiry.first_touch_identifier i where i.tenant_id = $1 and i.inquiry_id = $2
                 and (i.gclid is not null or i.ctwa_clid is not null or i.fbclid is not null))
            + (select count(*) from inquiry.touch_click_id o where o.tenant_id = $1 and o.inquiry_id = $2))::int as n`,
      [id],
    )
  )[0]?.n ?? -1;
const purge = (w: World, at: Date) =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) => purgeClickIds(tx, new Date(at.getTime() - 90 * DAY)));

describe('the mark: every way a click id arrives turns it on; the deletion never clears it', () => {
  it('a script visit, the WhatsApp click, another platform click id, a later fill and a later touch_click_id row each turn it on; a lead that never had one is false (and stays false)', async () => {
    const w = await keepingWorld(lab, 'mark-arrives');
    const at = ago(1);
    const script = await leadWith(w, {
      visit: visit({ first: utm({ utm_source: 'google' }, at), clickIds: { gclid: GCLID }, clickedAt: at }),
    });
    const whatsapp = await leadWith(w, { ctwa: 'ctwa-b6-marker' });
    const other = await leadWith(w, {
      visit: visit({
        first: utm({ utm_source: 'bing' }, at),
        clickIds: { msclkid: 'MSB6a1' },
        clickedAt: at,
      }),
    });
    const none = await leadWith(w, { visit: visit({ first: utm({ utm_source: 'google' }, at) }) });
    const laterFill = await leadWith(w, { visit: visit({ first: utm({ utm_source: 'google' }, at) }) });
    const laterRow = await leadWith(w, { visit: visit({ first: utm({ utm_source: 'google' }, at) }) });
    const plain = await leadWith(w);
    expect(await markOf(w, script.id), 'script').toBe('gclid');
    expect(await markOf(w, whatsapp.id), 'whatsapp').toBe('ctwa_clid');
    expect(await markOf(w, other.id), 'other platform').toBe('msclkid');
    // the controls: a visit without a click id is a real row with the mark off; nothing about a lead that never had one is true
    expect(await markOf(w, none.id), 'visit without a click id').toBe('');
    expect(['', 'no row']).toContain(await markOf(w, plain.id));
    // a later write, whoever makes it (the database owner stands for chat fill, ad click fill, import, restore): the trigger decides
    await w.root.query(
      'update inquiry.first_touch_identifier set fbclid = $3, clicked_at = $4 where tenant_id = $1 and inquiry_id = $2',
      [w.tenant.tenantId, laterFill.id, 'FBB6late', at],
    );
    expect(await markOf(w, laterFill.id), 'a later fill').toBe('fbclid');
    await w.root.query(
      `insert into inquiry.touch_click_id (tenant_id, inquiry_id, name, value, clicked_at) values ($1, $2, 'ttclid', 'TTB6late', $3)`,
      [w.tenant.tenantId, laterRow.id, at],
    );
    expect(await markOf(w, laterRow.id), 'a later touch_click_id row').toBe('ttclid');
    // a name is never taken out: not by a write that names none, not by emptying the ids
    await w.root
      .query(
        "update inquiry.first_touch_identifier set had_click_ids = '{}' where tenant_id = $1 and inquiry_id = $2",
        [w.tenant.tenantId, script.id],
      )
      .catch(() => undefined);
    await w.root.query(
      'update inquiry.first_touch_identifier set gclid = null, clicked_at = null where tenant_id = $1 and inquiry_id = $2',
      [w.tenant.tenantId, script.id],
    );
    expect(await markOf(w, script.id), 'never taken out').toBe('gclid');
    expect(await markOf(w, none.id), 'a lead without a click stays empty-handed').toBe('');
  }, 120_000);

  it('a click older than the lead is deleted while the lead is young: the deletion leaves the mark, and "no click id" is blocked, never "empty"; a lead that never had one reads empty at any age; a row from before the migration keeps the age rule', async () => {
    const w = await keepingWorld(lab, 'mark-purge');
    const clickAge = 89;
    const had = await leadWith(w, {
      visit: visit({
        first: utm({ utm_source: 'google' }, ago(clickAge)),
        clickIds: { gclid: GCLID, msclkid: 'MSB6old' },
        clickedAt: ago(clickAge),
      }),
    });
    const never = await leadWith(w, { visit: visit({ first: utm({ utm_source: 'google' }, NOW()) }) });
    const old = await leadWith(w, { visit: visit({ first: utm({ utm_source: 'google' }, NOW()) }) });
    await oldRow(w, old.id);
    expect(await markOf(w, old.id)).toBe('null');
    const empty = await w.publish(w.admin, flow(w, cond('c', 'inquiry.click.gclid', 'is_empty')));
    const set = await w.publish(w.admin, flow(w, cond('c', 'inquiry.click.gclid', 'is_set')));
    await w.drain();
    expect(await verdict(w, set, had.id), 'the control: the id is there on the first day').toBe('completed/');
    expect(await verdict(w, empty, never.id), 'a lead without a click reads empty').toBe('completed/');
    // two days on: the click is 91 days old, the lead 2 days
    lab.clock.advance(2 * DAY);
    const done = await purge(w, NOW());
    expect(done.purged, 'the real deletion took the old click id').toBeGreaterThan(0);
    expect(await idsLeft(w, had.id), 'the ids are gone').toBe(0);
    expect(await markOf(w, had.id), 'the deletion leaves the mark').toBe('gclid,msclkid');
    expect(await markOf(w, never.id)).toBe('');
    for (const l of [had, never, old]) await emitCreated(lab, w, l.id);
    await w.drain();
    expect(
      await lastVerdict(w, empty, had.id),
      'a lead that had one is never "empty": the id was deleted, not absent',
    ).toMatch(/^blocked\/blocked_/);
    expect(await lastVerdict(w, set, had.id)).not.toBe('completed/');
    expect(await lastVerdict(w, empty, never.id), 'a lead that never had one is empty').toBe('completed/');
    // per name (the builder's design): the lead held a gclid and an msclkid, so it never reads "no fbclid" as blocked
    const emptyFb = await w.publish(w.admin, flow(w, cond('c', 'inquiry.click.fbclid', 'is_empty')));
    const emptyMs = await w.publish(w.admin, flow(w, cond('c', 'inquiry.click.msclkid', 'is_empty')));
    await emitCreated(lab, w, had.id);
    await w.drain();
    expect(await lastVerdict(w, emptyFb, had.id), 'a name this lead never held reads empty').toBe(
      'completed/',
    );
    expect(await lastVerdict(w, emptyMs, had.id), 'a name it held (another platform) is blocked').toMatch(
      /^blocked\/blocked_/,
    );
    // 200 days on: false means false, whatever the age; null (a row from before the migration) is old now and blocks
    lab.clock.advance(200 * DAY);
    for (const l of [had, never, old]) await emitCreated(lab, w, l.id);
    await w.drain();
    expect(await lastVerdict(w, empty, never.id), 'a lead that never held one: empty whatever the age').toBe(
      'completed/',
    );
    expect(await lastVerdict(w, empty, had.id)).toMatch(/^blocked\/blocked_/);
    expect(await lastVerdict(w, empty, old.id), "null: today's age rule, old: doubtful").toMatch(
      /^blocked\/blocked_/,
    );
    // and a null row that is young is still empty (the age rule, not a blanket block)
    const young = await leadWith(w, { visit: visit({ first: utm({ utm_source: 'google' }, NOW()) }) });
    await oldRow(w, young.id);
    await emitCreated(lab, w, young.id);
    await w.drain();
    expect(await lastVerdict(w, empty, young.id)).toBe('completed/');
  }, 180_000);
});

describe('rows from before the migration', () => {
  it('the column was added without a default and the default was set afterwards, so a row that existed before keeps null (the age rule); a new row starts with none held', async () => {
    const w = await world(lab, 'mark-column');
    const col = (
      await w.root.query(
        `select a.atthasmissing, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) as dflt, format_type(a.atttypid, a.atttypmod) as type
           from pg_attribute a
           left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = 'inquiry.first_touch_identifier'::regclass and a.attname = 'had_click_ids' and not a.attisdropped`,
      )
    ).rows[0];
    expect(col, 'the column exists').toBeDefined();
    expect(col.type).toBe('text[]');
    // a default given WITH the column (a constant) would be stored as the value of every row that existed before: "never had one"
    expect(col.atthasmissing, 'no value was stored for the old rows: they read null').toBe(false);
    expect(col.dflt, 'new rows start with none held').toMatch(/^'\{\}'/);
    expect(col.attnotnull, 'null stays possible: it is how a row from before is told apart').toBe(false);
  });
});

describe('erasure', () => {
  it('an erasure removes the mark with the person (no row, or no mark, is left); another person of the same business keeps hers', async () => {
    const w = await keepingWorld(lab, 'mark-erasure');
    const at = ago(1);
    const mk = () =>
      leadWith(w, {
        visit: visit({ first: utm({ utm_source: 'google' }, at), clickIds: { gclid: GCLID }, clickedAt: at }),
      });
    const gone = await mk();
    const kept = await mk();
    expect(await markOf(w, gone.id)).toBe('gclid');
    await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      eraseContact(w.ctx(tx), gone.contactId, { keys, grants: ERASE, hooks: [inquiryErasureHook] }),
    );
    expect(['no row', 'null']).toContain(await markOf(w, gone.id));
    expect(await idsLeft(w, gone.id)).toBe(0);
    expect(await markOf(w, kept.id), 'the control: the other person keeps hers').toBe('gclid');
  }, 120_000);
});

describe('isolation: the mark follows the business', () => {
  it("another business's deletion leaves this business's ids and mark; each business sees its own", async () => {
    const a = await keepingWorld(lab, 'mark-iso-a');
    const b = await keepingWorld(lab, 'mark-iso-b');
    const mk = (w: World) =>
      leadWith(w, {
        visit: visit({
          first: utm({ utm_source: 'google' }, ago(100)),
          clickIds: { gclid: GCLID },
          clickedAt: ago(100),
        }),
      });
    const la = await mk(a);
    const lb = await mk(b);
    expect(await markOf(a, la.id)).toBe('gclid');
    expect(await markOf(b, lb.id)).toBe('gclid');
    const done = await purge(a, NOW());
    expect(done.purged).toBeGreaterThan(0);
    expect(await idsLeft(a, la.id), "A's old id is gone").toBe(0);
    expect(await idsLeft(b, lb.id), "B's id stays: a deletion of A never reaches B").toBeGreaterThan(0);
    expect(await markOf(a, la.id)).toBe('gclid');
    expect(await markOf(b, lb.id)).toBe('gclid');
    // the same row read as business A is not there for B's transaction
    const wb = await world(lab, 'mark-iso-c');
    expect(await markOf(wb, la.id), "another business's lead is not visible").toBe('no row');
  }, 120_000);
});

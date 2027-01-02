// M15-DEL2 (PADR-107 phase 2): deleting stages, lost reasons, sources, Referrers, products and contact tags through the one
// deletion helper, over HTTP. What can hurt: the isolation (another tenant's item or replacement answers 404), the permission,
// a delete that would lose records (409 in_use with counts only), the move (current records move, history keeps the name),
// the stage category rule (a move never reopens or closes a lead), the tag union, and the reference lists being complete (a
// foreign key nobody declared would make every delete of a used item fail). Real PostgreSQL 18; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import {
  LOST_REASON_REFS,
  PRODUCT_REFS,
  REFERRER_REFS,
  SOURCE_REFS,
  STAGE_REFS,
  settingDeletionRoutes,
  TAG_REFS,
} from '../src/app/deletion-settings.ts';
import type { DeletionRef } from '../src/platform/deletion/index.ts';
import { registerSettingDeletionRoutes } from '../src/platform/http/routes/setting-deletion.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { type Lab, P, startLab, step, steps, type World, world } from './support/workflow-lead.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let lab: Lab;
let api: ApiHarness;

beforeAll(async () => {
  lab = await startLab();
  api = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: buildPermissionCatalogue(),
    configure: (server) =>
      registerSettingDeletionRoutes(
        server.app,
        server.pipeline,
        { clock: lab.clock, registry: lab.api.registry },
        settingDeletionRoutes(),
      ),
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

const SETTINGS = ['inquiries.view', 'inquiry_settings.manage', 'contacts.view'];

async function sessionOf(w: World, permissions: string[]): Promise<string> {
  const m = await w.member([]);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), permissions);
}

async function send(cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
const usage = (cookie: string, base: string, id: string) => send(cookie, 'GET', `${base}/${id}/usage`);
const del = (cookie: string, base: string, id: string) => send(cookie, 'DELETE', `${base}/${id}`);
const move = (cookie: string, base: string, id: string, replacementId: string) =>
  send(cookie, 'POST', `${base}/${id}/move-and-delete`, { replacement_id: replacementId });
const countOf = (u: Json, kind: string) =>
  (u.usage as { kind: string; count: number }[]).find((x) => x.kind === kind)?.count ?? 0;
const one = async (sqlText: string, args: unknown[]) => (await lab.root.query(sqlText, args)).rows[0] as Json;

async function addStage(w: World, key: string, category: 'open' | 'won' | 'lost', label = `Stage ${key}`) {
  return (
    await one(
      `insert into inquiry.stage (tenant_id, key, label, category, created_at, updated_at)
       values ($1, $2, $3, $4, now(), now()) returning id`,
      [w.tenant.tenantId, key, label, category],
    )
  ).id as string;
}
const initialStage = async (w: World) =>
  (await one('select id from inquiry.stage where tenant_id = $1 and is_initial', [w.tenant.tenantId]))
    .id as string;

describe('the reference lists', () => {
  it('name every foreign key to each deletable table', async () => {
    const lists: [string, readonly DeletionRef[]][] = [
      ['inquiry.stage', STAGE_REFS],
      ['inquiry.lost_reason', LOST_REASON_REFS],
      ['inquiry.source', SOURCE_REFS],
      ['inquiry.referrer', REFERRER_REFS],
      ['deal.product', PRODUCT_REFS],
      ['contact.tag_definition', TAG_REFS],
    ];
    for (const [table, refs] of lists) {
      const fks = await lab.root.query<{ t: string; c: string }>(
        `select c.conrelid::regclass::text as t, a.attname as c
           from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey) and a.attname <> 'tenant_id'
          where c.contype = 'f' and c.confrelid = $1::regclass`,
        [table],
      );
      const declared = new Set(refs.map((r) => `${r.table}.${r.column}`));
      expect(fks.rows.map((r) => `${r.t}.${r.c}`).filter((k) => !declared.has(k))).toEqual([]);
    }
  });
});

describe('stages', () => {
  const base = '/v1/inquiry-stages';

  it('refuses a caller without inquiry_settings.manage (403); another tenant’s stage or replacement answers 404', async () => {
    const a = await world(lab, 'sdel-a', { fields: false });
    const b = await world(lab, 'sdel-b', { fields: false });
    const sa = await addStage(a, 'spare_a', 'open');
    const sb = await addStage(b, 'spare_b', 'open');
    const viewer = await sessionOf(a, ['inquiries.view']);
    expect((await usage(viewer, base, sa)).status).toBe(403);
    expect((await del(viewer, base, sa)).status).toBe(403);
    expect((await move(viewer, base, sa, await initialStage(a))).status).toBe(403);

    const admin = await sessionOf(a, SETTINGS);
    const other = await usage(admin, base, sb);
    expect(other.status).toBe(404);
    expect(other.body).toEqual((await usage(admin, base, uuidv7())).body);
    expect((await del(admin, base, sb)).status).toBe(404);
    expect((await move(admin, base, sa, sb)).status).toBe(404);
    expect((await move(admin, base, sb, sa)).status).toBe(404);
    expect(await one('select count(*)::int as n from inquiry.stage where id = any($1)', [[sa, sb]])).toEqual({
      n: 2,
    });
    // unused: erased at once, with an audit row that holds no name
    expect((await del(admin, base, sa)).status).toBe(204);
    expect(await one('select count(*)::int as n from inquiry.stage where id = $1', [sa])).toEqual({ n: 0 });
    const audit = await one(
      `select data from platform.audit_log where action = 'inquiry_stage.deleted' and entity_id = $1`,
      [sa],
    );
    expect(JSON.stringify(audit.data)).not.toContain('Stage spare_a');
  });

  it('in use: 409 with counts only; the replacement must be live and of the same category', async () => {
    const w = await world(lab, 'sdel-use', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const from = await initialStage(w);
    await w.lead();
    await w.lead();
    const r = await del(admin, base, from);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('in_use');
    expect(countOf(r.body, 'leads')).toBe(2);
    expect(countOf(r.body, 'initial_stage')).toBe(1);
    expect(JSON.stringify(r.body)).not.toContain('Ottoline');
    // a won or a lost stage would close the leads: refused, nothing changed
    const wonStage = await addStage(w, 'other_won', 'won');
    const lostStage = await addStage(w, 'other_lost', 'lost');
    expect((await move(admin, base, from, wonStage)).body.code).toBe('target_invalid');
    expect((await move(admin, base, from, lostStage)).body.code).toBe('target_invalid');
    const retired = await addStage(w, 'retired_open', 'open');
    await lab.root.query('update inquiry.stage set retired_at = now() where id = $1', [retired]);
    expect((await move(admin, base, from, retired)).body.code).toBe('target_invalid');
    expect((await move(admin, base, from, from)).body.code).toBe('target_invalid');
    expect(await one('select count(*)::int as n from inquiry.inquiry where stage_id = $1', [from])).toEqual({
      n: 2,
    });
  });

  it('moves the leads and the initial role; history keeps the old name; the move is marked settings_move', async () => {
    const w = await world(lab, 'sdel-move', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const from = await initialStage(w);
    const fromName = (await one('select label from inquiry.stage where id = $1', [from])).label;
    const to = await addStage(w, 'new_first', 'open', 'New first stage');
    const between = await addStage(w, 'between', 'open');
    const lead = await w.lead();
    const stayed = await w.lead();
    // a real move out of the stage and back, so there is history that names it
    await lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
      const { moveStage } = await import('../src/modules/inquiry/index.ts');
      await moveStage(w.ctx(tx), lead, { stageId: between });
    });
    const before = await w.row(stayed);
    const r = await move(admin, base, from, to);
    expect(r.status).toBe(200);
    expect(r.body.moved).toEqual([{ kind: 'leads', count: 1, action: 'move' }]);
    const after = await w.row(stayed);
    expect(after.stage_id).toBe(to);
    expect(after.version).toBe(before.version + 1);
    expect(after.outcome).toBe('open');
    // the role passed: new leads start in the replacement
    expect(await one('select is_initial from inquiry.stage where id = $1', [to])).toEqual({
      is_initial: true,
    });
    // history: the old move keeps the name, its reference is empty
    const hist = await lab.root.query(
      `select from_stage_id, from_stage_label, to_stage_id, origin from inquiry.stage_change
        where inquiry_id = $1 order by changed_at, id`,
      [lead],
    );
    expect(hist.rows[0]).toMatchObject({
      from_stage_id: null,
      from_stage_label: fromName,
      to_stage_id: between,
    });
    // the moved lead's own row: origin settings_move, from the old stage (by name) to the replacement
    const moved = await one(
      `select from_stage_id, from_stage_label, to_stage_id from inquiry.stage_change
        where inquiry_id = $1 and origin = 'settings_move'`,
      [stayed],
    );
    expect(moved).toEqual({ from_stage_id: null, from_stage_label: fromName, to_stage_id: to });
    const feed = await one(
      `select origin from platform.change_entry where entity_type = 'inquiry' and entity_id = $1
        order by entity_version desc limit 1`,
      [stayed],
    );
    expect(feed.origin).toBe('settings_move');
    // no business event for the move
    expect(
      await one(
        `select count(*)::int as n from platform.business_event where entity_id = $1 and type = 'inquiry.stage_changed'`,
        [stayed],
      ),
    ).toEqual({ n: 0 });
    expect(await one('select count(*)::int as n from inquiry.stage where id = $1', [from])).toEqual({ n: 0 });
  });

  it('a published automation that names the stage blocks; a draft is re-pointed', async () => {
    const w = await world(lab, 'sdel-auto', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const from = await addStage(w, 'named', 'open');
    const to = await addStage(w, 'named_new', 'open');
    const draft = await w.draft(w.admin, steps(step('s1', 'change_stage', P.stage(from))));
    const pub = await w.publish(w.admin, steps(step('s1', 'change_stage', P.stage(from))));
    const r = await move(admin, base, from, to);
    expect(r.status).toBe(409);
    expect(r.body.usage).toEqual([{ kind: 'published_automations', count: 1, action: 'block' }]);
    await lab.root.query(`update platform.workflow set status = 'archived' where id = $1`, [pub]);
    expect((await move(admin, base, from, to)).status).toBe(200);
    const d = await one(
      'select definition::text as d, draft_definition::text as dd from platform.workflow where id = $1',
      [draft],
    );
    expect(`${d.d}${d.dd}`).not.toContain(from);
    expect(`${d.d}${d.dd}`).toContain(to);
  });
});

describe('lost reasons and sources', () => {
  it('a lost reason moves the leads and stage history keeps its name', async () => {
    const w = await world(lab, 'ldel', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const lost = (
      await one(`select id from inquiry.stage where tenant_id = $1 and category = 'lost' limit 1`, [
        w.tenant.tenantId,
      ])
    ).id as string;
    const [from, to] = [...w.reasons.values()];
    if (!from || !to) throw new Error('two lost reasons expected');
    const fromName = (await one('select label from inquiry.lost_reason where id = $1', [from])).label;
    const lead = await w.lead();
    await lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
      const { moveStage } = await import('../src/modules/inquiry/index.ts');
      await moveStage(w.ctx(tx), lead, { stageId: lost, lostReasonId: from });
    });
    const r = await move(admin, '/v1/inquiry-lost-reasons', from, to);
    expect(r.status).toBe(200);
    expect((await w.row(lead)).lost_reason_id).toBe(to);
    expect((await w.row(lead)).outcome).toBe('lost');
    const h = await one(
      `select lost_reason_id, lost_reason_label from inquiry.stage_change where inquiry_id = $1`,
      [lead],
    );
    expect(h).toEqual({ lost_reason_id: null, lost_reason_label: fromName });
  });

  it('a source used only by first touches is deleted at once; the first touch keeps its name', async () => {
    const w = await world(lab, 'srcdel', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const src = (
      await one(
        `insert into inquiry.source (tenant_id, key, label, category, created_at)
         values ($1, 'flyer', 'Street flyer', 'other', now()) returning id`,
        [w.tenant.tenantId],
      )
    ).id as string;
    const lead = await w.lead();
    // the first touch is written once (a guard trigger refuses to point it elsewhere): written anew here
    await lab.root.query('delete from inquiry.first_touch where inquiry_id = $1', [lead]);
    await lab.root.query(
      `insert into inquiry.first_touch (tenant_id, inquiry_id, provenance, source_category, source_id, captured_at)
       values ($1, $2, 'captured', 'other', $3, now())`,
      [w.tenant.tenantId, lead, src],
    );
    // and it refuses a change of its source
    await expect(
      lab.root.query('update inquiry.first_touch set source_id = $2 where inquiry_id = $1', [lead, uuidv7()]),
    ).rejects.toThrow(/only ever emptied/);
    expect((await del(admin, '/v1/inquiry-sources', src)).status).toBe(204);
    expect(
      await one('select source_id, source_label from inquiry.first_touch where inquiry_id = $1', [lead]),
    ).toEqual({
      source_id: null,
      source_label: 'Street flyer',
    });
  });
});

describe('Referrers', () => {
  it('move and delete: leads move, the person stays, history keeps who it was and never a name, feed says deleted', async () => {
    const w = await world(lab, 'rdel', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const lead = await w.lead();
    const other = await w.lead();
    const personA = (await w.row(lead)).contact_id;
    const personB = (await w.row(other)).contact_id;
    const ref = async (contactId: string) =>
      (
        await one(
          `insert into inquiry.referrer (tenant_id, contact_id, created_at) values ($1, $2, now()) returning id`,
          [w.tenant.tenantId, contactId],
        )
      ).id as string;
    const from = await ref(personA);
    const to = await ref(personB);
    await lab.root.query('update inquiry.inquiry set referrer_id = $2 where id = $1', [lead, from]);
    await lab.root.query(
      `insert into inquiry.referrer_change (tenant_id, inquiry_id, from_referrer_id, to_referrer_id, origin, changed_at)
       values ($1, $2, null, $3, 'user', now())`,
      [w.tenant.tenantId, lead, from],
    );
    const u = await usage(admin, '/v1/referrers', from);
    expect(countOf(u.body, 'leads')).toBe(1);
    expect((await del(admin, '/v1/referrers', from)).status).toBe(409);
    const r = await move(admin, '/v1/referrers', from, to);
    expect(r.status).toBe(200);
    expect((await one('select referrer_id from inquiry.inquiry where id = $1', [lead])).referrer_id).toBe(to);
    expect(await one('select count(*)::int as n from contact.contact where id = $1', [personA])).toEqual({
      n: 1,
    });
    const h = await lab.root.query(
      `select to_referrer_id, to_referrer_party, origin from inquiry.referrer_change where inquiry_id = $1
        order by origin = 'settings_move', id`,
      [lead],
    );
    expect(h.rows[0]).toEqual({
      to_referrer_id: null,
      to_referrer_party: `contact:${personA}`,
      origin: 'user',
    });
    expect(JSON.stringify(h.rows)).not.toContain('Ottoline');
    const feed = await one(
      `select op, origin from platform.change_entry where entity_type = 'referrer' and entity_id = $1`,
      [from],
    );
    expect(feed).toEqual({ op: 'deleted', origin: 'user' });
  });
});

describe('products', () => {
  it('open Deals move; a won Deal keeps the product’s name', async () => {
    const w = await world(lab, 'pdel', { fields: false });
    const admin = await sessionOf(w, ['deals.view', 'deals.manage']);
    const product = async (name: string) =>
      (
        await one(
          `insert into deal.product (tenant_id, name, price_minor, currency) values ($1, $2, 1000, 'AED') returning id`,
          [w.tenant.tenantId, name],
        )
      ).id as string;
    const from = await product('Whitening kit');
    const to = await product('Whitening kit plus');
    const deal = async (outcome: 'open' | 'won') => {
      const lead = await w.lead();
      const row = await w.row(lead);
      return (
        await one(
          `insert into deal.deal (tenant_id, inquiry_id, primary_contact_id, location_id, amount_minor, currency, outcome,
                                  closed_at, outcome_reason, product_id, created_at, updated_at)
           values ($1, $2, $3, $4, 1000, 'AED', $5, case when $5 = 'open' then null else now() end,
                   case when $5 = 'open' then null else 'explicit' end, $6, now(), now()) returning id`,
          [w.tenant.tenantId, lead, row.contact_id, w.loc1, outcome, from],
        )
      ).id as string;
    };
    const open = await deal('open');
    const won = await deal('won');
    const u = await usage(admin, '/v1/products', from);
    expect(u.body.usage).toEqual([{ kind: 'deals', count: 1, action: 'move' }]);
    expect((await sessionOf(w, ['deals.view']).then((s) => del(s, '/v1/products', from))).status).toBe(403);
    expect((await move(admin, '/v1/products', from, to)).status).toBe(200);
    expect(await one('select product_id, product_name from deal.deal where id = $1', [open])).toEqual({
      product_id: to,
      product_name: null,
    });
    expect(await one('select product_id, product_name from deal.deal where id = $1', [won])).toEqual({
      product_id: null,
      product_name: 'Whitening kit',
    });
  });
});

describe('contact tags', () => {
  it('a move is a union: every Contact keeps the replacement once', async () => {
    const w = await world(lab, 'tdel', { fields: false });
    const admin = await sessionOf(w, ['contacts.view', 'contacts.manage']);
    const tag = async (code: string) =>
      (
        await one(
          `insert into contact.tag_definition (tenant_id, code, label) values ($1, $2, $3) returning id`,
          [w.tenant.tenantId, code, `Tag ${code}`],
        )
      ).id as string;
    const from = await tag('old_tag');
    const to = await tag('new_tag');
    const onlyOld = (await w.row(await w.lead())).contact_id;
    const both = (await w.row(await w.lead())).contact_id;
    const put = (contactId: string, tagId: string) =>
      lab.root.query(
        `insert into contact.contact_tag (tenant_id, contact_id, tag_id, added_at, added_by_origin)
         values ($1, $2, $3, now(), 'user')`,
        [w.tenant.tenantId, contactId, tagId],
      );
    await put(onlyOld, from);
    await put(both, from);
    await put(both, to);
    expect((await del(admin, '/v1/contact-tags', from)).body.usage).toEqual([
      { kind: 'contacts', count: 2, action: 'move' },
    ]);
    const r = await move(admin, '/v1/contact-tags', from, to);
    expect(r.status).toBe(200);
    expect(r.body.moved).toEqual([{ kind: 'contacts', count: 2, action: 'move' }]);
    const rows = await lab.root.query(
      'select contact_id, tag_id from contact.contact_tag where contact_id = any($1) order by contact_id',
      [[onlyOld, both]],
    );
    expect(rows.rows).toHaveLength(2);
    for (const x of rows.rows) expect(x.tag_id).toBe(to);
    expect(await one('select count(*)::int as n from contact.tag_definition where id = $1', [from])).toEqual({
      n: 0,
    });
  });
});

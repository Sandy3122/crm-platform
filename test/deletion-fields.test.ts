// M15-DEL2 (PADR-107 point 7, PADR-004): deleting a custom field or one of its options, over HTTP. What can hurt: the
// isolation (another tenant's field or replacement answers 404), the permission, a delete that would lose stored values (the
// owner's rule: move the values or archive, never delete with values), a move that drops or garbles values, and an option
// leaving the history without its label. Real PostgreSQL 18; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { FIELD_OWNERS, NAMED_IN_TEXT } from '../src/app/deletion-settings.ts';
import { registerFieldDeletionRoutes } from '../src/platform/http/routes/field-deletion.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { type Lab, startLab, type World, world } from './support/workflow-lead.ts';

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
      registerFieldDeletionRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        owners: FIELD_OWNERS,
        namedIn: NAMED_IN_TEXT,
      }),
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

const MANAGE = ['custom_fields.manage', 'inquiries.view'];
const BASE = '/v1/custom-field-definitions';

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
const one = async (sqlText: string, args: unknown[]) => (await lab.root.query(sqlText, args)).rows[0] as Json;
const statusOf = async (id: string) =>
  (await one('select status from platform.field_definition where id = $1', [id]))?.status;
const valuesOf = async (lead: string) =>
  (await one('select custom_values from inquiry.inquiry where id = $1', [lead])).custom_values as Json;

describe('a custom field', () => {
  it('refuses a caller without custom_fields.manage (403); another tenant’s field or replacement answers 404', async () => {
    const a = await world(lab, 'fdel-a', { fields: false });
    const b = await world(lab, 'fdel-b', { fields: false });
    const fa = await a.newField('spare_a');
    const fb = await b.newField('spare_b');
    const viewer = await sessionOf(a, ['inquiries.view']);
    expect((await send(viewer, 'GET', `${BASE}/${fa.id}/usage`)).status).toBe(403);
    expect((await send(viewer, 'DELETE', `${BASE}/${fa.id}`)).status).toBe(403);
    const admin = await sessionOf(a, MANAGE);
    const other = await send(admin, 'DELETE', `${BASE}/${fb.id}`);
    expect(other.status).toBe(404);
    expect(other.body).toEqual((await send(admin, 'DELETE', `${BASE}/${uuidv7()}`)).body);
    const move = await send(admin, 'POST', `${BASE}/${fa.id}/move-values-and-delete`, {
      replacement_id: fb.id,
    });
    expect(move.status).toBe(404);
    expect(await statusOf(fb.id)).toBe('active');
    expect(await statusOf(fa.id)).toBe('active');
  });

  it('with no stored values it is purged at once; its key stays reserved', async () => {
    const w = await world(lab, 'fdel-empty', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const f = await w.newField('unused_note');
    expect((await send(admin, 'DELETE', `${BASE}/${f.id}`)).status).toBe(204);
    expect(await statusOf(f.id)).toBe('purged');
    // the key is never reused
    await expect(w.newField('unused_note')).rejects.toThrow();
    expect((await send(admin, 'DELETE', `${BASE}/${f.id}`)).status).toBe(404);
  });

  it('with stored values: 409 with the count only; the values move to a field of the same type, or nothing changes', async () => {
    const w = await world(lab, 'fdel-move', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const from = await w.newField('old_note');
    const to = await w.newField('new_note');
    const num = await w.newField('a_number', { type: 'number' });
    const lead = await w.lead();
    const empty = await w.lead();
    await w.write(lead, [[from, 'synthetic words']]);
    const r = await send(admin, 'DELETE', `${BASE}/${from.id}`);
    expect(r.status).toBe(409);
    expect(r.body.usage).toEqual([{ kind: 'stored_values', count: 1, action: 'move' }]);
    expect(JSON.stringify(r.body)).not.toContain('synthetic words');
    // another field type: refused, nothing moved
    const wrong = await send(admin, 'POST', `${BASE}/${from.id}/move-values-and-delete`, {
      replacement_id: num.id,
    });
    expect(wrong.body.code).toBe('target_invalid');
    expect((await valuesOf(lead))[from.id]).toBe('synthetic words');
    const before = (await one('select version from inquiry.inquiry where id = $1', [lead])).version;
    const ok = await send(admin, 'POST', `${BASE}/${from.id}/move-values-and-delete`, {
      replacement_id: to.id,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.moved).toEqual([{ kind: 'stored_values', count: 1, action: 'move' }]);
    const after = await valuesOf(lead);
    expect(after[to.id]).toBe('synthetic words');
    expect(after[from.id]).toBeUndefined();
    expect((await one('select version from inquiry.inquiry where id = $1', [lead])).version).toBe(before + 1);
    expect(await valuesOf(empty)).toEqual({});
    expect(await statusOf(from.id)).toBe('purged');
    const feed = await one(
      `select origin from platform.change_entry where entity_type = 'inquiry' and entity_id = $1
        order by entity_version desc limit 1`,
      [lead],
    );
    expect(feed.origin).toBe('settings_move');
  });

  it('a choice field moves each value through the option map; an unmapped option refuses the whole move', async () => {
    const w = await world(lab, 'fdel-choice', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const from = await w.newField('old_pick', {
      type: 'choice',
      options: [{ label: 'Red' }, { label: 'Blue' }],
    });
    const to = await w.newField('new_pick', {
      type: 'choice',
      options: [{ label: 'Crimson' }, { label: 'Navy' }],
    });
    const [red, blue] = from.options.map((o) => o.id);
    const [crimson, navy] = to.options.map((o) => o.id);
    const l1 = await w.lead();
    const l2 = await w.lead();
    await w.write(l1, [[from, red]]);
    await w.write(l2, [[from, blue]]);
    const partial = await send(admin, 'POST', `${BASE}/${from.id}/move-values-and-delete`, {
      replacement_id: to.id,
      option_map: { [red as string]: crimson },
    });
    expect(partial.status).toBe(400);
    expect(await statusOf(from.id)).toBe('active');
    expect((await valuesOf(l2))[from.id]).toBe(blue);
    const ok = await send(admin, 'POST', `${BASE}/${from.id}/move-values-and-delete`, {
      replacement_id: to.id,
      option_map: { [red as string]: crimson, [blue as string]: navy },
    });
    expect(ok.status).toBe(200);
    expect((await valuesOf(l1))[to.id]).toBe(crimson);
    expect((await valuesOf(l2))[to.id]).toBe(navy);
  });
});

describe('an option', () => {
  it('in use: 409; move and delete gives the records the other option, and the deleted one keeps its label', async () => {
    const w = await world(lab, 'odel', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const f = await w.newField('pick', {
      type: 'choice',
      options: [{ label: 'Walk-in' }, { label: 'Phoned' }],
    });
    const [walk, phone] = f.options.map((o) => o.id) as [string, string];
    const lead = await w.lead();
    await w.write(lead, [[f, walk]]);
    const r = await send(admin, 'DELETE', `${BASE}/${f.id}/options/${walk}`);
    expect(r.status).toBe(409);
    expect(r.body.usage).toEqual([{ kind: 'stored_values', count: 1, action: 'move' }]);
    expect(
      (await send(admin, 'POST', `${BASE}/${f.id}/options/${walk}/move-and-delete`, { replacement_id: walk }))
        .body.code,
    ).toBe('target_invalid');
    const ok = await send(admin, 'POST', `${BASE}/${f.id}/options/${walk}/move-and-delete`, {
      replacement_id: phone,
    });
    expect(ok.status).toBe(200);
    expect((await valuesOf(lead))[f.id]).toBe(phone);
    // the typed index follows (the field is filterable)
    expect(
      await one('select value_text from platform.field_value_index where field_id = $1 and record_id = $2', [
        f.id,
        lead,
      ]),
    ).toEqual({ value_text: phone });
    const opts = (await one('select options from platform.field_definition where id = $1', [f.id]))
      .options as Json[];
    expect(opts.find((o) => o.id === walk)).toMatchObject({ label: 'Walk-in', retired: true, deleted: true });
    // gone from the settings answer and from a second delete
    expect((await send(admin, 'DELETE', `${BASE}/${f.id}/options/${walk}`)).status).toBe(404);
    // an option nothing uses is deleted at once
    const spare = await w.newField('pick_two', {
      type: 'choice',
      options: [{ label: 'One' }, { label: 'Two' }],
    });
    expect((await send(admin, 'DELETE', `${BASE}/${spare.id}/options/${spare.options[0]?.id}`)).status).toBe(
      204,
    );
  });
});

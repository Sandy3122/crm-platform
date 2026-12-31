// M15-DEL3: the fixes of the migration review of the delete work (PADR-107, 2026-12-31). What can hurt: a Location move that
// fails with a 500 on a finished Facebook page request (H1); a restore that fails after a stage delete (H2); history ids
// rewritten to point elsewhere (M3); past campaign figures that change when a "counts as qualified" stage is deleted (M4).
// Real PostgreSQL 18; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { locationDeletable } from '../src/app/deletion.ts';
import { settingDeletionRoutes } from '../src/app/deletion-settings.ts';
import { inquiryExportSources } from '../src/modules/inquiry/export-sources.ts';
import { registerLocationDeletionRoutes } from '../src/platform/http/routes/location-deletion.ts';
import { registerSettingDeletionRoutes } from '../src/platform/http/routes/setting-deletion.ts';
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
    configure: (server) => {
      const deps = { clock: lab.clock, registry: lab.api.registry };
      registerLocationDeletionRoutes(server.app, server.pipeline, { ...deps, kind: locationDeletable() });
      registerSettingDeletionRoutes(server.app, server.pipeline, deps, settingDeletionRoutes());
    },
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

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
const addStage = async (w: World, key: string, qualified = false) =>
  (
    await one(
      `insert into inquiry.stage (tenant_id, key, label, category, counts_as_qualified, created_at, updated_at)
       values ($1, $2, $3, 'open', $4, now(), now()) returning id`,
      [w.tenant.tenantId, key, `Stage ${key}`, qualified],
    )
  ).id as string;
async function moveLead(w: World, lead: string, stageId: string) {
  await lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const { moveStage } = await import('../src/modules/inquiry/index.ts');
    await moveStage(w.ctx(tx), lead, { stageId });
  });
}
const SETTINGS = ['inquiries.view', 'inquiry_settings.manage'];

describe('H1: a finished Facebook page request', () => {
  it('is re-pointed by a Location move, not a 500', async () => {
    const w = await world(lab, 'rev-page', { fields: false });
    const admin = await sessionOf(w, ['locations.view', 'locations.manage']);
    const req = await one(
      `insert into inbound.meta_page_request (tenant_id, kind, status, idempotency_key, page_id, page_name, default_location_id,
                                              created_at, updated_at, completed_at)
       values ($1, 'connect', 'done', $2, '1234', 'Synthetic page', $3, now(), now(), now()) returning id`,
      [w.tenant.tenantId, uuidv7(), w.loc2],
    );
    const r = await send(admin, 'POST', `/v1/locations/${w.loc2}/move-and-delete`, {
      replacement_location_id: w.loc1,
    });
    expect(r.status).toBe(200);
    expect(
      await one('select default_location_id, status from inbound.meta_page_request where id = $1', [req.id]),
    ).toEqual({
      default_location_id: w.loc1,
      status: 'done',
    });
    // anything else of a finished request still cannot change
    await expect(
      lab.root.query(`update inbound.meta_page_request set page_name = 'Other' where id = $1`, [req.id]),
    ).rejects.toThrow(/ended request/);
  });
});

describe('M3 and M4: stage history after a stage delete', () => {
  it('keeps past campaign figures; history ids are only ever emptied; a kept name is written once', async () => {
    const w = await world(lab, 'rev-qual', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const qualified = await addStage(w, 'qualified_once', true);
    const after = await addStage(w, 'after_qualified');
    const lead = await w.lead();
    await moveLead(w, lead, qualified);
    await moveLead(w, lead, after);
    const figure = async () =>
      (
        await one(
          'select count(*)::int as n from platform.rv_inquiry_qualified where tenant_id = $1 and inquiry_id = $2',
          [w.tenant.tenantId, lead],
        )
      ).n as number;
    expect(await figure()).toBe(1);
    expect((await send(admin, 'DELETE', `/v1/inquiry-stages/${qualified}`)).status).toBe(204);
    expect(await figure()).toBe(1);
    const row = await one(
      `select id, to_stage_id, to_stage_label, to_stage_qualified from inquiry.stage_change
        where inquiry_id = $1 and to_stage_label is not null`,
      [lead],
    );
    expect(row).toMatchObject({
      to_stage_id: null,
      to_stage_label: 'Stage qualified_once',
      to_stage_qualified: true,
    });

    // the guard: an emptied reference never points anywhere again, a kept name is never rewritten, and a live reference is
    // never moved to another stage
    await expect(
      lab.root.query('update inquiry.stage_change set to_stage_id = $2 where id = $1', [row.id, after]),
    ).rejects.toThrow(/only ever emptied/);
    await expect(
      lab.root.query(`update inquiry.stage_change set to_stage_label = 'Renamed' where id = $1`, [row.id]),
    ).rejects.toThrow(/written once/);
    const live = await one('select id from inquiry.stage_change where inquiry_id = $1 and to_stage_id = $2', [
      lead,
      after,
    ]);
    await expect(
      lab.root.query('update inquiry.stage_change set to_stage_id = $2 where id = $1', [live.id, qualified]),
    ).rejects.toThrow(/only ever emptied/);
  });
});

describe('H2: a restore after a stage delete', () => {
  it('loads the stage history the export holds (no kept names yet): the database gives it a fallback name', async () => {
    const w = await world(lab, 'rev-restore', { fields: false });
    const admin = await sessionOf(w, SETTINGS);
    const gone = await addStage(w, 'to_delete');
    const lead = await w.lead();
    await moveLead(w, lead, gone);
    await moveLead(w, lead, await addStage(w, 'next'));
    expect((await send(admin, 'DELETE', `/v1/inquiry-stages/${gone}`)).status).toBe(204);
    // what the export carries of these rows (its own column list), then loaded the way the restore's table sink loads them
    const source = inquiryExportSources.find((s) => s.entity === 'inquiry_stage_changes');
    const columns = source?.columns ?? [];
    expect(columns).not.toContain('to_stage_label');
    const list = columns.join(', ');
    const exported = await lab.root.query(
      `select ${list} from inquiry.stage_change where inquiry_id = $1 order by changed_at, id`,
      [lead],
    );
    expect(exported.rows.some((r) => r.to_stage_id === null)).toBe(true);
    await lab.root.query('delete from inquiry.stage_change where inquiry_id = $1', [lead]);
    await lab.root.query(
      `insert into inquiry.stage_change (tenant_id, ${list})
       select $1, ${columns.map((c) => `r.${c}`).join(', ')}
         from jsonb_populate_recordset(null::inquiry.stage_change, $2::jsonb) as r`,
      [w.tenant.tenantId, JSON.stringify(exported.rows)],
    );
    const back = await lab.root.query(
      'select to_stage_id, to_stage_label from inquiry.stage_change where inquiry_id = $1 order by changed_at, id',
      [lead],
    );
    expect(back.rows).toHaveLength(exported.rows.length);
    expect(back.rows).toContainEqual({ to_stage_id: null, to_stage_label: '(deleted stage)' });
  });
});

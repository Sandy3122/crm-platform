// M16-03b part 2: what the tests of "values without a mapping" and "filling older leads" share. Built on the rig of part 1
// (test/support/tracking-routes-rig.ts: the real composed server, real PostgreSQL 18, the log lines collected).
// Everything the tests assume about the SHAPE of an answer of the new routes is in this one file (the `read*` functions at the
// end), so when the contract (`api/openapi.yaml`) names a field differently, one place changes. Synthetic data only; random
// words are letters only (seven digits in a row are refused as a phone number).
import { createContact } from '../../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../../src/modules/inquiry/index.ts';
import { createFieldDefinition } from '../../src/platform/fields/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { grantPermissions } from './api.ts';
import type { Person, Rig, Tenant } from './tracking-routes-rig.ts';

export const FILL_KIND = 'inquiry.tracking_fill';
export const PATHS = {
  unmapped: '/v1/tracking/unmapped-values',
  preview: '/v1/tracking/fill/preview',
  fill: '/v1/tracking/fill',
} as const;

/** letters only, never seven digits in a row: `word(3)` is "d", `word(30)` is "be" */
export const word = (n: number): string => {
  let s = '';
  let k = n;
  do {
    s = String.fromCharCode(97 + (k % 26)) + s;
    k = Math.floor(k / 26) - 1;
  } while (k >= 0);
  return s;
};

export interface Choice {
  id: string;
  key: string;
  options: Record<string, string>;
}
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };

/** an active, filterable choice field of the lead, with the given option labels */
export async function choiceField(
  rig: Rig,
  tenant: Tenant,
  key: string,
  labels: string[] = ['Spring', 'Summer', 'Winter'],
  extra: { permission?: string | null } = {},
): Promise<Choice> {
  const f = await rig.t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(tx, rig.clock, rig.app.permissions, actor, {
      entityType: 'inquiry',
      key,
      label: `Field ${key}`,
      type: 'choice',
      permission: extra.permission ?? null,
      filterable: true,
      options: labels.map((label) => ({ label })),
    } as never),
  );
  return { id: f.id, key, options: Object.fromEntries(f.options.map((o) => [o.label, o.id])) };
}

/** A field that gets a right of its own AFTER a mapping to it was made (a mapping to such a field cannot be made any more). */
export async function protectField(rig: Rig, field: Choice): Promise<void> {
  const c = await rig.t.raw('postgres');
  try {
    await c.query(
      `update platform.field_definition set permission = 'sensitive_data.view', classification = 'sensitive' where id = $1`,
      [field.id],
    );
  } finally {
    await c.end();
  }
}

const cx = (rig: Rig, tx: Parameters<Parameters<Rig['t']['db']['withTenant']>[1]>[0]): InquiryCtx =>
  ({
    tx,
    clock: rig.clock,
    registry: rig.app.runtime.registry,
    bus: rig.app.runtime.bus,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as unknown as InquiryCtx;

export interface LeadSpec {
  /** URL values of the first visit, e.g. { utm_campaign: 'autumn-promo' } */
  first?: Record<string, string>;
  /** URL values of the latest visit */
  latest?: Record<string, string>;
  /** a click id planted in the visit (kept in its own table, never in an answer) */
  clickIds?: Record<string, string>;
  /** a lead without any visit */
  noVisit?: boolean;
  name?: string;
}
let seq = 0;

/** one Contact and one lead with a stored visit (made as the intake makes it: a resolved visit with its kept names) */
export async function makeLead(
  rig: Rig,
  tenant: Tenant,
  locationId: string,
  spec: LeadSpec = {},
): Promise<{ inquiryId: string; contactId: string }> {
  const n = ++seq;
  const name = spec.name ?? `Fill Person ${word(n)}`;
  return rig.t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = cx(rig, tx);
    const p = await createContact(c as never, { name, locationId } as never);
    const visit =
      spec.noVisit || (!spec.first && !spec.latest)
        ? undefined
        : {
            visitorId: `vis_fill_${word(n)}`,
            ...(spec.first
              ? {
                  first: {
                    at: new Date('2026-12-20T10:00:00.000Z'),
                    page: 'https://shop.example.com/a',
                    values: spec.first,
                  },
                }
              : {}),
            ...(spec.latest
              ? {
                  latest: {
                    at: new Date('2026-12-22T10:00:00.000Z'),
                    page: 'https://shop.example.com/b',
                    values: spec.latest,
                  },
                }
              : {}),
            ...(spec.clickIds ? { clickIds: spec.clickIds } : {}),
            keep: new Set([
              ...Object.keys(spec.first ?? {}),
              ...Object.keys(spec.latest ?? {}),
              ...Object.keys(spec.clickIds ?? {}).filter((x) => x === 'msclkid' || x === 'ttclid'),
            ]),
          };
    const i = await createInquiry(c, {
      contactId: p.id,
      locationId,
      ...(visit ? { sourceCategory: 'website', visit } : {}),
    } as never);
    return { inquiryId: i.id as string, contactId: p.id as string };
  });
}

/** a lead's stored row, read as the superuser (outside row level security: for looking, never for acting) */
export async function leadRow(
  rig: Rig,
  inquiryId: string,
): Promise<{
  custom_values: Record<string, unknown>;
  version: number;
  last_activity_at: Date;
  updated_at: Date;
  stage_id: string;
  outcome: string;
}> {
  const c = await rig.t.raw('postgres');
  try {
    const r = await c.query(
      'select custom_values, version, last_activity_at, updated_at, stage_id, outcome from inquiry.inquiry where id = $1',
      [inquiryId],
    );
    return r.rows[0];
  } finally {
    await c.end();
  }
}
/** a value a person set by hand, as a fixture: the version and the activity clock stay as they were */
export async function setCustom(rig: Rig, inquiryId: string, field: Choice, optionId: string): Promise<void> {
  const c = await rig.t.raw('postgres');
  try {
    await c.query(
      `update inquiry.inquiry set custom_values = custom_values || jsonb_build_object($2::text, $3::text) where id = $1`,
      [inquiryId, field.id, optionId],
    );
  } finally {
    await c.end();
  }
}
/** the option a lead holds for a field now (null when empty) */
export const fieldValue = async (rig: Rig, inquiryId: string, field: Choice): Promise<unknown> =>
  (await leadRow(rig, inquiryId)).custom_values[field.id] ?? null;

/** a row count by SQL as the superuser, for what the tests look at in tables */
export async function scalar(rig: Rig, text: string, params: unknown[] = []): Promise<string> {
  const c = await rig.t.raw('postgres');
  try {
    return String((await c.query(text, params)).rows[0]?.n ?? '0');
  } finally {
    await c.end();
  }
}
export async function rowsOf<T = Record<string, unknown>>(
  rig: Rig,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = await rig.t.raw('postgres');
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}

/** a member with `tracking.manage` held tenant-wide plus other rights, some of them for one Location only */
export async function managerWith(
  rig: Rig,
  tenant: Tenant,
  tenantWide: string[],
  atLocation: { id: string; perms: string[] } | null = null,
): Promise<Person> {
  const person = await rig.member(tenant.tenantId, ['locations.view', 'tracking.manage', ...tenantWide]);
  if (atLocation)
    await grantPermissions(
      rig.t.db,
      tenant.tenantId,
      { kind: 'membership', id: person.membershipId },
      atLocation.perms,
      atLocation.id,
    );
  return person;
}

// ---- running the queue -------------------------------------------------------------------------------------------------------

export const poolD = (rig: Rig, workerId: string, concurrency = 1): WorkerPool =>
  new WorkerPool(rig.t.db, rig.app.runtime.registry, rig.clock, {
    pool: 'd',
    workerId,
    concurrency,
    random: () => 0,
  });

/** Run pool d until it finds nothing to claim (an item that enqueues the next one is followed). Returns the number of items run. */
export async function drain(pool: WorkerPool, limit = 200): Promise<number> {
  let ran = 0;
  for (let i = 0; i < limit; i++) {
    const got = await pool.runOnce();
    if (got.length === 0) return ran;
    ran += got.length;
  }
  throw new Error('the queue did not empty');
}

export interface FillItem {
  id: string;
  state: string;
  attempt: number;
  ref_id: string | null;
  last_error_code: string | null;
  ordering_key: string | null;
}
/** the fill items of a business, oldest first */
export const fillItems = (rig: Rig, tenantId: string): Promise<FillItem[]> =>
  rowsOf<FillItem>(
    rig,
    `select id, state, attempt, ref_id, last_error_code, ordering_key from platform.work_item
      where tenant_id = $1 and kind = $2 order by created_at, id`,
    [tenantId, FILL_KIND],
  );

// ---- the routes ----------------------------------------------------------------------------------------------------------------

export const unmappedUrl = (name: string) => `${PATHS.unmapped}?name=${encodeURIComponent(name)}`;

export interface Unmapped {
  rows: { value: string; count: number }[];
  more: boolean;
  omitted: boolean;
  lookPersonal: number;
  raw: Record<string, unknown>;
}
/** The shape of GET /v1/tracking/unmapped-values (api/openapi.yaml): one place to change. */
export function readUnmapped(body: Record<string, unknown>): Unmapped {
  const data = ((body.data ?? []) as Record<string, unknown>[]).map((r) => ({
    value: String(r.value),
    count: Number(r.count ?? r.leads ?? r.lead_count),
  }));
  return {
    rows: data,
    more: Boolean(body.more),
    omitted: Boolean(body.omitted),
    lookPersonal: Number(body.looks_personal_count ?? 0),
    raw: body,
  };
}

export interface Preview {
  leadsScanned: number;
  wouldFill: number;
  perField: Record<string, number>;
  complete: boolean;
  tag: string;
  raw: Record<string, unknown>;
}
/** The shape of POST /v1/tracking/fill/preview: one place to change. */
export function readPreview(body: Record<string, unknown>): Preview {
  const per = (body.per_field ?? body.fields ?? []) as Record<string, unknown>[] | Record<string, number>;
  const perField: Record<string, number> = Array.isArray(per)
    ? Object.fromEntries(per.map((f) => [String(f.field_id ?? f.id), Number(f.would_fill ?? f.count)]))
    : per;
  return {
    leadsScanned: Number(body.leads_scanned),
    wouldFill: Number(body.would_fill),
    perField,
    complete: Boolean(body.complete),
    tag: String(body.settings_tag),
    raw: body,
  };
}

export interface FillState {
  state: string;
  reason: string | null;
  raw: Record<string, unknown>;
}
/** The shape of GET /v1/tracking/fill: one place to change. */
export function readState(body: Record<string, unknown>): FillState {
  const state = String(body.state ?? body.status);
  return { state, reason: (body.reason as string | null | undefined) ?? null, raw: body };
}

/**
 * Time passes for the queue without the clock of the sessions moving (a session would expire): the retry of a failed item is due now
 * and the lease of a claimed one has run out.
 */
export async function letTimePass(rig: Rig, tenantId: string): Promise<void> {
  const now = rig.clock.now();
  await rowsOf(
    rig,
    `update platform.work_item set not_before = $2
      where tenant_id = $1 and kind = $3 and state = 'ready' and not_before > $2`,
    [tenantId, now, FILL_KIND],
  );
  await rowsOf(
    rig,
    `update platform.work_item set lease_until = $2 where tenant_id = $1 and kind = $3 and state = 'claimed'`,
    [tenantId, new Date(now.getTime() - 1000), FILL_KIND],
  );
}

// M16-03a PART 2 (PADR-017, 018, 037, 051, 101): what a visit MEANS when a lead arrives. Written from the task's criteria and the
// approved plan ("DECIDED" at its top and the list "PR 2", docs/build/TASKS-M16.md, M16-03a) before the code exists. Real
// PostgreSQL 18; the real composed intake (`createLeadIntake`) with the real create command, the field catalogue and the
// work registry. Synthetic data only.
//
// What it proves: a business's own URL value is kept and mapped to a choice option with no code change, and nothing about a
// mapping ever stops a lead (no match, a retired option, an archived field, another required field left empty); a business
// without the starting rows still keeps its UTM values from the first lead; unknown names are listed without their content;
// a source rule changes the category only (and only at creation, never for a Meta form lead) and never makes a Meta lead id; a
// click id the business ignores is not stored; a fault while the visit is resolved never loses the lead; the commands refuse
// what the plan says they refuse, answer another business's ids as unknown, and write an audit row; nothing a visitor or a
// business typed reaches a log, the audit log, the change feed, an event or an error.
//
// Interfaces taken from the plan (names exactly as it gives them; the shapes the plan leaves open are listed in the report):
//   * `LeadIntakeRequest` gets `channel: 'meta_form' | 'website' | 'webhook'` and `visit?: VisitInput` (without `keep`).
//   * `src/modules/inquiry/tracking.ts`: listUrlValues(tx), addUrlValue(c, {name, label?}), setUrlValue(c, name, {state?, label?}),
//     listUnknownUrlNames(tx), listUrlValueMaps(tx), addUrlValueMap(c, {urlName, fieldId, optionId, match, pattern,
//     caseSensitive?}), updateUrlValueMap(c, id, {...}), removeUrlValueMap(c, id), orderUrlValueMaps(c, ids), and the same five
//     for SourceRule (addSourceRule takes {urlName, match, pattern?, caseSensitive?, category}). A write answers
//     {id | name, version, warnings}; `warnings` holds the codes (strings, or objects with a `code`).
//   * `src/platform/inbound/websites.ts`: addWebsite(tx, {name, allowedOrigins, consentMode?}), listWebsites(tx), getWebsite(tx, id),
//     updateWebsite(tx, id, {...}), lookupWebsiteByKey(db, key).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { companyErasureHook } from '../src/modules/company/index.ts';
import { type ContactCtx, createContact, eraseContact } from '../src/modules/contact/index.ts';
import {
  createInquiry,
  getInquiry,
  type InquiryCtx,
  inquiryErasureHook,
} from '../src/modules/inquiry/index.ts';
import {
  addSourceRule as addSourceRuleRaw,
  addUrlValueMap as addUrlValueMapRaw,
  addUrlValue as addUrlValueRaw,
  listSourceRules,
  listUnknownUrlNames,
  listUrlValueMaps,
  listUrlValues,
  orderSourceRules,
  orderUrlValueMaps,
  removeSourceRule,
  removeUrlValueMap,
  setUrlValue as setUrlValueRaw,
  updateSourceRule as updateSourceRuleRaw,
  updateUrlValueMap as updateUrlValueMapRaw,
} from '../src/modules/inquiry/tracking.ts';
import { ensureTrackingRows } from '../src/modules/inquiry/tracking-setup.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import {
  archiveFieldDefinition,
  catalogueFor,
  createFieldDefinition,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import type { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import type { LeadIntakeRequest } from '../src/platform/inbound/port.ts';
import {
  addWebsite,
  getWebsite,
  listWebsites,
  lookupWebsiteByKey,
  updateWebsite,
} from '../src/platform/inbound/websites.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { scanText } from '../tools/checks/privacy-scan.ts';
import type { SyntheticSet } from '../tools/checks/synthetic-pii.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

/** a write answers `{record, warnings}`; the tests read the record's fields beside `warnings` */
const flat = async (p: Promise<object>) => {
  // the shape the plan left open: `{...record, warnings}` or `{record, warnings}`; either is read as one flat object
  const r = (await p) as { record?: object; warnings?: readonly string[] };
  return { ...(r.record ?? r), warnings: r.warnings ?? [] } as { id: string; warnings: readonly string[] };
};
const addUrlValue = (c: Parameters<typeof addUrlValueRaw>[0], i: Parameters<typeof addUrlValueRaw>[1]) =>
  flat(addUrlValueRaw(c, i));
const setUrlValue = (
  c: Parameters<typeof setUrlValueRaw>[0],
  n: string,
  i: Parameters<typeof setUrlValueRaw>[2],
) => flat(setUrlValueRaw(c, n, i));
const addUrlValueMap = (
  c: Parameters<typeof addUrlValueMapRaw>[0],
  i: Parameters<typeof addUrlValueMapRaw>[1],
) => flat(addUrlValueMapRaw(c, i));
const updateUrlValueMap = (
  c: Parameters<typeof updateUrlValueMapRaw>[0],
  id: string,
  i: Record<string, unknown>,
) => flat(updateUrlValueMapRaw(c, id, i as never));
const addSourceRule = (
  c: Parameters<typeof addSourceRuleRaw>[0],
  i: Parameters<typeof addSourceRuleRaw>[1],
) => flat(addSourceRuleRaw(c, i));
const updateSourceRule = (
  c: Parameters<typeof updateSourceRuleRaw>[0],
  id: string,
  i: Record<string, unknown>,
) => flat(updateSourceRuleRaw(c, id, i as never));

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-12-24T09:00:00Z');
const permissions = buildPermissionCatalogue();
const staff = uuidv7();
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
let t: TestDb;
let runtime: ReturnType<typeof composeRuntime>;
let intake: ReturnType<typeof createLeadIntake>;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  runtime = composeRuntime(t.db, clock);
  intake = createLeadIntake({ clock, bus: runtime.bus, permissions });
}, 90_000);
afterAll(async () => t?.dispose());

// ---------------------------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------------------------
const cx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry: runtime.registry,
    bus: runtime.bus,
    actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
/** run a command (or several) as staff of one business */
const run = <R>(w: { tenant: Tenant }, fn: (c: InquiryCtx, tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(w.tenant.tenantId, (tx) => fn(cx(tx), tx));
const read = <R>(w: { tenant: Tenant }, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(w.tenant.tenantId, fn);
const q = <R = Record<string, unknown>>(tenant: Tenant, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);

interface World {
  tenant: Tenant;
  /** a filterable choice field of the lead, with its options by label */
  field: { id: string; key: string };
  opt: Record<'Spring' | 'Summer' | 'Autumn', string>;
}

/** a business with the starting rows, one choice field and nothing else */
async function world(label: string, o: { rows?: boolean } = {}): Promise<World> {
  const tenant = await makeTenant(t.db, `Tracking intake ${label} ${++seq}`, 'AE');
  if (o.rows !== false) await t.db.withTenant(tenant.tenantId, (tx) => ensureTrackingRows(tx, clock, actor));
  const f = await t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(tx, clock, permissions, actor, {
      entityType: 'inquiry',
      key: 'campaign_group',
      label: 'Campaign group',
      type: 'choice',
      permission: null,
      filterable: true,
      options: [{ label: 'Spring' }, { label: 'Summer' }, { label: 'Autumn' }],
    }),
  );
  const opt = Object.fromEntries(f.options.map((x) => [x.label, x.id])) as World['opt'];
  return { tenant, field: { id: f.id, key: f.key }, opt };
}

const phone = () => `+971500${String(910000 + ++seq)}`;
interface Arrival {
  channel?: LeadIntakeRequest['channel'];
  sourceCategory?: LeadIntakeRequest['sourceCategory'];
  leadRef?: string;
  visit?: Record<string, unknown>;
  answers?: { fieldKey: string; value: string }[];
  campaignId?: string | null;
  phone?: string;
}
/** a lead from outside, through the real intake, in its own transaction */
async function arrive(w: { tenant: Tenant }, o: Arrival = {}) {
  const channel = o.channel ?? 'website';
  const r = await t.db.withTenant(w.tenant.tenantId, (tx) =>
    intake.createLead({
      tx,
      registry: runtime.registry,
      correlationId: uuidv7(),
      intake: {
        contact: {
          fullName: 'Synthetic Tracking Person',
          firstName: null,
          lastName: null,
          phone: o.phone ?? phone(),
          email: null,
        },
        identified: true,
        inquiryFields: o.answers ?? [],
        locationId: null,
        locationFrom: 'none',
        consents: [],
        unmapped: [],
      },
      channel,
      sourceCategory: o.sourceCategory ?? (channel === 'meta_form' ? 'meta_ads' : 'website'),
      attribution: {
        formId: null,
        adId: null,
        adsetId: null,
        campaignId: o.campaignId ?? null,
        organic: false,
      },
      leadRef:
        o.leadRef ?? (channel === 'meta_form' ? `94207${String(++seq).padStart(5, '0')}` : `sub-${++seq}`),
      consentSource: channel === 'meta_form' ? 'meta_lead_form' : 'website_form',
      submittedAt: clock.now(),
      ...(o.visit ? { visit: o.visit } : {}),
    } as unknown as LeadIntakeRequest),
  );
  if (r.outcome !== 'created') throw new Error(`the lead was not created: ${r.outcome}`);
  return {
    ...r,
    lead: (await read(w, (tx) => getInquiry(tx, r.inquiryId))) as NonNullable<
      Awaited<ReturnType<typeof getInquiry>>
    >,
  };
}
const AT = new Date('2026-12-20T10:00:00.000Z');
/** a visit whose first touch carries these URL values */
const visit = (values: Record<string, string>, more: Record<string, unknown> = {}) => ({
  visitorId: 'v_tracking_intake_1',
  first: { at: AT, page: 'https://shop.example.com/offer', values },
  ...more,
});
const stored = async (w: { tenant: Tenant }, inquiryId: string, kind: 'first' | 'latest' = 'first') =>
  Object.fromEntries(
    (
      await q<{ name: string; value: string }>(
        w.tenant,
        sql`select name, value from inquiry.touch_value where inquiry_id = ${inquiryId} and kind = ${kind}`,
      )
    ).map((r) => [r.name, r.value]),
  );
const identifier = async (w: { tenant: Tenant }, inquiryId: string) =>
  (
    await q<Record<string, string | null>>(
      w.tenant,
      sql`select gclid, gbraid, wbraid, fbclid, fbc, fbp, meta_lead_id from inquiry.first_touch_identifier where inquiry_id = ${inquiryId}`,
    )
  )[0];
const unknownNames = async (w: { tenant: Tenant }) =>
  (await read(w, (tx) => listUnknownUrlNames(tx))).map((n) => n.name).sort();

/** a refused command: its Problem code and the `{field, code}` list */
async function refused(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const pe = e as ProblemError;
    return { code: pe.code, errors: pe.extra?.errors ?? [], text: JSON.stringify([pe.message, pe.extra]) };
  }
  return { code: 'accepted', errors: [] as { field: string; code: string }[], text: '' };
}
const warningCodes = (r: { warnings?: readonly unknown[] }) =>
  (r.warnings ?? []).map((w) => (typeof w === 'string' ? w : (w as { code: string }).code));
let superClient: Awaited<ReturnType<TestDb['raw']>> | undefined;
const rawSql = async (statement: string, values: unknown[] = []) => {
  superClient ??= await t.raw('postgres');
  return (await superClient.query(statement, values)).rows as Record<string, unknown>[];
};
const countOf = async (table: string, tenantId: string) =>
  Number((await rawSql(`select count(*)::int as n from ${table} where tenant_id = $1`, [tenantId]))[0]?.n);

/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  superClient ??= await t.raw('postgres');
  const c = superClient;
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}
async function drain() {
  const pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'd',
    workerId: 'tracking-intake',
    concurrency: 2,
  });
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
}

// ---------------------------------------------------------------------------------------------------------------------------
// criterion: a business's own URL value is kept and mapped with no code change; a value without a mapping never blocks the lead
// ---------------------------------------------------------------------------------------------------------------------------
describe('a business keeps its own URL value and maps it to an option, with no code change', () => {
  it('the value is stored with the visit and sets the choice field; a name the business does not keep is not stored', async () => {
    const w = await world('own value');
    await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Spring,
        match: 'starts_with',
        pattern: 'spring',
      });
    });
    const { lead, inquiryId } = await arrive(w, {
      visit: visit({ ad_theme: 'Spring-Smile', not_kept_name: 'zzz' }),
    });
    expect(lead.customValues).toMatchObject({ [w.field.id]: w.opt.Spring });
    expect(await stored(w, inquiryId)).toEqual({ ad_theme: 'Spring-Smile' }); // as it came; the other name is not kept
  });

  it('the same visit does nothing to the field once the mapping is removed (the mapping, not luck, set it)', async () => {
    const w = await world('removed map');
    const m = await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      return addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Summer,
        match: 'exact',
        pattern: 'summer-smile',
      });
    });
    const withMap = await arrive(w, { visit: visit({ ad_theme: 'Summer-Smile' }) });
    expect(withMap.lead.customValues).toMatchObject({ [w.field.id]: w.opt.Summer });
    await run(w, (c) => removeUrlValueMap(c, (m as { id: string }).id));
    const without = await arrive(w, { visit: visit({ ad_theme: 'Summer-Smile' }) });
    expect(Object.keys(without.lead.customValues ?? {})).not.toContain(w.field.id);
    expect(await stored(w, without.inquiryId)).toEqual({ ad_theme: 'Summer-Smile' }); // still kept
  });

  it('exact needs the whole value, starts_with the beginning; case is ignored unless the mapping is case sensitive; the value is trimmed', async () => {
    const w = await world('match kinds');
    await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Spring,
        match: 'exact',
        pattern: 'spring',
      });
      await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Autumn,
        match: 'starts_with',
        pattern: 'Fall',
        caseSensitive: true,
      });
    });
    const set = async (v: string) =>
      (await arrive(w, { visit: visit({ ad_theme: v }) })).lead.customValues?.[w.field.id];
    expect(await set('SPRING')).toBe(w.opt.Spring); // case ignored
    expect(await set('  spring  ')).toBe(w.opt.Spring); // trimmed
    expect(await set('spring-sale')).toBeUndefined(); // exact is not "starts with"
    expect(await set('Fall-Sale')).toBe(w.opt.Autumn);
    expect(await set('fall-sale')).toBeUndefined(); // case sensitive
  });

  it('the first match by position wins, and the order command changes which that is', async () => {
    const w = await world('position');
    const ids = await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      const a = await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Spring,
        match: 'starts_with',
        pattern: 'sp',
      });
      const b = await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Summer,
        match: 'exact',
        pattern: 'spring',
      });
      return [(a as { id: string }).id, (b as { id: string }).id];
    });
    const got = async () =>
      (await arrive(w, { visit: visit({ ad_theme: 'spring' }) })).lead.customValues?.[w.field.id];
    expect(await got()).toBe(w.opt.Spring); // both match; the first added is first
    await run(w, (c) => orderUrlValueMaps(c, [ids[1] as string, ids[0] as string]));
    expect(await got()).toBe(w.opt.Summer);
  });

  it('many values may map to one option', async () => {
    const w = await world('many to one');
    await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      for (const p of ['sp_a', 'sp_b', 'sp_c'])
        await addUrlValueMap(c, {
          urlName: 'ad_theme',
          fieldId: w.field.id,
          optionId: w.opt.Spring,
          match: 'exact',
          pattern: p,
        });
    });
    for (const v of ['sp_a', 'sp_b', 'sp_c'])
      expect((await arrive(w, { visit: visit({ ad_theme: v }) })).lead.customValues?.[w.field.id], v).toBe(
        w.opt.Spring,
      );
  });

  it('the first visit decides; the latest only when the first has no such value', async () => {
    const w = await world('first or latest');
    await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Spring,
        match: 'exact',
        pattern: 'spring',
      });
      await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Autumn,
        match: 'exact',
        pattern: 'autumn',
      });
    });
    const both = await arrive(w, {
      visit: { ...visit({ ad_theme: 'spring' }), latest: { at: AT, values: { ad_theme: 'autumn' } } },
    });
    expect(both.lead.customValues).toMatchObject({ [w.field.id]: w.opt.Spring });
    const onlyLatest = await arrive(w, {
      visit: { ...visit({ utm_source: 'news' }), latest: { at: AT, values: { ad_theme: 'autumn' } } },
    });
    expect(onlyLatest.lead.customValues).toMatchObject({ [w.field.id]: w.opt.Autumn });
  });

  it('what the person answered in the form beats the URL mapping for the same field', async () => {
    const w = await world('form wins');
    await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      await addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Spring,
        match: 'exact',
        pattern: 'spring',
      });
    });
    const r = await arrive(w, {
      visit: visit({ ad_theme: 'spring' }),
      answers: [{ fieldKey: w.field.key, value: 'Autumn' }],
    });
    expect(r.lead.customValues).toMatchObject({ [w.field.id]: w.opt.Autumn });
    expect(r.unmapped ?? []).toEqual([]);
  });
});

describe('a mapping never stops a lead, and a mapping that cannot be applied is dropped silently', () => {
  const setup = async (label: string) => {
    const w = await world(label);
    const m = await run(w, async (c) => {
      await addUrlValue(c, { name: 'ad_theme' });
      return addUrlValueMap(c, {
        urlName: 'ad_theme',
        fieldId: w.field.id,
        optionId: w.opt.Spring,
        match: 'exact',
        pattern: 'spring',
      });
    });
    return { w, m };
  };
  const created = async (w: World, values: Record<string, string>) => {
    const r = await arrive(w, { visit: visit(values) });
    expect(r.unmapped ?? [], 'a dropped mapping is never listed as a form answer').toEqual([]);
    return r;
  };

  it('a value with no mapping: the lead is created and the value is kept', async () => {
    const { w } = await setup('no match');
    const r = await created(w, { ad_theme: 'something-else' });
    expect(Object.keys(r.lead.customValues ?? {})).not.toContain(w.field.id);
    expect(await stored(w, r.inquiryId)).toEqual({ ad_theme: 'something-else' });
  });

  it('an option retired after the mapping was made: the lead is created and the field stays empty', async () => {
    const { w } = await setup('retired');
    await read(w, (tx) =>
      updateFieldDefinition(tx, clock, actor, w.field.id, { retireOptionIds: [w.opt.Spring] }),
    );
    const r = await created(w, { ad_theme: 'spring' });
    expect(Object.keys(r.lead.customValues ?? {})).not.toContain(w.field.id);
  });

  it('a field archived after the mapping was made: the lead is created and nothing is written to it', async () => {
    const { w } = await setup('archived');
    await read(w, (tx) => archiveFieldDefinition(tx, clock, actor, w.field.id));
    const r = await created(w, { ad_theme: 'spring' });
    expect(Object.keys(r.lead.customValues ?? {})).not.toContain(w.field.id);
  });

  it('another lead field that is required and empty: the lead is created (the defect the first URL mapping would have caused)', async () => {
    const { w } = await setup('required other');
    await read(w, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        key: 'preferred_branch',
        label: 'Preferred branch',
        type: 'text',
        permission: null,
        required: true,
      }),
    );
    const r = await created(w, { ad_theme: 'spring' });
    expect(r.lead.customValues).toMatchObject({ [w.field.id]: w.opt.Spring }); // the mapping worked ...
    // ... and staff still must fill the required field (the strict path is not weakened)
    const staffCreate = await refused(
      run(w, async (c, tx) => {
        const p = await createContact(c as ContactCtx, {
          name: 'Staff Tracking Person',
          locationId: w.tenant.locationIds[0] as string,
        });
        return createInquiry(c, {
          contactId: p.id,
          locationId: w.tenant.locationIds[0] as string,
          custom: {
            changes: { [w.field.id]: w.opt.Spring },
            grants: new Grants([{ permission: 'locations.view', scope: { type: 'tenant' as const } }]),
            catalogue: await catalogueFor(tx, permissions, 'inquiry'),
          },
        });
      }),
    );
    expect(staffCreate.code).toBe('required');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// criterion: a tenant made before M16 keeps UTM values from its first lead after the release
// ---------------------------------------------------------------------------------------------------------------------------
describe('a business made before M16 keeps its UTM values from the first lead', () => {
  it('with no starting rows at all, the nine UTM names are kept and the Google click id still counts as Google Ads', async () => {
    const w = await world('before M16', { rows: false });
    expect(await countOf('inquiry.url_value', w.tenant.tenantId), 'the business has no rows yet').toBe(0);
    const r = await arrive(w, {
      visit: {
        ...visit({
          utm_source: 'google',
          utm_medium: 'cpc',
          utm_campaign: 'Spring Offer',
          utm_marketing_tactic: 'remarketing',
          other_name: 'zzz',
        }),
        clickIds: { gclid: 'GclidBeforeM16' },
      },
    });
    expect(await stored(w, r.inquiryId)).toEqual({
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'Spring Offer',
      utm_marketing_tactic: 'remarketing',
    });
    expect((await identifier(w, r.inquiryId))?.gclid).toBe('GclidBeforeM16');
    expect(r.lead.firstTouch.sourceCategory).toBe('google_ads');
    expect(
      await countOf('inquiry.url_value', w.tenant.tenantId),
      'the intake wrote no setup row itself',
    ).toBe(0);
  });

  it('once its rows exist they decide: a name the business ignored is no longer kept', async () => {
    const w = await world('rows decide');
    await run(w, (c) => setUrlValue(c, 'utm_term', { state: 'ignored' }));
    const r = await arrive(w, { visit: visit({ utm_source: 'google', utm_term: 'dentist near me' }) });
    expect(await stored(w, r.inquiryId)).toEqual({ utm_source: 'google' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// criterion: an unknown URL name is listed, and its content is nowhere in the database
// ---------------------------------------------------------------------------------------------------------------------------
describe('an unknown URL name is listed without its content', () => {
  it('the name is listed; its planted value is in no table (every text and json column is scanned)', async () => {
    const w = await world('unknown');
    const VALUE = 'UnknownContentQuillZq41';
    const r = await arrive(w, { visit: visit({ promo_probe: VALUE, utm_source: 'google' }) });
    expect(await unknownNames(w)).toEqual(['promo_probe']);
    expect(await stored(w, r.inquiryId)).toEqual({ utm_source: 'google' });
    expect(await scan([VALUE])).toEqual({});
    expect(Object.keys(await scan(['promo_probe'])), 'the scan is trusted: it finds the name').toContain(
      'inquiry.url_name_seen',
    );
  });

  it('a name the business keeps or ignores, and a click id, is not listed', async () => {
    const w = await world('not unknown');
    await run(w, async (c) => {
      await addUrlValue(c, { name: 'kept_probe' });
      await addUrlValue(c, { name: 'ignored_probe' });
      await setUrlValue(c, 'ignored_probe', { state: 'ignored' });
    });
    await arrive(w, {
      visit: {
        ...visit({ kept_probe: 'a', ignored_probe: 'b', unseen_probe: 'c', msclkid: 'MsNotListedQuill' }),
        clickIds: { gclid: 'g' },
      },
    });
    expect(await unknownNames(w)).toEqual(['unseen_probe']);
  });

  it('names that look personal are only counted: never listed, never in a table', async () => {
    const w = await world('personal names');
    const PERSONAL = ['tel_971_50_123_4567', 'jane_doe_gmail_com', 'card_4111_1111_1111_1111'];
    const dropped: number[] = [];
    await arrive(w, {
      visit: {
        ...visit({ ...Object.fromEntries(PERSONAL.map((n) => [n, 'x'])), ordinary_probe: 'x' }),
        onDropped: (n: number) => dropped.push(n),
      },
    });
    expect(await unknownNames(w)).toEqual(['ordinary_probe']);
    expect(
      dropped.reduce((a, n) => a + n, 0),
      'counted',
    ).toBeGreaterThanOrEqual(PERSONAL.length);
    expect(await scan(PERSONAL)).toEqual({});
  });

  it('two leads at once with the same new names both finish, and each name is listed once (repeated)', async () => {
    const w = await world('concurrent names');
    for (let round = 0; round < 5; round++) {
      const names = [`conc_a${round}`, `conc_b${round}`, `conc_c${round}`];
      const v = () => visit(Object.fromEntries(names.map((n) => [n, 'x'])));
      const both = await Promise.all([arrive(w, { visit: v() }), arrive(w, { visit: v() })]);
      expect(both.map((x) => x.lead.id)).toHaveLength(2);
      const listed = await unknownNames(w);
      for (const n of names)
        expect(
          listed.filter((x) => x === n),
          `${n} in round ${round}`,
        ).toEqual([n]);
    }
  });

  it('the list holds at most 100 names: when it is full, the one not seen for the longest time goes', async () => {
    const w = await world('names cap');
    const batch = (b: number) =>
      Array.from({ length: 20 }, (_, i) => `cap${b}_${String(i).padStart(2, '0')}`);
    for (let b = 1; b <= 6; b++) {
      await arrive(w, { visit: visit(Object.fromEntries(batch(b).map((n) => [n, 'x']))) });
      clock.advance(60_000);
    }
    const listed = new Set(await unknownNames(w));
    expect(listed.size).toBe(100);
    for (const n of batch(1)) expect(listed.has(n), `${n} was the oldest`).toBe(false);
    for (const n of batch(6)) expect(listed.has(n), `${n} is the newest`).toBe(true);
  });

  it('a name seen again moves its last-seen time at most once a day', async () => {
    const w = await world('names daily');
    const seenAt = async () =>
      new Date(
        (
          await rawSql('select last_seen_at from inquiry.url_name_seen where tenant_id = $1 and name = $2', [
            w.tenant.tenantId,
            'daily_probe',
          ])
        )[0]?.last_seen_at as string,
      ).getTime();
    await arrive(w, { visit: visit({ daily_probe: 'x' }) });
    const first = await seenAt();
    expect(first).toBe(clock.now().getTime());
    clock.advance(3_600_000);
    await arrive(w, { visit: visit({ daily_probe: 'x' }) });
    expect(await seenAt(), 'an hour later: unchanged').toBe(first);
    clock.advance(25 * 3_600_000);
    await arrive(w, { visit: visit({ daily_probe: 'x' }) });
    expect(await seenAt(), 'a day later: moved').toBe(clock.now().getTime());
  });

  it('is per business: the names of A are not in B, and B lists its own', async () => {
    const a = await world('names A');
    const b = await world('names B');
    await arrive(a, { visit: visit({ only_in_a: 'x' }) });
    expect(await unknownNames(b)).toEqual([]);
    await arrive(b, { visit: visit({ only_in_b: 'x' }) });
    expect(await unknownNames(b)).toEqual(['only_in_b']);
    expect(await unknownNames(a)).toEqual(['only_in_a']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// criterion: a rule makes a lead with gclid count as Google Ads; it stores no Meta lead id and is never taken for a repeated Meta lead
// ---------------------------------------------------------------------------------------------------------------------------
describe('a source rule changes the category of a lead from outside, only at creation, and never touches a Meta form lead', () => {
  it('a website lead with gclid counts as Google Ads, keeps its other attribution, stores no Meta lead id, and is never a repeated Meta lead', async () => {
    const w = await world('gclid rule');
    const ref = 'sub-0000881';
    const first = await arrive(w, {
      leadRef: ref,
      campaignId: 'cmp_rule_1',
      visit: { ...visit({ utm_source: 'google' }), clickIds: { gclid: 'GclidRuleOne' } },
    });
    expect(first.lead.firstTouch).toMatchObject({ sourceCategory: 'google_ads', campaignId: 'cmp_rule_1' });
    expect((await identifier(w, first.inquiryId))?.meta_lead_id).toBeNull();
    // a second person with the same submission id of another page: a lead of its own, not "already here"
    const second = await arrive(w, {
      leadRef: ref,
      visit: { ...visit({}), clickIds: { gclid: 'GclidRuleTwo' } },
    });
    expect(second.inquiryId).not.toBe(first.inquiryId);
    expect(second.lead.firstTouch.sourceCategory).toBe('google_ads');
  });

  it('gbraid and wbraid count as Google Ads too; no click id and no rule match keep the category the channel gave', async () => {
    const w = await world('braid rules');
    for (const name of ['gbraid', 'wbraid'])
      expect(
        (await arrive(w, { visit: { ...visit({}), clickIds: { [name]: 'BraidQuill' } } })).lead.firstTouch
          .sourceCategory,
        name,
      ).toBe('google_ads');
    expect(
      (await arrive(w, { visit: visit({ utm_source: 'newsletter' }) })).lead.firstTouch.sourceCategory,
    ).toBe('website');
    expect((await arrive(w)).lead.firstTouch.sourceCategory, 'no visit at all').toBe('website');
  });

  it('the rule applies to a webhook lead as it does to a website lead', async () => {
    const w = await world('webhook rule');
    const r = await arrive(w, {
      channel: 'webhook',
      visit: { ...visit({}), clickIds: { gclid: 'GclidHook' } },
    });
    expect(r.lead.firstTouch.sourceCategory).toBe('google_ads');
  });

  it('a Meta form lead is never changed by a rule, still stores its Meta lead id, and a repeated one is still recognised', async () => {
    const w = await world('meta lead');
    const ref = '942070001234';
    const meta = await arrive(w, {
      channel: 'meta_form',
      leadRef: ref,
      visit: { ...visit({ utm_source: 'google' }), clickIds: { gclid: 'GclidOnMetaForm' } },
    });
    expect(meta.lead.firstTouch.sourceCategory).toBe('meta_ads');
    expect((await identifier(w, meta.inquiryId))?.meta_lead_id).toBe(ref);
    const again = await t.db.withTenant(w.tenant.tenantId, (tx) =>
      intake.createLead({
        tx,
        registry: runtime.registry,
        correlationId: uuidv7(),
        intake: {
          contact: {
            fullName: 'Synthetic Repeat Person',
            firstName: null,
            lastName: null,
            phone: phone(),
            email: null,
          },
          identified: true,
          inquiryFields: [],
          locationId: null,
          locationFrom: 'none',
          consents: [],
          unmapped: [],
        },
        channel: 'meta_form',
        sourceCategory: 'meta_ads',
        attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
        leadRef: ref,
        consentSource: 'meta_lead_form',
        submittedAt: clock.now(),
      } as unknown as LeadIntakeRequest),
    );
    expect(again.outcome).toBe('already_here');
    // M15-L5b: with the lead that holds it, so the lead log links it
    expect(again).toEqual({ outcome: 'already_here', inquiryId: meta.inquiryId });
  });

  it('an organic Meta form lead (not "website") is recognised as a repeat as well: the channel decides, not the category', async () => {
    const w = await world('organic meta');
    const ref = '942070005678';
    const first = await arrive(w, { channel: 'meta_form', sourceCategory: 'organic_social', leadRef: ref });
    expect((await identifier(w, first.inquiryId))?.meta_lead_id).toBe(ref);
    await expect(
      arrive(w, { channel: 'meta_form', sourceCategory: 'organic_social', leadRef: ref }),
    ).rejects.toThrow('already_here');
  });

  it('a business rule by position, kind and case: the first matching rule gives the category; exact, starts_with, present; case sensitive', async () => {
    const w = await world('own rules');
    await run(w, async (c) => {
      await addSourceRule(c, {
        urlName: 'utm_source',
        match: 'starts_with',
        pattern: 'goo',
        category: 'google_ads',
      });
      await addSourceRule(c, { urlName: 'utm_source', match: 'exact', pattern: 'google', category: 'other' });
      await addSourceRule(c, {
        urlName: 'utm_medium',
        match: 'exact',
        pattern: 'Social',
        category: 'organic_social',
        caseSensitive: true,
      });
      await addSourceRule(c, { urlName: 'utm_campaign', match: 'present', category: 'referral' });
    });
    const cat = async (values: Record<string, string>) =>
      (await arrive(w, { visit: visit(values) })).lead.firstTouch.sourceCategory;
    expect(await cat({ utm_source: 'Google' })).toBe('google_ads'); // both match; position decides; case ignored
    expect(await cat({ utm_medium: 'Social' })).toBe('organic_social');
    expect(await cat({ utm_medium: 'social' })).toBe('website'); // case sensitive rule
    expect(await cat({ utm_campaign: 'anything' })).toBe('referral'); // present
    expect(await cat({ utm_source: 'bing' })).toBe('website');
  });

  it('the order command changes which rule is first', async () => {
    const w = await world('rule order');
    const [a, b] = await run(w, async (c) => [
      (await addSourceRule(c, { urlName: 'utm_source', match: 'present', category: 'other' })) as {
        id: string;
      },
      (await addSourceRule(c, { urlName: 'utm_medium', match: 'present', category: 'referral' })) as {
        id: string;
      },
    ]);
    const cat = async () =>
      (await arrive(w, { visit: visit({ utm_source: 's', utm_medium: 'm' }) })).lead.firstTouch
        .sourceCategory;
    expect(await cat()).toBe('other');
    // the command is given every rule of the business in the new order (the three starting rules keep their place after)
    const others = (await read(w, (tx) => listSourceRules(tx)))
      .map((r) => r.id)
      .filter((id) => id !== a.id && id !== b.id);
    await run(w, (c) => orderSourceRules(c, [b.id, a.id, ...others]));
    expect(await cat()).toBe('referral');
  });

  it('a rule never changes a lead that already exists: only a new lead is categorised by it', async () => {
    const w = await world('rule at creation');
    const before = await arrive(w, { visit: visit({ utm_source: 'newsletter' }) });
    expect(before.lead.firstTouch.sourceCategory).toBe('website');
    await run(w, (c) =>
      addSourceRule(c, { urlName: 'utm_source', match: 'exact', pattern: 'newsletter', category: 'other' }),
    );
    expect((await read(w, (tx) => getInquiry(tx, before.inquiryId)))?.firstTouch.sourceCategory).toBe(
      'website',
    );
    expect(
      (await arrive(w, { visit: visit({ utm_source: 'newsletter' }) })).lead.firstTouch.sourceCategory,
    ).toBe('other');
  });

  it("a rule of business A never touches business B's lead (and B has its own)", async () => {
    const a = await world('rule iso A');
    const b = await world('rule iso B');
    await run(a, (c) =>
      addSourceRule(c, { urlName: 'utm_source', match: 'exact', pattern: 'isolated_src', category: 'other' }),
    );
    expect(
      (await arrive(b, { visit: visit({ utm_source: 'isolated_src' }) })).lead.firstTouch.sourceCategory,
    ).toBe('website');
    await run(b, (c) =>
      addSourceRule(c, {
        urlName: 'utm_source',
        match: 'exact',
        pattern: 'isolated_src',
        category: 'referral',
      }),
    );
    expect(
      (await arrive(b, { visit: visit({ utm_source: 'isolated_src' }) })).lead.firstTouch.sourceCategory,
    ).toBe('referral');
    expect(
      (await arrive(a, { visit: visit({ utm_source: 'isolated_src' }) })).lead.firstTouch.sourceCategory,
    ).toBe('other');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// an ignored click id is not stored, although parseVisit accepts it
// ---------------------------------------------------------------------------------------------------------------------------
describe('a click id the business ignores is not stored', () => {
  const ALL = {
    gclid: 'GclidAll',
    gbraid: 'GbraidAll',
    wbraid: 'WbraidAll',
    fbclid: 'FbclidAll',
    fbc: 'fb.1.1765000000123.FbclidAll',
    fbp: 'fb.1.1765000000456.1234567890',
  };
  it('ignoring gclid stores no gclid and nothing else changes', async () => {
    const w = await world('ignored gclid');
    const kept = await arrive(w, { visit: { ...visit({}), clickIds: ALL } });
    expect(await identifier(w, kept.inquiryId)).toMatchObject(ALL); // planted: all six are stored while kept
    await run(w, (c) => setUrlValue(c, 'gclid', { state: 'ignored' }));
    const r = await arrive(w, { visit: { ...visit({}), clickIds: ALL } });
    expect(await identifier(w, r.inquiryId)).toMatchObject({ ...ALL, gclid: null });
  });

  it('ignoring fbclid stores no fbclid, no fbc and no fbp (the two cookies follow it)', async () => {
    const w = await world('ignored fbclid');
    await run(w, (c) => setUrlValue(c, 'fbclid', { state: 'ignored' }));
    const r = await arrive(w, { visit: { ...visit({}), clickIds: ALL } });
    expect(await identifier(w, r.inquiryId)).toMatchObject({
      gclid: ALL.gclid,
      gbraid: ALL.gbraid,
      wbraid: ALL.wbraid,
      fbclid: null,
      fbc: null,
      fbp: null,
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// a fault while the visit is resolved never loses the lead
// ---------------------------------------------------------------------------------------------------------------------------
describe('a fault while the visit is resolved never loses the lead', () => {
  it('the settings cannot be read (a table is missing for a moment): the lead is created with the category of its channel; the next lead is resolved again', async () => {
    const w = await world('fault load');
    await rawSql('alter table inquiry.url_value_map rename to url_value_map_fault');
    let r: Awaited<ReturnType<typeof arrive>>;
    try {
      r = await arrive(w, {
        visit: { ...visit({ utm_source: 'google' }), clickIds: { gclid: 'GclidFaultLoad' } },
      });
    } finally {
      await rawSql('alter table inquiry.url_value_map_fault rename to url_value_map');
    }
    expect(r.lead.firstTouch.sourceCategory).toBe('website');
    expect((await read(w, (tx) => getInquiry(tx, r.inquiryId)))?.id).toBe(r.inquiryId);
    const next = await arrive(w, { visit: { ...visit({}), clickIds: { gclid: 'GclidAfterFault' } } });
    expect(next.lead.firstTouch.sourceCategory, 'nothing was left broken').toBe('google_ads');
  });

  it('the list of unknown names cannot be written: the lead is created with its visit, and the name is listed by the next lead', async () => {
    const w = await world('fault note');
    await rawSql(
      `create or replace function public.tracking_intake_fault() returns trigger language plpgsql as $$ begin raise exception 'injected fault'; end $$`,
    );
    await rawSql(
      'create trigger tracking_intake_fault before insert on inquiry.url_name_seen for each row execute function public.tracking_intake_fault()',
    );
    let r: Awaited<ReturnType<typeof arrive>>;
    try {
      r = await arrive(w, { visit: visit({ utm_source: 'google', fault_probe: 'x' }) });
    } finally {
      await rawSql('alter table inquiry.url_name_seen disable trigger tracking_intake_fault');
    }
    expect(await stored(w, r.inquiryId)).toEqual({ utm_source: 'google' });
    expect(await unknownNames(w)).toEqual([]);
    await arrive(w, { visit: visit({ fault_probe: 'x' }) });
    expect(await unknownNames(w)).toEqual(['fault_probe']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// criterion: a business that keeps a name like `email` sees a warning and may go on; the value is erased with the person
// ---------------------------------------------------------------------------------------------------------------------------
describe('a business that keeps a name like email or phone is warned and may go on', () => {
  it('is saved with the warning personal_name, and the value is erased with the person', async () => {
    const w = await world('personal name kept');
    const saved = await run(w, async (c) => {
      const e = await addUrlValue(c, { name: 'email' });
      const p = await addUrlValue(c, { name: 'phone' });
      return { e, p };
    });
    expect(warningCodes(saved.e)).toContain('personal_name');
    expect(warningCodes(saved.p)).toContain('personal_name');
    expect((await read(w, (tx) => listUrlValues(tx))).map((v) => v.name)).toEqual(
      expect.arrayContaining(['email', 'phone']),
    );
    const NEEDLE = 'jane.nobody.quill@example.com';
    const r = await arrive(w, { visit: visit({ email: NEEDLE }) });
    expect(await stored(w, r.inquiryId)).toEqual({ email: NEEDLE });
    await run(w, (c) =>
      eraseContact(c as ContactCtx, r.contactId, {
        keys: fingerprintKeys(Buffer.alloc(32, 7)),
        grants: new Grants(
          [
            'locations.view',
            'contacts.view',
            'retention_hold.view',
            'retention.manage',
            'inquiries.view',
          ].map((permission) => ({
            permission,
            scope: { type: 'tenant' as const },
          })),
        ),
        hooks: [companyErasureHook, inquiryErasureHook],
      }),
    );
    await drain();
    expect(await scan([NEEDLE])).toEqual({});
  });

  it('an ordinary name has no warning', async () => {
    const w = await world('ordinary name');
    expect(warningCodes(await run(w, (c) => addUrlValue(c, { name: 'ad_theme' })))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// the commands: refusals, warnings, audit, rights
// ---------------------------------------------------------------------------------------------------------------------------
describe('the commands refuse what the plan says they refuse', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('commands');
  });
  const e = async (p: Promise<unknown>) => {
    const r = await refused(p);
    return r.code === 'accepted'
      ? 'accepted'
      : `${r.code}:${r.errors.map((x) => `${x.field}/${x.code}`).join(',')}`;
  };

  it('a new value: a bad name, a taken name, and the three reserved click names are refused with the field and a code', async () => {
    expect(await e(run(w, (c) => addUrlValue(c, { name: 'Bad Name!' })))).toBe('bad_request:name/invalid');
    expect(await e(run(w, (c) => addUrlValue(c, { name: 'utm_source' })))).toBe('bad_request:name/taken');
    for (const name of ['fbc', 'fbp', 'ctwa_clid'])
      expect(await e(run(w, (c) => addUrlValue(c, { name }))), name).toBe(
        'bad_request:name/reserved_click_id',
      );
    expect(await e(run(w, (c) => addUrlValue(c, { name: 'fine_name_one' })))).toBe('accepted'); // the refusals mean something
  });

  it('a business keeps at most 50 names', async () => {
    const x = await world('value limit');
    const have = (await read(x, (tx) => listUrlValues(tx))).length;
    for (let i = 0; i < 50 - have; i++) await run(x, (c) => addUrlValue(c, { name: `limit_probe_${i}` }));
    expect(await e(run(x, (c) => addUrlValue(c, { name: 'one_too_many' })))).toBe('bad_request:name/limit');
  });

  it('a mapping or a rule on a name that is not the business value is not found; a click id cannot be mapped; a rule on a click id may only ask "present"', async () => {
    const map = (urlName: string) =>
      run(w, (c) =>
        addUrlValueMap(c, {
          urlName,
          fieldId: w.field.id,
          optionId: w.opt.Spring,
          match: 'exact',
          pattern: 'x',
        }),
      );
    const rule = (urlName: string, match: 'present' | 'exact') =>
      run(w, (c) =>
        addSourceRule(c, {
          urlName,
          match,
          ...(match === 'present' ? {} : { pattern: 'x' }),
          category: 'other',
        } as never),
      );
    expect(await e(map('no_such_value'))).toMatch(/^not_found/);
    expect(await e(rule('no_such_value', 'present'))).toMatch(/^not_found/);
    expect(await e(map('gclid'))).toBe('bad_request:url_name/click_id_not_mappable');
    expect(await e(rule('gclid', 'exact'))).toBe('bad_request:url_name/present_only');
    expect(await e(rule('gclid', 'present'))).toBe('accepted'); // allowed: it asks "present" only
  });

  it('the field of a mapping must be an active, filterable choice field with no special right, not unique, not owned by another system: one refusal each', async () => {
    const make = (key: string, o: Record<string, unknown>) =>
      read(w, (tx) =>
        createFieldDefinition(tx, clock, permissions, actor, {
          entityType: 'inquiry',
          key,
          label: key,
          type: 'choice',
          permission: null,
          filterable: true,
          options: [{ label: 'One' }],
          ...o,
        } as never),
      );
    const archived = await make('f_archived', {});
    await read(w, (tx) => archiveFieldDefinition(tx, clock, actor, archived.id));
    const cases: [string, { id: string; options: { id: string }[] }][] = [
      ['not_active', archived],
      ['not_choice', await make('f_text', { type: 'text', options: undefined })],
      ['not_filterable', await make('f_plain', { filterable: false })],
      ['restricted', await make('f_restricted', { permission: 'inquiries.manage' })],
      ['external_owner', await make('f_external', { externalOwner: 'unite' })],
    ];
    for (const [code, f] of cases)
      expect(
        await e(
          run(w, (c) =>
            addUrlValueMap(c, {
              urlName: 'utm_source',
              fieldId: f.id,
              optionId: f.options[0]?.id ?? uuidv7(),
              match: 'exact',
              pattern: 'x',
            }),
          ),
        ),
        code,
      ).toBe(`bad_request:field_id/${code}`);
    expect(
      await e(
        run(w, (c) =>
          addUrlValueMap(c, {
            urlName: 'utm_source',
            fieldId: w.field.id,
            optionId: w.opt.Spring,
            match: 'exact',
            pattern: 'x',
          }),
        ),
      ),
      'the good field is accepted',
    ).toBe('accepted');
  });

  it('an option that does not exist or is retired, a bad pattern and a bad category are refused', async () => {
    const x = await world('option refusals');
    await read(x, (tx) =>
      updateFieldDefinition(tx, clock, actor, x.field.id, { retireOptionIds: [x.opt.Autumn] }),
    );
    const map = (o: Record<string, unknown>) =>
      run(x, (c) =>
        addUrlValueMap(c, {
          urlName: 'utm_source',
          fieldId: x.field.id,
          optionId: x.opt.Spring,
          match: 'exact',
          pattern: 'p',
          ...o,
        } as never),
      );
    expect(await e(map({ optionId: uuidv7() }))).toBe('bad_request:option_id/unknown');
    expect(await e(map({ optionId: x.opt.Autumn }))).toBe('bad_request:option_id/retired');
    for (const pattern of ['', 'x'.repeat(501), 'bad\u0007pattern'])
      expect(await e(map({ pattern })), JSON.stringify(pattern.slice(0, 10))).toBe(
        'bad_request:pattern/invalid',
      );
    expect(
      await e(
        run(x, (c) =>
          addSourceRule(c, { urlName: 'utm_source', match: 'present', category: 'unknown' } as never),
        ),
      ),
    ).toBe('bad_request:category/invalid');
    expect(
      await e(
        run(x, (c) =>
          addSourceRule(c, { urlName: 'utm_source', match: 'present', category: 'not_a_category' } as never),
        ),
      ),
    ).toBe('bad_request:category/invalid');
    expect(await e(map({}))).toBe('accepted');
  });

  it('a business has at most 500 mappings and 50 rules', async () => {
    const x = await world('map limit');
    const tid = x.tenant.tenantId;
    await rawSql(
      `insert into inquiry.url_value_map (tenant_id, id, url_name, field_id, option_id, match, pattern, position, created_at, updated_at)
       select $1, gen_random_uuid(), 'utm_source', $2, $3, 'exact', 'bulk_' || g, g, now(), now() from generate_series(1, 500) g`,
      [tid, x.field.id, x.opt.Spring],
    );
    expect(
      await e(
        run(x, (c) =>
          addUrlValueMap(c, {
            urlName: 'utm_source',
            fieldId: x.field.id,
            optionId: x.opt.Spring,
            match: 'exact',
            pattern: 'x',
          }),
        ),
      ),
    ).toMatch(/^bad_request:.*\/limit$/);
    const have = await countOf('inquiry.source_rule', tid);
    await rawSql(
      `insert into inquiry.source_rule (tenant_id, id, url_name, match, category, position, standard, created_at, updated_at)
       select $1, gen_random_uuid(), 'utm_medium', 'present', 'other', 100 + g, false, now(), now() from generate_series(1, $2::int) g`,
      [tid, 50 - have],
    );
    expect(
      await e(
        run(x, (c) => addSourceRule(c, { urlName: 'utm_medium', match: 'present', category: 'other' })),
      ),
    ).toMatch(/^bad_request:.*\/limit$/);
  });

  it('the application role cannot change the URL name of a mapping or a rule, or the standard mark of a rule (a new name is a new row)', async () => {
    const x = await world('no rename');
    const m = (await run(x, (c) =>
      addUrlValueMap(c, {
        urlName: 'utm_source',
        fieldId: x.field.id,
        optionId: x.opt.Spring,
        match: 'exact',
        pattern: 'p',
      }),
    )) as { id: string };
    const [rule] = await read(x, (tx) => listSourceRules(tx));
    const code = async (s: ReturnType<typeof sql>) => {
      try {
        await q(x.tenant, s);
        return 'ok';
      } catch (err) {
        return (err as { code?: string }).code ?? String(err);
      }
    };
    expect(await code(sql`update inquiry.url_value_map set url_name = 'utm_medium' where id = ${m.id}`)).toBe(
      '42501',
    );
    expect(
      await code(
        sql`update inquiry.source_rule set url_name = 'utm_medium' where id = ${(rule as { id: string }).id}`,
      ),
    ).toBe('42501');
    expect(
      await code(
        sql`update inquiry.source_rule set standard = false where id = ${(rule as { id: string }).id}`,
      ),
    ).toBe('42501');
    expect(
      await code(sql`update inquiry.url_value_map set pattern = 'q', updated_at = now() where id = ${m.id}`),
      'a pattern is still changeable',
    ).toBe('ok');
  });

  it('a command that changes the URL name makes a new row: the mapping answers under the new name only', async () => {
    const x = await world('move to other name');
    await run(x, (c) => addUrlValue(c, { name: 'ad_theme' }));
    const m = (await run(x, (c) =>
      addUrlValueMap(c, {
        urlName: 'utm_source',
        fieldId: x.field.id,
        optionId: x.opt.Spring,
        match: 'exact',
        pattern: 'spring',
      }),
    )) as { id: string };
    const moved = (await run(x, (c) => updateUrlValueMap(c, m.id, { urlName: 'ad_theme' } as never))) as {
      id: string;
    };
    const maps = await read(x, (tx) => listUrlValueMaps(tx));
    expect(maps).toHaveLength(1);
    expect(maps[0]).toMatchObject({ id: moved.id, urlName: 'ad_theme', pattern: 'spring' });
    expect((await arrive(x, { visit: visit({ ad_theme: 'spring' }) })).lead.customValues).toMatchObject({
      [x.field.id]: x.opt.Spring,
    });
    expect(
      Object.keys((await arrive(x, { visit: visit({ utm_source: 'spring' }) })).lead.customValues ?? {}),
    ).not.toContain(x.field.id);
  });
});

describe('warnings are returned with the saved record and never refuse', () => {
  it('a pattern that looks like a phone number or an e-mail address, and a mapping or rule on an ignored value', async () => {
    const w = await world('warnings');
    await run(w, (c) => addUrlValue(c, { name: 'ad_theme' }));
    const map = (pattern: string) =>
      run(w, (c) =>
        addUrlValueMap(c, {
          urlName: 'ad_theme',
          fieldId: w.field.id,
          optionId: w.opt.Spring,
          match: 'exact',
          pattern,
        }),
      );
    expect(warningCodes(await map('+971500001234'))).toContain('looks_personal');
    expect(warningCodes(await map('jane.roe@example.com'))).toContain('looks_personal');
    expect(warningCodes(await map('spring'))).toEqual([]);
    await run(w, (c) => setUrlValue(c, 'ad_theme', { state: 'ignored' }));
    expect(warningCodes(await map('summer'))).toContain('value_ignored');
    expect(
      warningCodes(
        await run(w, (c) => addSourceRule(c, { urlName: 'ad_theme', match: 'present', category: 'other' })),
      ),
    ).toContain('value_ignored');
    expect((await read(w, (tx) => listUrlValueMaps(tx))).length, 'every one was saved').toBe(4);
  });
});

describe("another business's field, value, map, rule and option answer as unknown ones; its own are found", () => {
  it('ids of business A are not found by business B, and B can do the same with its own', async () => {
    const a = await world('iso A');
    const b = await world('iso B');
    const aMap = (await run(a, (c) =>
      addUrlValueMap(c, {
        urlName: 'utm_source',
        fieldId: a.field.id,
        optionId: a.opt.Spring,
        match: 'exact',
        pattern: 'p',
      }),
    )) as { id: string };
    const aRule = (await run(a, (c) =>
      addSourceRule(c, { urlName: 'utm_source', match: 'present', category: 'other' }),
    )) as { id: string };
    await run(a, (c) => addUrlValue(c, { name: 'only_a_value' }));
    const map = (fieldId: string, optionId: string, urlName = 'utm_source') =>
      run(b, (c) => addUrlValueMap(c, { urlName, fieldId, optionId, match: 'exact', pattern: 'p' }));
    expect((await refused(map(a.field.id, b.opt.Spring))).code, "A's field").toBe('not_found');
    expect((await refused(map(b.field.id, b.opt.Spring, 'only_a_value'))).code, "A's value").toBe(
      'not_found',
    );
    // an option lives inside its field: A's option on B's own field is the same as an option that does not exist
    const foreign = await refused(map(b.field.id, a.opt.Spring));
    const missing = await refused(map(b.field.id, uuidv7()));
    expect([foreign.code, foreign.errors]).toEqual([missing.code, missing.errors]);
    expect(foreign.errors).toEqual([{ field: 'option_id', code: 'unknown' }]);
    for (const id of [aMap.id, aRule.id]) {
      expect((await refused(run(b, (c) => removeUrlValueMap(c, id)))).code, id).toBe('not_found');
      expect((await refused(run(b, (c) => updateUrlValueMap(c, id, { pattern: 'q' })))).code, id).toBe(
        'not_found',
      );
      expect(
        (await refused(run(b, (c) => updateSourceRule(c, id, { pattern: 'q' } as never)))).code,
        id,
      ).toBe('not_found');
      expect((await refused(run(b, (c) => removeSourceRule(c, id)))).code, id).toBe('not_found');
    }
    expect((await refused(run(b, (c) => setUrlValue(c, 'only_a_value', { state: 'ignored' })))).code).toBe(
      'not_found',
    );
    // nothing changed for A, and B's lists show only B's rows
    expect(await read(a, (tx) => listUrlValueMaps(tx))).toHaveLength(1);
    expect(await read(b, (tx) => listUrlValueMaps(tx))).toHaveLength(0);
    expect((await read(b, (tx) => listUrlValues(tx))).map((v) => v.name)).not.toContain('only_a_value');
    expect((await read(a, (tx) => listUrlValues(tx))).map((v) => v.name)).toContain('only_a_value');
    // B's own, the same way, works
    expect(await refused(map(b.field.id, b.opt.Spring))).toMatchObject({ code: 'accepted' });
    const bMap = (await read(b, (tx) => listUrlValueMaps(tx)))[0] as { id: string };
    expect(await refused(run(b, (c) => updateUrlValueMap(c, bMap.id, { pattern: 'q' })))).toMatchObject({
      code: 'accepted',
    });
    expect(await refused(run(b, (c) => removeUrlValueMap(c, bMap.id)))).toMatchObject({ code: 'accepted' });
  });
});

describe('every command writes an audit row with ids and codes only', () => {
  it('one new row per command, none holds a pattern or a label', async () => {
    const w = await world('audit');
    const SECRET = { pattern: 'PatternAuditQuillZq51', label: 'LabelAuditQuillZq52' };
    const count = async () => countOf('platform.audit_log', w.tenant.tenantId);
    const step = async (name: string, fn: () => Promise<unknown>) => {
      const before = await count();
      const r = await fn();
      expect(await count(), name).toBeGreaterThan(before);
      return r as { id: string };
    };
    await step('addUrlValue', () =>
      run(w, (c) => addUrlValue(c, { name: 'audit_probe', label: SECRET.label })),
    );
    await step('setUrlValue', () => run(w, (c) => setUrlValue(c, 'audit_probe', { state: 'ignored' })));
    const m = await step('addUrlValueMap', () =>
      run(w, (c) =>
        addUrlValueMap(c, {
          urlName: 'utm_source',
          fieldId: w.field.id,
          optionId: w.opt.Spring,
          match: 'exact',
          pattern: SECRET.pattern,
        }),
      ),
    );
    const m2 = await step('addUrlValueMap 2', () =>
      run(w, (c) =>
        addUrlValueMap(c, {
          urlName: 'utm_source',
          fieldId: w.field.id,
          optionId: w.opt.Summer,
          match: 'exact',
          pattern: `${SECRET.pattern}2`,
        }),
      ),
    );
    await step('updateUrlValueMap', () =>
      run(w, (c) => updateUrlValueMap(c, m.id, { pattern: `${SECRET.pattern}3` })),
    );
    await step('orderUrlValueMaps', () => run(w, (c) => orderUrlValueMaps(c, [m2.id, m.id])));
    await step('removeUrlValueMap', () => run(w, (c) => removeUrlValueMap(c, m.id)));
    const r = await step('addSourceRule', () =>
      run(w, (c) =>
        addSourceRule(c, {
          urlName: 'utm_source',
          match: 'exact',
          pattern: `${SECRET.pattern}R`,
          category: 'other',
        }),
      ),
    );
    await step('updateSourceRule', () =>
      run(w, (c) => updateSourceRule(c, r.id, { pattern: `${SECRET.pattern}S` } as never)),
    );
    await step('removeSourceRule', () => run(w, (c) => removeSourceRule(c, r.id)));
    const text = (
      await q<{ j: string }>(w.tenant, sql`select to_jsonb(a)::text as j from platform.audit_log a`)
    )
      .map((x) => x.j)
      .join('\n');
    expect(text).not.toContain(SECRET.pattern);
    expect(text).not.toContain(SECRET.label);
  });

  it('the right to manage tracking exists in the permission catalogue (the routes of M16-03b require it)', () => {
    expect(permissions.has('tracking.manage')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// websites (platform/inbound/websites.ts)
// ---------------------------------------------------------------------------------------------------------------------------
describe('websites of a business', () => {
  type Site = { id: string; publicKey: string; status: string };
  const add = (w: { tenant: Tenant }, name: string, origin: string) =>
    run(w, (c) => addWebsite(c as never, { name, allowedOrigins: [origin] })) as unknown as Promise<Site>;
  it('a website gets a random 32-character key made here; origins are checked', async () => {
    const w = await world('websites');
    const one = await add(w, 'Main site', 'https://site-a.example.com');
    const two = await add(w, 'Second site', 'https://site-b.example.com');
    expect(one.publicKey).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(one.publicKey).not.toBe(two.publicKey);
    for (const bad of [[], ['*'], ['http://site.example.com'], ['https://site.example.com/path'], ['null']])
      expect(
        (await refused(run(w, (c) => addWebsite(c as never, { name: 'Bad', allowedOrigins: bad })))).errors,
        JSON.stringify(bad),
      ).toEqual([{ field: 'allowed_origins', code: 'invalid' }]);
    expect(await read(w, (tx) => listWebsites(tx))).toHaveLength(2);
  });

  it("another business's website is not found, the router finds a key by the key alone, and an ambiguous key finds nothing", async () => {
    const a = await world('websites A');
    const b = await world('websites B');
    const site = await add(a, 'A site', 'https://a-site.example.com');
    const bSite = await add(b, 'B site', 'https://b-site.example.com');
    expect(await read(b, (tx) => getWebsite(tx, site.id))).toBeUndefined();
    expect(
      (
        await refused(
          run(b, (c) =>
            updateWebsite(c as never, site.id, {
              name: 'Taken over',
              allowedOrigins: ['https://x.example.com'],
              status: 'active',
            }),
          ),
        )
      ).code,
    ).toBe('not_found');
    expect((await read(b, (tx) => listWebsites(tx))).map((x) => x.id)).toEqual([bSite.id]);
    expect(await read(b, (tx) => getWebsite(tx, bSite.id))).toBeDefined();
    expect(await lookupWebsiteByKey(t.db, site.publicKey)).toMatchObject({ tenantId: a.tenant.tenantId });
    expect(await lookupWebsiteByKey(t.db, bSite.publicKey)).toMatchObject({ tenantId: b.tenant.tenantId });
    expect(await lookupWebsiteByKey(t.db, 'unknown-key-unknown-key-unknown-ke')).toBeUndefined();
    expect(await lookupWebsiteByKey(t.db, '')).toBeUndefined();
    await run(a, (c) =>
      updateWebsite(c as never, site.id, {
        name: 'A site',
        allowedOrigins: ['https://a-site.example.com'],
        status: 'paused',
      }),
    );
    expect(
      (await lookupWebsiteByKey(t.db, site.publicKey))?.status ?? 'paused',
      'a paused website is never reported active',
    ).not.toBe('active');
    // the same key in two businesses that have no move between them: nobody is picked
    await rawSql(
      `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, created_at, updated_at)
       values ($1, $2, 'Copy', $3, array['https://copy2.example.com'], now(), now())`,
      [a.tenant.tenantId, uuidv7(), bSite.publicKey],
    );
    expect(
      await lookupWebsiteByKey(t.db, bSite.publicKey),
      'two unrelated businesses hold this key',
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// privacy: no URL value, click id or typed pattern in a log, the audit log, the change feed, an event or an error
// ---------------------------------------------------------------------------------------------------------------------------
describe('nothing a visitor or a business typed reaches a log, the audit log, the change feed, an event or an error', () => {
  it('planted URL value, unknown name value, click id and mapping pattern appear in none of them (the scan is trusted: it fails on a planted value)', async () => {
    const S = {
      value: 'UrlValueLeakQuillZq61',
      unknownValue: 'UnknownValueLeakQuillZq62',
      gclid: 'GclidLeakQuillZq63',
      pattern: 'PatternLeakQuillZq65',
      badPattern: 'BadPatternLeakQuillZq66',
    };
    const deny: SyntheticSet = {
      names: Object.values(S),
      phones: [],
      emails: [],
      messages: [],
      searches: [],
    };
    const logs: string[] = [];
    const sink = (chunk: unknown) => {
      logs.push(String(chunk));
      return true;
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(sink as never);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(sink as never);
    const errors: string[] = [];
    let id: string;
    const w = await world('privacy');
    try {
      await run(w, async (c) => {
        await addUrlValue(c, { name: 'leak_theme' });
        await addUrlValueMap(c, {
          urlName: 'leak_theme',
          fieldId: w.field.id,
          optionId: w.opt.Spring,
          match: 'exact',
          pattern: S.pattern,
        });
      });
      errors.push(
        (
          await refused(
            run(w, (c) =>
              addUrlValueMap(c, {
                urlName: 'leak_theme',
                fieldId: w.field.id,
                optionId: uuidv7(),
                match: 'exact',
                pattern: S.badPattern,
              }),
            ),
          )
        ).text,
        (
          await refused(
            run(w, (c) =>
              addSourceRule(c, {
                urlName: 'leak_theme',
                match: 'exact',
                pattern: S.badPattern,
                category: 'unknown',
              } as never),
            ),
          )
        ).text,
      );
      const r = await arrive(w, {
        campaignId: 'cmp_privacy_1',
        visit: {
          ...visit({ leak_theme: S.value, leak_unknown: S.unknownValue }),
          clickIds: { gclid: S.gclid },
        },
      });
      id = r.inquiryId;
      // a Meta lead with the same kind of visit (never resolved), and a lead the mapping did not match
      await arrive(w, {
        channel: 'meta_form',
        visit: { ...visit({ leak_theme: S.value }), clickIds: { gclid: S.gclid } },
      });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    await drain();
    expect((await stored(w, id)).leak_theme, 'planted: the value is stored where it belongs').toBe(S.value);
    expect((await identifier(w, id))?.gclid).toBe(S.gclid);
    // the feed's own transaction number (xid, up to 7 digits on a much-used database) is not data of ours; it is not read as a phone number
    const row = (table: string) =>
      sql.raw(table === 'platform.change_entry' ? "to_jsonb(x) - 'xid'" : 'to_jsonb(x)');
    const dump = async (table: string) =>
      (await q<{ j: string }>(w.tenant, sql`select ${row(table)}::text as j from ${sql.table(table)} x`))
        .map((x) => x.j)
        .join('\n');
    const feed = await dump('platform.change_entry');
    const audit = await dump('platform.audit_log');
    const events = await dump('platform.business_event');
    expect(events).toContain(id);
    for (const [name, text] of [
      ['log', logs.join('\n')],
      ['audit', audit],
      ['feed', feed],
      ['events', events],
      ['errors', errors.join('\n')],
    ] as const) {
      for (const secret of Object.values(S)) expect(text, `${name} holds ${secret}`).not.toContain(secret);
      expect(scanText('app-log', text, deny), name).toEqual([]);
    }
    expect(scanText('app-log', JSON.stringify({ gclid: S.gclid }), deny).length).toBeGreaterThan(0);
  });
});

// M12-05 (PADR-029, 030): forms, the history around a Lead and the links between records in the export, the restore and
// the move. Written from the task's criteria (docs/build/TASKS-M12.md, M12-05). Real PostgreSQL 18, the real export, move,
// erasure and worker pools; no provider is called and none is configured. The rows are written straight into the tables, so
// each case is exact. Synthetic data only; time from the TestClock.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contactTimeErasureHook } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import {
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
} from '../src/modules/contact/index.ts';
import {
  conversationErasureHook,
  registerConversationPermissions,
} from '../src/modules/conversation/index.ts';
import { ensureTrackingRows } from '../src/modules/inquiry/tracking-setup.ts';
import { registerPublicFormRoutes } from '../src/modules/integration/hosted-form-public-route.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { copyFieldMappingsFromEarlierRoute } from '../src/platform/inbound/form-map-store.ts';
import { lookupHostedFormByKey } from '../src/platform/inbound/hosted-form-public.ts';
import { connectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { createSimulatedLeadAds } from '../src/platform/leadads/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { cancelMove, checkLines, type RestoreSink, restoreTenant } from '../src/platform/restore/index.ts';
import { leadsOfPage } from '../src/platform/restore/leads-left.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { entriesLeftAtOpening } from '../src/platform/tenancy/entries-left.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { moveMarkOf } from '../src/platform/tenancy/moved-out.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, grantPermissions, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { goodBody } from './support/hosted-form-rig.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease, remindersDone } from './support/move.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1205' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 5));
const clock = new TestClock('2026-12-23T06:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());

/** the entity types of format 4, in the order of their load, with their table and what a move does not carry over */
const GROUPS: Record<string, { table: string; key?: string; changed?: string[] }> = {
  hosted_forms: { table: 'inbound.hosted_form' },
  form_questions: { table: 'inbound.form_question', changed: ['route_id'] },
  form_field_maps: { table: 'inbound.form_field_map', changed: ['route_id'] },
  inquiry_inactivity_previews: { table: 'inquiry.inactivity_preview', changed: ['created_by'] },
  inquiry_inactivity_changes: {
    table: 'inquiry.inactivity_change',
    changed: ['started_by', 'state', 'finished_at', 'cursor'],
  },
  contact_merge_requests: { table: 'contact.merge_request', changed: ['proposed_by', 'decided_by'] },
  unmapped_answers: { table: 'inbound.unmapped_answer', changed: ['route_id'] },
  inquiry_first_touches: { table: 'inquiry.first_touch', key: 'inquiry_id' },
  inquiry_first_touch_identifiers: { table: 'inquiry.first_touch_identifier', key: 'inquiry_id' },
  // M16-02 (format 7): the visit of a Lead, and the click ids and the result seed on the identifier row above
  inquiry_touches: { table: 'inquiry.touch', key: 'inquiry_id' },
  inquiry_touch_values: { table: 'inquiry.touch_value', key: 'inquiry_id' },
  // M16-03a: what a business keeps of a visit (the plan names these entities; the export format is the next free one)
  websites: { table: 'inbound.website' },
  url_values: { table: 'inquiry.url_value' },
  url_names_seen: { table: 'inquiry.url_name_seen' },
  url_value_maps: { table: 'inquiry.url_value_map' },
  source_rules: { table: 'inquiry.source_rule' },
  inquiry_other_click_ids: { table: 'inquiry.touch_click_id', key: 'inquiry_id' },
  inquiry_attendee_links: { table: 'inquiry.attendee_link' },
  inquiry_referrer_changes: { table: 'inquiry.referrer_change', changed: ['membership_id'] },
  inquiry_bulk_jobs: {
    table: 'inquiry.bulk_job',
    changed: ['started_by', 'state', 'finished_at', 'cursor'],
  },
  inquiry_inactivity_preview_items: { table: 'inquiry.inactivity_preview_item', key: 'inquiry_id' },
  inquiry_bulk_job_items: { table: 'inquiry.bulk_job_item', key: 'inquiry_id' },
  deal_subject_links: { table: 'deal.subject_link' },
};
const NEW_ENTITIES = [...Object.keys(GROUPS), 'lead_form_pages'];
const TRACKING_ENTITIES = [
  'websites',
  'url_values',
  'url_names_seen',
  'url_value_maps',
  'source_rules',
  'inquiry_other_click_ids',
];
const UTM = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
];
const CLICK_NAMES = ['gclid', 'gbraid', 'wbraid', 'fbclid'];

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it writes the rows, and plays the disaster that deletes them */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let api: ApiHarness | undefined;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-forms-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- a clinic ------------------------------------------------------------------------------------------------------------
const ago = (hours: number) => new Date(clock.now().getTime() - hours * HOUR);
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const insert = async (table: string, row: Record<string, unknown>): Promise<string> => {
  const cols = Object.keys(row);
  await wipe.query(
    `insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
  return String(row.id ?? '');
};
type Person = { contact: string; lead: string };

/** a clinic with rows in every group; two of the answers and pairs carry a word that can be searched for */
async function clinic(label: string, withVisit = false, withTracking = false) {
  const n = ++seq;
  const { tenantId, locationIds } = await makeTenant(t.db, `Forms ${label} ${n}`, 'AE');
  const loc = locationIds[0] as string;
  const member = (await addStaffMember(t.db, testKeys(), { tenantId, email: `forms-${n}@example.invalid` }))
    .membershipId;
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: member }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const put = async (table: string, row: Record<string, unknown> = {}) => {
    const id = uuidv7();
    await insert(table, { tenant_id: tenantId, id, ...row });
    return id;
  };
  const bare = (table: string, row: Record<string, unknown>) =>
    insert(table, { tenant_id: tenantId, ...row });
  const at = ago(5);
  const stage = await put('inquiry.stage', {
    key: 'new_enquiry',
    label: 'New',
    category: 'open',
    position: 0,
    is_initial: true,
    is_inactivity_target: false,
    created_at: at,
    updated_at: at,
  });
  const source = await put('inquiry.source', {
    key: 'advert',
    label: 'Advert',
    category: 'website',
    created_at: at,
  });
  let channels = 0;
  const person = async (): Promise<Person> => {
    const contact = await t.db.withTenant(
      tenantId,
      async (tx) => (await createContact(ctxOf(tx), { name: `Synthetic ${++seq}`, locationId: loc })).id,
    );
    const lead = await put('inquiry.inquiry', {
      contact_id: contact,
      location_id: loc,
      stage_id: stage,
      outcome: 'open',
      patient_kind: 'new',
      last_activity_at: at,
      custom_values: '{}',
      created_at: at,
      updated_at: at,
    });
    await bare('inquiry.first_touch', {
      inquiry_id: lead,
      provenance: 'captured',
      source_category: 'website',
      source_id: source,
      campaign_id: 'campaign-1',
      first_touch_at: at,
      captured_at: at,
      // M16-08f F2a: how the request came in; one lead of the clinic is an old row (null), the others carry a way in
      request_channel: [null, 'webhook', 'website', 'meta_form'][channels++ % 4] as string | null,
    });
    await bare('inquiry.first_touch_identifier', {
      inquiry_id: lead,
      meta_lead_id: `lead-of-${contact}`,
      // M16-02 (only where the case is about the visit: the others do not need the new tables)
      ...(withVisit
        ? {
            gclid: `gclid-of-${contact}`,
            fbclid: `fbclid-of-${contact}`,
            fbp: `fbp-of-${contact}`,
            clicked_at: at,
            result_seed: randomBytes(32).toString('hex'),
            // M16-08d B6-0: this seed runs with triggers off (session_replication_role = replica), so the mark is written here as the trigger would
            had_click_ids: ['ctwa_clid', 'fbclid', 'fbp', 'gclid', 'msclkid'],
            // M16-06a (format 12): the WhatsApp click of the Lead with its own time and its ad
            ctwa_clid: `ctwa-of-${contact}`,
            wa_clicked_at: at,
            wa_source_url: `https://ads.example.com/ad-of-${contact}`,
            wa_headline: `Headline of ${contact}`,
            wa_ad_id: `ad-of-${contact}`,
            wa_ad_type: 'image',
          }
        : {}),
    });
    for (const kind of withVisit ? ['first', 'latest'] : []) {
      await bare('inquiry.touch', {
        inquiry_id: lead,
        kind,
        visitor_id: `visitor-of-${contact}`,
        page: `https://shop.example.com/page-of-${contact}`,
        referrer: 'https://www.google.example.com/search',
        touched_at: at,
        captured_at: at,
      });
      await bare('inquiry.touch_value', {
        inquiry_id: lead,
        kind,
        name: 'utm_campaign',
        value: `value-of-${contact}`,
      });
    }
    return { contact, lead };
  };
  const [a, b, c] = [await person(), await person(), await person()];
  // M16-03a (only where the case is about it): the click ids of other platforms, the websites and what the business keeps of a
  // visit. The business ignored utm_term and gave utm_content a label (version 2 each), deleted its starting rule for gbraid, and
  // made two names of its own, two maps from one of them to a choice, one rule of its own and two websites.
  let field = '';
  if (withTracking) {
    field = (
      await t.db.withTenant(tenantId, (tx) =>
        createFieldDefinition(
          tx,
          clock,
          catalogue,
          { actorType: 'system', actorId: null, correlationId: uuidv7() },
          {
            entityType: 'inquiry',
            key: 'treatment_interest',
            label: 'Treatment interest',
            type: 'choice',
            permission: null,
            filterable: true,
            options: [{ label: 'Implants' }],
          },
        ),
      )
    ).id;
    for (const p of [a, b, c])
      await bare('inquiry.touch_click_id', {
        inquiry_id: p.lead,
        name: 'msclkid',
        value: `msclkid-of-${p.contact}`,
        clicked_at: at,
      });
    for (const [i, status] of ['active', 'paused'].entries())
      await put('inbound.website', {
        name: `Site ${i}`,
        public_key: `${randomBytes(24).toString('base64url')}`,
        allowed_origins: [`https://site${i}.example.com`],
        consent_mode: i === 0 ? 'immediate' : 'wait',
        status,
      });
    for (const name of [...UTM, ...CLICK_NAMES])
      await bare('inquiry.url_value', {
        name,
        state: name === 'utm_term' ? 'ignored' : 'kept',
        standard: true,
        label: name === 'utm_content' ? 'Ad group' : null,
        version: name === 'utm_term' || name === 'utm_content' ? 2 : 1,
      });
    await bare('inquiry.url_value', {
      name: 'plan_code',
      state: 'kept',
      standard: false,
      label: 'Plan code',
    });
    await bare('inquiry.url_value', { name: 'ad_group', state: 'ignored', standard: false });
    for (const name of ['fresh_param', 'other_param'])
      await bare('inquiry.url_name_seen', { name, first_seen_at: at, last_seen_at: at });
    for (const [i, match] of ['exact', 'starts_with'].entries())
      await put('inquiry.url_value_map', {
        url_name: 'plan_code',
        field_id: field,
        option_id: 'implants',
        match,
        pattern: `implants-plan-${i}`,
        position: i,
      });
    for (const [i, name] of ['gclid', 'wbraid'].entries())
      await put('inquiry.source_rule', {
        url_name: name,
        match: 'present',
        pattern: null,
        category: 'google_ads',
        position: i,
        standard: true,
      });
    await put('inquiry.source_rule', {
      url_name: 'plan_code',
      match: 'exact',
      pattern: 'gold',
      category: 'meta_ads',
      position: 3,
      standard: false,
    });
  }
  const page = `17700${n}`;
  const route = await put('inbound.route', {
    system: 'meta_leadgen',
    external_id: page,
    status: 'active',
    connected_at: ago(100),
  });
  const formKey = randomBytes(24).toString('base64url');
  const form = await put('inbound.hosted_form', {
    form_key: formKey,
    allowed_origins: ['https://site.example.com'],
    created_at: at,
  });
  await put('inbound.form_question', {
    route_id: route,
    form_id: 'form-1',
    field_key: 'which_day',
    label: 'Which day?',
    question_type: 'CUSTOM',
    first_seen_at: at,
    last_seen_at: at,
  });
  const map = { form_id: 'form-1', field_key: 'phone', kind: 'contact', target: '{"field":"phone"}' };
  await put('inbound.form_field_map', { ...map, route_id: route, created_at: at, updated_at: at });
  await put('inbound.form_field_map', {
    ...map,
    form_id: 'hosted',
    hosted_form_id: form,
    created_at: at,
    updated_at: at,
  });
  const answer = async (o: { route?: string; form?: string; contact: string | null; value?: string }) => {
    const inbox = await put('inbound.inbox', {
      route_id: o.route ?? null,
      hosted_form_id: o.form ?? null,
      system: o.form ? 'hosted_form' : 'meta_leadgen',
      vendor_event_id: o.contact ? `lead-of-${o.contact}` : uuidv7(),
      event_type: 'leadgen',
      source: o.form ? 'hosted_form' : 'webhook',
      processed: true,
      processed_at: at,
      received_at: at,
    });
    return put('inbound.unmapped_answer', {
      route_id: o.route ?? null,
      hosted_form_id: o.form ?? null,
      form_id: 'form-1',
      field_key: 'which_day',
      reason: 'no_mapping',
      raw_values: o.value ? [o.value] : [],
      inbox_id: inbox,
      contact_id: o.contact,
      created_at: at,
    });
  };
  await answer({ route, contact: a.contact, value: `answer-of-${a.contact}` });
  await answer({ form, contact: b.contact, value: `answer-of-${b.contact}` });
  await answer({ route, contact: null });

  const service = await put('platform.booking_service', {
    name: 'Check-up',
    duration_minutes: 30,
    created_at: at,
    updated_at: at,
  });
  const booking = await put('platform.booking', {
    location_id: loc,
    service_id: service,
    starts_at: ago(3),
    ends_at: ago(2),
    capacity: 1,
    status: 'booked',
    created_at: at,
    updated_at: at,
  });
  const attendee = await put('platform.booking_attendee', {
    booking_id: booking,
    contact_id: a.contact,
    status: 'booked',
    created_at: at,
    updated_at: at,
  });
  await put('inquiry.attendee_link', {
    inquiry_id: a.lead,
    booking_attendee_id: attendee,
    method: 'staff_confirmed',
    linked_at: at,
  });
  const referrer = await put('inquiry.referrer', {
    contact_id: c.contact,
    status: 'active',
    created_at: at,
  });
  await put('inquiry.referrer_change', {
    inquiry_id: a.lead,
    to_referrer_id: referrer,
    origin: 'user',
    membership_id: member,
    changed_at: at,
  });
  const job = async (state: string) => {
    const id = await put('inquiry.bulk_job', {
      state,
      stage_id: stage,
      ids: [a.lead, b.lead],
      planned: 2,
      changed: 1,
      started_by: member,
      started_at: at,
      finished_at: state === 'running' ? null : at,
    });
    await bare('inquiry.bulk_job_item', { job_id: id, inquiry_id: b.lead, outcome: 'changed' });
    return id;
  };
  await job('done');
  const runningJob = await job('running');
  const preview = () =>
    put('inquiry.inactivity_preview', {
      days: 30,
      base_version: 1,
      as_of: at,
      cutoff: at,
      count: 1,
      created_by: member,
      expires_at: ago(4),
    });
  const change = async (state: string) => {
    const p = await preview();
    await bare('inquiry.inactivity_preview_item', { preview_id: p, inquiry_id: b.lead });
    return put('inquiry.inactivity_change', {
      preview_id: p,
      version: 2,
      mode: 'backlog',
      planned: 1,
      state,
      started_by: member,
      started_at: at,
      finished_at: state === 'running' ? null : at,
    });
  };
  const doneChange = await change('done');
  const runningChange = await change('running');
  await put('inquiry.stage_change', {
    inquiry_id: b.lead,
    from_stage_id: stage,
    to_stage_id: stage,
    outcome: 'open',
    origin: 'user',
    changed_at: at,
    inactivity_change_id: doneChange,
  });
  const merge = async (loser: string, survivor: string, status: string) => {
    // one after the other, as in life: a later request has a later id
    await new Promise((done) => setTimeout(done, 2));
    return put('contact.merge_request', {
      loser_id: loser,
      survivor_id: survivor,
      status,
      proposed_by: member,
      proposed_at: at,
      decided_by: status === 'proposed' ? null : member,
      decided_at: status === 'proposed' ? null : at,
      moved: status === 'confirmed' ? '{"consents": 1}' : null,
      version: status === 'proposed' ? 1 : 2,
    });
  };
  // the same Contact proposed, cancelled, proposed again, superseded, and proposed once more: only the last one is open
  const mergesOfB = [
    await merge(b.contact, a.contact, 'cancelled'),
    await merge(b.contact, a.contact, 'superseded'),
    await merge(b.contact, a.contact, 'proposed'),
  ];
  await merge(c.contact, a.contact, 'confirmed');
  const deal = await put('deal.deal', {
    inquiry_id: a.lead,
    primary_contact_id: a.contact,
    location_id: loc,
    amount_minor: 100,
    currency: 'AED',
    outcome: 'open',
    custom_values: '{}',
    created_at: at,
    updated_at: at,
  });
  await put('deal.subject_link', {
    deal_id: deal,
    subject_type: 'patient',
    subject_id: uuidv7(),
    role: 'subject',
    created_at: at,
  });
  return {
    ...{
      tenantId,
      loc,
      member,
      a,
      b,
      c,
      page,
      route,
      form,
      formKey,
      source,
      attendee,
      deal,
      referrer,
      field,
    },
    ...{ runningJob, runningChange, doneChange, mergesOfB, put, bare, merge, preview },
  };
}
type Clinic = Awaited<ReturnType<typeof clinic>>;

// ---- the engine -----------------------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `forms-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Forms target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
async function takeExport(c: Clinic): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.member, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
const manifestOf = async (exportId: string): Promise<ExportManifest> =>
  (await root.query('select manifest from platform.tenant_export where id = $1', [exportId])).rows[0]
    .manifest;
const deps = (sinks?: readonly RestoreSink[]) => ({
  db: t.db,
  clock,
  registry,
  files,
  batchSize: 2,
  ...(sinks ? { sinks } : {}),
});
const move = (
  c: Clinic,
  exportId: string,
  to: string,
  sinks?: readonly RestoreSink[],
  acceptWaiting = false,
) =>
  moveTenant(deps(sinks), {
    acceptWaiting,
    fromTenantId: c.tenantId,
    exportId,
    toTenantId: to,
    confirm: true,
    ...OPS,
  });
const restore = (c: Clinic, exportId: string) =>
  restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
const erase = (c: Clinic, contactId: string) =>
  t.db.withTenant(c.tenantId, (tx) =>
    eraseContact(ctxOf(tx), contactId, {
      keys: KEYS,
      messages: createMessageErasure(KEYS),
      hooks: [conversationErasureHook, contactTimeErasureHook],
      grants: new Grants(
        [
          'contacts.erase',
          'retention_hold.view',
          'retention.manage',
          'health_data.view',
          'sensitive_data.view',
        ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
      ),
    }),
  );
const count = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (
    await root.query(`select count(*)::int as n from ${table} t where tenant_id = $1 and (${where})`, [
      tenantId,
    ])
  ).rows[0].n;
/** the rows of a group as JSON, without the tenant and the named columns */
const rowsOf = async (table: string, tenantId: string, without: string[] = []): Promise<unknown[]> =>
  (
    await root.query(
      `select to_jsonb(t) - 'tenant_id' - $2::text[] as r from ${table} t where tenant_id = $1 order by 1`,
      [tenantId, without],
    )
  ).rows.map((x: { r: unknown }) => x.r);
const everything = async (tenantId: string) =>
  Object.fromEntries(
    await Promise.all(Object.values(GROUPS).map(async (g) => [g.table, await rowsOf(g.table, tenantId)])),
  );
const lose = async (tenantId: string, tables: string[]) => {
  for (const x of tables) await wipe.query(`delete from ${x} where tenant_id = $1`, [tenantId]);
};
const TABLES = Object.values(GROUPS).map((g) => g.table);
const work = async (tenantId: string) =>
  (
    await root.query(
      `select distinct kind from platform.work_item where tenant_id = $1 and kind ~ '^(inbound|inquiry|contact|messaging|workflow|leadads)' and kind !~ 'search|prune' order by 1`,
      [tenantId],
    )
  ).rows.map((x: { kind: string }) => x.kind);

// ==========================================================================================================================
describe('a move', () => {
  it('every group is equal, also when the load stopped before each of them; changes that were running are ended and listed; nothing starts', async () => {
    const c = await clinic('move', true, true);
    const other = await clinic('bystander');
    const third = await everything(other.tenantId);
    await c.preview(); // looked at, never used: a screen's working state
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    for (const e of NEW_ENTITIES)
      expect(manifest.files.find((f) => f.entity === e)?.rows, e).toBeGreaterThan(0);
    expect(manifest.files.find((f) => f.entity === 'inquiry_inactivity_previews')?.rows).toBe(2);
    // M16-02: the visit of each of the three Leads (two touches, one value each), carried by the export
    expect(manifest.files.find((f) => f.entity === 'inquiry_touches')?.rows).toBe(6);
    expect(manifest.files.find((f) => f.entity === 'inquiry_touch_values')?.rows).toBe(6);
    // M16-03a: the six groups of what a business keeps of a visit, each with its rows
    expect(
      Object.fromEntries(TRACKING_ENTITIES.map((e) => [e, manifest.files.find((f) => f.entity === e)?.rows])),
    ).toEqual({
      websites: 2,
      url_values: 15,
      url_names_seen: 2,
      url_value_maps: 2,
      source_rules: 3,
      inquiry_other_click_ids: 3,
    });

    await enter(c.tenantId);
    const to = await target();
    for (const e of Object.keys(GROUPS)) {
      const stopped = RESTORE_SINKS.map((s) =>
        s.entity === e ? { ...s, load: () => Promise.reject(new Error(`stopped at ${e}`)) } : s,
      );
      await expect(move(c, exportId, to, stopped)).rejects.toThrow(`stopped at ${e}`);
    }
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    for (const e of Object.keys(GROUPS)) expect(report.missingReferences[e], e).toBe(0);
    expect(report.heldForReview).toEqual({});
    expect(report.notRestored.lead_form_pages).toBe('reconnect');

    for (const g of Object.values(GROUPS)) {
      const without = g.changed ?? [];
      const unused = g.table === 'inquiry.inactivity_preview' ? 1 : 0;
      const now = await rowsOf(g.table, to, without);
      const then = await rowsOf(g.table, c.tenantId, without);
      expect(now.length, g.table).toBe(then.length - unused);
      expect(then, g.table).toEqual(expect.arrayContaining(now));
    }
    // M16-08f F2a: the way each request came in is carried with its Lead: the same values, an old row still null (the group
    // comparison above holds every column; this names the column, so a column left out of the export cannot hide there)
    const channelsOf = async (tenantId: string) =>
      (
        await root.query(
          'select request_channel from inquiry.first_touch where tenant_id = $1 order by inquiry_id',
          [tenantId],
        )
      ).rows
        .map((r: { request_channel: string | null }) => r.request_channel ?? 'none')
        .sort();
    expect(await channelsOf(c.tenantId)).toEqual(['none', 'webhook', 'website']);
    expect(await channelsOf(to), 'the moved business has the same ways in').toEqual([
      'none',
      'webhook',
      'website',
    ]);
    // the click ids and the seed came across with their Leads (the group comparison above holds every column)
    expect(
      await count('inquiry.first_touch_identifier', to, "gclid like 'gclid-of-%' and fbp like 'fbp-of-%'"),
    ).toBe(3);
    expect(await count('inquiry.first_touch_identifier', to, "result_seed ~ '^[0-9a-f]{64}$'")).toBe(3);
    expect(await count('inquiry.touch_click_id', to, "value like 'msclkid-of-%' and name = 'msclkid'")).toBe(
      3,
    );
    // running in the export: ended, listed, and no work goes on with them
    expect(await count('inquiry.bulk_job', to, "state = 'running'")).toBe(0);
    expect(await count('inquiry.inactivity_change', to, "state = 'running'")).toBe(0);
    expect(report.attention).toMatchObject({
      bulk_changes_ended: { count: 1, ids: [c.runningJob] },
      inactivity_changes_ended: { count: 1, ids: [c.runningChange] },
    });
    expect(checkLines(report.attention).join('\n')).toContain('are now cancelled');
    expect(await count('inquiry.stage_change', to, `inactivity_change_id = '${c.doneChange}'`)).toBe(1);
    // no id of the old clinic's people
    for (const g of Object.values(GROUPS))
      expect(JSON.stringify(await rowsOf(g.table, to)), g.table).not.toContain(c.member);
    // the change feed has each merge once, as it stands now
    expect(
      await count('platform.change_entry', to, "entity_type = 'contact_merge' and origin = 'restore'"),
    ).toBe(4);

    // after the reopening: no form entry, stage change, bulk change, message or business event by itself
    const before = await everything(to);
    const changes = await count('inquiry.stage_change', to);
    await nothingToRelease(t.db, clock, to);
    await remindersDone(t.db, clock, to);
    await endMaintenance(t.db, command(to));
    await drain();
    clock.advance(2 * HOUR);
    await drain();
    expect(await everything(to)).toEqual(before);
    expect(await count('inquiry.stage_change', to)).toBe(changes);
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count('inbound.message_outbox', to)).toBe(0);
    expect(await count('inbound.inbox', to, 'not processed')).toBe(0);
    expect(await work(to)).toEqual([]);
    // and the clinic next door is as it was
    expect(await everything(other.tenantId)).toEqual(third);
  }, 120_000);

  it('the Page keeps its field maps when it is connected again, its old route receives nothing, and a lead that came across makes no second Lead when the sweep brings it again', async () => {
    const c = await clinic('page');
    const moved = '9410912';
    await wipe.query('update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1', [
      c.a.lead,
      moved,
    ]);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await move(c, exportId, to);

    const routes = await rowsOf('inbound.route', to);
    expect(routes).toEqual([
      expect.objectContaining({ system: 'meta_leadgen', external_id: c.page, status: 'disconnected' }),
    ]);
    expect((routes[0] as { id: string }).id).not.toBe(c.route);
    // the entries behind the answers are empty, processed, and take no name a lead could have
    for (const e of (await rowsOf('inbound.inbox', to)) as Record<string, unknown>[])
      expect(e).toMatchObject({
        processed: true,
        payload: {},
        vendor_event_id: `history:${e.id}`,
        lead_outcome: null,
      });
    // and are no leads for the tools of a move: a second move would take one for a person who was erased
    const asLeads = (tenantId: string) =>
      t.db.withTenant(tenantId, (tx) => leadsOfPage(tx, c.page).select('e.id').execute());
    expect(await count('inbound.inbox', to, "event_type = 'history'")).toBeGreaterThan(0);
    expect(await asLeads(to)).toEqual([]);

    await wipe.query("update inbound.route set status = 'disconnected', disconnected_at = $2 where id = $1", [
      c.route,
      clock.now(),
    ]);
    const routeId = await t.db.withConnector(to, (tx) => connectRoute(tx, 'meta_leadgen', c.page));
    const copied = await t.db.withTenant(to, (tx) =>
      copyFieldMappingsFromEarlierRoute(tx, { routeId, pageId: c.page }, clock.now()),
    );
    expect(copied).toBe(1);

    // what M12-02e reads: the pair (Meta's lead id, Inquiry) is in both, with the same Inquiry. The load made no inbox entry for
    // it, so the first sweep of the new clinic takes the lead in once more: it is processed and makes no second Lead (M12-05)
    const pair = `meta_lead_id = '${moved}' and inquiry_id = '${c.a.lead}'`;
    expect(await count('inquiry.first_touch_identifier', c.tenantId, pair)).toBe(1);
    expect(await count('inquiry.first_touch_identifier', to, pair)).toBe(1);
    expect(await count('inbound.inbox', to, `vendor_event_id = '${moved}'`)).toBe(0);
    const sim = createSimulatedLeadAds({ clock });
    sim.controls.addForm({ pageId: c.page, formId: 'form-1' });
    for (const leadId of [moved, '9410913'])
      sim.controls.addLead({
        leadId,
        formId: 'form-1',
        createdAt: ago(1),
        adId: null,
        adsetId: null,
        campaignId: null,
        isOrganic: false,
        answers: [{ key: 'phone_number', values: ['+971500000912'] }],
        consents: [],
      });
    runtime.inbound.leads = {
      resolve: async () => sim.channel,
      intake: createLeadIntake({ clock, keys: KEYS }),
    };
    await nothingToRelease(t.db, clock, to);
    await remindersDone(t.db, clock, to);
    await endMaintenance(t.db, command(to));
    const sweep = (leadId: string) =>
      t.db.withTenant(to, async (tx) => {
        const e = await storeInboxEntry(tx, {
          routeId,
          system: 'meta_leadgen',
          vendorEventId: leadId,
          eventType: 'leadgen',
          payload: { leadgen_id: leadId },
          source: 'sweep',
          receivedAt: clock.now(),
        });
        if (!e.duplicate) await enqueueInboxProcessing(tx, registry, clock, e.id, uuidv7());
        return e.duplicate;
      });
    expect([await sweep(moved), await sweep(moved)]).toEqual([false, true]);
    await drain();
    expect(await count('inbound.inbox', to, `vendor_event_id = '${moved}' and processed`)).toBe(1);
    expect(await count('inquiry.inquiry', to)).toBe(3);
    // the control: a lead that did not come across makes its Lead
    await sweep('9410913');
    await drain();
    expect(await count('inquiry.inquiry', to)).toBe(4);
  });

  describe('entries the other clinic of the move received', () => {
    /** as the Page or the form stores one; `processed` with its time */
    const arrives = async (tenantId: string, system: string, receivedHoursAgo: number, processedAt?: Date) =>
      insert('inbound.inbox', {
        id: uuidv7(),
        tenant_id: tenantId,
        system,
        [system === 'hosted_form' ? 'hosted_form_id' : 'route_id']: uuidv7(),
        vendor_event_id: uuidv7(),
        event_type: 'entry',
        source: system === 'hosted_form' ? 'hosted_form' : 'webhook',
        processed: processedAt !== undefined,
        processed_at: processedAt ?? null,
        received_at: ago(receivedHoursAgo),
        payload: '{}',
      });
    const audited = async (tenantId: string, action: string) =>
      (
        await root.query('select data from platform.audit_log where tenant_id = $1 and action = $2', [
          tenantId,
          action,
        ])
      ).rows.map((r) => r.data);
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e) => (e as { code?: string }).code,
      );

    it('the old clinic: what came after the export is listed by id, at the move and again at the opening, and stops both until it is accepted', async () => {
      const c = await clinic('left');
      const stranger = await clinic('left-stranger');
      const exportId = await takeExport(c);
      clock.advance(3 * HOUR);
      const late = [
        await arrives(c.tenantId, 'meta_leadgen', 5, ago(2)), // received before the export, a Lead only after it
        await arrives(c.tenantId, 'hosted_form', 2, ago(1)),
        await arrives(c.tenantId, 'meta_leadgen', 1),
      ];
      await arrives(c.tenantId, 'gallabox', 1); // WhatsApp is not part of this list
      await arrives(c.tenantId, 'meta_leadgen', 9, ago(8)); // a Lead before the export: it is in it
      await arrives(stranger.tenantId, 'meta_leadgen', 1);
      await enter(c.tenantId);
      const to = await target();
      const input = { fromTenantId: c.tenantId, exportId, toTenantId: to, ...OPS };
      const looked = await moveTenant(deps(), { ...input, confirm: false });
      expect(looked.entriesLeft?.map((e) => [e.id, e.channel, e.processed])).toEqual([
        [late[0], 'meta_leads', true],
        [late[1], 'website_forms', true],
        [late[2], 'meta_leads', false],
      ]);
      expect(await code(move(c, exportId, to))).toBe('entries_left_behind');
      // refused before anything was written: the old clinic can still be opened and process them
      expect(await moveMarkOf(t.db, c.tenantId)).toMatchObject({ movedTo: null });
      expect(await moveMarkOf(t.db, to)).toMatchObject({ moveSource: null });

      const done = await moveTenant(deps(), { ...input, confirm: true, acceptWaiting: true });
      expect(done.entriesLeft?.map((e) => e.id)).toEqual(late);
      expect(await audited(to, 'tenant.restored')).toMatchObject([
        { n_waiting_accepted: 1, n_entries_left_behind: 3 },
      ]);
      // one more reaches the old clinic before the new one opens
      late.push(await arrives(c.tenantId, 'meta_leadgen', 0));
      const listed = await entriesLeftAtOpening(t.db, to, clock.now());
      expect(listed?.map((e) => [e.id, e.next])).toEqual(late.map((id) => [id, 'by_hand']));
      // the old clinic's number and Page are asked about first, then the entries
      expect(await code(endMaintenance(t.db, command(to)))).toBe('connections_not_released');
      await nothingToRelease(t.db, clock, to);
      await remindersDone(t.db, clock, to);
      expect(await code(endMaintenance(t.db, command(to)))).toBe('entries_left_behind');
      expect(await moveMarkOf(t.db, to)).toMatchObject({ mode: 'maintenance' });
      await endMaintenance(t.db, { ...command(to), acceptEntriesLeft: true });
      expect(await audited(to, 'tenant.maintenance_ended')).toMatchObject([{ entries_left_accepted: 4 }]);
      // asked once: a later maintenance ends as in any clinic
      await enter(to);
      expect(await code(endMaintenance(t.db, command(to)))).toBe('ok');
      for (const id of [stranger.tenantId, to])
        expect(await entriesLeftAtOpening(t.db, id, clock.now())).toBeNull();
    });

    it('the new clinic: what it holds unprocessed is listed by id and stops the cancel until it is accepted', async () => {
      const c = await clinic('held');
      const exportId = await takeExport(c);
      await enter(c.tenantId);
      const to = await target();
      await move(c, exportId, to);
      const held = [await arrives(to, 'meta_leadgen', 1), await arrives(to, 'hosted_form', 0)];
      await arrives(to, 'gallabox', 1);
      const input = { fromTenantId: c.tenantId, toTenantId: to, ...OPS };
      const looked = await cancelMove(deps(), { ...input, confirm: false });
      expect(looked.entriesLeft.map((e) => e.id)).toEqual(held);
      expect(await code(cancelMove(deps(), { ...input, confirm: true }))).toBe('entries_left_behind');
      expect(await moveMarkOf(t.db, to)).toMatchObject({ movedTo: null }); // not sealed
      const done = await cancelMove(deps(), { ...input, confirm: true, acceptWaiting: true });
      expect(done).toMatchObject({ repeated: false, dryRun: false });
      expect(done.entriesLeft.map((e) => e.id)).toEqual(held);
    });
  });

  describe('the website form around a move', () => {
    const ORIGIN = 'https://site.example.com';
    /** runs once, after the form was looked up and before its entry is stored */
    let between: (() => Promise<unknown>) | undefined;
    beforeAll(async () => {
      const limiter = new RateLimiter(clock, {
        copies: 1,
        partnerPerMinute: 60,
        clientShare: 0.5,
        uiPerMinute: 600,
        preAuthPerMinute: 6_000,
      });
      const log = createLogger({ clock, destination: { write: () => true } as never }).with({
        tenantId: 'platform',
        correlationId: 'forms-history-test',
      });
      api = await startApi(t.db, clock, {
        registry,
        permissions: catalogue,
        configure: ({ app }) => {
          app.addHook('preParsing', async () => {
            const run = between;
            between = undefined;
            await run?.();
          });
          registerPublicFormRoutes(app, {
            db: t.db,
            log,
            clock,
            registry,
            limiter,
            metrics: new MetricsRegistry(),
          });
        },
      });
    });

    const post = async (key: string) => {
      const r = await capture(`${api?.base}/v1/public/forms/${key}/submissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(goodBody()),
      });
      // what a browser can read: without the CORS header the page shows its "not sent" message
      const readable = r.headers.some(([k]) => k === 'access-control-allow-origin');
      return { status: r.status, readable, body: r.body };
    };
    const refused = { status: 404, readable: false };
    const accepted = { status: 202, readable: true };
    const entries = (tenantId: string) =>
      count('inbound.inbox', tenantId, "system = 'hosted_form' and not processed");
    const open = async (tenantId: string) => {
      await remindersDone(t.db, clock, tenantId);
      return endMaintenance(t.db, command(tenantId));
    };

    it('ordinary maintenance: accepted and held. During the move: refused like an unknown key and nothing is stored in either clinic. Cancelled: the old clinic takes entries again, the sealed one never', async () => {
      const c = await clinic('form-cancel');
      const exportId = await takeExport(c);
      await enter(c.tenantId);
      expect(await post(c.formKey)).toMatchObject(accepted);
      expect(await entries(c.tenantId)).toBe(1);

      const to = await target();
      // stopped half way: the old clinic is marked, the new one has no form yet, so only one row has the key
      const dies = RESTORE_SINKS.map((s) =>
        s.entity === 'hosted_forms' ? { ...s, load: () => Promise.reject(new Error('stopped')) } : s,
      );
      await expect(move(c, exportId, to, dies, true)).rejects.toThrow('stopped');
      expect(await post(c.formKey)).toMatchObject(refused);
      await move(c, exportId, to, undefined, true);
      const during = await post(c.formKey);
      expect(during).toMatchObject(refused);
      const scrub = (b: string) => b.replace(/[0-9a-f-]{36}/g, '');
      expect(scrub(during.body)).toBe(scrub((await post('no-such-key')).body));
      expect([await entries(c.tenantId), await entries(to)]).toEqual([1, 0]);

      await cancelMove(deps(), { fromTenantId: c.tenantId, toTenantId: to, confirm: true, ...OPS });
      expect((await lookupHostedFormByKey(t.db, c.formKey))?.tenantId).toBe(c.tenantId);
      await open(c.tenantId);
      expect(await post(c.formKey)).toMatchObject(accepted);
      expect([await entries(c.tenantId), await entries(to)]).toEqual([2, 0]);
    });

    it('finished: the new clinic takes entries from its opening on, also in a later maintenance; the old one never again, also when the new one was deleted', async () => {
      const c = await clinic('form-finish');
      const exportId = await takeExport(c);
      await enter(c.tenantId);
      const to = await target();
      await move(c, exportId, to);
      expect(await post(c.formKey)).toMatchObject(refused);
      await nothingToRelease(t.db, clock, to);
      await remindersDone(t.db, clock, to);
      await open(to);
      expect(await post(c.formKey)).toMatchObject(accepted);
      await enter(to);
      expect(await post(c.formKey)).toMatchObject(accepted);
      expect([await entries(c.tenantId), await entries(to)]).toEqual([0, 2]);

      // a stranger with the same key and even the same form id: nobody is picked
      const stranger = await clinic('stranger');
      const copy = { form_key: c.formKey, allowed_origins: [ORIGIN] };
      await stranger.bare('inbound.hosted_form', { ...copy, id: c.form });
      expect(await lookupHostedFormByKey(t.db, c.formKey)).toBeUndefined();
      const formOf = 'delete from inbound.hosted_form where tenant_id = $1 and id = $2';
      await wipe.query(formOf, [stranger.tenantId, c.form]);

      // the new clinic is deleted before the old one: the old row is the only one with the key
      await wipe.query('delete from inbound.form_field_map where tenant_id = $1', [to]);
      await wipe.query(formOf, [to, c.form]);
      expect(await post(c.formKey)).toMatchObject(refused);
      expect(await entries(c.tenantId)).toBe(0);
    });

    it('the move begins between the lookup of the form and the storing of the entry: refused, nothing is stored', async () => {
      const c = await clinic('form-race');
      const exportId = await takeExport(c);
      await enter(c.tenantId);
      const to = await target();
      between = () => move(c, exportId, to);
      expect(await post(c.formKey)).toMatchObject(refused);
      expect(between).toBeUndefined();
      expect([await entries(c.tenantId), await entries(to)]).toEqual([0, 0]);
    });
  });

  it('a row whose parent is missing is counted and left out, and none is invented', async () => {
    const c = await clinic('orphans');
    const lost = { inquiry_id: uuidv7() };
    const at = ago(1);
    await c.bare('inquiry.first_touch', {
      ...lost,
      provenance: 'captured',
      source_category: 'website',
      captured_at: at,
    });
    await c.put('inquiry.referrer_change', {
      ...lost,
      to_referrer_id: c.referrer,
      origin: 'user',
      changed_at: at,
    });
    await c.put('inquiry.attendee_link', {
      inquiry_id: c.b.lead,
      booking_attendee_id: uuidv7(),
      method: 'staff_confirmed',
      linked_at: at,
    });
    await c.put('deal.subject_link', {
      deal_id: uuidv7(),
      subject_type: 'patient',
      subject_id: uuidv7(),
      role: 'subject',
      created_at: at,
    });
    const map = { form_id: 'form-9', field_key: 'phone', kind: 'ignore', target: '{}' };
    await c.put('inbound.form_field_map', {
      ...map,
      route_id: uuidv7(),
      created_at: at,
      updated_at: at,
    });
    await c.put('inbound.unmapped_answer', {
      hosted_form_id: uuidv7(),
      form_id: 'form-9',
      field_key: 'x',
      reason: 'no_mapping',
      raw_values: [],
      inbox_id: uuidv7(),
      created_at: at,
    });
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    for (const e of [
      'inquiry_first_touches',
      'inquiry_referrer_changes',
      'inquiry_attendee_links',
      'deal_subject_links',
      'form_field_maps',
      'unmapped_answers',
    ])
      expect(report.missingReferences[e], e).toBe(1);
    expect(await count('inquiry.inquiry', to)).toBe(3);
    expect(await count('inbound.route', to)).toBe(1);
    expect(await count('inbound.inbox', to)).toBe(3);
  });
});

describe('an erased person', () => {
  it('is not in the export, and is not loaded back when the erasure came after it: neither by id nor through the Lead', async () => {
    const c = await clinic('erased', true, true);
    await erase(c, c.a.contact);
    await drain();
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    const words = (p: Person) => [
      `answer-of-${p.contact}`,
      `lead-of-${p.contact}`,
      // M16-02: the click ids and the visit of the Lead of an erased person
      `gclid-of-${p.contact}`,
      `fbclid-of-${p.contact}`,
      `visitor-of-${p.contact}`,
      `page-of-${p.contact}`,
      `value-of-${p.contact}`,
      `msclkid-of-${p.contact}`, // M16-03a: the click id of another platform
    ];
    const read = async (e: string) =>
      (await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, `${e}.jsonl`))).toString(
        'utf8',
      );
    for (const f of manifest.files) {
      if (f.rows === 0) continue;
      const text = await read(f.entity);
      for (const w of words(c.a)) expect(text, f.entity).not.toContain(w);
    }
    expect(await read('unmapped_answers')).toContain(`answer-of-${c.b.contact}`);
    // every merge names the erased person on one side
    expect(manifest.files.find((f) => f.entity === 'contact_merge_requests')?.rows).toBe(0);

    // now the second one, after the export: a move asks the ledger of the old clinic
    await erase(c, c.b.contact);
    await drain();
    await enter(c.tenantId);
    const to = await target();
    await move(c, exportId, to);
    const all = JSON.stringify([await everything(to), await rowsOf('inbound.inbox', to)]);
    for (const w of [...words(c.a), ...words(c.b), c.b.contact, c.b.lead]) expect(all).not.toContain(w);
    expect(await count('inquiry.bulk_job_item', to)).toBe(0);
    expect(await count('inquiry.inactivity_preview_item', to)).toBe(0);
    expect(all).toContain(`lead-of-${c.c.contact}`);
    for (const w of ['gclid', 'visitor', 'page', 'value', 'msclkid'])
      expect(all).toContain(`${w}-of-${c.c.contact}`);
  });

  it('in place too: what the erasure removed after the export stays away', async () => {
    const c = await clinic('erased in place', true, true);
    const exportId = await takeExport(c);
    await erase(c, c.a.contact);
    await drain();
    await lose(c.tenantId, [...TABLES, 'inbound.inbox']);
    await enter(c.tenantId);
    await restore(c, exportId);
    const all = JSON.stringify(await everything(c.tenantId));
    expect(all).not.toContain(`answer-of-${c.a.contact}`);
    expect(all).not.toContain(`lead-of-${c.a.contact}`);
    for (const w of ['gclid', 'visitor', 'page', 'value', 'msclkid'])
      expect(all).not.toContain(`${w}-of-${c.a.contact}`);
    expect(all).toContain(`answer-of-${c.b.contact}`);
    expect(all).toContain(`gclid-of-${c.b.contact}`);
    expect(all).toContain(`msclkid-of-${c.b.contact}`);
    expect(await count('contact.merge_request', c.tenantId)).toBe(0);
  });
});

describe('a restore in place', () => {
  it('brings lost rows back on their own routes with their own people, changes nothing the second time, and never replaces a live proposal', async () => {
    const c = await clinic('place', true, true);
    const before = await everything(c.tenantId);
    const exportId = await takeExport(c);
    await lose(c.tenantId, [...TABLES, 'inbound.inbox']);
    // meanwhile somebody proposed the same Contact again
    const live = await c.merge(c.b.contact, c.c.contact, 'proposed');
    await enter(c.tenantId);
    const report = await restore(c, exportId);
    const after = await everything(c.tenantId);
    const endedTables = ['inquiry.bulk_job', 'inquiry.inactivity_change', 'contact.merge_request'];
    for (const x of TABLES.filter((y) => !endedTables.includes(y))) expect(after[x], x).toEqual(before[x]);
    expect(await count('inquiry.bulk_job', c.tenantId, `started_by = '${c.member}'`)).toBe(2);
    expect(await count('inbound.route', c.tenantId)).toBe(1);
    expect(report.heldForReview.contact_merge_requests).toEqual(c.mergesOfB);
    // even a closed one can only go in through an open one: it is listed until the live proposal is decided
    expect(await count('contact.merge_request', c.tenantId, `id = '${live}' and status = 'proposed'`)).toBe(
      1,
    );

    const again = await restore(c, exportId);
    for (const e of Object.keys(GROUPS)) expect(again.perEntity[e], e).toBe(0);
    expect(again.heldForReview.contact_merge_requests).toEqual(c.mergesOfB);
    expect(await everything(c.tenantId)).toEqual(after);
  });

  it('a Lead keeps its first touch when its named source is not here: the source is cleared and the Lead is listed', async () => {
    const c = await clinic('source');
    const exportId = await takeExport(c);
    await lose(c.tenantId, ['inquiry.first_touch', 'inquiry.source']);
    // the clinic made the source again meanwhile, under the same key
    await c.put('inquiry.source', {
      key: 'advert',
      label: 'Advert',
      category: 'website',
      created_at: ago(1),
    });
    await enter(c.tenantId);
    const leads = [c.a.lead, c.b.lead, c.c.lead].sort();
    for (const _ of [1, 2]) {
      const report = await restore(c, exportId);
      expect(report.attention.lead_source_cleared).toEqual({ count: 3, ids: leads });
      expect(report.missingReferences.inquiry_first_touches).toBe(0);
    }
    expect(
      await count(
        'inquiry.first_touch',
        c.tenantId,
        "source_id is null and source_category = 'website' and campaign_id = 'campaign-1'",
      ),
    ).toBe(3);
  });
});

describe('an export older than format 4', () => {
  it('still loads: its Leads get an unknown first source and are listed, and the report names what it does not hold', async () => {
    const c = await clinic('older');
    const exportId = await takeExport(c);
    const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    const m = await manifestOf(exportId);
    m.format_version = 3;
    m.files = m.files.filter((f) => !NEW_ENTITIES.includes(f.entity));
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect([...report.notInExport].sort()).toEqual(Object.keys(GROUPS).sort());
    expect(report.attention.lead_source_unknown).toEqual({
      count: 3,
      ids: [c.a.lead, c.b.lead, c.c.lead].sort(),
    });
    expect(
      await count(
        'inquiry.first_touch',
        to,
        "provenance = 'imported:old_export' and source_category = 'unknown' and first_touch_at is null",
      ),
    ).toBe(3);
    // the stage change is the record: it comes without the change that made it
    expect(await count('inquiry.stage_change', to, 'inactivity_change_id is null')).toBe(1);
  });
});

describe('an export of format 6 (before the visit of a Lead)', () => {
  it('still loads: the Leads stand without click ids, visit and seed, the report names what it does not hold, and nothing is published', async () => {
    const c = await clinic('six', true);
    const exportId = await takeExport(c);
    // M16-06a: the WhatsApp click's own time and its ad ids are not in a file of format 6 (or 11) either
    const NEW_COLUMNS = [
      'gclid',
      'gbraid',
      'wbraid',
      'fbclid',
      'fbc',
      'fbp',
      'clicked_at',
      'result_seed',
      'wa_clicked_at',
      'wa_ad_id',
      'wa_ad_type',
    ];
    const NEW_ENTITIES_7 = ['inquiry_touches', 'inquiry_touch_values'];
    const m = await manifestOf(exportId);
    m.format_version = 6;
    m.files = m.files.filter((f) => !NEW_ENTITIES_7.includes(f.entity));
    // the identifier file as format 6 wrote it: without the new columns (and so with another size and checksum)
    const idKey = await exportFileKey(files, c.tenantId, exportId, 'inquiry_first_touch_identifiers.jsonl');
    const lines = (await files.get(c.tenantId, idKey)).toString('utf8').split('\n').filter(Boolean);
    expect(lines.join(), 'the export of today carries the click ids').toContain('gclid-of-');
    const old = Buffer.from(
      `${lines
        .map((l) => {
          const row = JSON.parse(l) as Record<string, unknown>;
          for (const k of NEW_COLUMNS) delete row[k];
          return JSON.stringify(row);
        })
        .join('\n')}\n`,
    );
    await files.delete(c.tenantId, idKey);
    await files.put(c.tenantId, idKey, old);
    const entry = m.files.find((f) => f.entity === 'inquiry_first_touch_identifiers');
    if (!entry) throw new Error('no identifier file in the export');
    entry.bytes = old.length;
    entry.sha256 = createHash('sha256').update(old).digest('hex');
    const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.notInExport).toEqual(expect.arrayContaining(NEW_ENTITIES_7));
    expect(report.notInExport).not.toContain('inquiry_first_touch_identifiers');
    expect(await count('inquiry.inquiry', to)).toBe(3);
    expect(await count('inquiry.first_touch_identifier', to, "meta_lead_id like 'lead-of-%'")).toBe(3);
    expect(
      await count('inquiry.first_touch_identifier', to, NEW_COLUMNS.map((k) => `${k} is null`).join(' and ')),
    ).toBe(3);
    expect(await count('inquiry.touch', to)).toBe(0);
    expect(await count('inquiry.touch_value', to)).toBe(0);
    expect(await count('platform.business_event', to)).toBe(0);
    // the one item every restore arms is the clean-up of old run history (src/app/tenant-export.ts, 'workflow_history'): no
    // automation run, no message and no other workflow or messaging work may start
    expect(
      await count(
        'platform.work_item',
        to,
        "(kind like 'workflow%' or kind like 'messaging%') and kind <> 'workflow.history_prune'",
      ),
    ).toBe(0);
    expect(await count('platform.workflow_run', to)).toBe(0);
    expect(await count('inbound.message_outbox', to)).toBe(0);
  }, 120_000);
});

// ==========================================================================================================================
// M16-03a: what a business keeps of a visit (websites, URL values, names seen, maps, source rules, click ids of other platforms).
// A business made the way an operator makes one already holds the starting rows (13 URL values, 3 rules): the export must not
// double them, bring back a rule the old business deleted, or undo a name it ignored.
describe('what a business keeps of a visit, in a move and a restore', () => {
  const actor = () => ({ actorType: 'system' as const, actorId: null, correlationId: uuidv7() });
  /** a business that has its starting rows (as a new one has), put in maintenance for the move */
  async function targetWithStarters(): Promise<string> {
    const { tenantId } = await makeTenant(t.db, `Forms target starters ${++seq}`, 'AE');
    await t.db.withTenant(tenantId, (tx) => ensureTrackingRows(tx, clock, actor()));
    expect(await count('inquiry.url_value', tenantId), 'the target starts with the 13 names').toBe(13);
    expect(await count('inquiry.source_rule', tenantId), 'and its 3 starting rules').toBe(3);
    await enter(tenantId);
    return tenantId;
  }
  const names = async (table: string, tenantId: string, column = 'name') =>
    (
      await root.query(`select ${column} as n from ${table} where tenant_id = $1 order by 1`, [tenantId])
    ).rows.map((r: { n: string }) => r.n);
  const one = async (tenantId: string, name: string) =>
    (
      await root.query(
        'select name, state, label, standard, version from inquiry.url_value where tenant_id = $1 and name = $2',
        [tenantId, name],
      )
    ).rows[0];

  it('a move into a business with the starting rows: the old business decided; its ignored name, its label and its deleted rule are kept, and nothing is doubled', async () => {
    const c = await clinic('tracking move', false, true);
    const other = await clinic('tracking bystander', false, true);
    const bystander = await everything(other.tenantId);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await targetWithStarters();
    // the business at the new place had already made its own decision about one name (version 2): it wins over the export
    await root.query(
      `update inquiry.url_value set state = 'ignored', version = 2 where tenant_id = $1 and name = 'utm_id'`,
      [to],
    );
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    for (const e of TRACKING_ENTITIES) expect(report.missingReferences[e], e).toBe(0);

    expect(await names('inquiry.url_value', to)).toEqual(
      [...UTM, ...CLICK_NAMES, 'plan_code', 'ad_group'].sort(),
    );
    expect(await one(to, 'utm_term')).toMatchObject({ state: 'ignored', standard: true }); // a starting row takes the old state
    expect(await one(to, 'utm_content')).toMatchObject({ label: 'Ad group' });
    expect(await one(to, 'utm_id')).toMatchObject({ state: 'ignored' }); // the live decision stays
    expect(await one(to, 'utm_source')).toMatchObject({ state: 'kept', label: null });
    expect(await one(to, 'plan_code')).toMatchObject({ label: 'Plan code', standard: false });
    expect(await one(to, 'ad_group')).toMatchObject({ state: 'ignored', standard: false });
    // the rule the old business deleted (gbraid) does not come back, the other starting rules are there once, its own rule too
    expect(await names('inquiry.source_rule', to, 'url_name')).toEqual(['gclid', 'plan_code', 'wbraid']);
    expect(await rowsOf('inquiry.source_rule', to, ['id', 'created_at', 'updated_at'])).toEqual(
      expect.arrayContaining(
        await rowsOf('inquiry.source_rule', c.tenantId, ['id', 'created_at', 'updated_at']),
      ),
    );
    // the maps, with a field that exists here, the names seen, the websites and the click ids
    expect(await names('inquiry.url_value_map', to, 'pattern')).toEqual([
      'implants-plan-0',
      'implants-plan-1',
    ]);
    expect(
      (
        await root.query(
          `select count(*)::int as n from inquiry.url_value_map m join platform.field_definition f
             on f.tenant_id = m.tenant_id and f.id = m.field_id where m.tenant_id = $1`,
          [to],
        )
      ).rows[0].n,
    ).toBe(2);
    expect(await names('inquiry.url_name_seen', to)).toEqual(['fresh_param', 'other_param']);
    expect(await names('inbound.website', to, 'public_key')).toEqual(
      await names('inbound.website', c.tenantId, 'public_key'),
    );
    expect(await count('inquiry.touch_click_id', to)).toBe(3);
    // a move starts nothing and publishes nothing, and the other business is as it was
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count('inbound.message_outbox', to)).toBe(0);
    expect(await everything(other.tenantId)).toEqual(bystander);
  }, 120_000);

  it('a website key that the new business already holds is not doubled, and the move goes on', async () => {
    const c = await clinic('tracking key', false, true);
    const exportId = await takeExport(c);
    const keys = await names('inbound.website', c.tenantId, 'public_key');
    await enter(c.tenantId);
    const to = await target();
    await root.query(
      `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, consent_mode, status)
       values ($1, $2, 'Live name', $3, '{https://live.example.com}', 'immediate', 'active')`,
      [to, uuidv7(), keys[0]],
    );
    await move(c, exportId, to);
    expect(await names('inbound.website', to, 'public_key')).toEqual(keys);
    expect(await count('inbound.website', to, `public_key = '${keys[0]}'`)).toBe(1);
  }, 120_000);

  it('a restore in place: lost rows come back, a live decision is not undone, a starting row at version 1 takes what the export held, and a second restore changes nothing', async () => {
    const c = await clinic('tracking place', false, true);
    const exportId = await takeExport(c);
    const before = await everything(c.tenantId);
    // lost: the maps, the rules, the click ids, the names seen
    await lose(c.tenantId, [
      'inquiry.url_value_map',
      'inquiry.source_rule',
      'inquiry.touch_click_id',
      'inquiry.url_name_seen',
    ]);
    // changed meanwhile: a name of its own (any live row wins), a starting row the business did decide about (version 3), and a
    // starting row that is back to a new one (version 1, no label: it takes the old state)
    await root.query(
      `update inquiry.url_value set label = 'Live label', version = 3 where tenant_id = $1 and name = 'plan_code'`,
      [c.tenantId],
    );
    await root.query(
      `update inquiry.url_value set state = 'kept', version = 3 where tenant_id = $1 and name = 'utm_term'`,
      [c.tenantId],
    );
    await root.query(
      `update inquiry.url_value set label = null, version = 1 where tenant_id = $1 and name = 'utm_content'`,
      [c.tenantId],
    );
    await enter(c.tenantId);
    await restore(c, exportId);
    expect(await one(c.tenantId, 'plan_code')).toMatchObject({ label: 'Live label' });
    expect(await one(c.tenantId, 'utm_term')).toMatchObject({ state: 'kept' });
    expect(await one(c.tenantId, 'utm_content')).toMatchObject({ label: 'Ad group' });
    for (const table of [
      'inquiry.url_value_map',
      'inquiry.source_rule',
      'inquiry.touch_click_id',
      'inquiry.url_name_seen',
    ])
      expect(await rowsOf(table, c.tenantId), table).toEqual(before[table]);
    const after = await everything(c.tenantId);
    const again = await restore(c, exportId);
    for (const e of TRACKING_ENTITIES) expect(again.perEntity[e], e).toBe(0);
    expect(await everything(c.tenantId)).toEqual(after);
  }, 120_000);
});

describe('an export of format 11 (before the WhatsApp click of a Lead and of a chat)', () => {
  it('still loads: the Leads stand with their click id and ad address but without the WhatsApp click time and the ad id and type; nothing is published', async () => {
    const c = await clinic('eleven', true);
    const exportId = await takeExport(c);
    const NEW_COLUMNS = ['wa_clicked_at', 'wa_ad_id', 'wa_ad_type'];
    const m = await manifestOf(exportId);
    m.format_version = 11;
    const idKey = await exportFileKey(files, c.tenantId, exportId, 'inquiry_first_touch_identifiers.jsonl');
    const lines = (await files.get(c.tenantId, idKey)).toString('utf8').split('\n').filter(Boolean);
    expect(lines.join(), 'the export of today carries the WhatsApp click time').toContain('wa_clicked_at');
    expect(lines.join(), 'and the ad id').toContain('ad-of-');
    const old = Buffer.from(
      `${lines
        .map((l) => {
          const row = JSON.parse(l) as Record<string, unknown>;
          for (const k of NEW_COLUMNS) delete row[k];
          return JSON.stringify(row);
        })
        .join('\n')}\n`,
    );
    await files.delete(c.tenantId, idKey);
    await files.put(c.tenantId, idKey, old);
    const entry = m.files.find((f) => f.entity === 'inquiry_first_touch_identifiers');
    if (!entry) throw new Error('no identifier file in the export');
    entry.bytes = old.length;
    entry.sha256 = createHash('sha256').update(old).digest('hex');
    const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.notInExport).not.toContain('inquiry_first_touch_identifiers');
    expect(await count('inquiry.inquiry', to)).toBe(3);
    // what the older file held comes across; what it lacked is empty (and the Lead is not made younger or older by that)
    expect(
      await count(
        'inquiry.first_touch_identifier',
        to,
        "ctwa_clid like 'ctwa-of-%' and wa_source_url like 'https://ads.example.com/ad-of-%' and gclid like 'gclid-of-%'",
      ),
    ).toBe(3);
    expect(
      await count('inquiry.first_touch_identifier', to, NEW_COLUMNS.map((k) => `${k} is null`).join(' and ')),
    ).toBe(3);
    expect(await count('platform.business_event', to)).toBe(0);
  }, 120_000);
});

describe('an export of format 15 (before the way a Lead\u2019s request came in)', () => {
  it('still loads: the Leads stand with every other fact of their first touch and no way in (null: no automatic answer); nothing is published', async () => {
    const c = await clinic('fifteen', true);
    const exportId = await takeExport(c);
    const m = await manifestOf(exportId);
    m.format_version = 15;
    const fileKey = await exportFileKey(files, c.tenantId, exportId, 'inquiry_first_touches.jsonl');
    const lines = (await files.get(c.tenantId, fileKey)).toString('utf8').split('\n').filter(Boolean);
    // control: the export of today carries the way in (two of the three Leads have one), so a null below is the older file's
    const withValue = lines.filter(
      (l) => (JSON.parse(l) as { request_channel?: string | null }).request_channel,
    );
    expect(withValue, 'the export of today carries the way in').toHaveLength(2);
    const old = Buffer.from(
      `${lines
        .map((l) => {
          const row = JSON.parse(l) as Record<string, unknown>;
          delete row.request_channel;
          return JSON.stringify(row);
        })
        .join('\n')}\n`,
    );
    await files.delete(c.tenantId, fileKey);
    await files.put(c.tenantId, fileKey, old);
    const entry = m.files.find((f) => f.entity === 'inquiry_first_touches');
    if (!entry) throw new Error('no first-touch file in the export');
    entry.bytes = old.length;
    entry.sha256 = createHash('sha256').update(old).digest('hex');
    const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(await count('inquiry.first_touch', to)).toBe(3);
    expect(
      await count('inquiry.first_touch', to, 'request_channel is null'),
      'every Lead of an older export has no way in',
    ).toBe(3);
    expect(
      await count(
        'inquiry.first_touch',
        to,
        "provenance = 'captured' and source_category = 'website' and first_touch_at is not null",
      ),
      'the rest of the first touch came across',
    ).toBe(3);
    expect(await count('platform.business_event', to)).toBe(0);
  }, 120_000);
});

describe('a purged click id keeps its mark (M16-08d B6-0, migration 000097)', () => {
  /** what the 90-day deletion leaves: no id, no click time, the other platforms' click ids gone; the mark of the names stays */
  const purged = async (tenantId: string) => {
    await root.query(
      `update inquiry.first_touch_identifier set gclid = null, fbclid = null, fbp = null, ctwa_clid = null,
              clicked_at = null, wa_clicked_at = null where tenant_id = $1`,
      [tenantId],
    );
    await root.query('delete from inquiry.touch_click_id where tenant_id = $1', [tenantId]);
  };
  const NAMES =
    "had_click_ids @> array['gclid','fbclid','fbp','ctwa_clid','msclkid']::text[] and gclid is null and ctwa_clid is null";

  it('a move carries the names a lead held, with the ids gone: the new business still knows "had one"; nothing is brought back', async () => {
    const c = await clinic('marked', true);
    await purged(c.tenantId);
    const seen = await root.query(
      'select had_click_ids, gclid, ctwa_clid from inquiry.first_touch_identifier where tenant_id = $1',
      [c.tenantId],
    );
    expect(
      await count('inquiry.first_touch_identifier', c.tenantId, NAMES),
      `the deletion left the marks: ${JSON.stringify(seen.rows)}`,
    ).toBe(3);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(
      await count('inquiry.first_touch_identifier', to, NAMES),
      'the marks came across, the ids did not',
    ).toBe(3);
    expect(
      await count(
        'inquiry.first_touch_identifier',
        to,
        'gclid is not null or fbclid is not null or ctwa_clid is not null',
      ),
    ).toBe(0);
    expect(await count('inquiry.touch_click_id', to)).toBe(0);
  }, 120_000);

  it('an export older than format 17 (no mark in the file) loads with no mark at all (null): today\u2019s age rule decides for those leads, and no mark is invented', async () => {
    const c = await clinic('unmarked', true);
    await purged(c.tenantId);
    const exportId = await takeExport(c);
    const m = await manifestOf(exportId);
    m.format_version = 16;
    const fileKey = await exportFileKey(files, c.tenantId, exportId, 'inquiry_first_touch_identifiers.jsonl');
    const lines = (await files.get(c.tenantId, fileKey)).toString('utf8').split('\n').filter(Boolean);
    expect(lines.join(), 'the export of today carries the mark').toContain('had_click_ids');
    const old = Buffer.from(
      `${lines
        .map((l) => {
          const row = JSON.parse(l) as Record<string, unknown>;
          delete row.had_click_ids;
          return JSON.stringify(row);
        })
        .join('\n')}\n`,
    );
    await files.delete(c.tenantId, fileKey);
    await files.put(c.tenantId, fileKey, old);
    const entry = m.files.find((f) => f.entity === 'inquiry_first_touch_identifiers');
    if (!entry) throw new Error('no identifier file in the export');
    entry.bytes = old.length;
    entry.sha256 = createHash('sha256').update(old).digest('hex');
    const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(await count('inquiry.first_touch_identifier', to), 'the leads came across').toBe(3);
    expect(await count('inquiry.first_touch_identifier', to, 'had_click_ids is null')).toBe(3);
  }, 120_000);
});

describe('an export from before the tracking groups', () => {
  it('still loads: the report names the six groups it does not hold, and the new business keeps its starting rows untouched', async () => {
    const c = await clinic('tracking older', false, true);
    const exportId = await takeExport(c);
    const m = await manifestOf(exportId);
    // the format before this one: read from the constant, so the case follows the number the build gives the format
    m.format_version = EXPORT_FORMAT_VERSION - 1;
    m.files = m.files.filter((f) => !TRACKING_ENTITIES.includes(f.entity));
    const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    await files.delete(c.tenantId, key);
    await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
    await enter(c.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Forms target older ${++seq}`, 'AE');
    await t.db.withTenant(to, (tx) =>
      ensureTrackingRows(tx, clock, { actorType: 'system', actorId: null, correlationId: uuidv7() }),
    );
    await enter(to);
    const rulesBefore = await rowsOf('inquiry.source_rule', to);
    const valuesBefore = await rowsOf('inquiry.url_value', to);
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.notInExport).toEqual(expect.arrayContaining(TRACKING_ENTITIES));
    // an export that holds no standard names must not clear the starting rules or names of the business it is loaded into
    expect(await rowsOf('inquiry.source_rule', to)).toEqual(rulesBefore);
    expect(await rowsOf('inquiry.url_value', to)).toEqual(valuesBefore);
    expect(await count('inquiry.url_value_map', to)).toBe(0);
    expect(await count('inbound.website', to)).toBe(0);
    expect(await count('inquiry.touch_click_id', to)).toBe(0);
    expect(await count('platform.business_event', to)).toBe(0);
  }, 120_000);
});

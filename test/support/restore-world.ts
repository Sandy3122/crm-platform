// A clinic with at least one row of EVERY entity type a restore loads, with its export and its states (M11-13, M12-02h).
// `world`: the records; `everyEntity` adds the set-up and history the records do not need. A new entity type gets its row
// in `everyEntity`: test/restore-stopped.test.ts fails with the name of a type that has none. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import { createCompany, linkContact } from '../../src/modules/company/index.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  recordConsent,
} from '../../src/modules/contact/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import type { TenantTx } from '../../src/platform/db/index.ts';
import { type ExportManifest, requestExport } from '../../src/platform/export/index.ts';
import { createFieldDefinition } from '../../src/platform/fields/index.ts';
import type { Files } from '../../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createAccess, type PermissionCatalogue } from '../../src/platform/policy/index.ts';
import { WorkerPool, type WorkRegistry } from '../../src/platform/work/index.ts';
import { grantPermissions } from './api.ts';
import { makeTenant, type TestDb } from './db.ts';
import { exportFileKey } from './export-files.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;

/** filled by the test's beforeAll */
export interface RestoreRig {
  t: TestDb;
  root: Awaited<ReturnType<TestDb['raw']>>;
  files: Files;
}

export interface World {
  tenant: Tenant;
  tenantId: string;
  tag: string;
  membershipId: string;
  contactIds: string[];
  companyIds: string[];
  fieldId: string;
  conversationId: string;
  taskId: string;
  bookingId: string;
  windowId: string;
}

export function restoreWorlds(
  rig: RestoreRig,
  env: {
    clock: TestClock;
    registry: WorkRegistry;
    catalogue: PermissionCatalogue;
    keys: IdentityKeys;
    /** what the clinic's own member and a target's admin hold (all an export needs) */
    permissions: string[];
  },
) {
  const { clock, registry, catalogue, keys, permissions } = env;
  let seq = 0;
  const ctxOf = (tx: TenantTx): ContactCtx => ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  });

  async function world(label: string): Promise<World> {
    const tag = randomBytes(4).toString('hex');
    const tenant = await makeTenant(rig.t.db, `Restore full ${label} ${tag}`, 'AE');
    const tenantId = tenant.tenantId;
    const loc = tenant.locationIds[0] as string;
    const member = await addStaffMember(rig.t.db, keys, {
      tenantId,
      email: `restore-full-${label}-${++seq}@example.invalid`,
    });
    await grantPermissions(rig.t.db, tenantId, { kind: 'membership', id: member.membershipId }, permissions);
    const contactIds: string[] = [];
    const companyIds: string[] = [];
    let fieldId = '';
    await rig.t.db.withTenant(tenantId, async (tx) => {
      const c = ctxOf(tx);
      fieldId = (
        await createFieldDefinition(
          tx,
          clock,
          catalogue,
          { actorType: 'system', actorId: null, correlationId: uuidv7() },
          {
            entityType: 'contact',
            key: `tier_${tag}`,
            label: 'Tier',
            type: 'text',
            permission: null,
            filterable: true,
          },
        )
      ).id;
      for (let i = 0; i < 4; i++) {
        const contact = await createContact(c, {
          name: `Quillfeather ${tag} Person ${i}`,
          locationId: loc,
        });
        contactIds.push(contact.id);
        const point = await addContactPoint(c, contact.id, {
          kind: 'phone',
          value: `+97150778${String(1000 + ++seq * 4 + i).slice(-4)}`,
        });
        await recordConsent(c, {
          contactPointId: point.id,
          contactId: contact.id,
          channel: 'whatsapp',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'form',
        });
      }
      const co = await createCompany(c, { name: `Nightjar ${tag} Supplies` });
      companyIds.push(co.id);
      await linkContact(c, co.id, contactIds[0] as string, 'employee');
    });
    // custom values on three contacts, written as stored (the field index rows are derived data)
    await rig.root.query(
      `update contact.contact set custom_values = jsonb_build_object($2::text, 'gold') where tenant_id = $1 and id = any($3)`,
      [tenantId, fieldId, contactIds.slice(0, 3)],
    );

    // the Lead configuration, referrer, two Leads (one lost by inactivity), a stage change; product, Deal, party; Task;
    // Conversation; booking setup, a Booking, its Resource link and an attendee; a Unite connection with its sweep window
    const id = () => uuidv7();
    const [stOpen, stLost, lost, source, ref, inqOpen, inqLost, change, product, deal, party, task, conv] = [
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
    ];
    const [service, resource, booking, bres, attendee, conn, windowId] = [
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
    ];
    const at = clock.now();
    const q = (text: string, args: unknown[]) => rig.root.query(text, [tenantId, ...args]);
    await q(
      `insert into inquiry.stage (tenant_id, id, key, label, category, position, is_initial, is_inactivity_target, created_at, updated_at)
     values ($1, $2, 'new_enquiry', 'New', 'open', 0, true, false, $4, $4), ($1, $3, 'gone_quiet', 'Gone quiet', 'lost', 1, false, true, $4, $4)`,
      [stOpen, stLost, at],
    );
    await q(
      `insert into inquiry.lost_reason (tenant_id, id, key, label, created_at) values ($1, $2, 'too_far', 'Too far', $3)`,
      [lost, at],
    );
    await q(
      `insert into inquiry.source (tenant_id, id, key, label, category, created_at) values ($1, $2, 'site_form', 'Site form', 'website', $3)`,
      [source, at],
    );
    await q(
      `insert into inquiry.referrer (tenant_id, id, contact_id, status, created_at) values ($1, $2, $3, 'active', $4)`,
      [ref, contactIds[3], at],
    );
    await q(
      `insert into inquiry.inquiry (tenant_id, id, contact_id, location_id, stage_id, outcome, assignee_membership_id, patient_kind, referrer_id, last_activity_at, custom_values, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'open', $6, 'new', $7, $8, '{}', $8, $8)`,
      [inqOpen, contactIds[0], loc, stOpen, member.membershipId, ref, at],
    );
    await q(
      `insert into inquiry.inquiry (tenant_id, id, contact_id, location_id, stage_id, outcome, closed_at, outcome_reason, outcome_rule_version, outcome_rule_value, patient_kind, last_activity_at, custom_values, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'lost', $6, 'inactivity', 1, 30, 'existing', $6, '{}', $6, $6)`,
      [inqLost, contactIds[1], loc, stLost, at],
    );
    await q(
      `insert into inquiry.stage_change (tenant_id, id, inquiry_id, from_stage_id, to_stage_id, outcome, origin, membership_id, changed_at)
     values ($1, $2, $3, $4, $5, 'open', 'user', $6, $7)`,
      [change, inqOpen, stOpen, stOpen, member.membershipId, at],
    );
    await q(
      `insert into deal.product (tenant_id, id, name, sku, price_minor, currency, created_at, updated_at) values ($1, $2, 'Aligners', $3, 900000, 'AED', $4, $4)`,
      [product, `sku-${tag}`, at],
    );
    await q(
      `insert into deal.deal (tenant_id, id, inquiry_id, primary_contact_id, location_id, product_id, amount_minor, currency, outcome, custom_values, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 900000, 'AED', 'open', '{}', $7, $7)`,
      [deal, inqOpen, contactIds[0], loc, product, at],
    );
    await q(
      `insert into deal.deal_party (tenant_id, id, deal_id, company_id, role, visibility, created_at) values ($1, $2, $3, $4, 'payer', 'none', $5)`,
      [party, deal, companyIds[0], at],
    );
    await q(
      `insert into platform.booking_service (tenant_id, id, name, duration_minutes, created_at, updated_at) values ($1, $2, 'Check-up', 30, $3, $3)`,
      [service, at],
    );
    await q(
      `insert into platform.bookable_resource (tenant_id, id, location_id, name, membership_id, created_at, updated_at) values ($1, $2, $3, 'Chair one', $4, $5, $5)`,
      [resource, loc, member.membershipId, at],
    );
    await q(
      `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 1, 'booked', $7, $7)`,
      [booking, loc, service, new Date(at.getTime() - 86_400_000), new Date(at.getTime() - 84_600_000), at],
    );
    await q(
      `insert into platform.booking_resource (tenant_id, id, booking_id, resource_id) values ($1, $2, $3, $4)`,
      [bres, booking, resource],
    );
    await q(
      `insert into platform.booking_attendee (tenant_id, id, booking_id, contact_id, status, attended_at, created_at, updated_at)
     values ($1, $2, $3, $4, 'attended', $5, $5, $5)`,
      [attendee, booking, contactIds[0], at],
    );
    await q(
      `insert into task.task (tenant_id, id, location_id, contact_id, inquiry_id, assignee_membership_id, due_at, state, type_code, title, origin, booking_id, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'open', 'call_back', 'Call back', 'user', $8, $7, $7)`,
      [task, loc, contactIds[0], inqOpen, member.membershipId, at, booking],
    );
    await q(
      `insert into conversation.conversation (tenant_id, id, channel, contact_id, identity_state, location_id, inquiry_id, status, created_at, updated_at)
     values ($1, $2, 'whatsapp', $3, 'resolved', $4, $5, 'open', $6, $6)`,
      [conv, contactIds[0], loc, inqOpen, at],
    );
    await q(
      `insert into platform.unite_connection (tenant_id, id, name, credential_ref) values ($1, $2, 'Unite test', 'secret-ref-test')`,
      [conn],
    );
    await q(
      `insert into platform.unite_window_state (tenant_id, id, unite_connection_id, location_id, window_kind, next_due_at)
     values ($1, $2, $3, $4, 'sweep', $5)`,
      [windowId, conn, loc, new Date(at.getTime() + 7 * 86_400_000)],
    );
    // a few audit rows of the tenant's history (ids and codes only)
    for (const action of ['contact.created', 'inquiry.created', 'deal.created'])
      await q(
        `insert into platform.audit_log (tenant_id, at, actor_type, actor_id, action, entity_type, entity_id, correlation_id, data)
       values ($1, $2, 'membership', $3, $4, 'contact', $5, $6, '{"n": 1}')`,
        [at, member.membershipId, action, contactIds[0], uuidv7()],
      );
    return {
      tenant,
      tenantId,
      tag,
      membershipId: member.membershipId,
      contactIds,
      companyIds,
      fieldId,
      conversationId: conv,
      taskId: task,
      bookingId: booking,
      windowId,
    };
  }

  /** a new tenant with only its own admin member, put into maintenance (the move's target) */
  async function emptyTarget(label: string): Promise<{ tenantId: string; membershipId: string }> {
    const tenant = await makeTenant(
      rig.t.db,
      `Restore full target ${label} ${randomBytes(3).toString('hex')}`,
      'AE',
    );
    // its first admin, and nobody else: a move refuses a tenant with a second person (M12-02a)
    const membershipId = tenant.adminMembershipId as string;
    await grantPermissions(rig.t.db, tenant.tenantId, { kind: 'membership', id: membershipId }, permissions);
    return { tenantId: tenant.tenantId, membershipId };
  }

  const maintenance = (tenantId: string) =>
    rig.root.query(
      "update platform.tenant set state = 'active', mode = 'maintenance', maintenance_since = $1, state_changed_at = $1 where id = $2",
      [clock.now(), tenantId],
    );
  const normal = (tenantId: string) =>
    rig.root.query(
      "update platform.tenant set state = 'active', mode = 'normal', maintenance_since = null, state_changed_at = $1 where id = $2",
      [clock.now(), tenantId],
    );

  async function drain(): Promise<void> {
    for (let i = 0; i < 60; i++) {
      const rounds = await Promise.all(
        POOLS.map((pool) =>
          new WorkerPool(rig.t.db, registry, clock, {
            pool,
            workerId: `restore-full-${pool}`,
            concurrency: 4,
            holdsPermission: (tx, membershipId, permission, locationId) =>
              createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
                permission,
                locationId ?? undefined,
              ),
          }).runOnce(),
        ),
      );
      if (rounds.every((r) => r.length === 0)) return;
    }
    throw new Error('queue did not drain');
  }

  async function takeExport(w: { tenantId: string; membershipId: string }): Promise<{
    id: string;
    manifest: ExportManifest;
  }> {
    const { id } = await rig.t.db.withTenant(w.tenantId, (tx) =>
      requestExport(tx, { registry, clock }, { membershipId: w.membershipId, correlationId: uuidv7() }),
    );
    await drain();
    const row = (
      await rig.root.query('select state, error_code, manifest from platform.tenant_export where id = $1', [
        id,
      ])
    ).rows[0] as { state: string; error_code: string | null; manifest: ExportManifest };
    expect({ state: row.state, error: row.error_code }).toEqual({ state: 'done', error: null });
    return { id, manifest: row.manifest };
  }
  /** rewrites the export's manifest (file and row alike) with `change`, so the checksum checks still pass */
  async function resignManifest(
    tenantId: string,
    exportId: string,
    change: (m: ExportManifest) => ExportManifest,
  ): Promise<void> {
    const key = await exportFileKey(rig.files, tenantId, exportId, 'manifest.json');
    const m = change(JSON.parse((await rig.files.get(tenantId, key)).toString('utf8')) as ExportManifest);
    await rig.files.delete(tenantId, key);
    await rig.files.put(tenantId, key, Buffer.from(JSON.stringify(m)));
    await rig.root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);
  }

  /** One row, at least, of each entity type `world` does not make: written as stored, before the export. */
  async function everyEntity(
    s: World,
  ): Promise<{ workflowId: string; roleId: string; connectionId: string }> {
    const at = clock.now();
    const q = (text: string, args: unknown[]) => rig.root.query(text, [s.tenantId, ...args]);
    const [route, wa, thread, flow, run, tag, role] = Array.from({ length: 7 }, () => uuidv7()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    await q('insert into iam.role (tenant_id, id, name) values ($1, $2, $3)', [
      role,
      `Billing desk ${s.tag}`,
    ]);
    await q(
      "insert into iam.role_permission (tenant_id, role_id, permission) values ($1, $2, 'export.run'), ($1, $2, 'revenue.view')",
      [role],
    );
    const conn = (await q('select id from platform.unite_connection where tenant_id = $1', [])).rows[0].id;
    await q(
      `insert into platform.booking_external_link (tenant_id, booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
     values ($1, $2, $3, '7', '42', '2026-12-21 13:00', '2026-12-21 13:30', 'Booked', 'fingerprint-1')`,
      [s.bookingId, conn],
    );
    await q(
      `insert into contact.external_ref (tenant_id, contact_id, connection_id, kind, scope, value) values ($1, $2, $3, 'unite_pin', '7', 'pin-1')`,
      [s.contactIds[0], conn],
    );
    await q(`insert into contact.tag_definition (tenant_id, id, code, label) values ($1, $2, 'vip', 'VIP')`, [
      tag,
    ]);
    await q(
      `insert into contact.contact_tag (tenant_id, contact_id, tag_id, added_at, added_by_origin) values ($1, $2, $3, $4, 'user')`,
      [s.contactIds[0], tag, at],
    );
    // M16-11a (format 13): a person's "yes" or "no" to sharing results with ad platforms. Three records, so a load can stop inside a
    // second batch (restore-stopped.test.ts); one typed by a member
    for (const [who, choice, minutes, by] of [
      [0, 'yes', 3, null],
      [0, 'no', 2, s.membershipId],
      [1, 'yes', 1, null],
    ] as const)
      await q(
        `insert into contact.ad_sharing (tenant_id, id, contact_id, choice, source, recorded_by, recorded_at) values ($1, $2, $3, $4, 'staff', $5, $6)`,
        [uuidv7(), s.contactIds[who], choice, by, new Date(at.getTime() - minutes * 60_000)],
      );
    await q(
      `insert into contact.relationship (tenant_id, from_contact_id, to_contact_id, type, created_at, updated_at) values ($1, $2, $3, 'spouse_of', $4, $4)`,
      [s.contactIds[0], s.contactIds[1], at],
    );
    // a WhatsApp number (never exported with its keys), a template, a thread
    await q(
      `insert into inbound.route (id, tenant_id, system, external_id) values ($2, $1, 'whatsapp', $3)`,
      [route, `pn_${s.tag}`],
    );
    await q(
      `insert into inbound.whatsapp_connection (tenant_id, id, route_id, provider, phone_number_id, waba_id, display_phone) values ($1, $2, $3, 'meta_cloud', $4, $4, '+971500000000')`,
      [wa, route, `pn_${s.tag}`],
    );
    await q(
      `insert into inbound.whatsapp_template (tenant_id, connection_id, template_name, language, meta_category, platform_category, meta_status) values ($1, $2, 'appointment_reminder', 'en', 'UTILITY', 'transactional', 'APPROVED')`,
      [wa],
    );
    await q(
      `insert into inbound.whatsapp_conversation (tenant_id, id, connection_id, contact_wa_id, last_inbound_at, window_expires_at, conversation_id) values ($1, $2, $3, '971507780001', $4, $4, $5)`,
      [thread, wa, at, s.conversationId],
    );
    // what was said and sent in it (three messages: more than one batch), the "yes" to marketing and the contact times
    await q(
      `insert into conversation.conversation_identifier (tenant_id, conversation_id, ctwa_clid, clicked_at, wa_ad_id, wa_ad_type) values ($1, $2, 'click-id', $3, 'ad-1', 'image')`,
      [s.conversationId, at],
    );
    // M16-06a (format 12): the website visit joined to a thread, with its click ids and their time. Three threads, so a load
    // can stop inside a second batch (restore-stopped.test.ts): that thread, and two held for staff
    const held = [uuidv7(), uuidv7()];
    for (const id of held)
      await q(
        `insert into conversation.conversation (tenant_id, id, channel, contact_id, identity_state, location_id, status, created_at, updated_at)
         values ($1, $2, 'whatsapp', null, 'held_for_staff', (select id from platform.location where tenant_id = $1 limit 1), 'open', $3, $3)`,
        [id, at],
      );
    for (const id of [s.conversationId, ...held])
      await q(
        `insert into conversation.conversation_visit (tenant_id, conversation_id, visit, click_ids, clicked_at, joined_at) values ($1, $2, '{"visitor_id":"v_world"}', '{"gclid":"gclid-world"}', $3, $3)`,
        [id, at],
      );
    for (const n of [1, 2, 3])
      await q(
        `insert into conversation.message_stub (tenant_id, conversation_id, direction, body, provider_message_id, sent_at, created_at) values ($1, $2, 'inbound', $3, $4, $5, $5)`,
        [s.conversationId, `synthetic text ${n}`, `wamid.synthetic-${s.tag}-${n}`, at],
      );
    // M15-IX groups B and C (format 19): a message the AI sent, a staff note with a mention, a quick reply, the AI set-up and the
    // fact that a key was saved (the secret reference and last 4 are in the table and must never reach the export)
    await q(
      `insert into conversation.message_stub (tenant_id, conversation_id, direction, body, sent_at, created_at, sent_by_ai) values ($1, $2, 'outbound', 'synthetic AI reply', $3, $3, true)`,
      [s.conversationId, at],
    );
    // three of each of the notes, mentions and quick replies (and job models): a load can stop inside a second batch
    for (const n of [1, 2, 3]) {
      const note = uuidv7();
      await q(
        `insert into conversation.note (tenant_id, id, conversation_id, author_membership_id, body, created_at) values ($1, $2, $3, $4, $5, $6)`,
        [note, s.conversationId, s.membershipId, `synthetic inbox remark ${n} ${s.tag}`, at],
      );
      await q(
        `insert into conversation.note_mention (tenant_id, note_id, membership_id, conversation_id, created_at) values ($1, $2, $3, $4, $5)`,
        [note, s.membershipId, s.conversationId, at],
      );
      await q(
        `insert into conversation.quick_reply (tenant_id, id, shortcut, body, created_by, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)`,
        [uuidv7(), `hello-${n}-${s.tag}`, `synthetic quick reply ${n} ${s.tag}`, s.membershipId, at],
      );
    }
    await q(
      `insert into ai.provider_key (tenant_id, provider, secret_ref, key_last4, disclosure_accepted_by, disclosure_accepted_at, status, check_code, checked_at, created_at, changed_at, changed_by)
       values ($1, 'anthropic', $2, 'Zq9x', $3, $4, 'ok', 'synthetic_check', $4, $4, $4, $3)`,
      [`sec_ai_provider_key_${'a'.repeat(32)}`, s.membershipId, at],
    );
    for (const [job, enabled] of [
      ['auto_reply', true],
      ['summary', false],
      ['assist', false],
    ] as const)
      await q(
        `insert into ai.job_config (tenant_id, job, provider, model, enabled, changed_at, changed_by) values ($1, $2, 'anthropic', 'synthetic-model-1', $3, $4, $5)`,
        [job, enabled, at, s.membershipId],
      );
    await q(
      `insert into ai.settings (tenant_id, ai_enabled, auto_reply_enabled, instructions, knowledge, allowed_emails, changed_at, changed_by) values ($1, true, true, $2, 'synthetic knowledge', array['desk@example.invalid'], $3, $4)`,
      [`synthetic instructions ${s.tag}`, at, s.membershipId],
    );
    await q(
      `insert into inbound.message_attempt (id, tenant_id, connection_id, location_id, category, status, recipient_hash, provider_message_id, attempt_no, idempotency_key, created_at, updated_at, wa_conversation_id)
     select uuidv7(), $1, $2, id, 'reply', 'delivered', repeat('b', 32), $3, 1, $4, $5, $5, $6 from platform.location where tenant_id = $1 limit 1`,
      [wa, `wamid.synthetic-out-${s.tag}`, `attempt-${s.tag}`, at, thread],
    );
    await q(
      `insert into inbound.whatsapp_consent (tenant_id, connection_id, contact_wa_id, category, granted, evidence, recorded_at) values ($1, $2, '971507780001', 'marketing', true, 'synthetic evidence', $3)`,
      [wa, at],
    );
    await q(
      `insert into inbound.contact_time_preference (tenant_id, contact_id, time_window, updated_at) values ($1, $2, 'morning', $3)`,
      [s.contactIds[0], at],
    );
    await q(
      `insert into inbound.contact_time_window (tenant_id, location_id, time_window, start_minute, end_minute, updated_at) select $1, id, 'morning', 480, 720, $2 from platform.location where tenant_id = $1 limit 1`,
      [at],
    );
    // a workflow with an old version, a waiting run with its step and action, and the standard message it sends
    const definition = JSON.stringify({ steps: [{ id: 'wait', type: 'wait', durationMs: 3_600_000 }] });
    await q(
      `insert into platform.workflow (tenant_id, id, name, trigger_event, definition, status, version, created_at) values ($1, $2, $3, 'booking.created', $4, 'active', 2, $5)`,
      [flow, `Follow up ${s.tag}`, definition, at],
    );
    await q(
      `insert into platform.workflow_version (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at) values ($1, $2, 1, $3, 'booking.created', false, repeat('a', 64), $4)`,
      [flow, definition, at],
    );
    await q(
      `insert into platform.workflow_run (tenant_id, id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
     values ($1, $2, $3, 2, 'booking', $4, $5, 1, 'user', 0, 'waiting', $5, $6, $6)`,
      [run, flow, s.bookingId, uuidv7(), at],
    );
    await q(
      `insert into platform.workflow_run_step (tenant_id, run_id, step_id, outcome_code, created_at) values ($1, $2, 'wait', 'waiting', $3)`,
      [run, at],
    );
    await q(
      `insert into platform.workflow_action_log (tenant_id, workflow_id, run_id, step_id, action, execution_key, created_at) values ($1, $2, $3, 'wait', 'create_task', $4, $5)`,
      [flow, run, `key-${s.tag}`, at],
    );
    await q(
      `insert into platform.notification_type (tenant_id, type_code, enabled, start_at, old_sender_off_at, template_name, template_language, workflow_id, created_at, updated_at)
     values ($1, 'booking_confirmation', true, $2, $2, 'appointment_reminder', 'en', $3, $2, $2)`,
      [at, flow],
    );
    await q(
      `insert into platform.notification_type_location (tenant_id, type_code, location_id) select $1, 'booking_confirmation', id from platform.location where tenant_id = $1 limit 1`,
      [],
    );
    await q(
      `insert into platform.notification_duplicate_flag (tenant_id, type_code, conversation_id, flagged_at) values ($1, 'booking_confirmation', $2, $3)`,
      [thread, at],
    );
    // M12-05: the forms, the history around the two Leads and the links between records
    const [page, form, preview, change, job] = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const first = async (table: string) =>
      (await q(`select id from ${table} where tenant_id = $1 order by id limit 1`, [])).rows[0].id as string;
    const [lead, source, stage, referrer, attendee, deal] = [
      await first('inquiry.inquiry'),
      await first('inquiry.source'),
      await first('inquiry.stage'),
      await first('inquiry.referrer'),
      await first('platform.booking_attendee'),
      await first('deal.deal'),
    ];
    await q(
      `insert into inbound.route (id, tenant_id, system, external_id) values ($2, $1, 'meta_leadgen', $3)`,
      [page, `page_${s.tag}`],
    );
    await q(
      `insert into inbound.hosted_form (tenant_id, id, form_key, allowed_origins, created_at) values ($1, $2, $3, '{https://site.example.com}', $4)`,
      [form, `form-key-${s.tag}`, at],
    );
    // three of each: more than one batch
    for (const n of [1, 2, 3]) {
      await q(
        `insert into inbound.form_question (tenant_id, id, route_id, form_id, field_key, label, question_type, first_seen_at, last_seen_at) values ($1, $2, $3, 'form-1', $4, 'Which day?', 'CUSTOM', $5, $5)`,
        [uuidv7(), page, `question_${n}`, at],
      );
      await q(
        `insert into inbound.form_field_map (tenant_id, id, route_id, hosted_form_id, form_id, field_key, kind, target, created_at, updated_at) values ($1, $2, $3, $4, 'form-1', $5, 'ignore', '{}', $6, $6)`,
        [uuidv7(), n === 3 ? null : page, n === 3 ? form : null, `question_${n}`, at],
      );
      const inbox = uuidv7();
      await q(
        `insert into inbound.inbox (tenant_id, id, route_id, system, vendor_event_id, event_type, source, processed, processed_at, received_at) values ($1, $2, $3, 'meta_leadgen', $4, 'leadgen', 'webhook', true, $5::timestamptz - interval '1 second', $5::timestamptz - interval '1 second')`,
        [inbox, page, `lead-${s.tag}-${n}`, at],
      );
      await q(
        `insert into inbound.unmapped_answer (tenant_id, id, route_id, form_id, field_key, reason, raw_values, inbox_id, contact_id, created_at) values ($1, $2, $3, 'form-1', $4, 'no_mapping', '{monday}', $5, $6, $7)`,
        [uuidv7(), page, `question_${n}`, inbox, s.contactIds[0], at],
      );
    }
    await q(
      // M16-08f F2a: the way a request came in, one of each and an old row (null), so no restore can lose the column unseen
      `insert into inquiry.first_touch (tenant_id, inquiry_id, provenance, source_category, source_id, captured_at, request_channel) select $1, id, 'captured', 'website', $2, $3, (array['website', 'webhook', 'meta_form', null])[1 + (row_number() over (order by id) - 1) % 4]::text from inquiry.inquiry where tenant_id = $1`,
      [source, at],
    );
    // M16-02: click ids, the click time and the result seed on the identifier row; the visit (two touches and their values)
    await q(
      `insert into inquiry.first_touch_identifier (tenant_id, inquiry_id, meta_lead_id, gclid, gbraid, wbraid, fbclid, fbc, fbp, clicked_at, result_seed)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        lead,
        `lead-${s.tag}-1`,
        `gclid_${s.tag}`,
        `gbraid_${s.tag}`,
        `wbraid_${s.tag}`,
        `fbclid_${s.tag}`,
        `fb.1.${at.getTime()}.fbclid_${s.tag}`,
        `fb.1.${at.getTime()}.${s.tag}`,
        at,
        s.tag.repeat(8), // 64 lower-case hex characters
      ],
    );
    // two Leads x two touches: more than one batch of each (restore-stopped.test.ts stops inside a second batch)
    const leads = (await q('select id from inquiry.inquiry where tenant_id = $1 order by id', [])).rows.map(
      (r) => r.id as string,
    );
    // M16-11b (format 14): the rules and settings of sharing results with ad platforms, a Location switch each, and a send record in
    // three states. Three rules and three records, so a load can stop inside a second batch (restore-stopped.test.ts); the settings
    // and the switches are one per platform, so they stay in one batch
    const stageWon = (await q('select id from inquiry.stage where tenant_id = $1 order by id limit 1', []))
      .rows[0].id as string;
    const place = (await q('select id from platform.location where tenant_id = $1 order by id limit 1', []))
      .rows[0].id as string;
    const ruleIds = [uuidv7(), uuidv7(), uuidv7()];
    for (const [n, rule] of ruleIds.entries())
      await q(
        `insert into adresult.rule (tenant_id, id, platform, channel, location_id, event, stage_id, target, wait_minutes, value_mode, enabled, on_since, version, created_at, updated_at)
         values ($1, $2, 'meta', 'main', $3, $4, $5, $6, 60, 'none', true, $7, 1, $7, $7)`,
        [
          rule,
          n === 0 ? place : null,
          n === 1 ? 'stage_entered' : 'won',
          n === 1 ? stageWon : null,
          ['Lead', 'Purchase', 'Won'][n],
          at,
        ],
      );
    for (const platform of ['meta', 'google'])
      await q(
        `insert into adresult.setting (tenant_id, platform, mode, live_since, automation_stages, version, created_at, updated_at)
         values ($1, $2, 'live', $3, false, 1, $3, $3)`,
        [platform, at],
      );
    // M16 C0: three connections that work, one for each place, so the load stops inside a second batch too. A restore brings them
    // back waiting for a token; the reference is the world's own and is never exported
    for (const [n, [platform, purpose, account]] of (
      [
        ['meta', 'results', '1234567890123'],
        ['meta', 'test', '1234567890124'],
        ['google', 'results', '1234567890'],
      ] as const
    ).entries())
      await q(
        `insert into adresult.connection (tenant_id, id, platform, purpose, account_id, secret_ref, status, health, version, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, 'active', 'ok', 1, $7, $7)`,
        [
          uuidv7(),
          platform,
          purpose,
          account,
          `sec_${platform === 'meta' ? 'meta_events_token' : 'google_ads_refresh'}_${String(n).padStart(2, '0')}${s.tag
            .replace(/[^0-9a-f]/g, '')
            .padEnd(30, '0')
            .slice(0, 30)}`,
          at,
        ],
      );
    for (const platform of ['meta', 'google'])
      await q(
        `insert into adresult.location_switch (tenant_id, platform, location_id, enabled, changed_at) values ($1, $2, $3, false, $4)`,
        [platform, place, at],
      );
    for (const [n, [lead, target, state]] of [
      [leads[0], 'Lead', 'accepted'],
      [leads[0], 'Purchase', 'waiting'],
      [leads[1], 'Lead', 'sending'],
    ].entries()) {
      await q(
        `insert into adresult.ad_result (tenant_id, id, inquiry_id, platform, channel, target, event, rule_id, occurred_at, event_id, state, attempts, next_attempt_at, lease_until, request_id, created_at, finished_at)
         values ($1, $2, $3, 'meta', 'main', $4, 'lead_received', $5, $6, $7, $8, 1, $9, $10, $11, $6, $12)`,
        [
          uuidv7(),
          lead,
          target,
          ruleIds[n],
          at,
          `${s.tag}${n}`.padEnd(64, 'c'),
          state,
          state === 'waiting' ? at : null,
          state === 'sending' ? new Date(at.getTime() + 300_000) : null,
          state === 'sending' ? `req-${s.tag}` : null,
          state === 'accepted' ? at : null,
        ],
      );
    }
    for (const l of leads)
      for (const kind of ['first', 'latest']) {
        await q(
          `insert into inquiry.touch (tenant_id, inquiry_id, kind, visitor_id, page, referrer, touched_at, captured_at) values ($1, $2, $3, $4, $5, $6, $7, $7)`,
          [
            l,
            kind,
            `visitor_${s.tag}`,
            'https://site.example.com/landing',
            'https://ref.example.com/search',
            at,
          ],
        );
        await q(
          `insert into inquiry.touch_value (tenant_id, inquiry_id, kind, name, value) values ($1, $2, $3, 'utm_source', 'google'), ($1, $2, $3, 'utm_campaign', $4)`,
          [l, kind, `campaign_${s.tag}`],
        );
      }
    // M16-05a: three incoming-webhook sources (more than one batch), each with a field map row and one unmapped answer of an
    // entry that is already processed, with its outcome
    for (const n of [1, 2, 3]) {
      const source = uuidv7();
      await q(
        `insert into inbound.lead_source (tenant_id, id, name, public_id, location_id, status, source_category, id_path)
         values ($1, $2, $3, $4, (select id from platform.location where tenant_id = $1 order by id limit 1), 'active', 'referral', 'order.id')`,
        [source, `Webhook ${s.tag} ${n}`, `${s.tag}ws${n}`.padEnd(32, 'w')],
      );
      await q(
        `insert into inbound.form_field_map (tenant_id, id, lead_source_id, form_id, field_key, kind, target, created_at, updated_at)
         values ($1, $2, $3::uuid, $3::text, 'contact.email', 'ignore', '{}', $4, $4)`,
        [uuidv7(), source, at],
      );
      const entry = uuidv7();
      await q(
        `insert into inbound.inbox (tenant_id, id, lead_source_id, system, vendor_event_id, event_type, source, processed, processed_at, received_at, lead_outcome)
         values ($1, $2, $3, 'lead_webhook', $4, 'lead', 'webhook', true, $5::timestamptz - interval '1 second', $5::timestamptz - interval '1 second', 'created')`,
        [entry, source, `ws-${s.tag}-${n}`, at],
      );
      await q(
        `insert into inbound.unmapped_answer (tenant_id, id, lead_source_id, form_id, field_key, reason, raw_values, inbox_id, contact_id, created_at)
         values ($1, $2, $3::uuid, $3::text, 'note', 'no_mapping', '{monday}', $4, $5, $6)`,
        [uuidv7(), source, entry, s.contactIds[0], at],
      );
    }
    // M16-03a: what a business keeps of a visit; three of each where a set-up can have them (more than one batch), two Leads x two
    // click ids of other platforms. The map points at the world's field (the database only needs a field definition of the tenant)
    const urlNames = [1, 2, 3].map((n) => `w_${s.tag}_${n}`);
    for (const [i, name] of urlNames.entries()) {
      await q(
        `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, consent_mode, status) values ($1, $2, $3, $4, $5, 'immediate', 'active')`,
        [uuidv7(), `Site ${s.tag} ${i}`, `${s.tag}${i}`.padEnd(32, 'k'), [`https://site${i}.example.com`]],
      );
      await q(
        `insert into inquiry.url_value (tenant_id, name, label, state, standard) values ($1, $2, $3, 'kept', false)`,
        [name, `Name ${i}`],
      );
      await q(
        `insert into inquiry.url_name_seen (tenant_id, name, first_seen_at, last_seen_at) values ($1, $2, $3, $3)`,
        [`seen_${s.tag}_${i}`, at],
      );
    }
    for (const [i, name] of urlNames.entries()) {
      await q(
        `insert into inquiry.url_value_map (tenant_id, id, url_name, field_id, option_id, match, pattern, position) values ($1, $2, $3, $4, 'implants', 'exact', $5, $6)`,
        [uuidv7(), name, s.fieldId, `pattern-${s.tag}-${i}`, i],
      );
      await q(
        `insert into inquiry.source_rule (tenant_id, id, url_name, match, pattern, category, position, standard) values ($1, $2, $3, 'present', null, 'google_ads', $4, false)`,
        [uuidv7(), name, i],
      );
    }
    // M16-16: the campaign costs the business typed, three months of the world's field (more than one batch is not needed: set-up)
    for (const [i, month] of ['2031-01-01', '2031-02-01', '2031-03-01'].entries())
      await q(
        `insert into inquiry.campaign_cost (tenant_id, id, field_id, option_id, month, currency, amount_minor, updated_by) values ($1, $2, $3, 'implants', $4, 'AED', $5, $6)`,
        [uuidv7(), s.fieldId, month, 125_000 + i, s.membershipId],
      );
    for (const l of leads)
      for (const name of ['msclkid', 'ttclid'])
        await q(
          `insert into inquiry.touch_click_id (tenant_id, inquiry_id, name, value, clicked_at) values ($1, $2, $3, $4, $5)`,
          [l, name, `${name}_${s.tag}`, at],
        );
    await q(
      `insert into inquiry.attendee_link (tenant_id, id, inquiry_id, booking_attendee_id, method, linked_at) values ($1, $2, $3, $4, 'exact', $5)`,
      [uuidv7(), lead, attendee, at],
    );
    await q(
      `insert into inquiry.referrer_change (tenant_id, id, inquiry_id, to_referrer_id, origin, membership_id, changed_at) values ($1, $2, $3, $4, 'user', $5, $6)`,
      [uuidv7(), lead, referrer, s.membershipId, at],
    );
    await q(
      `insert into inquiry.bulk_job (tenant_id, id, state, stage_id, ids, planned, started_by, started_at) values ($1, $2, 'running', $3, $4, 1, $5, $6)`,
      [job, stage, [lead], s.membershipId, at],
    );
    await q(
      `insert into inquiry.bulk_job_item (tenant_id, job_id, inquiry_id, outcome) values ($1, $2, $3, 'changed')`,
      [job, lead],
    );
    await q(
      `insert into inquiry.inactivity_preview (tenant_id, id, days, base_version, as_of, cutoff, count, created_by, expires_at) values ($1, $2, 30, 1, $3, $3, 1, $4, $3)`,
      [preview, at, s.membershipId],
    );
    await q(
      `insert into inquiry.inactivity_preview_item (tenant_id, preview_id, inquiry_id) values ($1, $2, $3)`,
      [preview, lead],
    );
    await q(
      `insert into inquiry.inactivity_change (tenant_id, id, preview_id, version, mode, planned, state, started_by, started_at) values ($1, $2, $3, 2, 'backlog', 1, 'running', $4, $5)`,
      [change, preview, s.membershipId, at],
    );
    // the same Contact proposed three times: two decided, the last one open
    for (const status of ['cancelled', 'confirmed', 'proposed']) {
      await new Promise((done) => setTimeout(done, 2)); // a later request has a later id
      const merge = uuidv7();
      await q(
        `insert into contact.merge_request (tenant_id, id, loser_id, survivor_id, proposed_by, proposed_at) values ($1, $2, $3, $4, $5, $6)`,
        [merge, s.contactIds[2], s.contactIds[1], s.membershipId, at],
      );
      if (status !== 'proposed')
        await q(
          `update contact.merge_request set status = $3, decided_by = $4, decided_at = $5, moved = $6::jsonb, version = 2 where tenant_id = $1 and id = $2`,
          [merge, status, s.membershipId, at, status === 'confirmed' ? '{"consents": 1}' : null],
        );
    }
    await q(
      `insert into deal.subject_link (tenant_id, id, deal_id, subject_type, subject_id, role, created_at) values ($1, $2, $3, 'patient', $4, 'subject', $5)`,
      [uuidv7(), deal, uuidv7(), at],
    );
    // M12-06a: the booking details, the settings and who was let in; three where a set-up can have them (more than one batch)
    const [type, typed, request] = [uuidv7(), uuidv7(), uuidv7()];
    const service = await first('platform.booking_service');
    const chair = await first('platform.bookable_resource');
    const loc = await first('platform.location');
    await q("insert into platform.resource_type (tenant_id, id, name) values ($1, $2, 'Dentist')", [type]);
    await q(
      "insert into platform.resource_type (tenant_id, name) values ($1, 'Hygienist'), ($1, 'Room')",
      [],
    );
    // two more Locations: some settings have one row for each
    await q(
      `insert into platform.location (tenant_id, name, country_code, time_zone, phone_country, created_at)
       select l.tenant_id, l.name || n.suffix, l.country_code, l.time_zone, l.phone_country, l.created_at
         from platform.location l, (values (' two'), (' three')) n(suffix) where l.tenant_id = $1 and l.id = $2`,
      [loc],
    );
    await q(
      `insert into platform.location_locale (tenant_id, location_id, pack_code, pack_version, settings, updated_at)
       select o.tenant_id, o.id, l.pack_code, l.pack_version, l.settings, l.updated_at
         from platform.location o, platform.location_locale l
        where o.tenant_id = $1 and o.id <> $2 and l.tenant_id = $1 and l.location_id = $2`,
      [loc],
    );
    await q(
      `insert into platform.bookable_resource (tenant_id, id, location_id, name, resource_type_id, created_at, updated_at) values ($1, $2, $3, 'Doctor two', $4, $5, $5)`,
      [typed, loc, type, at],
    );
    await q(
      `insert into platform.bookable_resource (tenant_id, location_id, name, created_at, updated_at) values ($1, $2, 'Room three', $3, $3)`,
      [loc, at],
    );
    await q(
      `insert into platform.booking_service_eligibility (tenant_id, service_id, resource_type_id)
       select tenant_id, $2, id from platform.resource_type where tenant_id = $1`,
      [service],
    );
    const slot = (link: string, resource: string, from: Date, reason: string | null) =>
      q(
        `insert into platform.resource_occupancy (tenant_id, resource_id, kind, booking_resource_id, occupied, overbooked, overbook_reason, created_at)
         values ($1, $2, 'booking', $3, tstzrange($4, $5, '[)'), $6::text is not null, $6, $7)`,
        [resource, link, from, new Date(from.getTime() + 1_800_000), reason, at],
      );
    await slot(await first('platform.booking_resource'), chair, new Date(at.getTime() - 86_400_000), null);
    // two more visits of the past, at the same time: the second one was overbooked by staff
    const from = new Date(at.getTime() - 2 * 86_400_000);
    for (const reason of [null, 'synthetic reason']) {
      const [visit, link] = [uuidv7(), uuidv7()];
      await q(
        `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, 1, 'booked', $7, $7)`,
        [visit, loc, service, from, new Date(from.getTime() + 1_800_000), at],
      );
      await q(
        `insert into platform.booking_resource (tenant_id, id, booking_id, resource_id) values ($1, $2, $3, $4)`,
        [link, visit, typed],
      );
      await slot(link, typed, from, reason);
    }
    for (const day of [1, 2, 3]) {
      await q(
        `insert into platform.location_opening_hours (tenant_id, location_id, weekday, opens_at, closes_at) values ($1, $2, $3, '09:00', '18:00')`,
        [loc, day],
      );
      await q(
        `insert into platform.parameter_version (tenant_id, key, version, value, min_value, max_value, effective_from, mode, set_by_membership, set_at) values ($1, 'inquiry.inactivity_days', $2, $3, 30, 180, $4, 'forward', $5, $4)`,
        [day, 30 + 10 * day, at, s.membershipId],
      );
      await q(
        `insert into platform.tenant_ip_allowlist (tenant_id, cidr, label, created_at) values ($1, $2, 'Front desk', $3)`,
        [`192.0.2.${day}/32`, at],
      );
      await q(
        `insert into platform.tenant_operator_access_location (tenant_id, label, created_at) values ($1, $2, $3)`,
        [`office_${day}`, at],
      );
    }
    for (const n of [1, 2, 3]) {
      await q(
        `insert into platform.resource_working_hours (tenant_id, resource_id, location_id, weekday, starts_at, ends_at) values ($1, $2, $3, $4, '09:00', '17:00')`,
        [typed, loc, n],
      );
      await q(
        `insert into platform.resource_break (tenant_id, resource_id, weekday, starts_at, ends_at) values ($1, $2, $3, '13:00', '14:00')`,
        [typed, n],
      );
      await q(
        `insert into platform.resource_time_off (tenant_id, resource_id, first_day, last_day, category) values ($1, $2, $3, $3, 'leave')`,
        [typed, `2027-02-0${n}`],
      );
      await q(
        `insert into platform.location_closure (tenant_id, location_id, first_day, last_day, category) values ($1, $2, $3, $3, 'holiday')`,
        [loc, `2027-01-0${n}`],
      );
      await q(
        `insert into platform.saved_view (tenant_id, entity_type, owner_member_id, name, created_at, updated_at) values ($1, 'contact', $2, $3, $4, $4)`,
        [s.membershipId, `My patients ${n}`, at],
      );
    }
    await q(
      `insert into platform.location_booking_rule (tenant_id, location_id, slot_granularity_min, min_notice_min, max_days_ahead, updated_at)
       select tenant_id, id, 15, 60, 90, $2 from platform.location where tenant_id = $1`,
      [at],
    );
    await q(
      `insert into platform.tenant_sign_in_policy (tenant_id, required_methods, updated_at, updated_by_membership_id) values ($1, '{totp}', $2, $3)`,
      [at, s.membershipId],
    );
    await q(
      `insert into iam.break_glass_grant (tenant_id, membership_id, contact_id, reason_code, note, created_at, expires_at) values ($1, $2, $3, 'emergency', 'synthetic note', $4, $4::timestamptz + interval '1 hour')`,
      [s.membershipId, s.contactIds[0], at],
    );
    await q(
      `insert into iam.operator_access_request (tenant_id, id, requested_by, reason_code, ticket_code, status, membership_id, decided_by, decided_at, expires_at, created_at)
       select $1, $2, identity_id, 'support', 'OPS-1', 'approved', id, id, $4, $4::timestamptz + interval '1 hour', $4 from iam.membership where tenant_id = $1 and id = $3`,
      [request, s.membershipId, at],
    );
    await connectedAndMoney(s, conn, loc, { service, resources: [chair, typed], lead, at });
    return { workflowId: flow, roleId: role, connectionId: wa };
  }

  /**
   * M12-06b: what the clinic has set up with Unite and Meta, what is open there, and its money. The Locations of `loc` and of its
   * visits stay free of Unite: a test may book there by hand.
   */
  async function connectedAndMoney(
    s: World,
    conn: string,
    loc: string,
    o: { service: string; resources: string[]; lead: string; at: Date },
  ): Promise<void> {
    const { at } = o;
    const q = (text: string, args: unknown[]) => rig.root.query(text, [s.tenantId, ...args]);
    const [newer, resolver] = [new Date(at.getTime() + 1), s.membershipId];
    await q(
      `insert into platform.location_booking_connection (tenant_id, location_id, provider, state, unite_connection_id, external_clinic_id, created_at)
       select tenant_id, id, 'unite', case when id = $2 then 'disabled' else 'active' end, $3, (6 + row_number() over (order by id))::text, $4
         from platform.location where tenant_id = $1`,
      [loc, conn, at],
    );
    const room = (
      await q('select id from platform.bookable_resource where tenant_id = $1 and not (id = any($2))', [
        o.resources,
      ])
    ).rows[0].id as string;
    for (const [n, resource] of [...o.resources, room].entries()) {
      await q(
        `insert into platform.unite_doctor_map (tenant_id, unite_connection_id, doctor_id, external_name, resource_id, created_at) values ($1, $2, $3, $4, $5, $6)`,
        [conn, String(11 + n), `Synthetic doctor ${n}`, resource, at],
      );
      await q(
        `insert into platform.unite_visit_type_map (tenant_id, unite_connection_id, raw_value, service_id, first_seen_at, updated_at) values ($1, $2, $3, $4, $5, $5)`,
        [conn, `Type ${n}`, n === 0 ? o.service : null, at],
      );
    }
    // the visit is gone in Unite, and a change to it has no known result: its item is open already, as the write itself opens it
    for (const kind of ['missing', 'operation_unknown'])
      await q(
        `insert into platform.sync_attention_item (tenant_id, unite_connection_id, location_id, kind, appointment_id, booking_id, created_at, updated_at) values ($1, $2, $3, $4, '42', $5, $6, $6)`,
        [conn, loc, kind, s.bookingId, at],
      );
    await q(
      `insert into platform.sync_attention_item (tenant_id, unite_connection_id, location_id, kind, appointment_id, booking_id, state, resolution, created_at, updated_at, resolved_at, resolved_by, version)
       values ($1, $2, $3, 'no_pin', '43', null, 'resolved', 'dismissed', $4, $5, $5, $6, 2)`,
      [conn, loc, at, newer, resolver],
    );
    for (const state of ['outcome_unknown', 'applied_in_external', 'abandoned'])
      await q(
        `insert into platform.external_operation (tenant_id, unite_connection_id, booking_id, appointment_key, kind, state, attempts, change, fresh_fingerprint, correlation_id, created_at, updated_at, last_attempt_at)
         values ($1, $2, $3, '42', 'status_update', $4, 1, '{"status_code": "AAC"}', $5, $6, $7, $7, $7)`,
        [conn, s.bookingId, state, `fresh-${s.tag}`, uuidv7(), at],
      );
    const page = (
      await q("select id from inbound.route where tenant_id = $1 and system = 'meta_leadgen' limit 1", [])
    ).rows[0].id as string;
    await q(
      `insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref, default_location_id, connected_at, created_at) values ($1, $2, '1770001', 'Synthetic Page', $3, $4, $5, $5)`,
      [page, `secret-page-${s.tag}`, loc, at],
    );
    for (const n of [1, 2, 3])
      await q(
        `insert into platform.invoice (tenant_id, external_ref, amount_minor, currency, issued_at, booking_id) values ($1, $2, $3, 'AED', $4, $5)`,
        [`INV-${n}`, 10_000 * n, at, n === 1 ? s.bookingId : null],
      );
    // three closed months; the first one was corrected in the next two and in the one after them
    for (const month of ['2026-08-01', '2026-09-01', '2026-10-01']) {
      await q(
        `insert into platform.referral_close (tenant_id, month, closed_at, frozen) values ($1, $2, $3, jsonb_build_array(jsonb_build_object('locationId', $4::text, 'referrerId', 'none', 'step', 'enquiries', 'patientKind', 'new', 'ids', jsonb_build_array($5::text))))`,
        [month, at, loc, o.lead],
      );
    }
    for (const [target, step] of [
      ['2026-09-01', 'enquiries'],
      ['2026-10-01', 'booked'],
      ['2026-11-01', 'attended'],
    ])
      await q(
        `insert into platform.referral_adjustment (tenant_id, source_month, target_month, location_id, step, patient_kind, inquiry_id, delta, created_at) values ($1, '2026-08-01', $2, $3, $4, 'new', $5, 1, $6)`,
        [target, loc, step, o.lead, at],
      );
  }

  return { world, everyEntity, ctxOf, emptyTarget, maintenance, normal, drain, takeExport, resignManifest };
}

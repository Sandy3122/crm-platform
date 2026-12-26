// Synthetic workflows, runs, versions, the catalogue and the five standard messages, for the M6-16 to M6-18 specs.
// Invented data only: no real patient, no real template, no real tag.
import { byMethod, recordWrites } from '../fixtures';
import type { Answer } from './synthetic';
import { id, json, list, page1 } from './synthetic';

export const wid = (n: number): string => `01900000-0000-7000-8000-a1${String(n).padStart(10, '0')}`;
export const rid = (n: number): string => `01900000-0000-7000-8000-a2${String(n).padStart(10, '0')}`;
export const tagId = (n: number): string => `01900000-0000-7000-8000-a3${String(n).padStart(10, '0')}`;
export const roleId = (n: number): string => `01900000-0000-7000-8000-a4${String(n).padStart(10, '0')}`;

export const CATALOGUE = {
  triggers: [
    { name: 'booking_created', module: 'scheduling', event_type: 'booking.created', entity_type: 'booking' },
    { name: 'inquiry_created', module: 'inquiries', event_type: 'inquiry.created', entity_type: 'inquiry' },
  ],
  actions: [
    {
      name: 'tasks.create_task',
      module: 'tasks',
      kind: 'create_task',
      permissions: ['tasks.manage'],
      entity_types: ['booking', 'contact', 'inquiry'],
    },
    {
      name: 'messaging.send_message',
      module: 'messaging',
      kind: 'send_message',
      permissions: ['conversations.manage'],
      entity_types: ['booking', 'inquiry', 'contact'],
    },
    {
      name: 'contacts.tag_or_list',
      module: 'contacts',
      kind: 'tag_or_list',
      permissions: ['contacts.manage'],
      entity_types: ['booking', 'contact', 'inquiry'],
    },
  ],
  guards: ['booking_active', 'not_rebooked', 'record_state'],
  caps: {
    max_steps: 20,
    breaker_fixed_cap_per_hour: 200,
    new_workflow_days: 7,
    per_conversation_per_hour_per_workflow: 1,
    per_conversation_per_day: 10,
  },
};

/** A workflow summary with sensible defaults; `over` changes what a test is about. */
export const workflow = (n: number, over: Record<string, unknown> = {}) => ({
  id: wid(n),
  name: `Test automation ${n}`,
  status: 'active',
  version: 2,
  trigger_event: 'booking.created',
  allow_chained: false,
  pause_reason: null,
  created_at: '2026-11-01T08:00:00.000Z',
  has_draft: false,
  draft_updated_at: null,
  system_type: null,
  ...over,
});

export const DEFINITION = {
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -86_400_000 },
    {
      id: 'tell',
      type: 'action',
      action: 'create_task',
      guards: ['booking_active'],
      params: { type_code: 'follow_up', due_in_hours: '24' },
    },
  ],
};

export const detail = (n: number, over: Record<string, unknown> = {}) => ({
  ...workflow(n),
  definition: DEFINITION,
  draft: null,
  run_counts: { waiting: 1, completed: 4 },
  ...over,
});

export const run = (n: number, over: Record<string, unknown> = {}) => ({
  id: rid(n),
  workflow_id: wid(1),
  workflow_version: 2,
  entity_type: 'booking',
  entity_id: id('contact', 40 + n),
  state: 'completed',
  reason: null,
  step_index: 1,
  origin: 'user',
  chain_depth: 0,
  anchor_value: '2026-12-10T09:00:00.000Z',
  deadline: null,
  created_at: '2026-12-01T09:00:00.000Z',
  updated_at: '2026-12-01T09:05:00.000Z',
  ...over,
});

export const VERSIONS = [
  {
    version: 2,
    trigger_event: 'booking.created',
    allow_chained: false,
    content_hash: 'a'.repeat(64),
    published_at: '2026-11-20T10:00:00.000Z',
    published_by: null,
  },
  {
    version: 1,
    trigger_event: 'booking.created',
    allow_chained: false,
    content_hash: 'b'.repeat(64),
    published_at: '2026-11-05T10:00:00.000Z',
    published_by: null,
  },
];

export const TAGS = [
  { id: tagId(1), code: 'needs_call', label: 'Needs a call', retired: false },
  { id: tagId(2), code: 'old_offer', label: 'Old offer', retired: true },
];

export const ROLES = {
  data: [{ id: roleId(1), name: 'Front desk', permissions: [], member_count: 2 }],
  catalogue: [],
};

/** The five standard messages, off by default, as a fresh tenant has them. */
export const notificationType = (code: string, over: Record<string, unknown> = {}) => ({
  code,
  enabled: false,
  start_at: null,
  old_sender_off_at: null,
  old_sender_off_by: null,
  template_name: null,
  template_language: null,
  offset_minutes: code === 'reminder' ? -1440 : code === 'same_day_reminder' ? -180 : 0,
  offset_bounds:
    code === 'reminder'
      ? { min: -10_080, max: -60 }
      : code === 'same_day_reminder'
        ? { min: -720, max: -30 }
        : { min: 0, max: 0 },
  anchored: code === 'reminder' || code === 'same_day_reminder',
  trigger_event: 'booking.created',
  location_ids: [],
  backfill_armed_at: null,
  backfill_armed_runs: null,
  switched_off_at: null,
  duplicate_flags: 0,
  ...over,
});

export const TYPE_CODES = [
  'booking_confirmation',
  'reminder',
  'same_day_reminder',
  'reschedule_notice',
  'cancellation_notice',
];

export const types = (over: Record<string, Record<string, unknown>> = {}): Answer =>
  list(TYPE_CODES.map((code) => notificationType(code, over[code] ?? {})));

export const IMPACT = {
  code: 'reminder',
  due_bookings: 42,
  due_recipients: 39,
  bookings_near_start: 3,
  start_at: '2026-12-10T00:00:00.000Z',
};
export const BACKFILL = { code: 'reminder', bookings: 17, recipients: 16, armed_at: null };
export const SEND_REPORT = [
  { day: '2026-12-03', sends: 12 },
  { day: '2026-12-02', sends: 9 },
];
export const ROLLBACK_LIST = [
  {
    booking_id: id('contact', 61),
    location_id: id('location', 1),
    starts_at: '2026-12-05T09:00:00.000Z',
    due_at: '2026-12-04T09:00:00.000Z',
  },
];

/** The reads every automations screen makes, mocked at once. */
export const automationsApi = () => ({
  '/v1/workflows': page1([workflow(1), workflow(2, { status: 'draft', version: 0, has_draft: true })]),
  '/v1/workflow-catalogue': json(CATALOGUE),
  '/v1/contact-tags': list(TAGS),
  '/v1/roles': json(ROLES),
});

/**
 * The reads of the Standard messages screen for ONE message code. The shared matcher only treats `:id` as a
 * wildcard, so the code is spelled out; a test that needs another code calls this again with that code.
 * `writes` answers every PUT and POST, and records them.
 */
export const notificationsApi = (
  code: string,
  opts: { over?: Record<string, Record<string, unknown>>; writes?: Answer; list?: Answer } = {},
) => {
  const writes = opts.writes ?? json({ code, enabled: true });
  const typeWrites = recordWrites(byMethod({ GET: types(opts.over), PUT: writes }));
  const backfill = recordWrites(byMethod({ GET: json(BACKFILL), POST: writes }));
  const oldSender = recordWrites(writes);
  const on = recordWrites(writes);
  const off = recordWrites(writes);
  const flag = recordWrites(writes);
  return {
    typeWrites,
    backfill,
    oldSender,
    on,
    off,
    flag,
    handlers: {
      '/v1/notification-types': opts.list ?? types(opts.over),
      [`/v1/notification-types/${code}`]: typeWrites,
      [`/v1/notification-types/${code}/impact`]: json(IMPACT),
      [`/v1/notification-types/${code}/backfill`]: backfill,
      [`/v1/notification-types/${code}/send-report`]: list(SEND_REPORT),
      [`/v1/notification-types/${code}/rollback-list`]: list(ROLLBACK_LIST),
      [`/v1/notification-types/${code}/old-sender-off`]: oldSender,
      [`/v1/notification-types/${code}/switch-on`]: on,
      [`/v1/notification-types/${code}/switch-off`]: off,
      [`/v1/notification-types/${code}/duplicate-flags`]: flag,
    } as Record<string, Answer>,
  };
};

/**
 * One WhatsApp number with its templates, as the Standard messages picker and the message step read them: two that
 * the platform may send about a booking, one marketing template and one that is not approved (the last two must not
 * be offered for a message about a booking). Invented names, no real template.
 */
export const connectionId = '01900000-0000-7000-8000-a50000000001';
export const whatsappReads = (): Record<string, Answer> => ({
  '/v1/integrations/whatsapp/connections': list([
    {
      id: connectionId,
      provider: 'gallabox',
      status: 'active',
      display_phone: '+000 00000 0000',
      account_id: 'acct-test',
      channel_id: 'chan-test',
      last_event_at: null,
      created_at: '2026-11-01T08:00:00.000Z',
      health: { state: 'healthy' },
      location_ids: [],
      checklist_confirmed: 3,
      checklist_total: 3,
      checklist_complete: true,
    },
  ]),
  '/v1/integrations/whatsapp/connections/:id/templates': list(
    [
      ['test_visit_reminder', 'en', 'transactional', true],
      ['test_visit_reminder', 'ar', 'transactional', true],
      ['test_offer_news', 'en', 'marketing', true],
      ['test_draft_template', 'en', 'transactional', false],
    ].map(([name, language, category, sendable], n) => ({
      id: `01900000-0000-7000-8000-a6${String(n).padStart(10, '0')}`,
      connection_id: connectionId,
      name,
      language,
      platform_category: category,
      provider_category: category === 'marketing' ? 'MARKETING' : 'UTILITY',
      effective_category: category,
      status: sendable ? 'APPROVED' : 'PENDING',
      awaiting_platform_category: false,
      sendable,
      blocked_reason: sendable ? null : 'not_approved',
      open_sends: 0,
      affected_bookings: 0,
      last_synced_at: '2026-12-01T08:00:00.000Z',
      updated_at: '2026-12-01T08:00:00.000Z',
    })),
  ),
});

/** The booking a call-list row opens: only its Location and its start matter to the Calendar. */
export const BOOKING = {
  id: ROLLBACK_LIST[0]?.booking_id,
  location_id: ROLLBACK_LIST[0]?.location_id,
  starts_at: ROLLBACK_LIST[0]?.starts_at,
};

/* ---- the builder (M16-08d): the draft with its version, the choices, the fields, the check ---- */

export const PERSON_ID = '01900000-0000-7000-8000-b00000000002';
export const STAGE_ID = '01900000-0000-7000-8000-b00000000001';
export const FIELD_ID = `inquiry.cf_${'a'.repeat(32)}`;
/** The builder reads these four lists; a booking and an inquiry start differ in what the catalogue lets them do. */
export const BUILDER_CATALOGUE = {
  ...CATALOGUE,
  triggers: [
    ...CATALOGUE.triggers,
    { name: 'inquiry_changed', module: 'inquiries', event_type: 'inquiry.field_changed', entity_type: 'inquiry' },
    { name: 'contact_created', module: 'contacts', event_type: 'contact.created', entity_type: 'contact' },
    { name: 'task_created', module: 'tasks', event_type: 'task.created', entity_type: 'task' },
  ],
  actions: [
    ...CATALOGUE.actions,
    {
      name: 'inquiries.assign',
      module: 'inquiries',
      kind: 'assign',
      permissions: ['inquiries.manage'],
      entity_types: ['inquiry', 'task'],
    },
    {
      name: 'inquiries.change_field',
      module: 'inquiries',
      kind: 'change_field',
      permissions: ['inquiries.manage'],
      entity_types: ['inquiry'],
    },
  ],
};
export const CHOICES = {
  setup_limits: { setups: 5, steps_per_setup: 10, steps_in_all: 20, conditions_per_setup: 5, title_chars: 80 },
  lists: [
    { list: 'inquiry_stages', choices: [{ id: STAGE_ID, label: 'New', retired: false }] },
    { list: 'locations', choices: [] },
    { list: 'memberships', choices: [{ id: PERSON_ID, label: 'ana@example.test', retired: false }] },
  ],
  fields: [],
};
export const CONDITION_FIELDS = {
  condition_fields: [
    {
      id: 'inquiry.stage',
      entity_type: 'inquiry',
      type: 'choice',
      label: 'Stage',
      operators: ['eq', 'neq'],
      options_from: 'inquiry_stages',
    },
    {
      id: 'inquiry.city',
      entity_type: 'inquiry',
      type: 'text',
      label: 'City',
      operators: ['eq', 'in'],
      options_from: null,
    },
    {
      id: 'inquiry.utm_source',
      entity_type: 'inquiry',
      type: 'text',
      label: 'Source',
      operators: ['eq'],
      options_from: null,
    },
    {
      id: 'inquiry.score',
      entity_type: 'inquiry',
      type: 'number',
      label: 'Score',
      operators: ['eq', 'gte'],
      options_from: null,
    },
    {
      id: 'booking.status',
      entity_type: 'booking',
      type: 'text',
      label: 'Booking status',
      operators: ['eq'],
      options_from: null,
    },
  ],
  condition_limits: { value_max_length: 200, values_max: 20 },
};
export const ACTION_FIELDS = {
  fields: [
    {
      id: FIELD_ID,
      entity_type: 'inquiry',
      type: 'text',
      label: 'Working source',
      required: false,
      unique: false,
      options_from: null,
    },
  ],
  paths: [
    { path: '{{lead.utm_params.gclid}}', label: 'Google click id', group: 'click_id', type: 'text' },
    { path: '{{lead.source}}', label: 'Source', group: 'lead', type: 'text' },
  ],
};

/** The version of the draft as the server has it, written the way the API writes an ETag. */
export const draftView = (over: Record<string, unknown> = {}) => ({
  from: 'published',
  trigger_event: 'booking.created',
  allow_chained: false,
  definition: DEFINITION,
  updated_at: null,
  ...over,
});

/** The reads of the builder, mocked at once. `draft` answers GET and PUT of /draft; `checks` answers POST /workflow-checks. */
export const builderReads = (draft: Answer, checks?: Answer): Record<string, Answer> => ({
  '/v1/workflow-catalogue': json(BUILDER_CATALOGUE),
  '/v1/workflow-choices': json(CHOICES),
  '/v1/workflow-condition-fields': json(CONDITION_FIELDS),
  '/v1/workflow-action-fields': json(ACTION_FIELDS),
  '/v1/workflows/:id/draft': draft,
  '/v1/workflow-checks': checks ?? json({ errors: [], publish_errors: [], warnings: [] }),
});

/**
 * A draft read that answers with its version in the ETag header, and a PUT that answers 204 with the next one.
 * `later` answers every read after the first with another version and other content: what a refetch after a rename, a pause
 * or "keep my work" would bring, so a page that rebuilt itself from it would lose what was typed.
 */
export const draftApi = (view: unknown, puts: Answer[] = [], later?: { view: unknown; etag: string }) => {
  const ok: Answer = (route) => route.fulfill({ status: 204, headers: { etag: '"4"' } });
  let reads = 0;
  const recorded = recordWrites(
    byMethod({
      GET: (route) => {
        reads += 1;
        const next = reads > 1 && later;
        return route.fulfill({
          status: 200,
          json: next ? later.view : view,
          headers: { etag: next ? later.etag : '"3"' },
        });
      },
      PUT: ok,
    }),
    puts,
  );
  return Object.assign(recorded, { reads: () => reads });
};

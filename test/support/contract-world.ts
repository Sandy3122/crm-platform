// The real composed API with two synthetic clinics that hold a record behind every detail route of api/openapi.yaml, and
// the contract's operations as data (M12-17). The tests that go through "every route of the contract" read the list here,
// so a new route is covered, or fails them, without anyone remembering it.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import type pg from 'pg';
import { expect } from 'vitest';
import { composeApi } from '../../src/app/compose.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { sequence } from '../../src/platform/feed/index.ts';
import { createFiles, type Files } from '../../src/platform/files/index.ts';
import type { ApiServer } from '../../src/platform/http/server.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { connectRoute } from '../../src/platform/inbound/index.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import type { Mailer } from '../../src/platform/mail/index.ts';
import { connectGallabox, createSimulatedChannel } from '../../src/platform/messaging/index.ts';
import { createAccess, type PermissionCatalogue } from '../../src/platform/policy/index.ts';
import type { Runtime } from '../../src/platform/runtime/index.ts';
import { InMemorySecretStore, LocalFileSecretStore } from '../../src/platform/secrets/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { DEMO_MARKETS, seedAllDemos } from '../../tools/dev/seed.ts';
import { insertConnection } from './ad-connection.ts';
import { insertResult, insertRule, insertSetting } from './ad-result.ts';
import { makeSession, withSession } from './api.ts';
import { createTestDb, type TestDb } from './db.ts';
import { testKeys } from './identity.ts';
import { addSource as addLeadSource } from './lead-source.ts';
import { postToken, registerClient, tokenForm } from './service-client.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

// ---- the contract ------------------------------------------------------------------------------------------------------
export const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Json;
export const deref = (n: Json): Json =>
  typeof n?.$ref === 'string'
    ? deref(
        n.$ref
          .split('/')
          .slice(1)
          .reduce((o: Json, k: string) => o[k], spec),
      )
    : n;

export interface Operation {
  method: string;
  path: string;
  /** `GET /v1/contacts/{id}` */
  name: string;
  params: { name: string; in: string; required?: boolean; schema: Json }[];
  /** the JSON body's schema, when there is one */
  body: Json | undefined;
  /** no `security` of its own turned off: the route needs a caller */
  secured: boolean;
  /** the schema of the 200 answer */
  ok: Json | undefined;
}

export const operations: Operation[] = Object.entries(spec.paths as Record<string, Json>).flatMap(
  ([path, item]) =>
    ['get', 'post', 'put', 'patch', 'delete']
      .filter((m) => item[m])
      .map((m) => {
        const op = item[m];
        const content = deref(op.requestBody)?.content ?? {};
        return {
          method: m.toUpperCase(),
          path,
          name: `${m.toUpperCase()} ${path}`,
          params: [...(item.parameters ?? []), ...(op.parameters ?? [])].map(deref),
          body: deref(content['application/json']?.schema ?? content['application/merge-patch+json']?.schema),
          secured: !(Array.isArray(op.security) && op.security.length === 0),
          ok: deref(op.responses['200'])?.content?.['application/json']?.schema,
        };
      }),
);

/** Checks a value against a schema of the document: the list of what does not fit, empty when it does. */
export function createContractValidator(): (schema: Json, value: unknown) => string[] {
  const ajv = (addFormatsModule as unknown as typeof addFormatsModule.default)(
    new Ajv2020({ strict: false, allErrors: true }),
  );
  const compiled = new Map<Json, ReturnType<typeof ajv.compile>>();
  return (schema, value) => {
    const check = compiled.get(schema) ?? ajv.compile({ ...schema, components: spec.components });
    compiled.set(schema, check);
    return check(value) ? [] : (check.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
  };
}

/** The smallest value a schema of a request body accepts; enough for this contract, and it throws on what it does not know. */
export function sample(raw: Json, known: Record<string, Json> = {}, name = ''): Json {
  const s = deref(raw);
  if (known[name] !== undefined) return known[name];
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum.find((v: Json) => v !== null);
  const branch = (s.oneOf ?? s.anyOf)?.[0];
  // `anyOf: [{ required: [x] }]` next to `properties` only says which of them must be there
  if (branch && s.properties) {
    const required = [...(s.required ?? []), ...(branch.required ?? [])];
    return sample({ type: 'object', properties: s.properties, required }, known, name);
  }
  if (branch) return sample(branch, known, name);
  if (s.allOf) return Object.assign({}, ...s.allOf.map((x: Json) => sample(x, known, name)));
  const type = Array.isArray(s.type) ? s.type.find((x: string) => x !== 'null') : s.type;
  if (type === 'object') {
    const props = Object.entries(s.properties ?? {});
    const need: string[] = s.required ?? [];
    const keys = need.length ? need : props.slice(0, s.minProperties ?? 0).map(([k]) => k);
    return Object.fromEntries(keys.map((k) => [k, sample(s.properties[k], known, k)]));
  }
  if (type === 'array') return Array.from({ length: s.minItems ?? 0 }, () => sample(s.items, known, name));
  if (type === 'integer' || type === 'number') return s.minimum ?? 1;
  if (type === 'boolean') return true;
  if (type === 'string') {
    if (s.examples?.[0] !== undefined) return s.examples[0];
    if (s.format === 'uuid' || /(^|_)id$/.test(name)) return uuidv7();
    if (s.format === 'date') return '2027-03-01';
    if (s.format === 'date-time') return '2027-03-01T08:00:00Z';
    if (s.format === 'email') return 'sample@example.invalid';
    return 'a'.repeat(Math.max(1, s.minLength ?? 1));
  }
  throw new Error(`no sample for ${name}: ${JSON.stringify(s).slice(0, 200)}`);
}

// ---- the world ---------------------------------------------------------------------------------------------------------
export interface Clinic {
  tenantId: string;
  adminMembershipId: string;
  /** a session of an administrator who holds every permission */
  admin: string;
  /** an access token of a service client that holds every permission, from POST /v1/oauth/token */
  token: string;
  /** the id behind each path parameter, by the start of its path (see `fill`) */
  records: [prefix: string, params: Record<string, string>][];
}

export interface World {
  t: TestDb;
  server: ApiServer;
  base: string;
  clock: TestClock;
  runtime: Runtime;
  permissions: PermissionCatalogue;
  root: pg.Client;
  logs: string[];
  /** the identity keys of this API, to make people who can sign in */
  keys: IdentityKeys;
  /** the API's one files helper (the same folder and key), to store the file a route answers */
  files: Files;
  A: Clinic;
  B: Clinic;
  stop(): Promise<void>;
}

/** The parameters of a path for one clinic: the longest matching start wins. */
export function paramsOf(clinic: Clinic, path: string): Record<string, string> {
  const hit = clinic.records
    .filter(([prefix]) => path.startsWith(prefix))
    .sort((a, b) => b[0].length - a[0].length)[0];
  if (!hit) throw new Error(`${path}: no record in test/support/contract-world.ts; add one to fill()`);
  return hit[1];
}
export const fillPath = (path: string, params: Record<string, string>): string =>
  path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = params[name];
    if (v === undefined) throw new Error(`${path}: no value for {${name}}`);
    return encodeURIComponent(v);
  });

export const asAdmin = (c: Clinic): Record<string, string> => withSession(c.admin).headers;
export const asClient = (c: Clinic): Record<string, string> => ({ authorization: `Bearer ${c.token}` });

/** `mailer`: real sign-in by e-mail code, for a test that signs a person in (default: the routes are only mounted). */
/** `env`: extra configuration (M17-16/17: CRM_OPS_HOST turns the operator console and the hand-off sessions on) */
export async function startWorld(o: { mailer?: Mailer; env?: Record<string, string> } = {}): Promise<World> {
  const t = await createTestDb({ appPoolSize: 8 });
  const dir = mkdtempSync(join(tmpdir(), 'crm-contract-'));
  const clock = new TestClock('2026-12-23T08:00:00Z');
  const root = await t.raw('postgres');
  const logs: string[] = [];
  const logger = createLogger({ clock, destination: { write: (l: string) => logs.push(l) > 0 } as never });
  const keys = testKeys();
  const loaded = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    CRM_META_APP_SECRET: 'synthetic-app-secret-0001',
    CRM_META_VERIFY_TOKEN: 'synthetic-verify-token-0001',
    ...o.env,
  } as NodeJS.ProcessEnv);
  const many = { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 };
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const filesKey = randomBytes(32);
  const files = createFiles({ dir: join(dir, 'files'), encryptionKey: filesKey });
  const { server, runtime, permissions } = composeApi({
    db: t.db,
    clock,
    logger,
    log: logger.with({ tenantId: 'platform', correlationId: 'test' }),
    config: {
      ...loaded,
      identity: keys,
      http: { ...loaded.http, rateLimit: many, webhookParkKey: 'p'.repeat(48) },
      files: { root: join(dir, 'files'), encryptionKey: filesKey },
      serviceTokens: {
        issuer: 'https://id.test.invalid',
        audience: 'crm-api',
        endpointUrl: 'https://api.test.invalid/v1/oauth/token',
        signingKey: signingKey as never,
        signingKid: 'contract-key-1',
      },
    },
    secrets: new LocalFileSecretStore(join(dir, 'secrets'), { NODE_ENV: 'test' }),
    mailer: o.mailer ?? ({ send: async () => undefined } as never),
    // without a mailer only mounted: such a test signs nobody in or up
    identity: o.mailer ? createEmailCodeProvider({ db: t.db, clock, mailer: o.mailer, keys }) : ({} as never),
    signup: {} as never,
  });
  const base = `http://127.0.0.1:${await server.listen()}`;
  const demos = await seedAllDemos({ db: t.db, clock, keys });
  const world = { t, server, base, clock, runtime, permissions, root, logs, keys, files };
  const clinics: Clinic[] = [];
  for (const [i, demo] of demos.entries())
    clinics.push(await fill(world, demo.tenantId, i, DEMO_MARKETS[i]?.countryCode as string));
  return {
    ...world,
    A: clinics[0] as Clinic,
    B: clinics[1] as Clinic,
    async stop() {
      await server.shutdown();
      await t.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** What the demo seed does not make, written straight to the tables: one row behind each detail route. */
async function fill(
  w: Omit<World, 'A' | 'B' | 'stop'>,
  tenantId: string,
  n: number,
  country: string,
): Promise<Clinic> {
  const { root, clock, t } = w;
  const now = clock.now();
  const insert = async (table: string, row: Record<string, unknown>): Promise<string> => {
    const all = { tenant_id: tenantId, ...row };
    const cols = Object.keys(all);
    const r = await root.query(
      `insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) returning *`,
      Object.values(all),
    );
    return r.rows[0].id;
  };
  const one = async (query: string): Promise<string> => {
    const r = await root.query(`${query} limit 1`, [tenantId]);
    if (!r.rows[0]) throw new Error(`the demo seed has no row for: ${query}`);
    return String(Object.values(r.rows[0])[0]);
  };

  const adminMembershipId = await one(
    `select a.membership_id from iam.role_assignment a join iam.role r on r.id = a.role_id
      where r.is_system and r.name = 'Tenant admin' and a.tenant_id = $1`,
  );
  const every = w.permissions.list().map((p) => p.key);
  const admin = await makeSession(t.db, tenantId, adminMembershipId, now, every);
  await root.query(
    `update iam.session set second_factor_verified_at = $2, second_factor_kind = 'totp' where tenant_id = $1`,
    [tenantId, now],
  );
  const client = await registerClient(t.db, { tenantId, adminMembershipId } as never, { permissions: every });
  const granted = await postToken({ base: w.base }, tokenForm(client, now));
  expect(granted.status).toBe(200);
  const token = ((await granted.json()) as { access_token: string }).access_token;

  const contact = await one(
    'select contact_id from conversation.conversation where tenant_id = $1 order by id',
  );
  const company = await one(
    'select company_id from company.company_contact where tenant_id = $1 order by company_id',
  );
  const other = await one(
    `select id from contact.contact where tenant_id = $1 and id <> '${contact}' order by id desc`,
  );
  const inquiry = await one(
    `select id from inquiry.inquiry where tenant_id = $1 and contact_id = '${contact}'`,
  );
  const deal = await one(
    `select id from deal.deal where tenant_id = $1 and primary_contact_id = '${contact}'`,
  );
  const conversation = await one(
    `select id from conversation.conversation where tenant_id = $1 and contact_id = '${contact}'`,
  );
  // M15-S111: a photo the customer sent in that conversation, saved through the files helper, for its media route
  const mediaMessage = uuidv7();
  const photo = Buffer.from(`synthetic photo ${country}`);
  await insert('conversation.message_stub', {
    id: mediaMessage,
    conversation_id: conversation,
    direction: 'inbound',
    sent_at: now,
    created_at: now,
    content_kind: 'image',
    media_status: 'stored',
    media_mime: 'image/jpeg',
    media_bytes: photo.length,
    media_key: `conversation-media/${mediaMessage}`,
  });
  await w.files.put(tenantId, `conversation-media/${mediaMessage}`, photo);
  // M15-DEL1: a role and a kind of resource of the clinic, for their usage routes
  const role = await one('select id from iam.role where tenant_id = $1 order by name');
  const resourceType = await one('select id from platform.resource_type where tenant_id = $1 order by id');
  const task = await one('select id from task.task where tenant_id = $1 order by id');
  const stage = await one('select id from inquiry.stage where tenant_id = $1 order by position');
  // M16-09: one stage of each clinic counts as qualified, so GET /v1/reports/campaigns/qualified-stages names a record of the clinic
  await root.query('update inquiry.stage set counts_as_qualified = true where id = $1', [stage]);
  const booking = await one('select id from platform.booking where tenant_id = $1 order by id');
  const service = await one(
    'select service_id from platform.booking_service_eligibility where tenant_id = $1',
  );
  const resource = await one('select resource_id from platform.resource_working_hours where tenant_id = $1');
  const location = await one('select location_id from platform.location_opening_hours where tenant_id = $1');
  const workflow = await one('select id from platform.workflow where tenant_id = $1 order by id');
  // M16-08d B6c: the Task names its automation, so GET /v1/tasks/{id}/automation answers with a record of the clinic
  await root.query('update task.task set workflow_id = $2 where id = $1', [task, workflow]);

  const reason = await one('select id from inquiry.lost_reason where tenant_id = $1 order by id');
  const source = await one('select id from inquiry.source where tenant_id = $1 order by id');
  const referrer = await insert('inquiry.referrer', { contact_id: other, created_at: now });
  // M16-11a: the contact's own "no" to sharing results with ad platforms, so GET /v1/contacts/{id}/ad-sharing names a record of the clinic
  await insert('contact.ad_sharing', {
    id: uuidv7(),
    contact_id: contact,
    choice: 'no',
    source: 'staff',
    recorded_at: now,
  });

  const merge = await insert('contact.merge_request', {
    loser_id: other,
    survivor_id: contact,
    proposed_at: now,
  });
  await insert('deal.deal_party', { deal_id: deal, role: 'guardian', contact_id: other, created_at: now });
  await insert('deal.subject_link', {
    deal_id: deal,
    subject_type: 'contact',
    subject_id: other,
    role: 'subject',
    created_at: now,
  });
  const product = await insert('deal.product', {
    name: `Synthetic product ${country}`,
    price_minor: 1000,
    currency: 'AED',
  });
  await insert('platform.resource_break', {
    resource_id: resource,
    weekday: 1,
    starts_at: '12:00',
    ends_at: '12:30',
  });
  const days = { first_day: '2027-05-01', last_day: '2027-05-02' };
  await insert('platform.resource_time_off', { resource_id: resource, ...days, category: 'leave' });
  await insert('platform.location_closure', { location_id: location, ...days, category: 'holiday' });
  await insert('platform.retention_hold', {
    entity_type: 'contact',
    record_id: other,
    reason: 'dispute',
    review_on: '2027-06-01',
    placed_at: now,
  });
  const bulk = await insert('inquiry.bulk_job', {
    state: 'done',
    stage_id: stage,
    planned: 1,
    changed: 1,
    started_by: adminMembershipId,
    started_at: now,
    finished_at: now,
  });
  await insert('inquiry.bulk_job_item', { job_id: bulk, inquiry_id: inquiry, outcome: 'changed' });
  const preview = await insert('inquiry.inactivity_preview', {
    days: 30,
    base_version: 1,
    as_of: now,
    cutoff: now,
    count: 0,
    expires_at: now,
  });
  const inactivity = await insert('inquiry.inactivity_change', {
    preview_id: preview,
    version: 1,
    mode: 'forward',
    planned: 0,
    state: 'done',
    started_at: now,
    finished_at: now,
  });
  await insert('platform.workflow_version', {
    workflow_id: workflow,
    version: 1,
    definition: '{"steps":[]}',
    trigger_event: 'booking.created',
    allow_chained: false,
    content_hash: '0'.repeat(64),
    published_at: now,
  });
  const run = await insert('platform.workflow_run', {
    workflow_id: workflow,
    workflow_version: 1,
    entity_type: 'booking',
    entity_id: booking,
    trigger_event_id: uuidv7(),
    trigger_entity_version: 1,
    origin: 'user',
    chain_depth: 0,
    correlation_id: uuidv7(),
    created_at: now,
    updated_at: now,
  });
  const view = await insert('platform.saved_view', {
    entity_type: 'contact',
    owner_member_id: adminMembershipId,
    name: `Synthetic view ${country}`,
    shared: true,
    created_at: now,
    updated_at: now,
  });
  const tag = await insert('contact.tag_definition', { code: 'synthetic', label: `Synthetic ${country}` });
  await insert('contact.contact_tag', {
    contact_id: contact,
    tag_id: tag,
    added_at: now,
    added_by_origin: 'user',
  });
  // M15-IX group A: a team with the administrator in it, a chat tag and the administrator's "available" switch, so the
  // inbox lists (GET /v1/teams, /v1/conversation-tags, /v1/inbox/availability) name a record of the clinic
  const team = await insert('conversation.team', {
    name: `Synthetic team ${country}`,
    created_at: now,
    updated_at: now,
  });
  await insert('conversation.team_member', {
    team_id: team,
    membership_id: adminMembershipId,
    added_at: now,
  });
  await insert('conversation.chat_tag', { label: `Synthetic ${country}`, created_at: now, updated_at: now });
  await insert('conversation.agent_availability', {
    membership_id: adminMembershipId,
    available: true,
    updated_at: now,
  });
  // M15-IX group B: a staff note on the conversation and a quick reply, so GET /v1/conversations/{id}/notes and
  // GET /v1/quick-replies name a record of the clinic (synthetic words only)
  await insert('conversation.note', {
    conversation_id: conversation,
    author_membership_id: adminMembershipId,
    body: `Synthetic note ${country}`,
    created_at: now,
  });
  await insert('conversation.quick_reply', {
    shortcut: `synthetic-${country.toLowerCase()}`,
    body: `Synthetic quick reply ${country}`,
    created_at: now,
    updated_at: now,
  });
  const field = await insert('platform.field_definition', {
    entity_type: 'contact',
    key: 'synthetic_note',
    label: `Synthetic ${country}`,
    field_type: 'text',
    permission: 'sensitive_data.view',
    created_at: now,
    updated_at: now,
  });
  // M16-03b: the settings of what a business keeps of a visit: a website, a URL name with a mapping and a rule, a name seen
  const website = await insert('inbound.website', {
    name: `Synthetic website ${country}`,
    public_key: `${country}${'k'.repeat(30)}`,
    allowed_origins: [`https://synthetic-${country.toLowerCase()}.example.com`],
  });
  await insert('inquiry.url_value', {
    name: 'synthetic_theme',
    label: `Synthetic theme ${country}`,
    state: 'kept',
  });
  await insert('inquiry.url_name_seen', { name: 'synthetic_seen', first_seen_at: now, last_seen_at: now });
  const choiceField = await insert('platform.field_definition', {
    entity_type: 'inquiry',
    key: 'synthetic_group',
    label: `Synthetic group ${country}`,
    field_type: 'choice',
    options: JSON.stringify([{ id: 'synthetic_option', label: 'Spring', retired: false }]),
    filterable: true,
    permission: 'record_access',
    created_at: now,
    updated_at: now,
  });
  const valueMap = await insert('inquiry.url_value_map', {
    url_name: 'synthetic_theme',
    field_id: choiceField,
    option_id: 'synthetic_option',
    match: 'starts_with',
    pattern: 'spring',
    position: 0,
  });
  // M16-16: one typed campaign cost of the clinic (a record the delete route names)
  const campaignCost = await insert('inquiry.campaign_cost', {
    field_id: choiceField,
    option_id: 'synthetic_option',
    month: '2026-11-01',
    currency: 'AED',
    amount_minor: 125000,
  });
  const sourceRule = await insert('inquiry.source_rule', {
    url_name: 'synthetic_theme',
    match: 'starts_with',
    pattern: 'insta',
    category: 'organic_social',
    position: 0,
  });
  await insert('iam.break_glass_grant', {
    membership_id: adminMembershipId,
    contact_id: contact,
    reason_code: 'other',
    note: 'synthetic',
    created_at: now,
    expires_at: new Date(now.getTime() + 3_600_000),
  });
  const operator = uuidv7();
  await root.query('insert into iam.identity (id, issuer, subject) values ($1, $2, $3)', [
    operator,
    'https://ops.example.invalid/realms/support',
    operator,
  ]);
  await insert('iam.operator_access_request', {
    requested_by: operator,
    reason_code: 'billing_help',
    ticket_code: 'OPS-1',
  });
  await insert('platform.tenant_operator_access_location', { label: `office_${n}` });

  const unite = await insert('platform.unite_connection', {
    name: `Synthetic link ${country}`,
    credential_ref: `ref-${n}`,
  });
  await insert('platform.unite_visit_type_map', { unite_connection_id: unite, raw_value: 'CHECKUP' });
  await insert('platform.unite_doctor_map', {
    unite_connection_id: unite,
    doctor_id: 'D-1',
    external_name: `Dr Synthetic ${country}`,
    resource_id: resource,
  });
  await insert('platform.sync_attention_item', {
    unite_connection_id: unite,
    location_id: location,
    kind: 'missing',
    appointment_id: `appt-${n}`,
    booking_id: booking,
  });

  const channel = createSimulatedChannel({ clock }).channel;
  const { id: whatsapp } = await connectGallabox(
    {
      db: t.db,
      secrets: new InMemorySecretStore(),
      clock,
      registry: w.runtime.registry,
      callbackBase: 'https://crm.example.test',
      channelFromCredentials: () => channel,
      openChannel: () => channel,
    },
    tenantId,
    {
      accountId: `acct-contract-${n}`,
      channelId: `chan-contract-${n}`,
      apiKey: 'synthetic-key',
      apiSecret: 'synthetic-secret',
      displayPhone: '+971 4 000 0000',
    },
  );
  await insert('inbound.connection_location', { connection_id: whatsapp, location_id: location });
  await insert('inbound.whatsapp_template', {
    connection_id: whatsapp,
    template_name: `synthetic_${n}`,
    language: 'en',
    meta_category: 'UTILITY',
    platform_category: 'transactional',
  });
  const waRequest = await insert('inbound.connection_request', {
    kind: 'pause',
    connection_id: whatsapp,
    idempotency_key: uuidv7(),
    requested_by_membership: adminMembershipId,
    created_at: now,
    updated_at: now,
  });
  const pageRoute = await t.db.withConnector(tenantId, (tx) => connectRoute(tx, 'meta_leadgen', `17200${n}`));
  const page = await insert('inbound.meta_page_connection', {
    route_id: pageRoute,
    page_id: `17200${n}`,
    page_name: `Synthetic page ${country}`,
    secret_ref: `page-ref-${n}`,
  });
  const pageRequest = await insert('inbound.meta_page_request', {
    kind: 'pause',
    connection_id: page,
    idempotency_key: uuidv7(),
    created_at: now,
    updated_at: now,
  });
  await insert('inbound.form_question', {
    route_id: pageRoute,
    form_id: '2310001',
    field_key: 'treatment',
    label: `Which treatment ${country}?`,
    question_type: 'CUSTOM',
    first_seen_at: now,
    last_seen_at: now,
  });
  const form = await insert('inbound.hosted_form', {
    form_key: `synthetic-form-${n}`,
    allowed_origins: ['https://clinic.example.com'],
  });
  // M16-05c: one incoming webhook per clinic, with a test it kept (so its last-test answers), and one stuck delivery of it
  const leadSource = (
    await addLeadSource(root, tenantId, location, {
      tag: `contract${n}`,
      status: 'paused',
      over: { test_fields: [{ path: 'contact.phone', type: 'text' }], test_at: now },
    })
  ).id;
  const webhookEntry = await insert('inbound.inbox', {
    lead_source_id: leadSource,
    system: 'lead_webhook',
    vendor_event_id: `contract-webhook-${n}`,
    event_type: 'lead',
    source: 'webhook',
    received_at: new Date(now.getTime() - 3_600_000),
  });

  await insert('inbound.inbox', {
    route_id: pageRoute,
    system: 'meta_leadgen',
    vendor_event_id: `94200${n}`,
    event_type: 'leadgen',
    received_at: new Date(now.getTime() - 3_600_000),
  });
  const types = { type_code: 'reminder', created_at: now, updated_at: now };
  await root.query('delete from platform.notification_type where tenant_id = $1 and type_code = $2', [
    tenantId,
    types.type_code,
  ]);
  await insert('platform.notification_type', { ...types, workflow_id: workflow });
  await insert('platform.notification_type_location', { type_code: 'reminder', location_id: location });
  await insert('platform.tenant_ip_allowlist', { cidr: `127.0.0.${n}/32`, label: `Office ${country}` });
  await insert('platform.tenant_ip_allowlist', { cidr: '127.0.0.0/8', label: `Desk ${country}` });
  await insert('platform.tenant_bundle', {
    term_months: 12,
    starts_on: '2026-12-01',
    ends_on: '2027-12-01',
    payment_state: 'recorded_paid',
    recorded_at: now,
    recorded_by: 'operator',
  });
  await root.query(
    `update platform.booking_attendee set overbooked = true, overbook_reason = 'synthetic'
      where tenant_id = $1 and booking_id = $2`,
    [tenantId, booking],
  );
  const person = await one(
    `select identity_id from iam.membership where tenant_id = $1 and id = '${adminMembershipId}'`,
  );
  await root.query(
    `insert into iam.identity_credential (identity_id, kind, status, secret_ciphertext, confirmed_at)
     values ($1, 'totp', 'active', $2, $3)`,
    [person, randomBytes(48), now],
  );
  await root.query(
    `insert into iam.identity_credential (identity_id, kind, status, credential_id, public_key, sign_count, confirmed_at)
     values ($1, 'passkey', 'active', $2, $2, 0, $3)`,
    [person, randomBytes(32), now],
  );
  const endpoint = await insert('platform.webhook_endpoint', {
    id: uuidv7(),
    service_client_id: client.id,
    name: `Synthetic endpoint ${country}`,
    url: 'https://hooks.example.com/',
    host: 'hooks.example.com',
    signature_scheme: 'v2a',
    state_changed_at: now,
    created_at: now,
    updated_at: now,
  });
  await insert('platform.webhook_subscription', {
    endpoint_id: endpoint,
    resource_type: 'contact',
    change_type: 'updated',
  });
  const keyId = uuidv7();
  await insert('platform.webhook_key', {
    id: keyId,
    endpoint_id: endpoint,
    signature_scheme: 'v2a',
    public_key: `whpk_${randomBytes(32).toString('base64')}`,
    secret_ref: `sec_webhook_key_${keyId.replaceAll('-', '')}`,
    created_at: now,
  });
  const delivery = await insert('platform.webhook_delivery', {
    id: uuidv7(),
    endpoint_id: endpoint,
    kind: 'ping',
    next_attempt_at: now,
    created_at: now,
  });

  const requested = await fetch(`${w.base}/v1/exports`, {
    method: 'POST',
    ...withSession(admin, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: '{}',
  });
  expect(requested.status, await requested.clone().text()).toBe(202);
  const exported = ((await requested.json()) as { id: string }).id;
  const worker = new WorkerPool(t.db, w.runtime.registry, clock, {
    pool: 'd',
    workerId: 'contract',
    concurrency: 4,
    holdsPermission: (tx, membershipId, permission, locationId) =>
      createAccess({
        tx,
        catalogue: w.permissions,
        actor: { kind: 'membership', id: membershipId },
        clock,
      }).can(permission, locationId ?? undefined),
  });
  const exportState = async () =>
    (await root.query('select state from platform.tenant_export where id = $1', [exported])).rows[0]?.state;
  for (let i = 0; i < 50 && (await exportState()) !== 'done'; i++) await worker.runOnce();
  expect(await exportState()).toBe('done');
  // the change feed answers an entry only once it has its number, and numbering waits for every open transaction of the
  // cluster, those of other test files too
  const deadline = Date.now() + 60_000;
  while ((await t.db.withTenant(tenantId, (tx) => sequence(tx, clock))).waiting > 0) {
    if (Date.now() > deadline) throw new Error('change feed entries are still waiting for a number');
    await new Promise((r) => setTimeout(r, 50));
  }

  // M16-12b part 1: a setting, a rule, a working connection and a refused result of the clinic, so the routes of ad results
  // name a record of the clinic (the rows are written as the owner, so the routes are what is tested)
  await insertSetting(root, tenantId, { platform: 'meta', mode: 'live' }, now);
  const adRule = await insertRule(root, tenantId, { event: 'lead_received', target: 'SyntheticLead' }, now);
  const adConnection = (await insertConnection(root, tenantId, { platform: 'meta', purpose: 'results' })).id;
  const adResult = await insertResult(
    root,
    tenantId,
    {
      inquiryId: inquiry,
      ruleId: adRule,
      state: 'refused',
      reason: 'platform_refused',
      providerCode: 'E100',
      attempts: 1,
    },
    now,
  );

  return {
    tenantId,
    adminMembershipId,
    admin,
    token,
    records: [
      ['/v1/ad-results/', { id: adResult }],
      ['/v1/ad-results/platforms/', { platform: 'meta' }],
      ['/v1/ad-results/rules/', { id: adRule }],
      ['/v1/ad-results/connections/', { id: adConnection }],
      ['/v1/ad-results/connections/meta/', { purpose: 'results' }],
      ['/v1/contacts/', { id: contact, tag_id: tag }],
      ['/v1/contacts/{id}/retention-holds', { id: other }],
      ['/v1/contact-tags/', { id: tag }],
      ['/v1/contact-merges/', { id: merge }],
      ['/v1/companies/', { id: company, contactId: contact }],
      ['/v1/inquiries/', { id: inquiry }],
      ['/v1/inquiries/bulk-jobs/', { id: bulk }],
      ['/v1/inquiry-settings/inactivity/changes/', { id: inactivity }],
      ['/v1/products/', { id: product }],
      ['/v1/inquiry-stages/', { id: stage }],
      ['/v1/inquiry-lost-reasons/', { id: reason }],
      ['/v1/inquiry-sources/', { id: source }],
      ['/v1/referrers/', { id: referrer }],
      ['/v1/members/', { id: adminMembershipId }],
      ['/v1/custom-field-definitions/', { id: field }],
      // M15-DEL1: the usage of one option of a choice field
      ['/v1/custom-field-definitions/{id}/options/', { id: choiceField, option_id: 'synthetic_option' }],
      ['/v1/roles/', { id: role }],
      ['/v1/tracking/websites/', { id: website }],
      ['/v1/tracking/url-values/', { name: 'synthetic_theme' }],
      ['/v1/tracking/value-maps/', { id: valueMap }],
      ['/v1/tracking/source-rules/', { id: sourceRule }],
      ['/v1/reports/campaigns/costs/', { id: campaignCost }],
      ['/v1/tasks/', { id: task }],
      ['/v1/conversations/', { id: conversation, messageId: mediaMessage }],
      ['/v1/deals/', { id: deal }],
      ['/v1/locations/', { id: location }],
      ['/v1/notification-types/', { code: 'reminder' }],
      // M15-IX group C: a provider and a job are codes every business has (its own AI set-up), not records
      ['/v1/ai/keys/', { provider: 'openai' }],
      ['/v1/ai/jobs/', { job: 'summary' }],
      ['/v1/workflows/', { id: workflow, version: '1', run_id: run }],
      ['/v1/exports/', { id: exported, name: 'manifest.json' }],
      ['/v1/service-clients/', { id: client.id }],
      ['/v1/webhook-endpoints/', { id: endpoint, delivery_id: delivery }],
      ['/v1/saved-views/', { id: view }],
      ['/v1/scheduling/services/', { id: service }],
      ['/v1/scheduling/resources/', { id: resource }],
      ['/v1/scheduling/resource-types/', { id: resourceType }],
      ['/v1/scheduling/locations/', { id: location }],
      ['/v1/bookings/', { id: booking }],
      ['/v1/integrations/unite/connections/', { id: unite }],
      ['/v1/integrations/whatsapp/connections/', { id: whatsapp }],
      ['/v1/integrations/whatsapp/requests/', { id: waRequest }],
      ['/v1/integrations/hosted-forms/', { id: form }],
      ['/v1/integrations/lead-sources/', { id: leadSource }],
      ['/v1/integrations/lead-attention/', { id: webhookEntry, inbox_id: webhookEntry }],
      // M15-L3/L4: the Lead log lists the same incoming-webhook entry (its id is the log's id)
      ['/v1/lead-log/', { id: webhookEntry }],
      ['/v1/integrations/lead-ads/routes/', { id: pageRoute, formId: '2310001' }],
      ['/v1/integrations/lead-ads/pages/', { id: page }],
      ['/v1/integrations/lead-ads/pages/requests/', { id: pageRequest }],
    ],
  };
}

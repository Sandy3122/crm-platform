// Structural isolation check on a migrated database (PADR-003, PADR-019, PADR-057 A4; release gate).
// Behavioural tests run as crm_app, which is always under RLS, so they cannot see a missing FORCE,
// an extra grant or a deviating policy. This reads the catalog instead.
//
//   DATABASE_URL=postgres://postgres@localhost:54318/crm_dev?host=/tmp node tools/checks/db-catalog.ts
import pg from 'pg';
import { loadLocalEnv } from '../env.ts';

export const STANDARD_POLICY = '(tenant_id = platform.current_tenant_id())';
const APP_ROLES = [
  'crm_app',
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_deleter',
  'crm_identity_remover',
] as const;
const SKIP_SCHEMAS = ['pg_catalog', 'information_schema', 'graphile_migrate', 'pg_toast'];

// Tables without tenant_id, each approved with a reason.
const NON_TENANT_TABLES: Record<string, string> = {
  'platform.tenant': 'the tenant registry itself; row-level policies below',
  'iam.identity':
    'global identity (PADR-010): issuer and subject only, no personal data; M17-15: when an operator blocked its sign-in (a time)',
  'iam.identity_email': 'sign-in address of a global identity (PADR-071): encrypted, found by HMAC only',
  'iam.identity_tenant':
    'which tenants a global identity may try at sign-in (PADR-071); an index, Membership decides',
  'iam.login_challenge': 'e-mail one-time codes before any tenant is chosen (PADR-071): code HMAC only',
  'iam.login_attempt':
    'sign-in request and failure counters before any tenant is chosen (PADR-071): hashes only',
  'iam.identity_credential':
    'second-factor credentials of a global identity (PADR-091 point 2): one factor works in every tenant the identity belongs to, same reasoning as iam.identity_email; sealed secret',
  'iam.webauthn_challenge':
    'single-use WebAuthn challenges of a global identity (PADR-091, M10-04c), bound to the session that opened them; random bytes only',
  'inbound.parked_notification':
    'unroutable notifications stored with identifiers only (PADR-045): no tenant data',
  'platform.plan':
    'the plan catalogue (PADR-097, M11-02): plan codes, limit values and override bounds; the same for every tenant, no tenant data',
  // M17-02 (PADR-102; the owner's standing permission for M17 of 2026-12-26): our own team, not a business's data
  'platform.operator':
    'our own operators (PADR-102, M17-02): role and state; the address sealed and found by HMAC only, like iam.identity_email',
  'platform.operator_session':
    'server-side operator sessions (PADR-102, M17-02): the HMAC of the cookie secret, times and an end reason; no tenant',
  'platform.operator_action':
    'the add-only activity log of operator actions (PADR-102, M17-02): codes, ids and times only, never personal data',
  // M17-09 (PADR-102): the daily operator mail runs once a day whatever the number of worker copies
  'platform.ops_daily_mail':
    'one row per daily operator mail and day (PADR-102, M17-09): a code, a date, counts and times; no tenant data',
  // M17-16/17 (PADR-102 point 11, 05f section 49; the owner's standing permission for M17): our own records of looking into
  // a business. They name a business by id (business_id, not tenant_id) because the business must never see them
  'platform.founder_look':
    'founder looks (05f section 49, M17-17): owner, business id, reason code, ticket, length and times; hidden from the business by design',
  'platform.operator_handoff':
    'one-time hand-off codes and the read-only CRM view sessions they become (PADR-102 point 11, M17-16): HMACs, ids and times only; ended (never deleted) when unused, idle or the business is deleted',
  'platform.operator_look_read':
    'the add-only log of every read in a founder look or support view (05f section 49 point 6): route template and uuids only',
  // M17-20/21 (PADR-102; the owner's standing permission for M17 of 2026-12-26): platform settings, keys, mail delivery
  'platform.platform_setting':
    'platform-wide numbers an owner sets in the operator console (M17-20): the sign-up daily limit; no business data',
  'platform.platform_key':
    'platform app keys in the secret store (M17-20): the opaque reference and change time only, never a value; no business data',
  'platform.mail_delivery':
    'system e-mail attempts (M17-21): kind, result, error code, business id and the HMAC of the address, never an address; 90 days',
  'platform.payment_provider_setting':
    'Razorpay and Stripe switches (PADR-097 amendment 1, M17-12): off by default, secret-store references only, no tenant',
  'platform.business_payment_provider':
    "an owner's choice of payment provider for one business (PADR-097 amendment 1, M17-12): a business id and a code",
  'platform.payment_link':
    'our row for each hosted payment link (PADR-097 amendment 1, M17-12): a callback finds the business here, never in the payload',
  'platform.payment_subscription':
    'our row for each automatic renewal (PADR-097 amendment 1, M17-13): provider ids, amount and state; no card data',
  'platform.payment_provider_event':
    'each signed provider callback once per provider event id (PADR-097 amendment 1, M17-12): ids and amount, never the payload',
  'platform.payment_attention':
    'payments that need a decision (PADR-097 point 6, M17-12/13): the decision-due list; never changes a business state',
  // M17-22 (PADR-102; the owner's standing permission for M17 of 2026-12-26)
  'platform.ops_notice':
    'notices our team shows to businesses (PADR-102, M17-22): plain text, a time window and an audience of plan codes, country codes or business ids; no personal data',
};

// Policies other than the standard one, each approved (PADR-003: deviations need approval).
type Approved = {
  table: string;
  policy: string;
  cmd: string;
  roles: string[];
  qual: string | null;
  check: string | null;
  /** false = restrictive (AND-ed with the other policies). Default true. */
  permissive?: boolean;
};
const APPROVED_POLICIES: Approved[] = [
  {
    table: 'platform.tenant',
    policy: 'tenant_self',
    cmd: '*',
    roles: ['public'],
    qual: '(id = platform.current_tenant_id())',
    check: null,
  },
  {
    table: 'platform.tenant',
    policy: 'dispatcher_runtime',
    cmd: 'r',
    roles: ['crm_dispatcher'],
    qual: 'true',
    check: null,
  },
  {
    table: 'platform.tenant',
    policy: 'provisioner_create',
    cmd: 'a',
    roles: ['crm_provisioner'],
    qual: null,
    check: "(state = 'provisioning'::text)",
  },
  {
    table: 'platform.tenant',
    policy: 'provisioner_read_own',
    cmd: 'r',
    roles: ['crm_provisioner'],
    qual: '(id = platform.current_tenant_id())',
    check: null,
  },
  {
    table: 'platform.tenant',
    policy: 'provisioner_lifecycle',
    cmd: 'w',
    roles: ['crm_provisioner'],
    qual: "((id = platform.current_tenant_id()) AND (state = ANY (ARRAY['provisioning'::text, 'active'::text, 'suspended'::text, 'offboarding'::text])))",
    check: "(state = ANY (ARRAY['active'::text, 'suspended'::text, 'offboarding'::text, 'deleted'::text]))",
    // M11-14: offboarding moves active/suspended -> offboarding -> deleted; the guard trigger allows only those pairs
    // must stay restrictive (tenant_self would otherwise allow any state change); the legal old -> new pairs of state
    // and mode are enforced by the tenant_lifecycle_guard trigger (M11-08, PADR-031)
    permissive: false,
  },
  {
    table: 'inbound.route',
    policy: 'router_read',
    cmd: 'r',
    roles: ['crm_router'],
    qual: 'true',
    check: null,
  },
  {
    // 05f 7.1 item 17 (owner-approved 2026-11-23): the public hosted-form route has no tenant in the request, so the
    // router reads a form by its key: identifiers, origins and limits only (ROUTER_COLUMNS), never an answer
    table: 'inbound.hosted_form',
    policy: 'router_read',
    cmd: 'r',
    roles: ['crm_router'],
    qual: 'true',
    check: null,
  },
  {
    // M16-03a (PADR-101; the owner's M16 instruction of 2026-12-24): the tracking script's request names no tenant, so the
    // router reads a website by its public key, as it reads a hosted form: identifiers and origins only (ROUTER_COLUMNS)
    table: 'inbound.website',
    policy: 'router_read',
    cmd: 'r',
    roles: ['crm_router'],
    qual: 'true',
    check: null,
  },
  {
    // M16-05 (PADR-101; the owner's M16 instruction of 2026-12-24): an incoming webhook names no tenant, so the router reads
    // a lead source by the public id in its address: identifiers and status only (ROUTER_COLUMNS), never a key or a value
    table: 'inbound.lead_source',
    policy: 'router_read',
    cmd: 'r',
    roles: ['crm_router'],
    qual: 'true',
    check: null,
  },
  {
    table: 'inbound.parked_notification',
    policy: 'router_write',
    cmd: 'a',
    roles: ['crm_router'],
    qual: null,
    check: 'true',
  },
  {
    table: 'inbound.parked_notification',
    policy: 'router_read',
    cmd: 'r',
    roles: ['crm_router'],
    qual: 'true',
    check: null,
  },
  {
    table: 'inbound.parked_notification',
    policy: 'router_update',
    cmd: 'w',
    roles: ['crm_router'],
    qual: 'true',
    check: null,
  },
  {
    table: 'platform.work_item',
    policy: 'dispatcher_discovery',
    cmd: 'r',
    roles: ['crm_dispatcher'],
    qual: 'true',
    check: null,
  },
  {
    table: 'platform.work_item',
    policy: 'dispatcher_claim',
    cmd: 'w',
    roles: ['crm_dispatcher'],
    qual: 'true',
    check: 'true',
  },
];

// Column privileges the dispatcher may hold, and nothing else anywhere (PADR-019 Stage 08).
const DISPATCHER_COLUMNS: Record<string, { select: string[]; update: string[] }> = {
  'platform.work_item': {
    select: [
      'id',
      'tenant_id',
      'kind',
      'pool',
      'priority',
      'ordering_key',
      'runs_in_maintenance',
      'runs_when_suspended',
      'runs_when_offboarding',
      'not_before',
      'drop_after',
      'state',
      'attempt',
      'lease_until',
      'claimed_at',
    ],
    update: ['state', 'attempt', 'claimed_by', 'claimed_at', 'lease_until'],
  },
  'platform.tenant': { select: ['id', 'state', 'mode'], update: [] },
};

// What the connection-setup role (crm_connector) may write: the route and the messaging connection, nothing else.
const CONNECTOR_WRITES: Record<string, string[]> = {
  'inbound.route': ['INSERT', 'UPDATE'],
  'inbound.whatsapp_connection': ['INSERT', 'UPDATE'],
  'inbound.meta_page_connection': ['INSERT', 'UPDATE'],
};

// The only columns of a connection table that crm_app may update (bookkeeping); crm_app never inserts one.
const APP_CONNECTION_COLUMNS: Record<string, string[]> = {
  'inbound.whatsapp_connection': ['last_event_at', 'silence_alert_open'],
  'inbound.meta_page_connection': ['default_location_id', 'last_success_at', 'health'],
};

// Column privileges the router may hold (PADR-053 A1: routing identifiers only, no personal data).
const ROUTER_COLUMNS: Record<string, { select: string[]; insert: string[]; update: string[] }> = {
  'inbound.route': {
    select: ['id', 'tenant_id', 'system', 'external_id', 'status'],
    insert: [],
    update: [],
  },
  'inbound.lead_source': { select: ['id', 'tenant_id', 'public_id', 'status'], insert: [], update: [] },
  'inbound.hosted_form': {
    select: [
      'id',
      'tenant_id',
      'form_key',
      'status',
      'allowed_origins',
      'rate_limit_per_minute',
      'rate_limit_per_source_per_minute',
    ],
    insert: [],
    update: [],
  },
  'inbound.website': {
    select: ['id', 'tenant_id', 'public_key', 'status', 'allowed_origins'],
    insert: [],
    update: [],
  },
  'inbound.parked_notification': {
    select: ['id', 'system', 'external_id', 'vendor_event_id', 'received_at', 'resolved', 'resolved_at'],
    insert: ['id', 'system', 'external_id', 'vendor_event_id', 'received_at', 'resolved', 'resolved_at'],
    update: ['resolved', 'resolved_at'],
  },
};

// Erasure role (PADR-029, M1-09; owner-approved 2026-11-06): reads only what it needs to find an erased person's
// consent records and unused contact points, and deletes exactly those. No table-level grant except DELETE here.
const ERASER_COLUMNS: Record<string, { select: string[]; delete: boolean }> = {
  'platform.erasure_ledger': { select: ['entity_type', 'record_id', 'related_ids'], delete: false },
  'contact.contact_point_link': { select: ['contact_point_id'], delete: false },
  'contact.consent': { select: ['id', 'contact_point_id', 'contact_id'], delete: true },
  // M16-11a: the erased person's "yes" or "no" to sharing results with ad platforms
  'contact.ad_sharing': { select: ['id', 'contact_id'], delete: true },
  // kind and value: the work turns a deleted point of the erased person into the number to clear from the inbound tables
  'contact.contact_point': { select: ['id', 'kind', 'value'], delete: true },
  'inbound.whatsapp_conversation': { select: ['contact_wa_id'], delete: true },
  'inbound.whatsapp_consent': { select: ['contact_wa_id'], delete: true },
};

// Offboarding deletion role (M11-14, owner-approved 2026-12-22): DELETE on every tenant table except the ones kept
// after a tenant is deleted, and nothing else anywhere: no table-level or column SELECT, INSERT or UPDATE, and no right
// on the shared iam tables (they have no row security, so a grant there would not be bounded to one tenant).
const DELETER_KEPT = [
  'platform.tenant_bundle',
  'platform.tenant_invoice',
  'platform.tenant_bundle_payment',
  'platform.retention_hold',
  'platform.tenant_offboarding_event',
];

// Removal of unused sign-ins (M12-09; the owner decided on 2026-12-22 to build it; these lines were shown to the owner in the
// session chat on 2026-12-23, with no separate answer): the only role that deletes an identity or a sign-in link.
// It reads ids, the issuer and the tenant's state, never an address; what it may delete is bounded by two triggers and the
// foreign keys (test/unused-identities.test.ts).
const IDENTITY_REMOVER: Record<string, { select: string[]; delete: boolean }> = {
  'iam.identity': { select: ['id', 'issuer'], delete: true },
  'iam.identity_tenant': { select: ['identity_id', 'sign_in_tenant'], delete: true },
  'platform.tenant': { select: ['id', 'state'], delete: false },
};

// Append-only for the application: no UPDATE or DELETE (PADR-030 Stage 03, PADR-042).
const APPEND_ONLY = [
  'contact.consent', // M1-04, 05f §7.1 #11: consent is append-only; only the erasure role deletes (M1-09)
  'contact.ad_sharing', // M16-11a: a person's choice on sharing results with ad platforms, as consent
  'platform.erasure_ledger', // M1-08: the erasure decision, ids only
  'platform.erasure_fingerprint', // M1-08: blocks re-import of an erased person's phones and e-mails
  'platform.audit_log',
  'platform.business_event',
  // 'platform.workflow_action_log' is NOT here: never rewritten (no UPDATE) but the retention pruner deletes it
  // with its run at 13 months; see UPDATE_ONLY_FORBIDDEN below (PADR-084, owner approval 2026-11-29)
  'platform.inquiry_link', // S17-14: how an Inquiry was linked, never rewritten
  'platform.referral_close', // S17-14: a closed referral month is never rewritten
  'inbound.whatsapp_consent', // PADR-048: consent is append-only evidence
  'platform.tenant_offboarding_event', // M11-14: the record of each offboarding step, never rewritten
  'platform.operator_action', // M17-02 (PADR-102): the operator activity log; a trigger also refuses every role
  // M17-17 (05f section 49 point 6): the look read log; a trigger also refuses every role. One column grant: path_ids, which
  // the trigger lets offboarding (step 5) empty for the business being deleted, and nothing else
  'platform.operator_look_read',
  // M17-12: the payment callback log; no table UPDATE or DELETE (its work item writes the outcome once through a column
  // grant, and a trigger refuses every other change and every delete, whatever the role)
  'platform.payment_provider_event',
];

// Never rewritten (no UPDATE for crm_app) but deleted by a retention pruner, so DELETE is allowed (PADR-084).
const NO_UPDATE = [
  'platform.workflow_action_log', // S17-13: what a workflow did; goes with its run at 13 months (M6-11)
  'platform.mail_delivery', // M17-21: a system e-mail attempt, never rewritten; the recorder deletes rows after 90 days
  // M6-03: a published workflow version is never rewritten; PADR-107 (owner approval 2026-12-31): it is deleted only with
  // its automation, when the business deletes that automation
  'platform.workflow_version',
];

// Unique indexes that are intentionally global (no tenant_id) on tenant tables (PADR-045: global uniqueness).
const APPROVED_GLOBAL_UNIQUES: string[] = [
  'inbound.route_active_unique', // only one tenant can connect a given external_id (criterion c)
];

// Roles: no superuser, BYPASSRLS, role creation, memberships or ownership for application roles.
async function roleProblems(db: pg.Client, appRoles: string[], ownerRole?: string): Promise<string[]> {
  const out: string[] = [];
  const fail = (m: string) => out.push(m);
  const all = ownerRole ? [...appRoles, ownerRole] : appRoles;
  const roles = (
    await db.query<{
      name: string;
      superuser: boolean;
      bypass: boolean;
      createrole: boolean;
      createdb: boolean;
      memberof: string[];
    }>(
      `select r.rolname as name, r.rolsuper as superuser, r.rolbypassrls as bypass, r.rolcreaterole as createrole,
              r.rolcreatedb as createdb,
              array(select pg_get_userbyid(m.roleid) from pg_auth_members m where m.member = r.oid)::text[] as memberof
         from pg_roles r where r.rolname = any($1)`,
      [all],
    )
  ).rows;
  for (const name of all) {
    const r = roles.find((x) => x.name === name);
    if (!r) {
      fail(`role ${name} missing`);
      continue;
    }
    if (r.superuser || r.bypass || r.createrole) fail(`role ${name}: superuser, BYPASSRLS or CREATEROLE`);
    if (r.memberof.length) fail(`role ${name}: member of ${r.memberof.join(', ')}`);
    if (name !== ownerRole && r.createdb) fail(`role ${name}: CREATEDB`);
  }
  const owned = await db.query(
    `select c.relname from pg_class c where pg_get_userbyid(c.relowner) = any($1)
      union all select n.nspname from pg_namespace n where pg_get_userbyid(n.nspowner) = any($1)
      union all select p.proname from pg_proc p where pg_get_userbyid(p.proowner) = any($1)`,
    [appRoles],
  );
  if (owned.rowCount) fail(`application roles own objects: ${owned.rows.map((r) => r.relname).join(', ')}`);
  return out;
}

/** Role checks on any set of roles (tests use throwaway roles instead of altering shared ones). */
export async function checkRoles(databaseUrl: string, appRoles: string[]): Promise<string[]> {
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    return await roleProblems(db, appRoles);
  } finally {
    await db.end();
  }
}

export async function checkCatalog(databaseUrl: string): Promise<string[]> {
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  const problems: string[] = [];
  const fail = (m: string) => problems.push(m);
  try {
    const tables = (
      await db.query<{ oid: number; name: string; rls: boolean; force: boolean; owner: string }>(
        `select c.oid, n.nspname || '.' || c.relname as name, c.relrowsecurity as rls,
                c.relforcerowsecurity as force, pg_get_userbyid(c.relowner) as owner
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r', 'p') and n.nspname <> all($1) order by 1`,
        [SKIP_SCHEMAS],
      )
    ).rows;

    for (const t of tables) {
      if (t.name.startsWith('public.')) fail(`${t.name}: tables in schema public are not allowed`);
      if (t.owner !== 'crm_owner') fail(`${t.name}: owned by ${t.owner}, expected crm_owner`);

      const tenantCol = (
        await db.query<{ notnull: boolean; def: string | null }>(
          `select a.attnotnull as notnull, pg_get_expr(d.adbin, d.adrelid) as def
             from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
            where a.attrelid = $1 and a.attname = 'tenant_id' and not a.attisdropped`,
          [t.oid],
        )
      ).rows[0];

      const policies = (
        await db.query<{
          policy: string;
          cmd: string;
          permissive: boolean;
          roles: string[];
          qual: string | null;
          check: string | null;
        }>(
          `select p.polname as policy, p.polcmd as cmd, p.polpermissive as permissive,
                  array(select case when r = 0 then 'public' else pg_get_userbyid(r) end
                          from unnest(p.polroles) r order by 1)::text[] as roles,
                  pg_get_expr(p.polqual, p.polrelid) as qual, pg_get_expr(p.polwithcheck, p.polrelid) as check
             from pg_policy p where p.polrelid = $1 order by 1`,
          [t.oid],
        )
      ).rows;

      if (!tenantCol) {
        if (!(t.name in NON_TENANT_TABLES))
          fail(`${t.name}: no tenant_id and not an approved platform table`);
      } else {
        if (!t.rls) fail(`${t.name}: row level security not enabled`);
        if (!t.force) fail(`${t.name}: FORCE row level security missing`);
        if (!tenantCol.notnull) fail(`${t.name}: tenant_id must be NOT NULL`);
        if (tenantCol.def !== 'platform.current_tenant_id()') {
          fail(`${t.name}: tenant_id default must be platform.current_tenant_id(), found ${tenantCol.def}`);
        }
        const std = policies.find((p) => p.policy === 'tenant_isolation');
        if (!std) fail(`${t.name}: standard policy tenant_isolation missing`);
        else if (
          std.cmd !== '*' ||
          !std.permissive ||
          std.roles.join() !== 'public' ||
          std.qual !== STANDARD_POLICY ||
          std.check !== null
        ) {
          fail(`${t.name}: tenant_isolation deviates from the standard form (${JSON.stringify(std)})`);
        }
        // unique constraints are per tenant, except a primary key on a single uuid id
        const uniques = (
          await db.query<{ name: string; cols: string[]; primary: boolean }>(
            `select i.indexrelid::regclass::text as name, i.indisprimary as primary,
                    array(select a.attname from unnest(i.indkey) k join pg_attribute a
                            on a.attrelid = i.indrelid and a.attnum = k)::text[] as cols
               from pg_index i where i.indrelid = $1 and i.indisunique`,
            [t.oid],
          )
        ).rows;
        for (const u of uniques) {
          const pkOnId = u.primary && u.cols.length === 1 && u.cols[0] === 'id';
          if (!pkOnId && !u.cols.includes('tenant_id') && !APPROVED_GLOBAL_UNIQUES.includes(u.name))
            fail(`${t.name}: unique index ${u.name} does not include tenant_id`);
        }
      }

      for (const p of policies) {
        if (tenantCol && p.policy === 'tenant_isolation') continue;
        const ok = APPROVED_POLICIES.some(
          (a) =>
            a.table === t.name &&
            a.policy === p.policy &&
            a.cmd === p.cmd &&
            a.roles.join() === p.roles.join() &&
            a.qual === p.qual &&
            a.check === p.check &&
            p.permissive === (a.permissive ?? true),
        );
        if (!ok) fail(`${t.name}: policy ${p.policy} is not on the approved list (${JSON.stringify(p)})`);
      }
      if (t.name in NON_TENANT_TABLES && t.rls && !t.force) fail(`${t.name}: RLS enabled without FORCE`);
    }

    problems.push(...(await roleProblems(db, [...APP_ROLES], 'crm_owner')));

    const schemas = (
      await db.query<{ nspname: string }>(
        `select nspname from pg_namespace where nspname <> all($1) and nspname not like 'pg_%'`,
        [SKIP_SCHEMAS],
      )
    ).rows.map((r) => r.nspname);
    for (const role of APP_ROLES) {
      for (const s of schemas) {
        const can = (await db.query(`select has_schema_privilege($1, $2, 'CREATE') as c`, [role, s])).rows[0]
          .c;
        if (can) fail(`role ${role} can CREATE in schema ${s}`);
      }
    }

    // Table and column privileges.
    for (const t of tables) {
      const tableId = t.name;
      for (const role of APP_ROLES) {
        for (const priv of ['TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          const has = (
            await db.query(`select has_table_privilege($1, $2::regclass, $3) as h`, [role, tableId, priv])
          ).rows[0].h;
          if (has) fail(`${tableId}: ${role} has ${priv}`);
        }
      }
      if (APPEND_ONLY.includes(tableId)) {
        for (const priv of ['UPDATE', 'DELETE']) {
          const has = (
            await db.query(`select has_table_privilege('crm_app', $1::regclass, $2) as h`, [tableId, priv])
          ).rows[0].h;
          if (has) fail(`${tableId}: crm_app has ${priv} on an append-only table`);
        }
      }
      if (NO_UPDATE.includes(tableId)) {
        const has = (
          await db.query(`select has_table_privilege('crm_app', $1::regclass, 'UPDATE') as h`, [tableId])
        ).rows[0].h;
        if (has) fail(`${tableId}: crm_app has UPDATE on a never-rewritten table`);
      }
      // routing table writes (PADR-081, 05f 514, owner-approved 2026-11-21): only crm_connector may insert or update a
      // route; crm_app and every other role may not. crm_connector may touch only the listed tables.
      for (const role of APP_ROLES) {
        for (const priv of ['INSERT', 'UPDATE', 'DELETE']) {
          if (role === 'crm_deleter') continue; // its own rule below
          const has = (
            await db.query(
              `select has_table_privilege($1, $2::regclass, $3)
                      or ($3 <> 'DELETE' and has_any_column_privilege($1, $2::regclass, $3)) as h`,
              [role, tableId, priv],
            )
          ).rows[0].h;
          const allowed = role === 'crm_connector' && CONNECTOR_WRITES[tableId]?.includes(priv);
          if (tableId === 'inbound.route' && has && !allowed)
            fail(`${tableId}: ${role} has ${priv} (only crm_connector may write routes)`);
          if (role === 'crm_connector' && has && !CONNECTOR_WRITES[tableId]?.includes(priv))
            fail(`${tableId}: crm_connector has ${priv} outside its approved list`);
          // a connection table (not the route, which has its own rule above): no other role inserts or deletes, and
          // only crm_app updates, and then only the bookkeeping columns checked below (isolation audit M2, 2026-11-26)
          if (
            CONNECTOR_WRITES[tableId] &&
            tableId !== 'inbound.route' &&
            role !== 'crm_connector' &&
            has &&
            !(role === 'crm_app' && priv === 'UPDATE' && APP_CONNECTION_COLUMNS[tableId])
          )
            fail(`${tableId}: ${role} has ${priv} (only crm_connector writes connections)`);
        }
      }
      // the messaging connection (PADR-081) and the Meta Page connection (M5-04): crm_app may not insert, and may
      // update only the listed bookkeeping columns (never the status or the secret reference)
      const appUpdatable = APP_CONNECTION_COLUMNS[tableId];
      if (appUpdatable) {
        const ins = (
          await db.query(`select has_any_column_privilege('crm_app', $1::regclass, 'INSERT') as h`, [tableId])
        ).rows[0].h;
        if (ins) fail(`${tableId}: crm_app has INSERT (only crm_connector may write connections)`);
        const upd = (
          await db.query<{ attname: string }>(
            `select a.attname from pg_attribute a
              where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
                and has_column_privilege('crm_app', a.attrelid, a.attnum, 'UPDATE')
                and a.attname <> all($2)`,
            [tableId, appUpdatable],
          )
        ).rows;
        for (const c of upd)
          fail(`${tableId}.${c.attname}: crm_app has UPDATE (only crm_connector may write connections)`);
      }
      // dispatcher: nothing at table level; only the listed columns
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        const acl = (
          await db.query(
            `select exists (select 1 from pg_class c, aclexplode(c.relacl) a
                             where c.oid = $1::regclass and a.grantee = 'crm_dispatcher'::regrole and a.privilege_type = $2) as h`,
            [tableId, priv],
          )
        ).rows[0].h;
        if (acl) fail(`${tableId}: crm_dispatcher has table-level ${priv}`);
      }
      const cols = (
        await db.query<{ attname: string; sel: boolean; upd: boolean; ins: boolean }>(
          `select a.attname, has_column_privilege('crm_dispatcher', a.attrelid, a.attnum, 'SELECT') as sel,
                  has_column_privilege('crm_dispatcher', a.attrelid, a.attnum, 'UPDATE') as upd,
                  has_column_privilege('crm_dispatcher', a.attrelid, a.attnum, 'INSERT') as ins
             from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped`,
          [tableId],
        )
      ).rows;
      const allowed = DISPATCHER_COLUMNS[tableId] ?? { select: [], update: [] };
      for (const c of cols) {
        if (c.sel !== allowed.select.includes(c.attname))
          fail(`${tableId}.${c.attname}: crm_dispatcher SELECT=${c.sel}`);
        if (c.upd !== allowed.update.includes(c.attname))
          fail(`${tableId}.${c.attname}: crm_dispatcher UPDATE=${c.upd}`);
        if (c.ins) fail(`${tableId}.${c.attname}: crm_dispatcher INSERT`);
      }
      // router: only routing identifiers, no personal data (A1)
      const routerCols = (
        await db.query<{ attname: string; sel: boolean; upd: boolean; ins: boolean }>(
          `select a.attname, has_column_privilege('crm_router', a.attrelid, a.attnum, 'SELECT') as sel,
                  has_column_privilege('crm_router', a.attrelid, a.attnum, 'UPDATE') as upd,
                  has_column_privilege('crm_router', a.attrelid, a.attnum, 'INSERT') as ins
             from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped`,
          [tableId],
        )
      ).rows;
      const routerAllowed = ROUTER_COLUMNS[tableId] ?? { select: [], insert: [], update: [] };
      for (const c of routerCols) {
        if (c.sel !== routerAllowed.select.includes(c.attname))
          fail(`${tableId}.${c.attname}: crm_router SELECT=${c.sel}`);
        if (c.upd !== routerAllowed.update.includes(c.attname))
          fail(`${tableId}.${c.attname}: crm_router UPDATE=${c.upd}`);
        if (c.ins !== routerAllowed.insert.includes(c.attname))
          fail(`${tableId}.${c.attname}: crm_router INSERT=${c.ins}`);
      }
      // eraser: only the listed columns, never insert or update, DELETE only where listed
      for (const priv of ['SELECT', 'INSERT', 'UPDATE']) {
        const acl = (
          await db.query(
            `select exists (select 1 from pg_class c, aclexplode(c.relacl) a
                             where c.oid = $1::regclass and a.grantee = 'crm_eraser'::regrole and a.privilege_type = $2) as h`,
            [tableId, priv],
          )
        ).rows[0].h;
        if (acl) fail(`${tableId}: crm_eraser has table-level ${priv}`);
      }
      const eraserAllowed = ERASER_COLUMNS[tableId] ?? { select: [], delete: false };
      const eraserDelete = (
        await db.query(`select has_table_privilege('crm_eraser', $1::regclass, 'DELETE') as h`, [tableId])
      ).rows[0].h;
      if (eraserDelete !== eraserAllowed.delete) fail(`${tableId}: crm_eraser DELETE=${eraserDelete}`);
      const eraserCols = (
        await db.query<{ attname: string; sel: boolean; upd: boolean; ins: boolean }>(
          `select a.attname, has_column_privilege('crm_eraser', a.attrelid, a.attnum, 'SELECT') as sel,
                  has_column_privilege('crm_eraser', a.attrelid, a.attnum, 'UPDATE') as upd,
                  has_column_privilege('crm_eraser', a.attrelid, a.attnum, 'INSERT') as ins
             from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped`,
          [tableId],
        )
      ).rows;
      for (const c of eraserCols) {
        if (c.sel !== eraserAllowed.select.includes(c.attname))
          fail(`${tableId}.${c.attname}: crm_eraser SELECT=${c.sel}`);
        if (c.upd) fail(`${tableId}.${c.attname}: crm_eraser UPDATE`);
        if (c.ins) fail(`${tableId}.${c.attname}: crm_eraser INSERT`);
      }
      // deleter: DELETE exactly on the tenant tables that are not kept, nothing else (M11-14)
      for (const priv of ['SELECT', 'INSERT', 'UPDATE']) {
        const any = (
          await db.query(`select has_any_column_privilege('crm_deleter', $1::regclass, $2) as h`, [
            tableId,
            priv,
          ])
        ).rows[0].h;
        if (any) fail(`${tableId}: crm_deleter has ${priv}`);
      }
      const hasTenantId = (
        await db.query(
          `select exists (select 1 from pg_attribute where attrelid = $1::regclass and attname = 'tenant_id'
                            and not attisdropped) as h`,
          [tableId],
        )
      ).rows[0].h;
      const deleterShould = hasTenantId && !DELETER_KEPT.includes(tableId);
      const deleterDelete = (
        await db.query(`select has_table_privilege('crm_deleter', $1::regclass, 'DELETE') as h`, [tableId])
      ).rows[0].h;
      if (deleterDelete !== deleterShould) fail(`${tableId}: crm_deleter DELETE=${deleterDelete}`);
      // identity remover: only the listed columns, DELETE only where listed, never insert or update (M12-09)
      const removerAllowed = IDENTITY_REMOVER[tableId] ?? { select: [], delete: false };
      const remover = (
        await db.query<{ del: boolean; ins: boolean; upd: boolean; sel: string[] }>(
          `select has_table_privilege('crm_identity_remover', $1::regclass, 'DELETE') as del,
                  has_any_column_privilege('crm_identity_remover', $1::regclass, 'INSERT') as ins,
                  has_any_column_privilege('crm_identity_remover', $1::regclass, 'UPDATE') as upd,
                  array(select a.attname from pg_attribute a
                         where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
                           and has_column_privilege('crm_identity_remover', a.attrelid, a.attnum, 'SELECT')
                         order by a.attname)::text[] as sel`,
          [tableId],
        )
      ).rows[0];
      if (remover?.del !== removerAllowed.delete)
        fail(`${tableId}: crm_identity_remover DELETE=${remover?.del}`);
      if (remover?.ins || remover?.upd) fail(`${tableId}: crm_identity_remover has INSERT or UPDATE`);
      if (remover?.sel.join() !== [...removerAllowed.select].sort().join())
        fail(`${tableId}: crm_identity_remover SELECT=${remover?.sel.join()}`);
      // provisioner creates rows but never reads tenant data. platform.plan is the plan catalogue (PADR-097), not
      // tenant data: the override guard on platform.tenant_plan reads it as the writer.
      if (t.name !== 'platform.tenant' && t.name !== 'iam.identity' && t.name !== 'platform.plan') {
        const reads = (
          await db.query(
            `select bool_or(has_column_privilege('crm_provisioner', a.attrelid, a.attnum, 'SELECT')) as r
               from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped`,
            [tableId],
          )
        ).rows[0].r;
        if (reads) fail(`${tableId}: crm_provisioner can read tenant data`);
      }
    }

    // The tenant-context function itself (every policy depends on it).
    const fn = (
      await db.query<{ src: string; volatile: string; secdef: boolean }>(
        `select p.prosrc as src, p.provolatile as volatile, p.prosecdef as secdef
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'platform' and p.proname = 'current_tenant_id'`,
      )
    ).rows[0];
    const expected = "select nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid";
    if (!fn || fn.src.trim() !== expected || fn.volatile !== 's' || fn.secdef) {
      fail(`platform.current_tenant_id() differs from the reviewed definition`);
    }
    const secdef = await db.query(
      `select n.nspname || '.' || p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.prosecdef and n.nspname <> all($1)`,
      [SKIP_SCHEMAS],
    );
    for (const r of secdef.rows) fail(`${r.f}: SECURITY DEFINER functions are not allowed`);

    // Published read views (PADR-034) must run as the caller, so row level security of the tables beneath applies.
    const readViews = await db.query<{ name: string; options: string[] | null }>(
      `select n.nspname || '.' || c.relname as name, c.reloptions as options
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'v' and n.nspname = 'platform' and c.relname like 'rv\\_%' order by 1`,
    );
    for (const v of readViews.rows) {
      const invoker = (v.options ?? []).some((o) =>
        ['security_invoker=true', 'security_invoker=on'].includes(o.toLowerCase()),
      );
      if (!invoker) fail(`${v.name}: published read view without security_invoker = true`);
    }
  } finally {
    await db.end();
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadLocalEnv();
  let url = process.env.CATALOG_DATABASE_URL;
  if (!url && process.env.ROOT_DATABASE_URL) {
    const u = new URL(process.env.ROOT_DATABASE_URL);
    u.pathname = '/crm_dev';
    url = u.toString();
  }
  if (!url) throw new Error('CATALOG_DATABASE_URL or ROOT_DATABASE_URL is required');
  const problems = await checkCatalog(url);
  for (const p of problems) console.log(`FAIL  ${p}`);
  console.log(problems.length ? `db-catalog: ${problems.length} problem(s)` : 'db-catalog: OK');
  process.exitCode = problems.length ? 1 : 0;
}

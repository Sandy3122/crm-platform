// M16-11b part 1: rows for the tests of the ad-result rules, settings and send record (storage only). Written from the plan
// (.local/m16-plans/m16-11-12a-plan.md, sections 4.2, 4.3, 6) before the code; synthetic data only.
//
// Rows are written as the database owner (a raw `postgres` client), so each case is exact and a table's own rules
// (rights, triggers) are not what the planting depends on; the tests that ARE about those rules go through the application role.
//
// Names this file ASSUMES from the plan (this file only, so a different name is a one-line change):
//   adresult.setting       (tenant_id, platform, mode, live_since, test_since, automation_stages, send_phone_hash, send_email_hash,
//                           slow_until, next_send_at, last_accepted_at, version, created_at, updated_at)
//   adresult.location_switch (tenant_id, platform, location_id, enabled, changed_at)
//   adresult.rule          (tenant_id, id, platform, channel, location_id, event, stage_id, target, wait_minutes, value_mode,
//                           value_amount, value_field_id, currency, enabled, on_since, version, created_at, updated_at)
//   adresult.ad_result     (tenant_id, id, inquiry_id, platform, channel, target, event, stage_id, rule_id, occurred_at, event_id,
//                           state, reason, provider_code, attempts, turn, next_attempt_at, lease_until, first_attempt_at,
//                           last_attempt_at, request_id, value_sent, currency_sent, correction, created_at, finished_at)
import type { Client } from 'pg';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  listStages,
} from '../../src/modules/inquiry/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import type { TenantTx } from '../../src/platform/db/index.ts';
import { createFieldDefinition } from '../../src/platform/fields/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import type { WorkRegistry } from '../../src/platform/work/index.ts';
import type { makeTenant, TestDb } from './db.ts';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
export type Platform = 'meta' | 'google';

export const FINAL_STATES = ['accepted', 'tested', 'refused', 'not_sent', 'unknown'] as const;
export const STATES = ['waiting', 'sending', 'checking', ...FINAL_STATES] as const;
export type State = (typeof STATES)[number];

/** the tables of the module, in the order of the plan */
export const TABLES = [
  'adresult.setting',
  'adresult.location_switch',
  'adresult.rule',
  'adresult.ad_result',
] as const;
/** the entities of the export (plan section 6) */
export const ENTITIES = {
  'adresult.setting': 'ad_result_settings',
  'adresult.location_switch': 'ad_result_location_switches',
  'adresult.rule': 'ad_result_rules',
  'adresult.ad_result': 'ad_results',
} as const;

let seq = 0;
/** letters only: a run of seven digits looks like a phone number and is refused */
export const word = (n = ++seq): string =>
  Array.from(String(n), (d) => 'abcdefghij'.charAt(Number(d))).join('') + 'x';
export const hex64 = (): string => `${uuidv7().replace(/-/g, '')}${uuidv7().replace(/-/g, '')}`.slice(0, 64);

export interface World {
  tn: Tenant;
  locationId: string;
  /** a second Location of the same business */
  location2: string;
  stages: Record<string, string>;
  /** a normal number field of the business's leads */
  fieldId: string;
  /** a business's second field, for the case of a rule that names a field */
  field2: string;
}

const catalogue = buildPermissionCatalogue();
const ctxOf = (tx: TenantTx, clock: TestClock, registry: WorkRegistry): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

/** a business with the lead setup, its stages, a second Location and two number fields of its leads */
export async function world(
  t: TestDb,
  pg: Client,
  clock: TestClock,
  registry: WorkRegistry,
  tn: Tenant,
): Promise<World> {
  await t.db.withTenant(tn.tenantId, (tx) => ensureInquirySetup(ctxOf(tx, clock, registry)));
  const stages: Record<string, string> = {};
  const fields: string[] = [];
  await t.db.withTenant(tn.tenantId, async (tx) => {
    for (const s of await listStages(tx)) stages[s.key] = s.id;
    for (const key of [`value_${word()}`, `value_${word()}`])
      fields.push(
        (
          await createFieldDefinition(
            tx,
            clock,
            catalogue,
            { actorType: 'system', actorId: null, correlationId: uuidv7() },
            {
              entityType: 'inquiry',
              key,
              label: key,
              type: 'number',
              permission: null,
              filterable: true,
            } as never,
          )
        ).id,
      );
  });
  const location2 = (
    await pg.query(
      `insert into platform.location (tenant_id, name, country_code, time_zone, phone_country)
       values ($1, 'Second site', 'AE', 'Asia/Dubai', 'AE') returning id`,
      [tn.tenantId],
    )
  ).rows[0].id as string;
  return {
    tn,
    locationId: tn.locationIds[0] as string,
    location2,
    stages,
    fieldId: fields[0] as string,
    field2: fields[1] as string,
  };
}

/** a lead through the real commands (it gets a result seed at once); answers the lead's id and its person's id */
export async function lead(
  t: TestDb,
  clock: TestClock,
  registry: WorkRegistry,
  w: World,
  name = 'Ad Result Lead',
): Promise<{ id: string; contactId: string }> {
  return t.db.withTenant(w.tn.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx, clock, registry) as ContactCtx, {
      name: `${name} ${word()}`,
      locationId: w.locationId,
    });
    const i = await createInquiry(ctxOf(tx, clock, registry), { contactId: c.id, locationId: w.locationId });
    return { id: i.id, contactId: c.id };
  });
}

export interface RuleRow {
  id?: string;
  platform?: Platform;
  channel?: 'main' | 'whatsapp';
  locationId?: string | null;
  event?: 'lead_received' | 'stage_entered' | 'visit_booked' | 'visit_attended' | 'won';
  stageId?: string | null;
  target?: string;
  waitMinutes?: number;
  valueMode?: 'none' | 'fixed' | 'field';
  valueAmount?: string | null;
  valueFieldId?: string | null;
  currency?: string | null;
  enabled?: boolean;
  onSince?: Date;
}
/** a rule, as the owner writes it (answers its id). Default: a "lead received" rule of Meta. */
export async function insertRule(
  pg: Client,
  tenantId: string,
  o: RuleRow = {},
  now = new Date(),
): Promise<string> {
  const id = o.id ?? uuidv7();
  await pg.query(
    `insert into adresult.rule (tenant_id, id, platform, channel, location_id, event, stage_id, target, wait_minutes,
                                value_mode, value_amount, value_field_id, currency, enabled, on_since, version, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1, $16, $16)`,
    [
      tenantId,
      id,
      o.platform ?? 'meta',
      o.channel ?? 'main',
      o.locationId ?? null,
      o.event ?? 'lead_received',
      o.stageId ?? null,
      o.target ?? 'Lead',
      o.waitMinutes ?? 0,
      o.valueMode ?? 'none',
      o.valueAmount ?? null,
      o.valueFieldId ?? null,
      o.currency ?? null,
      o.enabled ?? true,
      o.onSince ?? now,
      now,
    ],
  );
  return id;
}

export interface ResultRow {
  id?: string;
  inquiryId: string;
  platform?: Platform;
  channel?: 'main' | 'whatsapp';
  target?: string;
  event?: RuleRow['event'];
  stageId?: string | null;
  ruleId?: string | null;
  occurredAt?: Date;
  eventId?: string | null;
  state?: State;
  reason?: string | null;
  attempts?: number;
  nextAttemptAt?: Date | null;
  leaseUntil?: Date | null;
  firstAttemptAt?: Date | null;
  requestId?: string | null;
  providerCode?: string | null;
  valueSent?: string | null;
  currencySent?: string | null;
  correction?: 'due' | 'sent' | 'failed' | null;
  finishedAt?: Date | null;
}
const NEEDS_REASON = ['refused', 'not_sent', 'unknown'];
/** a send record, as the owner writes it; the lease, the reason and the finishing time follow the state unless told */
export async function insertResult(
  pg: Client,
  tenantId: string,
  o: ResultRow,
  now = new Date(),
): Promise<string> {
  const id = o.id ?? uuidv7();
  const state = o.state ?? 'waiting';
  const final = (FINAL_STATES as readonly string[]).includes(state);
  await pg.query(
    `insert into adresult.ad_result (tenant_id, id, inquiry_id, platform, channel, target, event, stage_id, rule_id, occurred_at,
                                     event_id, state, reason, provider_code, attempts, next_attempt_at, lease_until, first_attempt_at,
                                     request_id, value_sent, currency_sent, correction, created_at, finished_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
    [
      tenantId,
      id,
      o.inquiryId,
      o.platform ?? 'meta',
      o.channel ?? 'main',
      o.target ?? 'Lead',
      o.event ?? 'lead_received',
      o.stageId ?? null,
      o.ruleId ?? null,
      o.occurredAt ?? now,
      o.eventId === undefined ? hex64() : o.eventId,
      state,
      o.reason === undefined ? (NEEDS_REASON.includes(state) ? 'switched_off' : null) : o.reason,
      o.providerCode ?? null,
      o.attempts ?? 0,
      o.nextAttemptAt === undefined ? (state === 'waiting' ? now : null) : o.nextAttemptAt,
      o.leaseUntil === undefined
        ? state === 'sending'
          ? new Date(now.getTime() + 5 * MINUTE)
          : null
        : o.leaseUntil,
      o.firstAttemptAt ?? null,
      o.requestId ?? null,
      o.valueSent ?? null,
      o.currencySent ?? null,
      o.correction ?? null,
      now,
      o.finishedAt === undefined ? (final ? now : null) : o.finishedAt,
    ],
  );
  return id;
}

export interface SettingRow {
  platform?: Platform;
  mode?: 'off' | 'test' | 'live';
  liveSince?: Date | null;
  testSince?: Date | null;
  automationStages?: boolean;
}
export async function insertSetting(
  pg: Client,
  tenantId: string,
  o: SettingRow = {},
  now = new Date(),
): Promise<void> {
  const mode = o.mode ?? 'off';
  await pg.query(
    `insert into adresult.setting (tenant_id, platform, mode, live_since, test_since, automation_stages, version, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 1, $7, $7)`,
    [
      tenantId,
      o.platform ?? 'meta',
      mode,
      o.liveSince === undefined ? (mode === 'live' ? now : null) : o.liveSince,
      o.testSince === undefined ? (mode === 'test' ? now : null) : o.testSince,
      o.automationStages ?? false,
      now,
    ],
  );
}

/** the error code of the database (or 'ok') */
export async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
export const DENIED = '42501';
export const FOREIGN_KEY = '23503';
export const UNIQUE = '23505';
export const CHECK = '23514';

export const rowsOf = async (
  pg: Client,
  table: string,
  tenantId: string,
): Promise<Record<string, unknown>[]> =>
  (await pg.query(`select * from ${table} where tenant_id = $1 order by 1, 2, 3`, [tenantId])).rows;

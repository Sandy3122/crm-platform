// M16-11b (plan 4.2): a business's rules "this event, then this platform event". Commands only (routes: M16-12b).
// - The event is one of five; a stage is the business's own (no code knows a stage name). The target is typed by the business
//   (the Meta event name, or Google's conversion action) and kept as typed, only trimmed. Two rules may share a target: the send
//   record is one per lead, platform and target, so the lead is still sent once.
// - `on_since` moves when the rule is switched on, or when its event, stage or target changes: nothing older is sent for it.
// - A stage that is retired, or a value field that is archived or purged, is never refused by this module: the rule then COUNTS AS
//   SWITCHED OFF and carries a warning (`stage_retired`, `value_field_gone`), until the business changes it. Every reader that decides
//   uses `rulesInForce`, so none can forget it. A Location is never removed by the product (its key holds).
// - A warning never blocks (product rule): `purchase_without_value` is only shown.
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { type FieldDefinition, getFieldDefinition } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { isCurrencyCode } from '../../platform/locale/index.ts';
import { listStages } from '../inquiry/index.ts';
import { locationExists } from './location.ts';
import {
  AD_RULE_EVENTS,
  AD_VALUE_MODES,
  type AdChannel,
  type AdPlatform,
  type AdResultCtx,
  type AdRuleEvent,
  type AdValueMode,
  isAdChannel,
  isAdPlatform,
} from './types.ts';

/** At most this many rules per business and platform, against runaway creation (a bound, not a plan limit). */
export const AD_RULES_MAX = 200;
export const AD_RULE_WAIT_MAX_MINUTES = 8_640;
export const AD_RULE_WAIT_DEFAULT_MINUTES = 1_440;
export const AD_RULE_TARGET_MAX = 200;
/** M16-13b (PADR-101 point 7): the events a Meta WhatsApp ad lead can be sent for */
export const AD_WHATSAPP_EVENTS: readonly AdRuleEvent[] = ['lead_received', 'stage_entered'];

/** What a rule shows beside it. The first two switch it off until the business changes it; the last is only a hint. */
export type AdRuleWarning = 'stage_retired' | 'value_field_gone' | 'purchase_without_value';
const SWITCHES_OFF: readonly AdRuleWarning[] = ['stage_retired', 'value_field_gone'];

export interface AdRule {
  id: string;
  platform: AdPlatform;
  channel: AdChannel;
  /** null: every Location */
  locationId: string | null;
  event: AdRuleEvent;
  stageId: string | null;
  target: string;
  waitMinutes: number;
  valueMode: AdValueMode;
  /** a decimal as text (`"250.00"`) */
  valueAmount: string | null;
  valueFieldId: string | null;
  currency: string | null;
  enabled: boolean;
  onSince: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  warnings: AdRuleWarning[];
  /** enabled and nothing it names is gone: the only rules that decide */
  inForce: boolean;
}

export interface AdRuleInput {
  platform: AdPlatform;
  channel?: AdChannel;
  locationId?: string | null;
  event: AdRuleEvent;
  stageId?: string | null;
  target: string;
  waitMinutes?: number;
  valueMode?: AdValueMode;
  valueAmount?: string | number | null;
  valueFieldId?: string | null;
  currency?: string | null;
  /** default true */
  enabled?: boolean;
}
export type AdRulePatch = Partial<Omit<AdRuleInput, 'platform'>>;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};
// control characters (C0, DEL, C1), never in a name a platform gets
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

type RuleRow = {
  id: string;
  platform: AdPlatform;
  channel: AdChannel;
  location_id: string | null;
  event: AdRuleEvent;
  stage_id: string | null;
  target: string;
  wait_minutes: number;
  value_mode: AdValueMode;
  value_amount: string | null;
  value_field_id: string | null;
  currency: string | null;
  enabled: boolean;
  on_since: Date | string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
};
const COLUMNS = [
  'id',
  'platform',
  'channel',
  'location_id',
  'event',
  'stage_id',
  'target',
  'wait_minutes',
  'value_mode',
  'value_amount',
  'value_field_id',
  'currency',
  'enabled',
  'on_since',
  'version',
  'created_at',
  'updated_at',
] as const;

type StageRecord = Awaited<ReturnType<typeof listStages>>[number];

/** What the rules name, read once for a list. */
interface Named {
  stages: Map<string, StageRecord>;
  fields: Map<string, FieldDefinition | undefined>;
}
async function namedBy(tx: TenantTx, rows: readonly RuleRow[]): Promise<Named> {
  const stages = new Map((await listStages(tx)).map((s) => [s.id, s]));
  const fields = new Map<string, FieldDefinition | undefined>();
  for (const id of new Set(rows.flatMap((r) => (r.value_field_id ? [r.value_field_id] : []))))
    fields.set(id, await getFieldDefinition(tx, id));
  return { stages, fields };
}

const toRule = (r: RuleRow, n: Named): AdRule => {
  const warnings: AdRuleWarning[] = [];
  if (r.stage_id && n.stages.get(r.stage_id)?.retiredAt) warnings.push('stage_retired');
  if (r.value_field_id && n.fields.get(r.value_field_id)?.status !== 'active')
    warnings.push('value_field_gone');
  if (r.value_mode === 'none' && r.platform === 'meta' && r.target === 'Purchase')
    warnings.push('purchase_without_value');
  return {
    id: r.id,
    platform: r.platform,
    channel: r.channel,
    locationId: r.location_id,
    event: r.event,
    stageId: r.stage_id,
    target: r.target,
    waitMinutes: r.wait_minutes,
    valueMode: r.value_mode,
    valueAmount: r.value_amount === null ? null : String(r.value_amount),
    valueFieldId: r.value_field_id,
    currency: r.currency,
    enabled: r.enabled,
    onSince: r.on_since === null ? null : new Date(r.on_since),
    version: r.version,
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
    warnings,
    inForce: r.enabled && !warnings.some((w) => SWITCHES_OFF.includes(w)),
  };
};

/** The rules of the business, oldest first; one platform or both. */
export async function listAdRules(tx: TenantTx, q: { platform?: AdPlatform } = {}): Promise<AdRule[]> {
  if (q.platform !== undefined && !isAdPlatform(q.platform)) bad('platform', 'invalid');
  let query = tx.db.selectFrom('adresult.rule').select(COLUMNS).orderBy('created_at').orderBy('id');
  if (q.platform) query = query.where('platform', '=', q.platform);
  const rows = (await query.execute()) as RuleRow[];
  const named = await namedBy(tx, rows);
  return rows.map((r) => toRule(r, named));
}

/** One rule; another business's answers like an unknown one. */
export async function getAdRule(tx: TenantTx, id: string): Promise<AdRule | undefined> {
  if (!isUuid(id)) return undefined;
  const r = (await tx.db
    .selectFrom('adresult.rule')
    .select(COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst()) as RuleRow | undefined;
  return r ? toRule(r, await namedBy(tx, [r])) : undefined;
}

/**
 * The rules that decide (enabled, nothing they name gone) for a platform, and when given a channel, an event and a target. The
 * one way a reader finds a rule: a rule removed and added again is found by its target, so a lead is still sent once.
 */
export async function rulesInForce(
  tx: TenantTx,
  q: { platform: AdPlatform; channel?: AdChannel; event?: AdRuleEvent; target?: string },
): Promise<AdRule[]> {
  return (await listAdRules(tx, { platform: q.platform })).filter(
    (r) =>
      r.inForce &&
      (q.channel === undefined || r.channel === q.channel) &&
      (q.event === undefined || r.event === q.event) &&
      (q.target === undefined || r.target === q.target),
  );
}

/** The rule as it would be stored, every field checked; throws bad_request naming the first wrong field. */
async function checked(
  tx: TenantTx,
  i: AdRuleInput,
  cur?: RuleRow,
): Promise<Omit<RuleRow, 'id' | 'on_since' | 'version' | 'created_at' | 'updated_at'>> {
  if (!isAdPlatform(i.platform)) bad('platform', 'invalid');
  const channel = i.channel ?? 'main';
  if (!isAdChannel(channel)) bad('channel', 'invalid');
  // a WhatsApp ad is Meta's
  if (channel === 'whatsapp' && i.platform !== 'meta') bad('channel', 'meta_only');
  if (!AD_RULE_EVENTS.includes(i.event)) bad('event', 'invalid');
  // M16-13b: Meta takes from a WhatsApp ad only what happens in the chat: "received" and "qualified" (a stage of the business's
  // own). Booking, visit and payment are not possible there, so a new or changed rule for them is refused with that reason (a
  // rule stored before keeps its warning `whatsapp_event_not_named` and is not refused for an unrelated change)
  if (
    channel === 'whatsapp' &&
    !AD_WHATSAPP_EVENTS.includes(i.event) &&
    !(cur?.channel === 'whatsapp' && cur.event === i.event)
  )
    bad('event', 'whatsapp_not_possible');
  const stageId = i.stageId ?? null;
  if (i.event === 'stage_entered') {
    if (!isUuid(stageId)) bad('stage_id', 'required');
    const stage = (await listStages(tx)).find((s) => s.id === stageId);
    if (!stage) bad('stage_id', 'unknown');
    // a new or changed stage must be in use; an unchanged one that was retired later only switches the rule off
    if (stage?.retiredAt && stageId !== cur?.stage_id) bad('stage_id', 'retired');
  } else if (stageId !== null) bad('stage_id', 'not_allowed');
  const locationId = i.locationId ?? null;
  if (locationId !== null && (!isUuid(locationId) || !(await locationExists(tx, locationId))))
    bad('location_id', 'unknown');
  if (typeof i.target !== 'string') bad('target', 'invalid');
  const target = i.target.trim();
  if (target.length === 0 || target.length > AD_RULE_TARGET_MAX) bad('target', 'length');
  if (CONTROL.test(target)) bad('target', 'invalid');
  const wait = i.waitMinutes ?? AD_RULE_WAIT_DEFAULT_MINUTES;
  if (!Number.isInteger(wait) || wait < 0 || wait > AD_RULE_WAIT_MAX_MINUTES)
    bad('wait_minutes', 'out_of_range');
  const mode = i.valueMode ?? 'none';
  if (!AD_VALUE_MODES.includes(mode)) bad('value_mode', 'invalid');
  let amount: string | null = null;
  let fieldId: string | null = null;
  let currency: string | null = null;
  if (mode === 'fixed') {
    const a = typeof i.valueAmount === 'number' ? String(i.valueAmount) : i.valueAmount;
    if (typeof a !== 'string' || !AMOUNT.test(a)) bad('value_amount', 'invalid');
    amount = a as string;
  } else if (i.valueAmount !== undefined && i.valueAmount !== null) bad('value_amount', 'not_allowed');
  if (mode === 'field') {
    const id = i.valueFieldId ?? null;
    const def = isUuid(id) ? await getFieldDefinition(tx, id) : undefined;
    if (def?.entityType !== 'inquiry') bad('value_field_id', 'unknown');
    // a number field of the lead that anybody who may see the lead may see; never a sensitive or health field
    if (def?.type !== 'number') bad('value_field_id', 'not_a_number');
    if (def?.classification !== 'normal' || def?.permission !== null) bad('value_field_id', 'not_allowed');
    if (def?.status !== 'active' && id !== cur?.value_field_id) bad('value_field_id', 'archived');
    fieldId = id;
  } else if (i.valueFieldId !== undefined && i.valueFieldId !== null) bad('value_field_id', 'not_allowed');
  if (mode !== 'none') {
    if (!isCurrencyCode(i.currency)) bad('currency', 'invalid');
    currency = i.currency as string;
  } else if (i.currency !== undefined && i.currency !== null) bad('currency', 'not_allowed');
  return {
    platform: i.platform,
    channel,
    location_id: locationId,
    event: i.event,
    stage_id: stageId,
    target,
    wait_minutes: wait,
    value_mode: mode,
    value_amount: amount,
    value_field_id: fieldId,
    currency,
    enabled: i.enabled ?? true,
  };
}

/** A new rule, switched on unless told otherwise (it counts from now). */
export async function createAdRule(c: AdResultCtx, i: AdRuleInput): Promise<AdRule> {
  const v = await checked(c.tx, i);
  if (typeof v.enabled !== 'boolean') bad('enabled', 'invalid');
  // counted under the business's setting row of the platform, so two creations at once cannot pass the bound together
  await lockPlatformRules(c, v.platform);
  const n = await c.tx.db
    .selectFrom('adresult.rule')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('platform', '=', v.platform)
    .executeTakeFirstOrThrow();
  if (Number(n.n) >= AD_RULES_MAX) bad('rules', 'too_many');
  const now = c.clock.now();
  const r = (await c.tx.db
    .insertInto('adresult.rule')
    .values({ ...v, on_since: v.enabled ? now : null, created_at: now, updated_at: now })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow()) as RuleRow;
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result.rule_created',
    entityType: 'ad_result_rule',
    entityId: r.id,
    data: { platform: r.platform, event: r.event, enabled: r.enabled },
  });
  return toRule(r, await namedBy(c.tx, [r]));
}

/** The setting row of the platform, made when missing and locked until commit (the rule bound is counted under it). */
async function lockPlatformRules(c: AdResultCtx, platform: AdPlatform): Promise<void> {
  const now = c.clock.now();
  await c.tx.db
    .insertInto('adresult.setting')
    .values({ platform, created_at: now, updated_at: now })
    .onConflict((oc) => oc.columns(['tenant_id', 'platform']).doNothing())
    .execute();
  await c.tx.db
    .selectFrom('adresult.setting')
    .select('platform')
    .where('platform', '=', platform)
    .forUpdate()
    .execute();
}

/**
 * Changes a rule. Switching it on, or changing its event, stage or target, moves `on_since` to now (nothing older is sent for the
 * changed rule). A stale version answers 412.
 */
export async function updateAdRule(
  c: AdResultCtx,
  id: string,
  patch: AdRulePatch,
  o: { expectedVersion?: number } = {},
): Promise<AdRule> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const cur = (await c.tx.db
    .selectFrom('adresult.rule')
    .select(COLUMNS)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()) as RuleRow | undefined;
  if (!cur) throw new ProblemError('not_found');
  if (o.expectedVersion !== undefined && o.expectedVersion !== cur.version)
    throw new ProblemError('precondition_failed');
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') bad('enabled', 'invalid');
  const has = <K extends keyof AdRulePatch>(k: K) => Object.hasOwn(patch, k) && patch[k] !== undefined;
  const merged: AdRuleInput = {
    platform: cur.platform,
    channel: has('channel') ? (patch.channel as AdChannel) : cur.channel,
    locationId: Object.hasOwn(patch, 'locationId') ? (patch.locationId ?? null) : cur.location_id,
    event: has('event') ? (patch.event as AdRuleEvent) : cur.event,
    stageId: Object.hasOwn(patch, 'stageId')
      ? (patch.stageId ?? null)
      : has('event') && patch.event !== 'stage_entered'
        ? null
        : cur.stage_id,
    target: has('target') ? (patch.target as string) : cur.target,
    waitMinutes: has('waitMinutes') ? (patch.waitMinutes as number) : cur.wait_minutes,
    valueMode: has('valueMode') ? (patch.valueMode as AdValueMode) : cur.value_mode,
    valueAmount: Object.hasOwn(patch, 'valueAmount') ? (patch.valueAmount ?? null) : cur.value_amount,
    valueFieldId: Object.hasOwn(patch, 'valueFieldId') ? (patch.valueFieldId ?? null) : cur.value_field_id,
    currency: Object.hasOwn(patch, 'currency') ? (patch.currency ?? null) : cur.currency,
    enabled: has('enabled') ? (patch.enabled as boolean) : cur.enabled,
  };
  // a change of the value mode clears what the old mode needed unless the patch names it
  if (has('valueMode')) {
    if (merged.valueMode !== 'fixed' && !Object.hasOwn(patch, 'valueAmount')) merged.valueAmount = null;
    if (merged.valueMode !== 'field' && !Object.hasOwn(patch, 'valueFieldId')) merged.valueFieldId = null;
    if (merged.valueMode === 'none' && !Object.hasOwn(patch, 'currency')) merged.currency = null;
  }
  const v = await checked(c.tx, merged, cur);
  const now = c.clock.now();
  const restarts =
    (v.enabled && !cur.enabled) ||
    (v.enabled && (v.event !== cur.event || v.stage_id !== cur.stage_id || v.target !== cur.target));
  const same =
    v.channel === cur.channel &&
    v.location_id === cur.location_id &&
    v.event === cur.event &&
    v.stage_id === cur.stage_id &&
    v.target === cur.target &&
    v.wait_minutes === cur.wait_minutes &&
    v.value_mode === cur.value_mode &&
    (v.value_amount === null
      ? cur.value_amount === null
      : Number(v.value_amount) === Number(cur.value_amount)) &&
    v.value_field_id === cur.value_field_id &&
    v.currency === cur.currency &&
    v.enabled === cur.enabled;
  if (same) return toRule(cur, await namedBy(c.tx, [cur]));
  const { platform: _platform, ...changes } = v;
  const r = (await c.tx.db
    .updateTable('adresult.rule')
    .set((eb) => ({
      ...changes,
      on_since: restarts ? now : cur.on_since,
      version: eb('version', '+', 1),
      updated_at: now,
    }))
    .where('id', '=', id)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow()) as RuleRow;
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result.rule_changed',
    entityType: 'ad_result_rule',
    entityId: id,
    data: { version: r.version, enabled: r.enabled, restarted: restarts },
  });
  return toRule(r, await namedBy(c.tx, [r]));
}

/** Removes a rule. Its send records stay (they protect against a second send); a rule added again later finds them by target. */
export async function removeAdRule(
  c: AdResultCtx,
  id: string,
  o: { expectedVersion?: number } = {},
): Promise<void> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  if (o.expectedVersion !== undefined) {
    // M16-12b: a rule somebody changed since it was read is not removed (412)
    const cur = await c.tx.db
      .selectFrom('adresult.rule')
      .select('version')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!cur) throw new ProblemError('not_found');
    if (cur.version !== o.expectedVersion) throw new ProblemError('precondition_failed');
  }
  const gone = await c.tx.db
    .deleteFrom('adresult.rule')
    .where('id', '=', id)
    .returning('platform')
    .executeTakeFirst();
  if (!gone) throw new ProblemError('not_found');
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result.rule_removed',
    entityType: 'ad_result_rule',
    entityId: id,
    data: { platform: gone.platform },
  });
}

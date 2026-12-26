// What an ad campaign cost, typed by the business (M16-16; PADR-012, 052, 101; outline .local/m16-plans/m16-16-outline.md). One
// amount per option of the campaign report's grouping field, per whole month, per currency, in whole minor units. Nothing is
// converted, nothing is fetched from Google or Meta, and no ratio is stored: the screen divides by the report's counts.
//
// A change of the field never loses a typed amount silently (owner, 2026-12-26):
//  * a retired option keeps its rows; they are listed with `option_retired: true` (as the report keeps its retired rows);
//  * an option taken out of the definition, or a field that is no longer offered by the report (its URL mappings removed, or
//    archived without them), keeps its rows too; they are listed with `option_retired: true` or `field_offered: false`, can be
//    read and removed, and no new amount can be typed for them;
//  * a purged field, or one that now carries a field permission or a special classification, answers like an unknown one,
//    and its rows STAY in the table and in the export (field definitions are never deleted, option ids never reused), so they
//    show again if the field is offered again.
// Nothing here starts, sends or emits anything. Audit rows hold the field id, the month, the currency code and the amount only:
// an option id is the business's own free word (the audit takes codes only), and the row's id names the option already.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type FieldDefinition, listFieldDefinitions } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { campaignFields } from './campaign-report.ts';

/** the most rows one PUT may set (one month of one field) */
export const COST_ROWS_MAX = 200;
/** the largest amount in minor units the table accepts (the check of migration 000098) */
export const COST_AMOUNT_MAX = 100_000_000_000_000;

export interface CostCtx {
  tx: TenantTx;
  clock: Clock;
  actor: { actorType: 'membership' | 'service_client'; actorId: string; correlationId: string };
}

export interface CampaignCost {
  id: string;
  optionId: string;
  /** a first-of-month date, `YYYY-MM-01` */
  month: string;
  currency: string;
  amountMinor: number;
  version: number;
  /** the option is retired, or no longer in the field's definition: the amount stays and can be removed */
  optionRetired: boolean;
}

export interface CostRowInput {
  optionId: string;
  currency: string;
  amountMinor: number;
  /** the version the caller read; absent or null for a row it means to add */
  version?: number | null;
}

/** The field the costs are for, as the routes may use it. */
export interface CostField {
  def: FieldDefinition;
  /** whether the campaign report offers it now; a field that is not offered can only be read and have its rows removed */
  offered: boolean;
}

export class CostOptionUnknown extends Error {}

/**
 * The field of a cost request: one the report offers (campaignFields), or a field that is no longer offered but still holds
 * typed amounts and would be readable by whoever has `reports.view` (normal classification, no field permission). Anything
 * else, unknown or another tenant's, is `undefined` (the read answers `omitted`, a write 404).
 */
export async function costFieldOf(tx: TenantTx, fieldId: string): Promise<CostField | undefined> {
  if (!isUuid(fieldId)) return undefined;
  const offered = (await campaignFields(tx)).find((f) => f.def.id === fieldId);
  if (offered) return { def: offered.def, offered: true };
  const def = (await listFieldDefinitions(tx, 'inquiry')).find((d) => d.id === fieldId);
  if (def?.type !== 'choice' || def.classification !== 'normal' || def.permission !== null) return undefined;
  const held = await tx.db
    .selectFrom('inquiry.campaign_cost')
    .select('id')
    .where('field_id', '=', fieldId)
    .limit(1)
    .executeTakeFirst();
  return held ? { def, offered: false } : undefined;
}

const retiredIn = (def: FieldDefinition) => {
  const live = new Set(def.options.filter((o) => !o.retired).map((o) => o.id));
  return (optionId: string) => !live.has(optionId);
};

interface Row {
  id: string;
  option_id: string;
  month: string;
  currency: string;
  amount_minor: string;
  version: number;
}

const toCost = (r: Row, retired: (o: string) => boolean): CampaignCost => ({
  id: r.id,
  optionId: r.option_id,
  month: r.month,
  currency: r.currency,
  amountMinor: Number(r.amount_minor),
  version: r.version,
  optionRetired: retired(r.option_id),
});

/** The typed amounts of one field for the months `from` to `to` (first-of-month dates), by month, option and currency. */
export async function listCampaignCosts(
  tx: TenantTx,
  field: CostField,
  range: { from: string; to: string },
): Promise<CampaignCost[]> {
  const rows = await sql<Row>`
    select id, option_id, to_char(month, 'YYYY-MM-DD') as month, currency, amount_minor::text as amount_minor, version
      from inquiry.campaign_cost
     where field_id = ${field.def.id}::uuid and month between ${range.from}::date and ${range.to}::date
     order by month, option_id, currency`.execute(tx.db);
  const retired = retiredIn(field.def);
  return rows.rows.map((r) => toCost(r, retired));
}

const RETURNING = sql`id, option_id, to_char(month, 'YYYY-MM-DD') as month, currency, amount_minor::text as amount_minor, version`;
/** a row removed between our insert and our read is inserted again; more rounds than this is a 412 (never seen) */
const SET_ROUNDS = 3;

/**
 * One row of a PUT. `version` absent or null: the caller means a new row, so a row that is there already is 428 (it would be
 * overwritten unseen). A version that is not the row's is 412: somebody changed it since the caller read it. A row that is gone
 * (removed since the caller read it, or at this very moment by a DELETE) is inserted again: typed money is never lost to a 500.
 */
async function setOne(
  c: CostCtx,
  fieldId: string,
  month: string,
  r: CostRowInput,
  now: Date,
): Promise<{ row: Row; changed: boolean }> {
  for (let round = 0; round < SET_ROUNDS; round++) {
    const inserted = (
      await sql<Row>`
        insert into inquiry.campaign_cost (field_id, option_id, month, currency, amount_minor, created_at, updated_at, updated_by)
        values (${fieldId}::uuid, ${r.optionId}, ${month}::date, ${r.currency}, ${r.amountMinor}, ${now}, ${now}, ${c.actor.actorId}::uuid)
        on conflict (tenant_id, field_id, option_id, month, currency) do nothing
        returning ${RETURNING}`.execute(c.tx.db)
    ).rows[0];
    if (inserted) return { row: inserted, changed: true };
    const cur = (
      await sql<Row>`
        select ${RETURNING} from inquiry.campaign_cost
         where field_id = ${fieldId}::uuid and option_id = ${r.optionId} and month = ${month}::date and currency = ${r.currency}
         for update`.execute(c.tx.db)
    ).rows[0];
    // removed by a DELETE that committed between the insert and this read: insert again
    if (!cur) continue;
    if (r.version === undefined || r.version === null) throw new ProblemError('precondition_required');
    if (r.version !== cur.version) throw new ProblemError('precondition_failed');
    if (Number(cur.amount_minor) === r.amountMinor) return { row: cur, changed: false };
    const updated = (
      await sql<Row>`
        update inquiry.campaign_cost
           set amount_minor = ${r.amountMinor}, version = version + 1, updated_at = ${now}, updated_by = ${c.actor.actorId}::uuid
         where id = ${cur.id}
        returning ${RETURNING}`.execute(c.tx.db)
    ).rows[0] as Row;
    return { row: updated, changed: true };
  }
  // inserted and removed again every round: it keeps changing under the caller, as a stale version would
  throw new ProblemError('precondition_failed');
}

/**
 * Sets the amounts of one month of one offered field: a row per option and currency, inserted or changed; rows not named stay
 * as they are (removing is DELETE). An option outside the field's definition throws CostOptionUnknown (404); a retired option
 * may still be given its amount (the report still counts its past leads). One audit row per row that changed.
 */
export async function setCampaignCosts(
  c: CostCtx,
  field: CostField,
  month: string,
  rows: readonly CostRowInput[],
): Promise<CampaignCost[]> {
  const known = new Set(field.def.options.map((o) => o.id));
  if (rows.some((r) => !known.has(r.optionId))) throw new CostOptionUnknown();
  const now = c.clock.now();
  const retired = retiredIn(field.def);
  const out: CampaignCost[] = [];
  for (const r of rows) {
    const { row, changed } = await setOne(c, field.def.id, month, r, now);
    if (changed)
      await audit(c.tx, {
        ...c.actor,
        action: 'inquiry.campaign_cost_set',
        entityType: 'campaign_cost',
        entityId: row.id,
        data: {
          field_id: field.def.id,
          month: row.month,
          currency: row.currency,
          amount_minor: Number(row.amount_minor),
        },
      });
    out.push(toCost(row, retired));
  }
  return out;
}

/**
 * Removes one typed amount (If-Match on its version). Another tenant's or an unknown id is `false` (404, row level security
 * hides the other tenant's row); a stale version is 412 (as the tracking settings answer it). The audit row names what was removed.
 */
export async function removeCampaignCost(c: CostCtx, id: string, expectedVersion: number): Promise<boolean> {
  if (!isUuid(id)) return false;
  const cur = (
    await sql<Row & { field_id: string }>`
      select id, field_id, option_id, to_char(month, 'YYYY-MM-DD') as month, currency, amount_minor::text as amount_minor, version
        from inquiry.campaign_cost where id = ${id}::uuid for update`.execute(c.tx.db)
  ).rows[0];
  if (!cur) return false;
  if (cur.version !== expectedVersion) throw new ProblemError('precondition_failed');
  await sql`delete from inquiry.campaign_cost where id = ${id}::uuid`.execute(c.tx.db);
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry.campaign_cost_removed',
    entityType: 'campaign_cost',
    entityId: cur.id,
    data: {
      field_id: cur.field_id,
      month: cur.month,
      currency: cur.currency,
      amount_minor: Number(cur.amount_minor),
    },
  });
  return true;
}

// M16-12b (plan 6.5, outline 3): the log of a business's ad results, newest first, by page.
// - `ad_results.view` for the whole business sees every row: time, platform, way, event, stage, target, state, reason, the closed
//   provider code and the attempts. Never a name, phone, e-mail, click id, platform lead id, event id or request id.
// - The lead's id only for a viewer who may see that lead: `inquiries.view` in its Location, and the person not under a hold or
//   the viewer holding `retention_hold.view` in the person's Location, as `visibleInquiryIds` decides. Otherwise null; the row
//   stays, so a count never depends on who looks.
// - The value sent only with `revenue.view` in the lead's Location.
// - No filter by lead or person: a list by lead would tell who has results.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { bulkCandidates } from '../inquiry/index.ts';
import { AD_RESULT_LIMITS, beforeLive, beforeRestore } from './checks.ts';
import { activeAdConnection, purposeOf } from './connections.ts';
import { getAdResultSetting } from './settings.ts';
import {
  AD_PLATFORMS,
  AD_RESULT_REASONS,
  AD_RESULT_STATES,
  type AdChannel,
  type AdPlatform,
  type AdResultReason,
  type AdResultState,
  type AdRuleEvent,
} from './types.ts';

export const AD_RESULT_LOG_MAX = 100;
export const AD_RESULT_LOG_DEFAULT = 50;

export interface AdResultLogRow {
  id: string;
  platform: AdPlatform;
  channel: AdChannel;
  event: AdRuleEvent;
  stageId: string | null;
  /** M15-DEL3 (PADR-107): the stage's name once it was deleted (stageId is then null), else null */
  stageLabel: string | null;
  target: string;
  state: AdResultState;
  reason: AdResultReason | null;
  providerCode: string | null;
  attempts: number;
  occurredAt: Date;
  createdAt: Date;
  finishedAt: Date | null;
  /** when the sender tries next; only for a waiting row, otherwise null */
  nextAttemptAt: Date | null;
  /** the platform is live and it happened before that go-live: the sender never sends such a row */
  beforeLive: boolean;
  /** null when the viewer may not see that lead */
  leadId: string | null;
  /** null without `revenue.view` in the lead's Location, or when nothing was sent with a value */
  valueSent: string | null;
  currencySent: string | null;
  /**
   * "Send again" is offered: refused by the platform with its event id kept, young enough, after the last go-live and after the
   * last restore or move in, the platform live and a working connection for its way
   */
  canSendAgain: boolean;
}

export interface AdResultLogQuery {
  platform?: string | undefined;
  state?: string | undefined;
  reason?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};
const encode = (id: string) => Buffer.from(id, 'utf8').toString('base64url');
function decode(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw new ProblemError('cursor_expired');
  return id;
}

type Row = {
  id: string;
  event_id: string | null;
  inquiry_id: string;
  platform: AdPlatform;
  channel: AdChannel;
  event: AdRuleEvent;
  stage_id: string | null;
  /** schema 110 only (read so an older database answers null) */
  stage_label: string | null;
  target: string;
  state: AdResultState;
  reason: AdResultReason | null;
  provider_code: string | null;
  attempts: number;
  occurred_at: Date | string;
  created_at: Date | string;
  finished_at: Date | string | null;
  next_attempt_at: Date | string | null;
  value_sent: string | number | null;
  currency_sent: string | null;
};

/** Per platform: when it last went live, and the ways that can send now (the platform live, a working connection of that way). */
async function platformNow(
  tx: TenantTx,
  platform: AdPlatform,
): Promise<{ liveSince: Date | null; ways: Set<AdChannel> }> {
  const s = await getAdResultSetting(tx, platform);
  const ways = new Set<AdChannel>();
  if (s.mode === 'live')
    for (const channel of ['main', 'whatsapp'] as const) {
      const c = await activeAdConnection(tx, platform, purposeOf(platform, channel, 'live'));
      if (c && c.connection.health === 'ok') ways.add(channel);
    }
  return { liveSince: s.liveSince, ways };
}

/**
 * Whether a refused result may be sent again by a person (also checked again by the command). Never one without its event id
 * (the person was erased, and nothing of them leaves again), and never one the sender would end at once: from before the last
 * go-live or before the last restore or move in (the sender's own rules, `beforeLive` and `beforeRestore`).
 */
export function resendable(
  r: {
    platform: AdPlatform;
    state: AdResultState;
    reason: AdResultReason | null;
    occurredAt: Date;
    hasEventId: boolean;
  },
  now: Date,
  since: { liveSince: Date | null; lastRestoreAt: Date | null },
): boolean {
  return (
    r.state === 'refused' &&
    r.reason === 'platform_refused' &&
    r.hasEventId &&
    r.occurredAt.getTime() > now.getTime() - AD_RESULT_LIMITS[r.platform].eventMaxAgeMs &&
    !beforeRestore(r.occurredAt, since.lastRestoreAt) &&
    !beforeLive(r.occurredAt, since.liveSince)
  );
}

/** One page of the log, newest first. */
export async function listAdResultLog(
  tx: TenantTx,
  grants: Grants,
  q: AdResultLogQuery,
  now: Date,
): Promise<{ rows: AdResultLogRow[]; nextCursor: string | null }> {
  if (q.platform !== undefined && !AD_PLATFORMS.includes(q.platform as AdPlatform))
    bad('platform', 'invalid');
  if (q.state !== undefined && !AD_RESULT_STATES.includes(q.state as AdResultState)) bad('state', 'invalid');
  if (q.reason !== undefined && !AD_RESULT_REASONS.includes(q.reason as AdResultReason))
    bad('reason', 'invalid');
  const limit = q.limit ?? AD_RESULT_LOG_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > AD_RESULT_LOG_MAX) bad('limit', 'invalid');
  const before = q.cursor !== undefined ? decode(q.cursor) : undefined;
  const found = await readRows(tx, { ...q, before }, limit + 1);
  const page = found.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: await present(tx, grants, page, now),
    nextCursor: found.length > limit && last ? encode(last.id) : null,
  };
}

/** One row in the log's shape (the answer of "Send again"), for this viewer. */
export async function adResultLogRow(
  tx: TenantTx,
  grants: Grants,
  id: string,
  now: Date,
): Promise<AdResultLogRow | undefined> {
  if (!isUuid(id)) return undefined;
  const found = await readRows(tx, { id }, 1);
  return (await present(tx, grants, found, now))[0];
}

const SELECTED = [
  'id',
  'inquiry_id',
  'platform',
  'channel',
  'event',
  'stage_id',
  'target',
  'state',
  'reason',
  'provider_code',
  'attempts',
  'occurred_at',
  'created_at',
  'finished_at',
  'next_attempt_at',
  'value_sent',
  'currency_sent',
  // only whether it is there (an erased person's row has none); never answered
  'event_id',
] as const;

/** Newest first, by the log's index (platform, state, id). */
async function readRows(
  tx: TenantTx,
  f: {
    platform?: string | undefined;
    state?: string | undefined;
    reason?: string | undefined;
    before?: string | undefined;
    id?: string;
  },
  limit: number,
): Promise<Row[]> {
  let query = tx.db
    .selectFrom('adresult.ad_result')
    .select(SELECTED)
    // the deleted stage's name (M15-DEL3); read through the row so a database before schema 110 answers null
    .select(sql<string | null>`to_jsonb(ad_result) ->> 'stage_label'`.as('stage_label'))
    .orderBy('id', 'desc')
    .limit(limit);
  if (f.id !== undefined) query = query.where('id', '=', f.id);
  if (f.platform !== undefined) query = query.where('platform', '=', f.platform as AdPlatform);
  if (f.state !== undefined) query = query.where('state', '=', f.state as AdResultState);
  if (f.reason !== undefined) query = query.where('reason', '=', f.reason as AdResultReason);
  if (f.before !== undefined) query = query.where('id', '<', f.before);
  return (await query.execute()) as Row[];
}

async function present(
  tx: TenantTx,
  grants: Grants,
  page: readonly Row[],
  now: Date,
): Promise<AdResultLogRow[]> {
  const leads = await bulkCandidates(tx, [...new Set(page.map((r) => r.inquiry_id))]);
  const platforms = new Map<AdPlatform, { liveSince: Date | null; ways: Set<AdChannel> }>();
  for (const p of new Set(page.map((r) => r.platform))) platforms.set(p, await platformNow(tx, p));
  const lastRestoreAt = page.length > 0 ? (await tenantOpenIn(tx)).lastRestoreAt : null;
  return page.map((r): AdResultLogRow => {
    const lead = leads.get(r.inquiry_id);
    // the same rule as visibleInquiryIds: the lead's Location, and a held person only with retention_hold.view in theirs
    const sees =
      lead !== undefined &&
      grants.has('inquiries.view', lead.locationId) &&
      (!lead.held || grants.has('retention_hold.view', lead.contactLocationId ?? undefined));
    const money = lead !== undefined && grants.has('revenue.view', lead.locationId);
    const occurredAt = new Date(r.occurred_at);
    const pf = platforms.get(r.platform);
    const liveSince = pf?.liveSince ?? null;
    return {
      id: r.id,
      platform: r.platform,
      channel: r.channel,
      event: r.event,
      stageId: r.stage_id,
      stageLabel: r.stage_id === null ? r.stage_label : null,
      target: r.target,
      state: r.state,
      reason: r.reason,
      providerCode: r.provider_code,
      attempts: r.attempts,
      occurredAt,
      createdAt: new Date(r.created_at),
      finishedAt: r.finished_at === null ? null : new Date(r.finished_at),
      nextAttemptAt: r.state === 'waiting' && r.next_attempt_at !== null ? new Date(r.next_attempt_at) : null,
      beforeLive: liveSince !== null && beforeLive(occurredAt, liveSince),
      leadId: sees ? r.inquiry_id : null,
      valueSent: money && r.value_sent !== null ? String(r.value_sent) : null,
      currencySent: money ? r.currency_sent : null,
      canSendAgain:
        resendable(
          {
            platform: r.platform,
            state: r.state,
            reason: r.reason,
            occurredAt,
            hasEventId: r.event_id !== null,
          },
          now,
          { liveSince, lastRestoreAt },
        ) &&
        (pf?.ways.has(r.channel) ?? false),
    };
  });
}

// The validator of a stored report (M7-10; PADR-052 "cache key = tenant + effective scope + filters + definition version +
// data watermark"). It is built with the one cache-key helper, so it cannot be made without a tenant and always carries the
// viewer's effective scope: a manager's validator never matches a receptionist's. The data watermark is what makes it
// change when the report can: the latest recompute time of the rows in range, how many rows there are, and the waiting
// recomputes (which show as `pending`). A repeated, unchanged read therefore has the same validator and the route answers
// 304 to a conditional request. No server-side cache store exists (an owner item; AGENTS.md: scale features wait for a
// measured trigger): this is the key and the validator only. Nothing personal can be in it: the parts are hashed.
import { createHash } from 'node:crypto';
import { cacheKey } from '../cache/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Access } from '../policy/index.ts';
import { servedVersion } from './served.ts';

export interface ReportKeyInput {
  /** what the report is, a code such as `reporting.funnel` */
  namespace: string;
  /** the rollup kinds the report reads, with their definition versions */
  kinds: { name: string; definitionVersion: number }[];
  /**
   * the permission that scopes the report by Location (`reports.view`, `referral_report.view`): the watermark covers only
   * the Locations the viewer may see, so a hidden Location's recompute never moves this viewer's validator
   */
  permission: string;
  /** the months asked for (first-of-month dates) */
  range: { from: string; to: string };
  /** anything else the answer depends on (a switch, a month, a filter) */
  extra?: Record<string, string | number | boolean | null>;
  /** extra watermark text for a report that also reads other tables (a frozen month, its adjustment lines) */
  watermark?: string;
}

/** The cache key of one report for this viewer: tenant, effective scope, filters, definition versions, data watermark. */
export async function reportCacheKey(tx: TenantTx, access: Access, input: ReportKeyInput): Promise<string> {
  const grants = await access.grants();
  const scope = grants.locations(input.permission);
  const seeAll = scope === 'all';
  const visible = scope === 'all' || scope === 'none' ? [] : scope.locationIds;
  const names = input.kinds.map((k) => k.name);
  const written = input.kinds.map((k) => k.definitionVersion);
  // the rows a reader sees are the SERVED version's: the key changes when the pointer moves to a rebuilt version
  const served = await Promise.all(input.kinds.map((k) => servedVersion(tx, k)));
  // only the Locations this viewer may see, and only the definition versions this report reads
  const rows = await sql<{ at: string; n: number }>`
    select coalesce(max(data_as_of)::text, '') as at, count(*)::int as n from platform.rollup
    where (kind, definition_version) in (select k, v from unnest(${names}::text[], ${served}::int[]) as u(k, v))
      and period between ${input.range.from}::date and ${input.range.to}::date
      and (${seeAll}::boolean or location_id = any(${visible}::uuid[]))`.execute(tx.db);
  const waiting = await sql<{ at: string; n: number }>`
    select coalesce(max(marked_at)::text, '') as at, count(*)::int as n from platform.rollup_dirty
    where (kind, definition_version) in (select k, v from unnest(${names}::text[], ${written}::int[]) as u(k, v))
      and period between ${input.range.from}::date and ${input.range.to}::date
      and (${seeAll}::boolean or location_id = any(${visible}::uuid[]))`.execute(tx.db);
  const watermark = [
    rows.rows[0]?.at,
    rows.rows[0]?.n,
    waiting.rows[0]?.at,
    waiting.rows[0]?.n,
    input.watermark ?? '',
  ]
    .map((x) => String(x ?? ''))
    .join('|');
  return cacheKey({
    tenantId: tx.tenantId,
    namespace: input.namespace,
    scope: grants,
    parts: {
      from: input.range.from,
      to: input.range.to,
      versions: input.kinds.map((k, i) => `${k.name}:${served[i]}`).join(','),
      watermark,
      ...input.extra,
    },
  });
}

/** The strong ETag of that key: a hash, so the tenant id and the scope never show in a header. */
export function reportEtag(key: string): string {
  return `"${createHash('sha256').update(key).digest('base64url').slice(0, 27)}"`;
}

/**
 * The watermark of a month of the referral report: its frozen close and the adjustment lines that landed in it, only for
 * the Locations the viewer may see (a frozen month's close time is the whole tenant's and says nothing about a Location).
 */
export async function referralWatermark(tx: TenantTx, access: Access, month: string): Promise<string> {
  const scope = (await access.grants()).locations('referral_report.view');
  const seeAll = scope === 'all';
  const visible = scope === 'all' || scope === 'none' ? [] : scope.locationIds;
  const c = await sql<{ at: string }>`
    select coalesce(max(closed_at)::text, '') as at from platform.referral_close where month = ${month}::date`.execute(
    tx.db,
  );
  const a = await sql<{ n: number; at: string }>`
    select count(*)::int as n, coalesce(max(created_at)::text, '') as at from platform.referral_adjustment
    where target_month = ${month}::date and (${seeAll}::boolean or location_id = any(${visible}::uuid[]))`.execute(
    tx.db,
  );
  return `${c.rows[0]?.at ?? ''}|${a.rows[0]?.n ?? 0}|${a.rows[0]?.at ?? ''}`;
}

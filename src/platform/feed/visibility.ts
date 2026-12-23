// Who sees which feed entry (M12-11; PADR-043 "entries the client cannot see are skipped", PADR-036, PADR-040). The one
// check for the feed and for webhook deliveries (M12-13): it takes a page of entries or a single one.
//
//  * An entry is visible when the caller's own GET of that record would work now. Each module answers that for its types,
//    many ids at once, from its public interface; the composition root joins the answers (src/app/feed-rules.ts).
//  * A record held for retention is hidden from everyone, holders of retention_hold.view included, although their GET works:
//    every read of a held record is audited, and the feed and the webhooks write no audit rows.
//  * A type without a rule is hidden.
//  * `erased`, `merged` and `removed_from_scope` go, id only, to every caller who holds the view permission of the type, a
//    caller limited to a Location included: the record can no longer be read, and without the entry the client would keep
//    its copy for ever. The owner's exception to PADR-043 of 2026-12-22, recorded in PADR-099.
//  * `deleted` (allowed by the database, written by nothing today) goes to tenant-wide holders only.
//  * The survivor's id of a merge is shown only to a caller who may read the survivor.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { Grants } from '../policy/index.ts';
import type { FeedEntityType, FeedEntry } from './types.ts';

export interface FeedCaller {
  clock: Clock;
  /** the caller's grants as they are now: loaded for this request or this delivery, never kept */
  grants: Grants;
  principal: { kind: 'membership' | 'service_client'; id: string };
}

export interface FeedRule {
  /** the view permission of the type; any one of several is enough. None: nobody is told about a record that is gone. */
  permissions: readonly string[];
  /** the record's own GET needs the permission for the whole tenant */
  tenantWideOnly?: true;
  /** Of these ids, the ones this caller's GET would answer now, without the held ones. It checks the permission itself. No audit row, no write. */
  readable(tx: TenantTx, caller: FeedCaller, ids: string[]): Promise<ReadonlySet<string>>;
}

/** Every type has a rule: a new `FeedEntityType` without one does not compile. */
export type FeedRules = { readonly [T in FeedEntityType]: FeedRule };

/** The record types this caller holds the view right of, at one Location at least. A type without a rule is not one of them. */
export const typesWithViewRight = (rules: Partial<FeedRules>, grants: Grants): string[] =>
  Object.entries(rules)
    .filter(([, rule]) =>
      rule.permissions.some((p) => (rule.tenantWideOnly ? grants.has(p) : grants.hasAny(p))),
    )
    .map(([type]) => type);

type Item = Pick<FeedEntry, 'entity_type' | 'entity_id' | 'op' | 'merged_into'>;

const GONE: ReadonlySet<string> = new Set(['erased', 'merged', 'removed_from_scope']);

/**
 * The entries this caller may see, in the same order; `merged_into` is null when the survivor is not theirs to see.
 * `withoutRule` names the types that were hidden because nobody gave them a rule. One `readable` call per type.
 */
export async function visibleEntries<E extends Item>(
  rules: Partial<FeedRules>,
  tx: TenantTx,
  caller: FeedCaller,
  entries: readonly E[],
): Promise<{ entries: E[]; withoutRule: string[] }> {
  const ruleOf = new Map<string, FeedRule>(Object.entries(rules));
  const holds = (rule: FeedRule, tenantWide: boolean) =>
    rule.permissions.some((p) => (tenantWide ? caller.grants.has(p) : caller.grants.hasAny(p)));

  const goneVisible = (e: E, rule: FeedRule): boolean =>
    GONE.has(e.op) ? holds(rule, rule.tenantWideOnly === true) : e.op === 'deleted' && holds(rule, true);

  // the ids to ask about: the records that are not decided by the permission alone, and the survivors
  const ask = new Map<string, Set<string>>();
  for (const e of entries) {
    const rule = ruleOf.get(e.entity_type);
    if (!rule) continue;
    const ids = ask.get(e.entity_type) ?? new Set<string>();
    ask.set(e.entity_type, ids);
    if (!goneVisible(e, rule)) ids.add(e.entity_id);
    if (e.merged_into !== null) ids.add(e.merged_into);
  }
  const readable = new Map<string, ReadonlySet<string>>();
  for (const [type, ids] of ask)
    if (ids.size > 0)
      readable.set(type, (await ruleOf.get(type)?.readable(tx, caller, [...ids])) ?? new Set());

  const out: E[] = [];
  const withoutRule = new Set<string>();
  for (const e of entries) {
    const rule = ruleOf.get(e.entity_type);
    if (!rule) {
      withoutRule.add(e.entity_type);
      continue;
    }
    const seen = readable.get(e.entity_type);
    if (!goneVisible(e, rule) && !seen?.has(e.entity_id)) continue;
    out.push(e.merged_into !== null && !seen?.has(e.merged_into) ? { ...e, merged_into: null } : e);
  }
  return { entries: out, withoutRule: [...withoutRule] };
}

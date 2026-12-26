// Which click ids of a Lead are kept now, and until when (M16-08b part 2). One reader for the automation condition "is there
// a click id" (condition-facts.ts) and for the header `Click-Ids-Kept` of GET /v1/inquiries/{id}/visit. It asks the database
// only WHETHER an id is there (`is not null`): an id itself never reaches this process, a log, a run or an answer.
//
// "Until" follows the 90-day deletion (click-id-purge.ts): the click time plus 90 days; the WhatsApp click id by its own
// click time when it has one; without a click time, the time the Lead's first touch was stored.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { CLICK_ID_RETENTION_DAYS } from './click-id-purge.ts';

const DAY_MS = 86_400_000;
const RETENTION_MS = CLICK_ID_RETENTION_DAYS * DAY_MS;

/** The click ids on the Lead's identifier row (ours, the cookies and WhatsApp's). */
const IDENTIFIER_CLICKS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'ctwa_clid'] as const;

export interface KeptClickId {
  name: string;
  /** when the 90-day deletion takes it; null when nothing says (it is due at once) */
  until: Date | null;
}

const plus90 = (at: Date | string | null | undefined): Date | null =>
  at === null || at === undefined ? null : new Date(new Date(at).getTime() + RETENTION_MS);

/** The click ids the Lead has now, by name, sorted. Another tenant's Lead has none (row level security). */
export async function clickIdsKept(tx: TenantTx, inquiryId: string): Promise<KeptClickId[]> {
  const ident = (
    await sql<
      Record<(typeof IDENTIFIER_CLICKS)[number], boolean> & {
        clicked_at: Date | null;
        wa_clicked_at: Date | null;
        captured_at: Date | null;
      }
    >`
      select (i.gclid is not null) as gclid, (i.gbraid is not null) as gbraid, (i.wbraid is not null) as wbraid,
             (i.fbclid is not null) as fbclid, (i.fbc is not null) as fbc, (i.fbp is not null) as fbp,
             (i.ctwa_clid is not null) as ctwa_clid, i.clicked_at, i.wa_clicked_at, f.captured_at
        from inquiry.first_touch_identifier i
        left join inquiry.first_touch f on f.tenant_id = i.tenant_id and f.inquiry_id = i.inquiry_id
       where i.inquiry_id = ${inquiryId}`.execute(tx.db)
  ).rows[0];
  const out: KeptClickId[] = [];
  if (ident)
    for (const name of IDENTIFIER_CLICKS) {
      if (!ident[name]) continue;
      const clicked = name === 'ctwa_clid' ? (ident.wa_clicked_at ?? ident.clicked_at) : ident.clicked_at;
      out.push({ name, until: plus90(clicked ?? ident.captured_at) });
    }
  const others = await tx.db
    .selectFrom('inquiry.touch_click_id')
    .select(['name', 'clicked_at'])
    .where('inquiry_id', '=', inquiryId)
    .execute();
  for (const o of others) out.push({ name: o.name, until: plus90(o.clicked_at) });
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Whether a Lead that has no `name` now may have lost one to the 90-day deletion by `now` (then "there is none" is not known,
 * and a condition is blocked instead of reading "empty").
 *  * Migration 000097: the Lead's row lists the click names it ever held (`had_click_ids`, set by triggers for every writer,
 *    never removed, erased with the row). Listed: it held one and it is gone, so it was deleted. Not listed: it never held one,
 *    whatever its age. This closes the gap of a click older than the Lead (a click time told by the website script, a
 *    WhatsApp click of up to 89 days copied from the chat).
 *  * No list (a row from before 000097, an export older than format 17, or no row): the age rule of 08b part 2. The earliest
 *    time of its visit (the first touch, and the time its first touch was stored, the earlier of the two) is 90 days or more
 *    ago, or unknown, or no clock time was given: it may have been deleted.
 */
export async function clickIdMayBeDeleted(
  tx: TenantTx,
  inquiryId: string,
  name: string,
  now: Date | undefined,
): Promise<boolean> {
  const mark = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select('had_click_ids')
    .where('inquiry_id', '=', inquiryId)
    .executeTakeFirst();
  if (mark?.had_click_ids) return mark.had_click_ids.includes(name);
  if (!now) return true;
  const r = (
    await sql<{ earliest: Date | null }>`
      select least(
               (select min(t.touched_at) from inquiry.touch t where t.inquiry_id = ${inquiryId}),
               (select f.captured_at from inquiry.first_touch f where f.inquiry_id = ${inquiryId})
             ) as earliest`.execute(tx.db)
  ).rows[0];
  if (!r?.earliest) return true;
  return now.getTime() - new Date(r.earliest).getTime() >= RETENTION_MS;
}

/** The response header of GET /v1/inquiries/{id}/visit that lists the kept click ids (M16-08b part 2). */
export const CLICK_IDS_KEPT_HEADER = 'click-ids-kept';

/**
 * The header's value, an RFC 9651 list: each kept click id by name, with the UTC day the 90-day deletion takes it
 * (`gclid;until="2027-03-14", msclkid;until="2027-02-01"`). A name without `until` is due now. Never an id.
 */
export function clickIdsKeptHeader(kept: readonly KeptClickId[]): string {
  return kept
    .map((k) => (k.until ? `${k.name};until="${k.until.toISOString().slice(0, 10)}"` : k.name))
    .join(', ');
}

// M15-S7 (PADR-105, owner 2026-12-30): a lead's website marks and its New / Returning label, as this module keeps them on the lead's
// identifier row (`inquiry.first_touch_identifier`: `site_visitor_id`, `whatsapp_ref`, `returning_kind`, `same_visitor_lead_id`).
//
//  * `earlierLeadOfVisitor`: the newest earlier lead of this business that came with the same website visitor (the site's own id, or
//    the tracking script's visitor id of its visit). Used by the composition root when a lead is made from a chat (src/app/chat-lead.ts).
//    Inside the tenant only (row level security); an erased lead has no identifier row and no touches left, so it is never found.
//  * `leadMarksFor`: what the Lead answer shows (`website_match`, `returning`). The earlier lead's id is shown only when this reader
//    may see that lead (the one rule, lead-access.ts), its person is active (not erased or merged) and not held from the reader; else
//    null and the kind stays. So a pointer an older worker left behind never shows a lead the reader may not see (review L-C).
// Schema 108 only: on 107 nothing is read and the answer carries neither part. Nothing here writes or logs; the values never go to a
// log, the change feed, a webhook or an audit row.
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import { websiteWhatsappReady } from '../../platform/inbound/websites.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { getContact, heldVisibleTo } from '../contact/index.ts';
import { leadForViewer } from './lead-access.ts';
import { type ReturningKind, SITE_ID_KEPT, VISITOR_KEPT } from './site-marks.ts';

export type { LeadSiteMarks, ReturningKind } from './site-marks.ts';

/**
 * The newest earlier lead of this business with the same website visitor: first by the site's own id on a lead, then by the script's
 * visitor id of a lead's visit. Undefined when there is none (or on schema 107). Uses the partial indexes of S7-1.
 */
export async function earlierLeadOfVisitor(
  tx: TenantTx,
  ids: { readonly siteVisitorId?: string | undefined; readonly visitorId?: string | undefined },
): Promise<string | undefined> {
  if (!(await websiteWhatsappReady(tx))) return undefined;
  if (typeof ids.siteVisitorId === 'string' && SITE_ID_KEPT.test(ids.siteVisitorId)) {
    const r = await tx.db
      .selectFrom('inquiry.first_touch_identifier as f')
      .innerJoin('inquiry.inquiry as q', 'q.id', 'f.inquiry_id')
      .select('q.id')
      .where('f.site_visitor_id', '=', ids.siteVisitorId)
      .orderBy('q.created_at', 'desc')
      .orderBy('q.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (r) return r.id;
  }
  if (typeof ids.visitorId === 'string' && VISITOR_KEPT.test(ids.visitorId)) {
    const r = await tx.db
      .selectFrom('inquiry.touch as t')
      .innerJoin('inquiry.inquiry as q', 'q.id', 't.inquiry_id')
      .select('q.id')
      .where('t.visitor_id', '=', ids.visitorId)
      .orderBy('q.created_at', 'desc')
      .orderBy('q.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (r) return r.id;
  }
  return undefined;
}

/** The parts of the Lead answer (the API's `WebsiteMatch` and `LeadReturning`). */
export interface LeadMarksOut {
  readonly website_match: { site_visitor_id: string | null; whatsapp_ref: string | null } | null;
  readonly returning: { kind: ReturningKind; same_visitor_lead_id: string | null } | null;
}

/** Whether this reader may see the earlier lead a label names: seen in its Location, its person active and not held from them. */
async function pointerShown(tx: TenantTx, grants: Grants, leadId: string): Promise<boolean> {
  const seen = await leadForViewer(tx, grants, leadId);
  if (!seen) return false;
  const person = await getContact(tx, seen.rec.contactId);
  return person !== undefined && person.status === 'active' && (await heldVisibleTo(tx, grants, person));
}

/**
 * The website marks and the label of these Leads, for the Lead answer (and a chat's answer, which shows its lead's label). Undefined
 * on schema 107 (the parts are left out). A Lead with no row reads as nulls. The caller has already decided the reader sees each Lead.
 */
export async function leadMarksFor(
  tx: TenantTx,
  grants: Grants,
  leadIds: readonly string[],
): Promise<Map<string, LeadMarksOut> | undefined> {
  if (!(await websiteWhatsappReady(tx))) return undefined;
  const out = new Map<string, LeadMarksOut>();
  const ids = [...new Set(leadIds.filter(isUuid))];
  if (ids.length === 0) return out;
  const rows = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select(['inquiry_id', 'site_visitor_id', 'whatsapp_ref', 'returning_kind', 'same_visitor_lead_id'])
    .where('inquiry_id', 'in', ids)
    .execute();
  // one look per earlier lead named, however many leads name it
  const shown = new Map<string, boolean>();
  for (const r of rows) {
    const earlier = r.same_visitor_lead_id;
    if (earlier !== null && !shown.has(earlier)) shown.set(earlier, await pointerShown(tx, grants, earlier));
    out.set(r.inquiry_id, {
      website_match:
        r.site_visitor_id !== null || r.whatsapp_ref !== null
          ? { site_visitor_id: r.site_visitor_id, whatsapp_ref: r.whatsapp_ref }
          : null,
      returning:
        r.returning_kind !== null
          ? {
              kind: r.returning_kind,
              same_visitor_lead_id: earlier !== null && shown.get(earlier) === true ? earlier : null,
            }
          : null,
    });
  }
  return out;
}

/**
 * The New / Returning label of these Leads for a reader who has not been checked against them (a chat's answer shows its lead's
 * label): only Leads this reader may see (pointerShown, the same rule) are in the answer. Undefined on schema 107.
 */
export async function leadLabelsForViewer(
  tx: TenantTx,
  grants: Grants,
  leadIds: readonly string[],
): Promise<Map<string, LeadMarksOut['returning']> | undefined> {
  if (!(await websiteWhatsappReady(tx))) return undefined;
  const seen: string[] = [];
  for (const id of new Set(leadIds.filter(isUuid))) if (await pointerShown(tx, grants, id)) seen.push(id);
  const marks = await leadMarksFor(tx, grants, seen);
  const out = new Map<string, LeadMarksOut['returning']>();
  for (const [id, m] of marks ?? []) out.set(id, m.returning);
  return out;
}

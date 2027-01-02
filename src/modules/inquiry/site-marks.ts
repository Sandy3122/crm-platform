// M15-S7 (PADR-105): the website marks and the New / Returning label a lead made from a chat is written with (the insert of
// createInquiry). Apart from returning.ts so the commands do not import the reader (no import cycle). Pure checks and one schema read.
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import { websiteWhatsappReady } from '../../platform/inbound/websites.ts';

export type ReturningKind = 'new' | 'known_number' | 'same_visitor';

/** What a lead made from a chat writes on its identifier row, with the lead (the label may afterwards only be emptied). */
export interface LeadSiteMarks {
  readonly siteVisitorId?: string | undefined;
  readonly whatsappRef?: string | undefined;
  readonly returningKind?: ReturningKind | undefined;
  /** only with `same_visitor` */
  readonly sameVisitorLeadId?: string | null | undefined;
}

/** the table's own checks (current.sql, schema 108): a value they would refuse is left out, never cut */
export const SITE_ID_KEPT = /^[A-Za-z0-9._:-]{6,100}$/;
const REF_KEPT = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;
export const VISITOR_KEPT = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS: readonly ReturningKind[] = ['new', 'known_number', 'same_visitor'];

/** The identifier columns of the marks, as checked values (for the insert of a new Lead); empty on schema 107. */
export async function siteMarkColumns(
  tx: TenantTx,
  m: LeadSiteMarks | undefined,
): Promise<{
  site_visitor_id?: string | null;
  whatsapp_ref?: string | null;
  returning_kind?: ReturningKind | null;
  same_visitor_lead_id?: string | null;
}> {
  if (m === undefined || !(await websiteWhatsappReady(tx))) return {};
  const kind = m.returningKind !== undefined && KINDS.includes(m.returningKind) ? m.returningKind : null;
  const earlier =
    kind === 'same_visitor' && typeof m.sameVisitorLeadId === 'string' && isUuid(m.sameVisitorLeadId)
      ? m.sameVisitorLeadId
      : null;
  return {
    site_visitor_id:
      typeof m.siteVisitorId === 'string' && SITE_ID_KEPT.test(m.siteVisitorId) ? m.siteVisitorId : null,
    whatsapp_ref: typeof m.whatsappRef === 'string' && REF_KEPT.test(m.whatsappRef) ? m.whatsappRef : null,
    returning_kind: kind,
    same_visitor_lead_id: earlier,
  };
}

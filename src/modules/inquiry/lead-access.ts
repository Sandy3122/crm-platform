// Who may see one Lead (M16-08e): the one rule, shared by the Lead routes (`visible` in routes.ts, GET /v1/inquiries/{id} and
// its visit) and by "try it" in the automation builder (src/app/workflow-try.ts). A Lead is seen with `inquiries.view` in its
// own Location; another tenant's, an unknown and a malformed id are not there at all (row level security). Whether its
// Contact is held is reported, not decided: a route lets a holder read it (and audits that), "try it" never does.
// Nothing here writes or logs.
import type { TenantTx } from '../../platform/db/index.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import { getInquiry, type InquiryRecord } from './commands.ts';

/** The Lead when this reader may see it in its Location, with whether its Contact is under a retention hold; else null. */
export async function leadForViewer(
  tx: TenantTx,
  grants: Grants,
  id: string,
): Promise<{ rec: InquiryRecord; held: boolean } | null> {
  const rec = await getInquiry(tx, id);
  if (!rec || !grants.has('inquiries.view', rec.locationId)) return null;
  return { rec, held: (await activeHold(tx, 'contact', rec.contactId)) !== undefined };
}

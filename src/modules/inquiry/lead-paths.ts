// The values of a lead an automation step may copy into a field (M16-08c part 2; PADR-051, PADR-101 and amendment 6): a
// path such as `{{lead.utm_params.gclid}}` is the whole value of the step, a plain look-up, no formula, filter or default.
//
//  * `lead.utm_params.<name>`: a kept URL value of the LATEST visit, or of the only one there is; `lead.first_utm_params.<name>`
//    the first visit, no fallback (the one shared reader, `visitValue` in visit-read.ts, which M16-08b part 2 uses too).
//  * `lead.utm_params.<click id>`: every click id (one set per lead, so not under `first_...`).
//  * the fixed facts of a lead (labels for stage, lost reason, Location and source; codes, yes/no or an instant for the rest)
//    and the ad ids stored with a Meta lead.
//  * `lead.fields.<key>`: an ordinary custom field (active, class normal, not a reference) WITHOUT a special right.
// Never a path: name, phone, e-mail, notes, messages, page, referrer, visitor id, Meta lead id, result seed, assigned
// person, sensitive or health fields, a field with a special right, a URL name that usually carries a person
// (`isPersonalUrlName`), a URL name whose mapping points to a field with a right (the rule of `visitShownTo`).
//
// The list is built for an EMPTY set of grants: what a run may read is exactly what is listed, and a field that gets a right
// later stops giving a value. A run checks the path against this list again, after the lead is locked. A value is returned
// byte for byte; nothing here logs it, and the caller writes codes only.
import type { FactValue } from '../../platform/automation/conditions.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { type FieldDefinition, listFieldDefinitions } from '../../platform/fields/index.ts';
import { WHATSAPP_CLICK_ID } from '../../platform/inbound/click-ids.ts';
import { Grants, type PermissionCatalogue } from '../../platform/policy/index.ts';
import type { InquiryRecord } from './commands.ts';
import { inquiryConditionFacts } from './condition-facts.ts';
import { isClickName, isPersonalUrlName, keptTrackingNames, loadTracking } from './tracking.ts';
import { OTHER_CLICK_IDS, VISIT_CLICK_IDS } from './visit.ts';
import { shutUrlNames, visitValue } from './visit-read.ts';

/** The longest path a step may hold, braces included. */
export const LEAD_PATH_MAX = 200;

/** The type of the value a path gives (a label or a code is text). */
export type LeadPathType = 'text' | 'number' | 'boolean' | 'date' | 'datetime';
export type LeadPathGroup = 'lead' | 'latest_visit' | 'first_visit' | 'click_id' | 'field';

export interface LeadPath {
  /** as a step holds it: `{{lead....}}`, lower case */
  path: string;
  label: string;
  group: LeadPathGroup;
  type: LeadPathType;
}

const NO_GRANTS = new Grants([]);
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const SHAPE = /^\{\{([^{}\u0000-\u001f\u007f-\u009f\s]+)\}\}$/;

/**
 * The inside of a path (`lead.utm_params.gclid`), lower case, or null when the text is no single path: text around it, two
 * paths together, empty braces, a space or a control character, longer than `LEAD_PATH_MAX`. Whether the path is KNOWN is
 * a question for `leadPaths`, never for the shape.
 */
export function parseLeadPath(text: string): string | null {
  if (typeof text !== 'string' || [...text].length > LEAD_PATH_MAX) return null;
  const m = SHAPE.exec(text);
  return m ? (m[1] as string).toLowerCase() : null;
}

const asPath = (inner: string): string => `{{${inner}}}`;

/** The click ids, in one list: ours, the WhatsApp one and the other platforms' (18). */
const CLICK_IDS: readonly string[] = [...VISIT_CLICK_IDS, WHATSAPP_CLICK_ID, ...OTHER_CLICK_IDS];

const FIXED: readonly { key: string; label: string; type: LeadPathType }[] = [
  { key: 'stage', label: 'Stage', type: 'text' },
  { key: 'lost_reason', label: 'Lost reason', type: 'text' },
  { key: 'location', label: 'Location', type: 'text' },
  { key: 'source', label: 'Source', type: 'text' },
  { key: 'source_category', label: 'Source type', type: 'text' },
  { key: 'customer_kind', label: 'New or existing customer', type: 'text' },
  { key: 'repeated', label: 'Repeated lead', type: 'boolean' },
  { key: 'created_at', label: 'Created', type: 'datetime' },
  { key: 'campaign_id', label: 'Campaign id', type: 'text' },
  { key: 'adset_id', label: 'Ad set id', type: 'text' },
  { key: 'ad_id', label: 'Ad id', type: 'text' },
  { key: 'form_id', label: 'Form id', type: 'text' },
];

/** A custom field that may be a source: active, class normal, not a reference, and no special right. */
const sourceField = (d: FieldDefinition): boolean =>
  d.status === 'active' && d.classification === 'normal' && d.type !== 'reference' && d.permission === null;

/**
 * Every path of this tenant, as a run may read it (no grants at all). The editor's list is this list for a viewer who may
 * read leads (`leadPathsFor`); a run reads only a path on it.
 */
export async function leadPaths(tx: TenantTx, permissions: PermissionCatalogue): Promise<LeadPath[]> {
  const out: LeadPath[] = FIXED.map((f) => ({
    path: asPath(`lead.${f.key}`),
    label: f.label,
    group: 'lead',
    type: f.type,
  }));
  const tracking = await loadTracking(tx);
  const shut = await shutUrlNames(tx, { grants: NO_GRANTS, permissions });
  const labels = new Map(
    (await tx.db.selectFrom('inquiry.url_value').select(['name', 'label']).execute()).map((r) => [
      r.name,
      r.label,
    ]),
  );
  const names = keptTrackingNames(tracking)
    .values.filter((n) => !isClickName(n) && !isPersonalUrlName(n) && !shut.has(n))
    .sort();
  for (const n of names) {
    const label = labels.get(n) ?? n;
    out.push({ path: asPath(`lead.utm_params.${n}`), label, group: 'latest_visit', type: 'text' });
    out.push({ path: asPath(`lead.first_utm_params.${n}`), label, group: 'first_visit', type: 'text' });
  }
  for (const c of CLICK_IDS)
    out.push({ path: asPath(`lead.utm_params.${c}`), label: c, group: 'click_id', type: 'text' });
  for (const d of await listFieldDefinitions(tx, 'inquiry'))
    if (sourceField(d))
      out.push({
        path: asPath(`lead.fields.${d.key.toLowerCase()}`),
        label: d.label,
        group: 'field',
        type: d.type === 'choice' ? 'text' : (d.type as LeadPathType),
      });
  return out;
}

/**
 * The paths this viewer may see in the editor, never a value. Every path on the list needs no right of its own (that is
 * why it may be read by a run), so a viewer sees the whole list, as the editor's list of fields shows a field without a
 * right to every holder of `workflows.view`; a URL name that THIS viewer may not see (`shutUrlNames`) is left out as well.
 */
export async function leadPathsFor(
  tx: TenantTx,
  viewer: { grants: Grants; permissions: PermissionCatalogue },
): Promise<LeadPath[]> {
  const shut = await shutUrlNames(tx, viewer);
  const url = /^\{\{lead\.(?:first_)?utm_params\.(.+)\}\}$/;
  return (await leadPaths(tx, viewer.permissions)).filter((p) => {
    const m = p.group === 'click_id' ? null : url.exec(p.path);
    return !m || !shut.has(m[1] as string);
  });
}

const text = (v: unknown): string | null => {
  if (typeof v === 'string') return v.length > 0 ? v : null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return null;
};

async function clickId(tx: TenantTx, inquiryId: string, name: string): Promise<string | null> {
  if ((OTHER_CLICK_IDS as readonly string[]).includes(name)) {
    const r = await tx.db
      .selectFrom('inquiry.touch_click_id')
      .select('value')
      .where('inquiry_id', '=', inquiryId)
      .where('name', '=', name)
      .executeTakeFirst();
    return text(r?.value);
  }
  const r = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select(['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'ctwa_clid'])
    .where('inquiry_id', '=', inquiryId)
    .executeTakeFirst();
  return r ? text((r as Record<string, unknown>)[name]) : null;
}

async function labelOf(
  tx: TenantTx,
  table: 'inquiry.stage' | 'inquiry.lost_reason' | 'inquiry.source',
  id: string | null,
): Promise<string | null> {
  if (id === null) return null;
  const r = await tx.db.selectFrom(table).select('label').where('id', '=', id).executeTakeFirst();
  return text(r?.label);
}

async function fixedValue(tx: TenantTx, lead: InquiryRecord, key: string): Promise<string | null> {
  switch (key) {
    case 'stage':
      return labelOf(tx, 'inquiry.stage', lead.stageId);
    case 'lost_reason':
      return labelOf(tx, 'inquiry.lost_reason', lead.lostReasonId);
    case 'source':
      return labelOf(tx, 'inquiry.source', lead.firstTouch.sourceId);
    case 'location': {
      const r = await tx.db
        .selectFrom('platform.location')
        .select('name')
        .where('id', '=', lead.locationId)
        .executeTakeFirst();
      return text(r?.name);
    }
    case 'source_category':
      return lead.firstTouch.sourceCategory;
    case 'customer_kind':
      return lead.patientKind;
    case 'repeated': {
      // the one reading of "repeated" (the condition fact); a Contact that cannot be read gives no value
      const v: FactValue | null | { blocked: string } = await inquiryConditionFacts.read(
        tx,
        { entityType: 'inquiry', entityId: lead.id },
        'inquiry.repeated',
      );
      return typeof v === 'boolean' ? String(v) : null;
    }
    case 'created_at':
      return lead.createdAt.toISOString();
    case 'campaign_id':
      return text(lead.firstTouch.campaignId);
    case 'adset_id':
      return text(lead.firstTouch.adsetId);
    case 'ad_id':
      return text(lead.firstTouch.adId);
    case 'form_id':
      return text(lead.firstTouch.formId);
    default:
      return null;
  }
}

async function fieldValue(tx: TenantTx, lead: InquiryRecord, key: string): Promise<string | null> {
  const def = (await listFieldDefinitions(tx, 'inquiry')).find(
    (d) => sourceField(d) && d.key.toLowerCase() === key,
  );
  if (!def) return null;
  const v = lead.customValues?.[def.id];
  // a choice gives the label of its option (a choice target matches by label)
  if (def.type === 'choice')
    return typeof v === 'string' ? text(def.options.find((o) => o.id === v)?.label) : null;
  return text(v);
}

/**
 * The value a path gives on this lead NOW, byte for byte, or null (nothing found: the step answers `no_value`). The caller
 * has locked the lead (`lockInquiryForChange`) and passes the record it read, so an erasure cannot slip in between. A path
 * that is not on the list at this moment (unknown, ignored, a personal name, a field with a right) gives null.
 */
export async function readLeadPath(
  tx: TenantTx,
  lead: InquiryRecord,
  path: string,
  permissions: PermissionCatalogue,
): Promise<string | null> {
  const inner = parseLeadPath(path);
  if (inner === null) return null;
  if (!(await leadPaths(tx, permissions)).some((p) => p.path === asPath(inner))) return null;
  const [, group, ...rest] = inner.split('.');
  const name = rest.join('.');
  if (group === 'utm_params' && CLICK_IDS.includes(name)) return clickId(tx, lead.id, name);
  const reader = { grants: NO_GRANTS, permissions, locationId: lead.locationId };
  if (group === 'utm_params') return text(await visitValue(tx, lead.id, name, 'latest', reader));
  if (group === 'first_utm_params') return text(await visitValue(tx, lead.id, name, 'first', reader));
  if (group === 'fields') return fieldValue(tx, lead, name);
  return rest.length === 0 && group !== undefined ? fixedValue(tx, lead, group) : null;
}

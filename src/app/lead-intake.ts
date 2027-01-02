// The lead intake port (M5-06; PADR-014, 037, 052, 042): the composition root's implementation of `LeadIntakePort`,
// joining lead processing (platform) to the contact and inquiry modules. It runs inside the processing transaction and
// uses only the modules' public commands, so every write has its feed entry and audit row (origin `integration`).
//
// Rules:
//  * A person is identified only by a phone or an e-mail, normalized by the locale component (`05c` 66); a lead with
//    neither (or with values that are not a phone or an e-mail) creates nothing.
//  * A phone or e-mail fingerprinted by an erasure (PADR-042) creates nothing: the person asked to be forgotten. With no
//    fingerprint key configured no erasure can have happened, so there is nothing to compare.
//  * Identity is never guessed: exactly one active Contact on the lead's phone and e-mail is the person; none, a new
//    Contact; two or more, a new Contact as well (staff may merge; a family phone is never auto-merged, M1).
//  * A Meta lead whose id a Lead of this tenant already holds creates nothing (M12-05). Every other
//    lead is a NEW Inquiry (PADR-014), with first-touch attribution and the lead id kept apart as an erasable
//    identifier (PADR-052). The Inquiry's Location: the mapped answer or the connection's default; otherwise the
//    Contact's own Location, then the tenant's first Location (an Inquiry always has one; the clinic answer that could
//    not be mapped is listed for staff with the unmapped answers).
//  * Consent only from a ticked box mapped as opt-in evidence, on exactly the contact point it names (form-mapping.ts),
//    and only if that point is on this Contact: a matched Contact's other numbers are never opted in.
//  * M16-11a: a ticked box mapped as `ad_sharing` records the person's "yes" or "no" to sharing results with ad platforms.
//  * createInquiry locks the Contact shared and checks it is active; it runs before the caller keeps the unmapped
//    answers, so an erasure cannot slip between (isolation review M5-05 M2).
//  * M16-03a: the channel, not the category, says whether a lead is a Meta form lead (its lead id is kept and recognised
//    again). A website or webhook lead's visit is read with the business's settings in this same transaction
//    (tracking.ts): the kept names, the ignored click ids removed, the category of the first matching source rule (at
//    creation only) and the options of its mappings, written by the one mapper below after the form's answers (an answer
//    wins). Nothing of a visit refuses the lead: a mapping that cannot be written is dropped silently, and a database fault
//    while the visit is read or its unknown names are listed is undone to a savepoint and reported by a code (`onVisitFault`):
//    the lead is created without its visit (never with click ids the business may have ignored) or without the names.
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  findContactsByPoint,
  getContact,
  listContactPoints,
  recordAdSharing,
  recordConsent,
} from '../modules/contact/index.ts';
import {
  createInquiry,
  type LeadSiteMarks,
  leadOfMetaLead,
  mapWritable,
  noteUnknownUrlNames,
  type ResolvedVisit,
  resolveVisit,
} from '../modules/inquiry/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type TenantTx, withSavepoint } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import { catalogueFor, listFieldDefinitions, typed } from '../platform/fields/index.ts';
import type { UnmappedAnswer } from '../platform/inbound/form-mapping.ts';
import { isIdentified, leadIdentity } from '../platform/inbound/lead-identity.ts';
import type { LeadIntakePort, LeadIntakeRequest, LeadIntakeResult } from '../platform/inbound/port.ts';
import { isSiteId } from '../platform/inbound/site-id-pattern.ts';
import { siteIdWebsites, whatsappTrackingReady } from '../platform/inbound/websites.ts';
import { Grants, type PermissionCatalogue } from '../platform/policy/index.ts';
import { type FingerprintKeys, isErasedValue } from '../platform/retention/index.ts';
import { decideReturning } from './returning-label.ts';

export const NEW_LEAD_NAME = 'Lead';
const REF = /^[A-Za-z0-9_.:-]{1,64}$/;

function nameOf(c: LeadIntakeRequest['intake']['contact']): string {
  const full = c.fullName ?? [c.firstName, c.lastName].filter((x) => x !== null).join(' ');
  const name = full.trim().slice(0, 200);
  return name === '' ? NEW_LEAD_NAME : name;
}

/**
 * The mapped Inquiry answers as custom values (PADR-037). Only ACTIVE fields with no visibility permission of their own,
 * not unique, are filled by an integration; a value is checked against its field type first. Anything that cannot be
 * written is returned as unmapped, never thrown: a field the admin mapped wrongly must not block the lead.
 */
async function customValuesOf(
  tx: TenantTx,
  fields: LeadIntakeRequest['intake']['inquiryFields'],
  fromVisit: ResolvedVisit['fields'] = [],
): Promise<{ changes: Record<string, unknown>; unmapped: UnmappedAnswer[] }> {
  const changes: Record<string, unknown> = {};
  const unmapped: UnmappedAnswer[] = [];
  if (fields.length === 0 && fromVisit.length === 0) return { changes, unmapped };
  const all = await listFieldDefinitions(tx, 'inquiry');
  const defs = new Map(all.map((d) => [d.key, d]));
  for (const f of fields) {
    const def = defs.get(f.fieldKey);
    const fail = (reason: UnmappedAnswer['reason']) =>
      unmapped.push({ fieldKey: f.fieldKey, values: [f.value], reason });
    if (
      !def ||
      def.status !== 'active' ||
      def.permission !== null ||
      def.unique ||
      def.externalOwner !== null
    ) {
      // listed so the admin sees the mapping does not work, but never with the answer: a restricted (health) field's
      // value must not be copied outside the one field-visibility point (isolation review L4)
      unmapped.push({ fieldKey: f.fieldKey, values: [], reason: 'no_mapping' });
      continue;
    }
    if (Object.hasOwn(changes, def.id)) {
      fail('extra_value'); // a single value: the first wins, the others are listed, never lost
      continue;
    }
    let value: unknown = f.value;
    if (def.type === 'choice') {
      const want = f.value.trim().toLowerCase();
      const opt = def.options.find(
        (o) => !o.retired && (o.id === f.value || o.label.trim().toLowerCase() === want),
      );
      if (!opt) {
        fail('unknown_option');
        continue;
      }
      value = opt.id;
    } else if (def.type === 'number') value = Number(f.value.replace(',', '.'));
    else if (def.type === 'boolean') {
      const v = f.value.trim().toLowerCase();
      value = ['yes', 'true', '1'].includes(v) ? true : ['no', 'false', '0'].includes(v) ? false : f.value;
    }
    try {
      typed(def, value);
      changes[def.id] = value;
    } catch {
      fail('no_mapping');
    }
  }
  // M16-03a: the options a visit's URL values map to, by the same checks. An answer of the form wins for its field; what
  // cannot be written (a field archived, an option retired since) is dropped silently: never listed as a form answer
  const byId = new Map(all.map((d) => [d.id, d]));
  for (const m of fromVisit) {
    const def = byId.get(m.fieldId);
    if (!def || !mapWritable(def, m.optionId) || Object.hasOwn(changes, def.id)) continue;
    try {
      typed(def, m.optionId);
      changes[def.id] = m.optionId;
    } catch {
      // dropped: a mapping never stops the lead
    }
  }
  return { changes, unmapped };
}

/** M15-S7: the marks and the label of a form's or webhook's lead (the visit's checked marks; schema 108 only). */
async function formMarks(
  tx: TenantTx,
  visit: LeadIntakeRequest['visit'],
  knownNumber: boolean,
): Promise<LeadSiteMarks | undefined> {
  if (!(await whatsappTrackingReady(tx))) return undefined;
  // isolation review L2: the site's own id is kept only when it is an id of one of the business's `site_id` websites (its
  // pattern, as a whole); anything else a page put there is dropped
  const raw = visit?.siteVisitorId;
  const siteVisitorId =
    raw !== undefined && (await siteIdWebsites(tx)).some((w) => isSiteId(w.pattern, raw)) ? raw : undefined;
  const label = await decideReturning(tx, {
    knownNumber,
    siteVisitorId,
    visitorId: visit?.visitorId,
  });
  return {
    siteVisitorId,
    whatsappRef: visit?.whatsappRef,
    returningKind: label.kind,
    sameVisitorLeadId: label.sameVisitorLeadId,
  };
}

/** A visit that could not be used (M16-03a): ids, a step and a database error code; never a value or a name. */
export interface VisitFault {
  tenantId: string;
  correlationId: string;
  step: 'resolve' | 'note_names';
  errorCode: string;
}

export function createLeadIntake(deps: {
  clock: Clock;
  /** where the new Contact publishes `contact.created` (M6-22) and the Lead `inquiry.created` (M16-01a); without it, no event */
  bus?: EventBus;
  keys?: FingerprintKeys;
  /** the one permission catalogue (custom values are checked through the field catalogue); absent: none are written */
  permissions?: PermissionCatalogue;
  /** M16-03a: told (ids and a fixed step only) when a visit could not be read or its names not listed; the lead goes on */
  onVisitFault?: (fault: VisitFault) => void;
}): LeadIntakePort {
  const fault = (req: LeadIntakeRequest, step: VisitFault['step'], e: unknown) => {
    const code = (e as { code?: unknown } | null)?.code;
    deps.onVisitFault?.({
      tenantId: req.tx.tenantId,
      correlationId: req.correlationId,
      step,
      errorCode: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unexpected',
    });
  };
  return {
    async createLead(req: LeadIntakeRequest): Promise<LeadIntakeResult> {
      const { tx, intake } = req;
      const c: ContactCtx = {
        tx,
        clock: deps.clock,
        registry: req.registry,
        actor: { actorType: 'system', actorId: null, correlationId: req.correlationId },
        origin: 'integration',
        // M6-22: a Contact made from a lead publishes `contact.created`, so a first-contact workflow can start
        ...(deps.bus ? { events: { bus: deps.bus } } : {}),
      };
      // M12-05: the inbox entry is the dedupe, but a restore can lose it and keep the Lead. The sweep then brings the lead
      // again: a second Lead, and the clinic's own workflow could write to the patient twice
      if (req.channel === 'meta_form') {
        const here = await leadOfMetaLead(tx, req.leadRef);
        // M15-L5b: with the Lead that holds it, so the lead log links it
        if (here !== undefined) return { outcome: 'already_here', inquiryId: here };
      }
      // one rule for the submit route and for processing (lead-identity.ts): a mapped Location must exist in this tenant
      const who = await leadIdentity(tx, intake);
      if (!isIdentified(who)) return { outcome: 'not_identified' };
      const { phone, email, mapped } = who;
      const first = who.mapped ?? who.first;

      // no key configured, and somebody was erased here: this throws, and the inbox holds the entry (M12-02f)
      if (phone !== undefined && (await isErasedValue(tx, deps.keys, 'phone', phone)))
        return { outcome: 'erased' };
      if (email !== undefined && (await isErasedValue(tx, deps.keys, 'email', email)))
        return { outcome: 'erased' };
      // M16-03a: what the visit means for this business (never for a Meta form lead, which has none)
      let resolved: ResolvedVisit | undefined;
      if (req.channel !== 'meta_form' && req.visit !== undefined) {
        const raw = req.visit;
        try {
          resolved = await withSavepoint(tx, () => resolveVisit(tx, deps.clock, raw));
        } catch (e) {
          fault(req, 'resolve', e);
        }
      }

      const matches = new Set<string>();
      // M15-S7: a lead from a chat belongs to the thread's own Contact (the inbound identity already decided it); never matched again
      if (req.chat !== undefined) matches.add(req.chat.contactId);
      else if (phone !== undefined)
        for (const id of await findContactsByPoint(tx, { kind: 'phone', value: phone })) matches.add(id);
      if (email !== undefined && req.chat === undefined)
        for (const id of await findContactsByPoint(tx, { kind: 'email', value: email })) matches.add(id);
      let contactId = matches.size === 1 ? [...matches][0] : undefined;
      let newContact = false;
      let contactLocation: string | null = null;
      if (contactId !== undefined) {
        const existing = await getContact(tx, contactId);
        // an erased or merged match is never the person (the module answers it as gone): make a new Contact instead
        if (existing?.status !== 'active') {
          // the thread's Contact went between the thread and here (an erasure waits on its lock, so this is a fault): retry
          if (req.chat !== undefined) throw new Error('chat_contact_gone');
          contactId = undefined;
        } else contactLocation = existing.locationId;
      }
      const locationId = mapped?.id ?? contactLocation ?? first?.id;
      if (locationId === undefined) throw new Error('no_location'); // a tenant without a Location: retry, then dead
      if (contactId === undefined) {
        const created = await createContact(c, { name: nameOf(intake.contact), locationId });
        contactId = created.id;
        newContact = true;
        if (phone !== undefined)
          await addContactPoint(c, contactId, { kind: 'phone', value: phone, primary: true });
        if (email !== undefined)
          await addContactPoint(c, contactId, { kind: 'email', value: email, primary: phone === undefined });
      } else {
        // a known person gave a phone or e-mail they did not have yet (matched on the other one): it is added, never
        // dropped, so staff can reach them and a ticked box can bind to it (milestone review M1)
        const have = await listContactPoints(tx, contactId);
        if (phone !== undefined && !have.some((pt) => pt.kind === 'phone' && pt.value === phone))
          await addContactPoint(c, contactId, { kind: 'phone', value: phone });
        if (email !== undefined && !have.some((pt) => pt.kind === 'email' && pt.value === email))
          await addContactPoint(c, contactId, { kind: 'email', value: email });
      }

      // M15-S7 (PADR-105 decisions 11 and 14; review M6): a lead from a chat brings its label; a website form or an incoming webhook
      // gets the website marks of its visit and its label here, decided as for a chat (known before = `known_number`). Decided before
      // the lead exists, so it never finds itself; nothing on schema 107 (createInquiry writes the marks only on 108).
      const siteMarks = req.chat
        ? {
            siteVisitorId: req.chat.siteVisitorId,
            whatsappRef: req.chat.whatsappRef,
            returningKind: req.chat.returningKind,
            sameVisitorLeadId: req.chat.sameVisitorLeadId,
          }
        : req.channel === 'website' || req.channel === 'webhook'
          ? await formMarks(tx, req.visit, !newContact)
          : undefined;

      const custom = deps.permissions
        ? await customValuesOf(tx, intake.inquiryFields, resolved?.fields)
        : {
            changes: {},
            unmapped: intake.inquiryFields.map(
              (f): UnmappedAnswer => ({ fieldKey: f.fieldKey, values: [f.value], reason: 'no_mapping' }),
            ),
          };
      // M16-01a: the Lead publishes `inquiry.created` too: "new lead" automations start for it, the reports count it
      const leadCtx = { ...c, ...(deps.bus ? { bus: deps.bus } : {}) };
      const inquiry = await createInquiry(leadCtx, {
        ...(deps.permissions && Object.keys(custom.changes).length > 0
          ? {
              custom: {
                changes: custom.changes,
                // an integration holds no field permission: only fields with none are written (checked above)
                grants: new Grants([]),
                catalogue: await catalogueFor(tx, deps.permissions, 'inquiry'),
                // M16-03a: an empty required field never stops a lead from outside (nobody can fill it here); staff must
                skipRequired: true,
              },
            }
          : {}),
        contactId,
        locationId,
        // a source rule changes the category at creation only
        sourceCategory: resolved?.category ?? req.sourceCategory,
        ...(resolved ? { visit: resolved.visit } : {}),
        ...(req.attribution.formId ? { formId: req.attribution.formId } : {}),
        ...(req.attribution.adId ? { adId: req.attribution.adId } : {}),
        ...(req.attribution.adsetId ? { adsetId: req.attribution.adsetId } : {}),
        ...(req.attribution.campaignId ? { campaignId: req.attribution.campaignId } : {}),
        // M15-S111: the Meta campaign, ad set and ad names, written once with the lead (from schema 111)
        ...(req.attribution.campaignName ? { campaignName: req.attribution.campaignName } : {}),
        ...(req.attribution.adsetName ? { adsetName: req.attribution.adsetName } : {}),
        ...(req.attribution.adName ? { adName: req.attribution.adName } : {}),
        organic: req.attribution.organic,
        provenance: 'captured',
        firstTouchAt: req.submittedAt,
        // M16-08f F2a: a request the person made here (a form, a webhook, a Meta lead form), written once with the lead; the
        // only writer, so a lead typed by staff or sent through the public API never has it
        // (not when the time of the request could not be proven: a webhook's mapped "submitted at" missing or unusable)
        // M15-S7: a chat has no request channel of its own yet (the column takes website, webhook and meta_form only)
        ...(req.requestNotProven || req.channel === 'whatsapp' ? {} : { requestChannel: req.channel }),
        // only a Meta lead id is kept as one; a website's submission id is the page's own (its entry is the dedupe)
        ...(req.channel === 'meta_form' && REF.test(req.leadRef)
          ? { identifiers: { metaLeadId: req.leadRef } }
          : {}),
        // M15-S7: the website marks and the New / Returning label of a lead from a chat or a form, written with the lead
        ...(siteMarks ? { siteMarks } : {}),
      });

      // names the business has not chosen: listed by name only, never waiting for another lead
      if (resolved && resolved.unknownNames.length > 0) {
        const names = resolved.unknownNames;
        try {
          await withSavepoint(tx, () => noteUnknownUrlNames(tx, deps.clock, names));
        } catch (e) {
          fault(req, 'note_names', e);
        }
      }

      if (intake.consents.length > 0) {
        const points = await listContactPoints(tx, contactId);
        const consentClock: Clock = { now: () => req.submittedAt };
        for (const k of intake.consents) {
          const value = k.contactPoint === 'phone' ? phone : email;
          const point =
            value === undefined
              ? undefined
              : points.find((p) => p.kind === k.contactPoint && p.value === value);
          // the ticked box covers this point only, and only when it is on this Contact
          if (point === undefined) {
            // the box names a point this Contact does not have (rejected or not given): listed, never consent
            custom.unmapped.push({
              fieldKey: k.checkboxKey,
              values: [],
              reason: 'consent_without_contact_point',
            });
            continue;
          }
          await recordConsent(
            { ...c, clock: consentClock },
            {
              contactPointId: point.id,
              contactId,
              channel: k.channel,
              purpose: k.purpose,
              kind: 'opt_in',
              source: req.consentSource,
              ...(REF.test(req.leadRef) ? { evidenceRef: req.leadRef } : {}),
            },
          );
        }
      }
      // M16-11a: a ticked box of the person's "yes" or "no" to sharing results with ad platforms (no contact point needed). A
      // late form's "no" counts from now, its "yes" from when it was sent (ad-sharing.ts). Whoever knows a phone or an e-mail can
      // send a form: its "yes" never overturns a known person's "no" (checked under the lock of the write). It is kept UNCONFIRMED
      // with the person, once per delivery (source and evidence), for staff to see; staff confirm it by recording a "yes". A choice
      // the person's newest counted record already says is not written again (repeated deliveries cannot fill the history).
      if (intake.adSharing)
        await recordAdSharing(c, {
          contactId,
          choice: intake.adSharing,
          source: req.consentSource,
          ...(REF.test(req.leadRef) ? { evidenceRef: req.leadRef } : {}),
          saidAt: req.submittedAt,
          notOverANo: !newContact,
        });
      return { outcome: 'created', contactId, inquiryId: inquiry.id, newContact, unmapped: custom.unmapped };
    },
  };
}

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
//  * createInquiry locks the Contact shared and checks it is active; it runs before the caller keeps the unmapped
//    answers, so an erasure cannot slip between (isolation review M5-05 M2).
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  findContactsByPoint,
  getContact,
  listContactPoints,
  recordConsent,
} from '../modules/contact/index.ts';
import { createInquiry, hasLeadOfMetaLead } from '../modules/inquiry/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import { catalogueFor, listFieldDefinitions, typed } from '../platform/fields/index.ts';
import type { UnmappedAnswer } from '../platform/inbound/form-mapping.ts';
import { isIdentified, leadIdentity } from '../platform/inbound/lead-identity.ts';
import type { LeadIntakePort, LeadIntakeRequest, LeadIntakeResult } from '../platform/inbound/port.ts';
import { Grants, type PermissionCatalogue } from '../platform/policy/index.ts';
import { type FingerprintKeys, isErasedValue } from '../platform/retention/index.ts';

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
): Promise<{ changes: Record<string, unknown>; unmapped: UnmappedAnswer[] }> {
  const changes: Record<string, unknown> = {};
  const unmapped: UnmappedAnswer[] = [];
  if (fields.length === 0) return { changes, unmapped };
  const defs = new Map((await listFieldDefinitions(tx, 'inquiry')).map((d) => [d.key, d]));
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
  return { changes, unmapped };
}

export function createLeadIntake(deps: {
  clock: Clock;
  /** where the new Contact publishes `contact.created` (M6-22) and the Lead `inquiry.created` (M16-01a); without it, no event */
  bus?: EventBus;
  keys?: FingerprintKeys;
  /** the one permission catalogue (custom values are checked through the field catalogue); absent: none are written */
  permissions?: PermissionCatalogue;
}): LeadIntakePort {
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
      if (req.sourceCategory !== 'website' && (await hasLeadOfMetaLead(tx, req.leadRef)))
        return { outcome: 'already_here' };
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

      const matches = new Set<string>();
      if (phone !== undefined)
        for (const id of await findContactsByPoint(tx, { kind: 'phone', value: phone })) matches.add(id);
      if (email !== undefined)
        for (const id of await findContactsByPoint(tx, { kind: 'email', value: email })) matches.add(id);
      let contactId = matches.size === 1 ? [...matches][0] : undefined;
      let newContact = false;
      let contactLocation: string | null = null;
      if (contactId !== undefined) {
        const existing = await getContact(tx, contactId);
        // an erased or merged match is never the person (the module answers it as gone): make a new Contact instead
        if (!existing || existing.status !== 'active') contactId = undefined;
        else contactLocation = existing.locationId;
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

      const custom = deps.permissions
        ? await customValuesOf(tx, intake.inquiryFields)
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
        sourceCategory: req.sourceCategory,
        ...(req.attribution.formId ? { formId: req.attribution.formId } : {}),
        ...(req.attribution.adId ? { adId: req.attribution.adId } : {}),
        ...(req.attribution.adsetId ? { adsetId: req.attribution.adsetId } : {}),
        ...(req.attribution.campaignId ? { campaignId: req.attribution.campaignId } : {}),
        organic: req.attribution.organic,
        provenance: 'captured',
        firstTouchAt: req.submittedAt,
        // only a Meta lead id is kept as one; a website's submission id is the page's own (its entry is the dedupe)
        ...(req.sourceCategory !== 'website' && REF.test(req.leadRef)
          ? { identifiers: { metaLeadId: req.leadRef } }
          : {}),
      });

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
      return { outcome: 'created', contactId, inquiryId: inquiry.id, newContact, unmapped: custom.unmapped };
    },
  };
}

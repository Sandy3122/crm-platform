// Form answers to records (PADR-037 `05c` 65-67, 79-83; M5-06 pure part). One function for Meta lead forms and the
// website forms (hosted and server-side): it applies the tenant's map to a submission and says what goes where. It
// writes nothing; the processing step (M5-06) hands the result to the owning modules.
//
// Rules:
//   * Standard fields (name, phone, e-mail) use the PLATFORM's mapping into identity resolution; a tenant map cannot
//     redirect them, and a tenant may send its own keys there too (`contact` target: a website form's `mobile`).
//     Phone and e-mail are returned raw: the locale component normalizes them, never this file (`05c` 66).
//   * ONE phone and ONE e-mail per submission: extra values are listed, never sent to identity resolution, so one
//     submission cannot reach many people (independent review H1).
//   * Everything else follows the tenant's map, keyed by the form's field key, never by its label (`05c` 81).
//   * An answer with no mapping, or a value the map does not know, never blocks the lead: it is left out of the record,
//     kept raw in `unmapped` for later re-mapping, and no option is created by itself (`05c` 67).
//   * A consent checkbox is evidence only when it is checked AND the tenant mapped it as opt-in evidence (`05c` 83), and
//     it covers exactly ONE contact point: the submitted phone (WhatsApp, SMS) or e-mail. No point, no consent.
//   * M16-11a: a box mapped as `ad_sharing` is the person's "yes" or "no" to sharing results with ad platforms. Only a ticked
//     box counts (an unticked one records nothing), it needs no phone or e-mail, and a ticked "no" wins over a ticked "yes".
//     A message consent box is never a "yes" to sharing.
//   * The Location comes from a mapped answer, else the connection's default; a mapped clinic question answered with a
//     value the map does not know, or left blank, gives no Location (listed for staff), never the default, so a lead is
//     not placed in the wrong clinic.
//   * Input is untrusted (Meta's values are untyped JSON): a value that is not text is ignored, never a crash that
//     would block the lead.
// The answers are personal data: nothing here logs, and the result lives only for one processing run.

/**
 * The platform's standard keys (Meta's standard questions as they appear in `field_data`, and the hosted form's own
 * names). To confirm against a live Meta form at the M5 demo (docs/status/META-LEADADS-FACTS.md section 6); a key
 * not listed here can still reach identity resolution through the tenant's `contact` target.
 */
export const STANDARD_FIELDS = {
  full_name: 'full_name',
  first_name: 'first_name',
  last_name: 'last_name',
  phone_number: 'phone',
  phone: 'phone',
  email: 'email',
} as const satisfies Record<string, ContactField>;

export type ContactField = 'full_name' | 'first_name' | 'last_name' | 'phone' | 'email';

export type FieldTarget =
  /** a Contact field, through identity resolution (a tenant's own key for a phone, e-mail or name) */
  | { readonly kind: 'contact'; readonly field: ContactField }
  /** an Inquiry custom field; `options` maps an answer value to the field's option key (select fields only) */
  | {
      readonly kind: 'inquiry_field';
      readonly fieldKey: string;
      readonly options?: Readonly<Record<string, string>>;
    }
  /** a "which clinic" question: an answer value to a Location id */
  | { readonly kind: 'location'; readonly values: Readonly<Record<string, string>> }
  /**
   * M16-05: a part of the lead's website visit (an incoming webhook only). Read by the caller before this mapper runs
   * (lead-source-processing.ts); here such an answer is left alone, never listed.
   */
  | VisitTarget
  | { readonly kind: 'ignore' };

/**
 * M16-05: where a value of a tool's body goes in the lead's visit. M16-08f F2a: `submitted_at` is the moment the person sent
 * the request (the lead's first touch time, never later than its arrival); it rides with the visit parts because, like them,
 * it is no answer of the person, and so the contract's closed list of kinds stays as it was.
 */
export type VisitPart =
  | 'value'
  | 'click_id'
  | 'page'
  | 'referrer'
  | 'visitor_id'
  | 'clicked_at'
  | 'submitted_at';
export interface VisitTarget {
  readonly kind: 'visit';
  readonly part: VisitPart;
  /** the URL value's or click id's name (`utm_source`, `gclid`); only for `value` and `click_id` */
  readonly name?: string;
  /** the touch a value, page or referrer belongs to; the first by default */
  readonly touch?: 'first' | 'latest';
}

export interface ConsentTarget {
  readonly kind: 'consent';
  /** WhatsApp opt-in is PADR-037 `05c` 83; SMS and e-mail follow the same rule for their own contact point */
  readonly channel: 'whatsapp' | 'sms' | 'email';
  readonly purpose: 'marketing';
}

/** M16-11a: a ticked box is the person's "yes" or "no" to sharing their results with ad platforms. */
export interface AdSharingTarget {
  readonly kind: 'ad_sharing';
  readonly choice: 'yes' | 'no';
}

export interface FormMap {
  /** by the form's field key (build it with `Object.create(null)` or from a Map: a key may be `__proto__`) */
  readonly fields: Readonly<Record<string, FieldTarget>>;
  /** by the checkbox key; a checkbox not named here is never consent */
  readonly consents: Readonly<Record<string, ConsentTarget | AdSharingTarget | { readonly kind: 'ignore' }>>;
  /** the connection's or hosted form's default Location, used when the form asks no mapped Location question */
  readonly defaultLocationId: string | null;
}

export interface FormAnswer {
  readonly key: string;
  readonly values: readonly unknown[];
}
export interface FormCheckbox {
  readonly key: string;
  readonly checked: boolean;
}

export type UnmappedReason =
  | 'no_mapping'
  | 'unknown_option'
  | 'unknown_location'
  | 'extra_value'
  | 'checkbox_no_mapping'
  | 'consent_without_contact_point'
  | 'duplicate_key';

export interface UnmappedAnswer {
  readonly fieldKey: string;
  /** raw, for later re-mapping; personal data */
  readonly values: readonly string[];
  readonly reason: UnmappedReason;
}

export interface FormIntake {
  readonly contact: {
    readonly fullName: string | null;
    readonly firstName: string | null;
    readonly lastName: string | null;
    /** raw: the locale component normalizes it; one per submission */
    readonly phone: string | null;
    readonly email: string | null;
  };
  /** false when the submission gives no phone and no e-mail: processing creates no Contact from it */
  readonly identified: boolean;
  readonly inquiryFields: readonly { readonly fieldKey: string; readonly value: string }[];
  readonly locationId: string | null;
  readonly locationFrom: 'answer' | 'default' | 'none';
  /** each consent covers exactly the one contact point it names */
  readonly consents: readonly {
    readonly checkboxKey: string;
    readonly channel: ConsentTarget['channel'];
    readonly purpose: 'marketing';
    readonly contactPoint: 'phone' | 'email';
  }[];
  /** M16-11a: a ticked box mapped as `ad_sharing`; absent when none was ticked */
  readonly adSharing?: 'yes' | 'no';
  readonly unmapped: readonly UnmappedAnswer[];
}

const MAX_TEXT = 2_000;
/** Answers are compared without case or surrounding spaces ("Jumeirah " is "jumeirah"). */
const norm = (v: string): string => v.trim().toLowerCase();
const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;
const lookup = (table: Readonly<Record<string, string>>, value: string): string | undefined => {
  const wanted = norm(value);
  for (const [k, v] of Object.entries(table)) if (norm(k) === wanted) return v;
  return undefined;
};

export function applyFormMap(
  answers: readonly FormAnswer[],
  checkboxes: readonly FormCheckbox[],
  map: FormMap,
  /**
   * M16-05: `mapFirst` (an incoming webhook): the business's map wins over the standard keys, because a tool's top-level
   * `email` may be the account owner's. Meta and the website forms keep the standard keys first.
   */
  opts: { readonly mapFirst?: boolean } = {},
): FormIntake {
  const mapped = (key: string) => opts.mapFirst === true && own(map.fields, key) !== undefined;
  const contact: Record<ContactField, string | null> = {
    full_name: null,
    first_name: null,
    last_name: null,
    phone: null,
    email: null,
  };
  const inquiryFields: { fieldKey: string; value: string }[] = [];
  const unmapped: UnmappedAnswer[] = [];
  let answerLocation: string | null = null;
  let locationUnknown = false;
  const seen = new Set<string>();

  /** the first value wins for each Contact field; the rest is listed, never sent to identity resolution */
  const toContact = (fieldKey: string, field: ContactField, values: string[]) => {
    const [first, ...rest] = values;
    if (contact[field] === null && first !== undefined) contact[field] = first.trim();
    else if (first !== undefined) rest.unshift(first);
    if (rest.length > 0) unmapped.push({ fieldKey, values: rest, reason: 'extra_value' });
  };

  // untrusted input: an answer without a text key is skipped, never a crash that blocks the lead
  const textValues = (raw: unknown): string[] =>
    (Array.isArray(raw) ? raw : [])
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.slice(0, MAX_TEXT));
  const valid: { key: string; keyNorm: string; values: string[] }[] = [];
  for (const a of answers as readonly unknown[]) {
    const key = typeof a === 'object' && a !== null ? (a as { key?: unknown }).key : undefined;
    if (typeof key !== 'string' || key === '') continue;
    const values = textValues((a as { values?: unknown }).values);
    // a key answered twice (in any letter case) is read once: the first wins; the repeat is listed, never lost
    const keyNorm = norm(key);
    if (seen.has(keyNorm)) {
      if (values.length > 0) unmapped.push({ fieldKey: key, values, reason: 'duplicate_key' });
      continue;
    }
    seen.add(keyNorm);
    valid.push({ key, keyNorm, values });
  }

  // standard keys first, whatever the question order: a tenant's own `contact` key never takes their place
  for (const a of valid) {
    const standard = own<ContactField>(STANDARD_FIELDS, a.keyNorm);
    if (standard !== undefined && !mapped(a.key)) toContact(a.key, standard, a.values);
  }
  for (const a of valid) {
    if (own<ContactField>(STANDARD_FIELDS, a.keyNorm) !== undefined && !mapped(a.key)) continue;
    const values = a.values;
    const target = own(map.fields, a.key);
    if (target === undefined) {
      if (values.length > 0) unmapped.push({ fieldKey: a.key, values, reason: 'no_mapping' });
      continue;
    }
    // a visit's part is read by the caller (an incoming webhook); never an answer and never listed
    if (target.kind === 'ignore' || target.kind === 'visit') continue;
    if (target.kind === 'contact') {
      toContact(a.key, target.field, values);
      continue;
    }
    if (target.kind === 'location') {
      // any known value wins; a blank or unknown answer to a mapped clinic question gives no Location
      const id = values.map((v) => lookup(target.values, v)).find((x) => x !== undefined);
      if (id !== undefined) {
        if (answerLocation === null) answerLocation = id;
      } else {
        locationUnknown = true;
        unmapped.push({ fieldKey: a.key, values, reason: 'unknown_location' });
      }
      continue;
    }
    if (values.length === 0) continue;
    // an Inquiry field: free text as given, a select field only through its options
    if (target.options === undefined) {
      inquiryFields.push({ fieldKey: target.fieldKey, value: values.join(', ').slice(0, MAX_TEXT) });
      continue;
    }
    const known: string[] = [];
    const unknown: string[] = [];
    for (const v of values) {
      const option = lookup(target.options, v);
      if (option === undefined) unknown.push(v);
      else if (!known.includes(option)) known.push(option);
    }
    for (const option of known) inquiryFields.push({ fieldKey: target.fieldKey, value: option });
    if (unknown.length > 0) unmapped.push({ fieldKey: a.key, values: unknown, reason: 'unknown_option' });
  }

  const consents: FormIntake['consents'][number][] = [];
  let adSharing: 'yes' | 'no' | undefined;
  const seenBoxes = new Set<string>();
  for (const c of checkboxes as readonly unknown[] as readonly (FormCheckbox | null | undefined)[]) {
    if (!c || typeof c.key !== 'string' || c.key === '') continue;
    if (seenBoxes.has(c.key)) continue;
    seenBoxes.add(c.key);
    const target = own(map.consents, c.key);
    const checked = c.checked === true; // only an explicit true is ticked
    if (target === undefined) {
      // listed so the admin can map it; never treated as consent, and mapping it later never creates consent
      unmapped.push({
        fieldKey: c.key,
        values: [checked ? 'checked' : 'unchecked'],
        reason: 'checkbox_no_mapping',
      });
      continue;
    }
    if (target.kind === 'ad_sharing') {
      // a "no" wins over a "yes" ticked on the same form
      if (checked && adSharing !== 'no') adSharing = target.choice;
      continue;
    }
    if (target.kind !== 'consent' || !checked) continue;
    const contactPoint = target.channel === 'email' ? 'email' : 'phone';
    if (contact[contactPoint] === null) {
      unmapped.push({ fieldKey: c.key, values: ['checked'], reason: 'consent_without_contact_point' });
      continue;
    }
    consents.push({ checkboxKey: c.key, channel: target.channel, purpose: target.purpose, contactPoint });
  }

  const locationId = answerLocation ?? (locationUnknown ? null : map.defaultLocationId);
  const locationFrom: FormIntake['locationFrom'] =
    answerLocation !== null ? 'answer' : locationId !== null ? 'default' : 'none';

  return {
    contact: {
      fullName: contact.full_name,
      firstName: contact.first_name,
      lastName: contact.last_name,
      phone: contact.phone,
      email: contact.email,
    },
    // a name alone can never be matched again: only a phone or an e-mail identifies a person
    identified: contact.phone !== null || contact.email !== null,
    inquiryFields,
    locationId,
    locationFrom,
    consents,
    ...(adSharing ? { adSharing } : {}),
    unmapped,
  };
}

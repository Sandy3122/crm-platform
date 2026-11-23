// Form answers to records (PADR-037 `05c` 65-67, 79-83; M5-06 pure part). One function for Meta lead forms and the
// website forms (hosted and server-side): it applies the tenant's map to a submission and says what goes where. It
// writes nothing; the processing step (M5-06) hands the result to the owning modules.
//
// Rules:
//   * Standard fields (name, phone, e-mail) use the PLATFORM's mapping into identity resolution; a tenant map cannot
//     redirect them. Phone and e-mail are returned raw: the locale component normalizes them, never this file (`05c` 66).
//   * Everything else follows the tenant's map, keyed by the form's field key, never by its label (`05c` 81).
//   * An answer with no mapping, or a value the map does not know, never blocks the lead: it is left out of the record,
//     kept raw in `unmapped` for later re-mapping, and no option is created by itself (`05c` 67).
//   * A consent checkbox is evidence only when it is checked AND the tenant mapped it as opt-in evidence (`05c` 83).
//   * The Location comes from a mapped answer, else the connection's default; an answer the map does not know gives no
//     Location (listed for staff), never the default, so a lead is not placed in the wrong clinic.
// The answers are personal data: nothing here logs, and the result lives only for one processing run.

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
  /** an Inquiry custom field; `options` maps an answer value to the field's option key (select fields only) */
  | {
      readonly kind: 'inquiry_field';
      readonly fieldKey: string;
      readonly options?: Readonly<Record<string, string>>;
    }
  /** a "which clinic" question: an answer value to a Location id */
  | { readonly kind: 'location'; readonly values: Readonly<Record<string, string>> }
  | { readonly kind: 'ignore' };

export interface ConsentTarget {
  readonly kind: 'consent';
  readonly channel: 'whatsapp' | 'sms' | 'email';
  readonly purpose: 'marketing';
}

export interface FormMap {
  /** by the form's field key */
  readonly fields: Readonly<Record<string, FieldTarget>>;
  /** by the checkbox key; a checkbox not named here is never consent */
  readonly consents: Readonly<Record<string, ConsentTarget | { readonly kind: 'ignore' }>>;
  /** the connection's or hosted form's default Location, used when the form asks no mapped Location question */
  readonly defaultLocationId: string | null;
}

export interface FormAnswer {
  readonly key: string;
  readonly values: readonly string[];
}
export interface FormCheckbox {
  readonly key: string;
  readonly checked: boolean;
}

export type UnmappedReason = 'no_mapping' | 'unknown_option' | 'unknown_location' | 'checkbox_no_mapping';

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
    /** raw: the locale component normalizes them */
    readonly phones: readonly string[];
    readonly emails: readonly string[];
  };
  readonly inquiryFields: readonly { readonly fieldKey: string; readonly value: string }[];
  readonly locationId: string | null;
  readonly locationFrom: 'answer' | 'default' | 'none';
  readonly consents: readonly {
    readonly checkboxKey: string;
    readonly channel: ConsentTarget['channel'];
    readonly purpose: 'marketing';
  }[];
  readonly unmapped: readonly UnmappedAnswer[];
}

const MAX_TEXT = 2_000;
/** Answers are compared without case or surrounding spaces ("Jumeirah " is "jumeirah"). */
const norm = (v: string): string => v.trim().toLowerCase();
const lookup = (table: Readonly<Record<string, string>>, value: string): string | undefined => {
  const wanted = norm(value);
  for (const [k, v] of Object.entries(table)) if (norm(k) === wanted) return v;
  return undefined;
};
const firstText = (values: readonly string[]): string | null => {
  const v = values.find((x) => x.trim() !== '');
  return v === undefined ? null : v.trim().slice(0, MAX_TEXT);
};

export function applyFormMap(
  answers: readonly FormAnswer[],
  checkboxes: readonly FormCheckbox[],
  map: FormMap,
): FormIntake {
  let fullName: string | null = null;
  let firstName: string | null = null;
  let lastName: string | null = null;
  const phones: string[] = [];
  const emails: string[] = [];
  const inquiryFields: { fieldKey: string; value: string }[] = [];
  const unmapped: UnmappedAnswer[] = [];
  let answerLocation: string | null = null;
  let locationUnknown = false;
  const seen = new Set<string>();

  for (const a of answers) {
    // a key answered twice is read once: the first wins, so a repeated key cannot overwrite a mapped answer
    if (seen.has(a.key)) continue;
    seen.add(a.key);
    const values = a.values.filter((v) => v.trim() !== '').map((v) => v.slice(0, MAX_TEXT));
    if (values.length === 0) continue;

    const standardKey = norm(a.key);
    const standard = Object.hasOwn(STANDARD_FIELDS, standardKey)
      ? (STANDARD_FIELDS as Readonly<Record<string, ContactField>>)[standardKey]
      : undefined;
    if (standard !== undefined) {
      const text = firstText(values);
      if (standard === 'full_name') fullName = text;
      else if (standard === 'first_name') firstName = text;
      else if (standard === 'last_name') lastName = text;
      else if (standard === 'phone') phones.push(...values.map((v) => v.trim()));
      else emails.push(...values.map((v) => v.trim()));
      continue;
    }

    const target = Object.hasOwn(map.fields, a.key) ? map.fields[a.key] : undefined;
    if (target === undefined) {
      unmapped.push({ fieldKey: a.key, values, reason: 'no_mapping' });
      continue;
    }
    if (target.kind === 'ignore') continue;
    if (target.kind === 'location') {
      const id = lookup(target.values, values[0] as string);
      if (id !== undefined && answerLocation === null) answerLocation = id;
      else if (id === undefined) {
        locationUnknown = true;
        unmapped.push({ fieldKey: a.key, values, reason: 'unknown_location' });
      }
      continue;
    }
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
  const seenBoxes = new Set<string>();
  for (const c of checkboxes) {
    if (seenBoxes.has(c.key)) continue;
    seenBoxes.add(c.key);
    const target = Object.hasOwn(map.consents, c.key) ? map.consents[c.key] : undefined;
    if (target === undefined) {
      // listed so the admin can map it; never treated as consent
      unmapped.push({
        fieldKey: c.key,
        values: [c.checked ? 'checked' : 'unchecked'],
        reason: 'checkbox_no_mapping',
      });
      continue;
    }
    if (target.kind === 'consent' && c.checked)
      consents.push({ checkboxKey: c.key, channel: target.channel, purpose: target.purpose });
  }

  const locationId = answerLocation ?? (locationUnknown ? null : map.defaultLocationId);
  const locationFrom: FormIntake['locationFrom'] =
    answerLocation !== null ? 'answer' : locationId !== null ? 'default' : 'none';

  return {
    contact: { fullName, firstName, lastName, phones, emails },
    inquiryFields,
    locationId,
    locationFrom,
    consents,
    unmapped,
  };
}

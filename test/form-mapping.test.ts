// M5-06 (pure part): form answers to records under the tenant's map (PADR-037 `05c` 65-67, 79-83). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { applyFormMap, type FormAnswer, type FormMap } from '../src/platform/inbound/form-mapping.ts';

const LOC_JUMEIRAH = '0190a000-0000-7000-8000-000000000001';
const LOC_MARINA = '0190a000-0000-7000-8000-000000000002';
const LOC_DEFAULT = '0190a000-0000-7000-8000-000000000009';

const map: FormMap = {
  fields: {
    which_clinic: { kind: 'location', values: { Jumeirah: LOC_JUMEIRAH, 'Dubai Marina': LOC_MARINA } },
    treatment: {
      kind: 'inquiry_field',
      fieldKey: 'treatment',
      options: { Implants: 'implants', Whitening: 'whitening' },
    },
    best_time: { kind: 'inquiry_field', fieldKey: 'best_time_to_call' },
    utm_note: { kind: 'ignore' },
  },
  consents: {
    marketing_optin: { kind: 'consent', channel: 'whatsapp', purpose: 'marketing' },
    terms_seen: { kind: 'ignore' },
  },
  defaultLocationId: LOC_DEFAULT,
};

const answers = (over: FormAnswer[] = []): FormAnswer[] => [
  { key: 'full_name', values: ['Synthetic Person'] },
  { key: 'phone_number', values: [' +971500000001 '] },
  { key: 'email', values: ['person@example.invalid'] },
  ...over,
];

describe('standard fields use the platform mapping', () => {
  it('name, phone and e-mail go to the Contact raw (the locale component normalizes them)', () => {
    const r = applyFormMap(answers(), [], map);
    expect(r.contact).toEqual({
      fullName: 'Synthetic Person',
      firstName: null,
      lastName: null,
      phone: '+971500000001',
      email: 'person@example.invalid',
    });
    expect(r.unmapped).toEqual([]);
  });

  it('a tenant map cannot redirect a standard field', () => {
    const hijack: FormMap = {
      ...map,
      fields: { ...map.fields, phone_number: { kind: 'inquiry_field', fieldKey: 'x' } },
    };
    const r = applyFormMap(answers(), [], hijack);
    expect(r.contact.phone).toBe('+971500000001');
    expect(r.inquiryFields).toEqual([]);
  });
});

describe('tenant-mapped answers (keyed by field key)', () => {
  it('a select answer goes through its options; free text is kept as given; ignored fields vanish', () => {
    const r = applyFormMap(
      answers([
        { key: 'treatment', values: ['implants '] },
        { key: 'best_time', values: ['After 5 pm'] },
        { key: 'utm_note', values: ['spring'] },
      ]),
      [],
      map,
    );
    expect(r.inquiryFields).toEqual([
      { fieldKey: 'treatment', value: 'implants' },
      { fieldKey: 'best_time_to_call', value: 'After 5 pm' },
    ]);
    expect(r.unmapped).toEqual([]);
  });

  it('an unmapped question and an unknown option never block: kept raw, listed, no option created', () => {
    const r = applyFormMap(
      answers([
        { key: 'new_question', values: ['Yes please'] },
        { key: 'treatment', values: ['Braces', 'Whitening'] },
      ]),
      [],
      map,
    );
    expect(r.inquiryFields).toEqual([{ fieldKey: 'treatment', value: 'whitening' }]);
    expect(r.unmapped).toEqual([
      { fieldKey: 'new_question', values: ['Yes please'], reason: 'no_mapping' },
      { fieldKey: 'treatment', values: ['Braces'], reason: 'unknown_option' },
    ]);
    expect(r.contact.fullName).toBe('Synthetic Person'); // the lead still goes through
  });

  it('a key that looks like an inherited property is not a mapping', () => {
    const r = applyFormMap(answers([{ key: 'constructor', values: ['x'] }]), [], map);
    expect(r.unmapped).toEqual([{ fieldKey: 'constructor', values: ['x'], reason: 'no_mapping' }]);
  });

  it('a key answered twice is read once (the first wins)', () => {
    const r = applyFormMap(
      answers([
        { key: 'treatment', values: ['Implants'] },
        { key: 'treatment', values: ['Whitening'] },
      ]),
      [],
      map,
    );
    expect(r.inquiryFields).toEqual([{ fieldKey: 'treatment', value: 'implants' }]);
  });
});

describe('Location', () => {
  it('a mapped clinic answer wins over the default, without case or spaces', () => {
    const r = applyFormMap(answers([{ key: 'which_clinic', values: [' dubai marina'] }]), [], map);
    expect([r.locationId, r.locationFrom]).toEqual([LOC_MARINA, 'answer']);
  });
  it('no clinic question: the default Location', () => {
    expect(applyFormMap(answers(), [], map)).toMatchObject({
      locationId: LOC_DEFAULT,
      locationFrom: 'default',
    });
  });
  it('an unknown clinic answer: no Location and listed, never the default (not the wrong clinic)', () => {
    const r = applyFormMap(answers([{ key: 'which_clinic', values: ['Abu Dhabi'] }]), [], map);
    expect([r.locationId, r.locationFrom]).toEqual([null, 'none']);
    expect(r.unmapped).toEqual([
      { fieldKey: 'which_clinic', values: ['Abu Dhabi'], reason: 'unknown_location' },
    ]);
  });
  it('no question and no default: none', () => {
    expect(applyFormMap(answers(), [], { ...map, defaultLocationId: null }).locationFrom).toBe('none');
  });
});

describe('consent checkboxes (no consent is assumed)', () => {
  it('only a checked box mapped as opt-in evidence gives consent', () => {
    const r = applyFormMap(
      answers(),
      [
        { key: 'marketing_optin', checked: true },
        { key: 'terms_seen', checked: true },
      ],
      map,
    );
    expect(r.consents).toEqual([
      { checkboxKey: 'marketing_optin', channel: 'whatsapp', purpose: 'marketing', contactPoint: 'phone' },
    ]);
  });
  it('an unchecked mapped box gives nothing', () => {
    expect(applyFormMap(answers(), [{ key: 'marketing_optin', checked: false }], map).consents).toEqual([]);
  });
  it('an unmapped box gives nothing and is listed for the admin', () => {
    const r = applyFormMap(answers(), [{ key: 'new_box', checked: true }], map);
    expect(r.consents).toEqual([]);
    expect(r.unmapped).toEqual([{ fieldKey: 'new_box', values: ['checked'], reason: 'checkbox_no_mapping' }]);
  });
});

describe('limits', () => {
  it('empty answers are skipped and long text is cut', () => {
    const r = applyFormMap(
      answers([
        { key: 'best_time', values: ['x'.repeat(5_000)] },
        { key: 'new_question', values: ['   '] },
      ]),
      [],
      map,
    );
    expect(r.inquiryFields[0]?.value.length).toBe(2_000);
    expect(r.unmapped).toEqual([]);
  });
});

describe('independent review fixes', () => {
  it('one phone and one e-mail per submission: one ticked box can never opt in many numbers', () => {
    const many = Array.from({ length: 20 }, (_, i) => `+9715000001${String(i).padStart(2, '0')}`);
    const r = applyFormMap(
      [
        { key: 'phone', values: many },
        { key: 'email', values: ['a@example.invalid', 'b@example.invalid'] },
      ],
      [{ key: 'marketing_optin', checked: true }],
      map,
    );
    expect(r.contact.phone).toBe(many[0]);
    expect(r.contact.email).toBe('a@example.invalid');
    expect(r.consents).toEqual([
      { checkboxKey: 'marketing_optin', channel: 'whatsapp', purpose: 'marketing', contactPoint: 'phone' },
    ]);
    expect(r.unmapped).toEqual([
      { fieldKey: 'phone', values: many.slice(1), reason: 'extra_value' },
      { fieldKey: 'email', values: ['b@example.invalid'], reason: 'extra_value' },
    ]);
  });

  it('a ticked box with no contact point for its channel gives no consent and is listed', () => {
    const r = applyFormMap(
      [{ key: 'full_name', values: ['Synthetic Person'] }],
      [{ key: 'marketing_optin', checked: true }],
      map,
    );
    expect(r.consents).toEqual([]);
    expect(r.unmapped).toEqual([
      { fieldKey: 'marketing_optin', values: ['checked'], reason: 'consent_without_contact_point' },
    ]);
  });

  it("a tenant's own key can go to a Contact field through identity resolution (a website form's mobile)", () => {
    const own: FormMap = { ...map, fields: { ...map.fields, mobile: { kind: 'contact', field: 'phone' } } };
    const r = applyFormMap([{ key: 'mobile', values: ['+971500000002'] }], [], own);
    expect(r.contact.phone).toBe('+971500000002');
    expect(r.inquiryFields).toEqual([]);
  });

  it('a standard key wins over a tenant key for the same Contact field; the other is listed', () => {
    const own: FormMap = { ...map, fields: { ...map.fields, mobile: { kind: 'contact', field: 'phone' } } };
    const r = applyFormMap(
      [
        { key: 'phone_number', values: ['+971500000001'] },
        { key: 'mobile', values: ['+971500000002'] },
      ],
      [],
      own,
    );
    expect(r.contact.phone).toBe('+971500000001');
    expect(r.unmapped).toEqual([{ fieldKey: 'mobile', values: ['+971500000002'], reason: 'extra_value' }]);
  });

  it('a value that is not text is ignored, never a crash that blocks the lead', () => {
    const r = applyFormMap(
      [
        { key: 'full_name', values: [null, 7, 'Synthetic Person'] },
        { key: 'treatment', values: [{ x: 1 }] },
      ],
      [],
      map,
    );
    expect(r.contact.fullName).toBe('Synthetic Person');
    expect(r.inquiryFields).toEqual([]);
  });

  it('a key repeated in another letter case is read once (the first wins)', () => {
    const r = applyFormMap(
      [
        { key: 'full_name', values: ['A Person'] },
        { key: 'FULL_NAME', values: ['B Person'] },
      ],
      [],
      map,
    );
    expect(r.contact.fullName).toBe('A Person');
  });

  it('a mapped clinic question left blank gives no Location (never the default); any known value counts', () => {
    expect(applyFormMap(answers([{ key: 'which_clinic', values: ['  '] }]), [], map)).toMatchObject({
      locationId: null,
      locationFrom: 'none',
    });
    expect(
      applyFormMap(answers([{ key: 'which_clinic', values: ['zzz', 'Jumeirah'] }]), [], map).locationId,
    ).toBe(LOC_JUMEIRAH);
  });

  it('a submission with no name, phone or e-mail is marked not identified', () => {
    expect(applyFormMap([{ key: 'best_time', values: ['now'] }], [], map).identified).toBe(false);
    expect(applyFormMap(answers(), [], map).identified).toBe(true);
  });

  it('only an explicit true is a ticked box', () => {
    const r = applyFormMap(
      answers(),
      [{ key: 'marketing_optin', checked: 'true' as unknown as boolean }],
      map,
    );
    expect(r.consents).toEqual([]);
  });
});

describe('second review fixes', () => {
  const own: FormMap = { ...map, fields: { ...map.fields, mobile: { kind: 'contact', field: 'phone' } } };

  it('the standard key wins whatever the question order (a tenant key first does not take its place)', () => {
    const r = applyFormMap(
      [
        { key: 'mobile', values: ['+971500000002'] },
        { key: 'phone_number', values: ['+971500000001'] },
      ],
      [{ key: 'marketing_optin', checked: true }],
      own,
    );
    expect(r.contact.phone).toBe('+971500000001');
    expect(r.unmapped).toEqual([{ fieldKey: 'mobile', values: ['+971500000002'], reason: 'extra_value' }]);
    expect(r.consents).toMatchObject([{ contactPoint: 'phone' }]);
  });

  it('an answer or a checkbox without a text key, or null, is skipped, never a crash', () => {
    const r = applyFormMap(
      [
        null as never,
        { key: undefined as never, values: ['x'] },
        { key: 7 as never, values: ['x'] },
        { key: 'phone', values: null as never },
        ...answers(),
      ],
      [null as never, { key: 5 as never, checked: true }, { key: 'marketing_optin', checked: true }],
      map,
    );
    expect(r.contact.phone).toBe('+971500000001');
    expect(r.consents).toHaveLength(1);
  });

  it('a repeated key (any letter case) is listed as a duplicate, never silently lost', () => {
    const r = applyFormMap(
      [
        { key: 'treatment', values: ['Implants'] },
        { key: 'Treatment', values: ['Whitening'] },
      ],
      [],
      map,
    );
    expect(r.inquiryFields).toEqual([{ fieldKey: 'treatment', value: 'implants' }]);
    expect(r.unmapped).toEqual([{ fieldKey: 'Treatment', values: ['Whitening'], reason: 'duplicate_key' }]);
  });

  it('a name alone does not identify a person (it could never be matched again)', () => {
    expect(applyFormMap([{ key: 'full_name', values: ['Synthetic Person'] }], [], map).identified).toBe(
      false,
    );
    expect(applyFormMap([{ key: 'email', values: ['p@example.invalid'] }], [], map).identified).toBe(true);
  });
});

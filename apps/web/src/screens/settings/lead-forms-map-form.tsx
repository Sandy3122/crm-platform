// The sheet that maps one question of a hosted form (M5-09): to a field of the contact, a custom field of the lead record
// (a choice field with its answers matched to its choices), a Location (answers matched to Locations), consent (the
// channel), or nothing. The question key is typed only for a question that has not arrived yet; one that did arrive comes
// filled in. Answers typed here are the clinic's own setup words, not a lead's answers.
import { useEffect, useId, useRef, useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { entityLabel } from '@/nav/labels';
import { SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { lower, t } from '@/records/t';
import {
  type CustomField,
  type FieldMap,
  setMap,
  useInquiryFields,
  useLeadFormsWrite,
} from './lead-forms-data';
import {
  CHANNELS,
  type Channel,
  CONTACT_FIELDS,
  type ContactField,
  checkFieldKey,
  KINDS,
  type MapKind,
} from './lead-forms-rules';
import { channelWords, contactFieldWords, kindWords, listWords } from './lead-forms-words';

type Target = Record<string, unknown>;
const NONE = '';

/** answer -> value pairs back to one answers-text per value (what the person typed), for a map being changed */
function invert(pairs: unknown): Record<string, string> {
  const out: Record<string, string[]> = {};
  if (pairs && typeof pairs === 'object') {
    for (const [answer, value] of Object.entries(pairs as Record<string, unknown>)) {
      if (typeof value !== 'string') continue;
      const list = out[value] ?? [];
      list.push(answer);
      out[value] = list;
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n')]));
}

/** Lines of one box: each is an answer that means this value. */
const answersOf = (text: string): string[] =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

export function MapForm({
  formId,
  fieldKey,
  existing,
  onClose,
}: {
  formId: string;
  /** the question the sheet was opened for; null when the person adds a question that has not arrived yet */
  fieldKey: string | null;
  existing: FieldMap | undefined;
  onClose: () => void;
}) {
  const target = (existing?.target ?? {}) as Target;
  const [key, setKey] = useState(fieldKey ?? '');
  const [kind, setKind] = useState<MapKind>(existing?.kind ?? 'contact');
  const [contact, setContact] = useState<ContactField>(
    CONTACT_FIELDS.find((f) => f === target.field) ?? 'full_name',
  );
  const [inquiry, setInquiry] = useState<string>(
    typeof target.field_key === 'string' ? target.field_key : NONE,
  );
  const [optionText, setOptionText] = useState<Record<string, string>>(() => invert(target.options));
  const [locationText, setLocationText] = useState<Record<string, string>>(() => invert(target.values));
  const [channel, setChannel] = useState<Channel>(CHANNELS.find((c) => c === target.channel) ?? 'whatsapp');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});

  const fields = useInquiryFields(kind === 'inquiry_field');
  const locations = useLocationsQuery();
  const chosen: CustomField | undefined = fields.data?.find((f) => f.key === inquiry);
  const isChoice = chosen?.field_type === 'choice';

  const write = useLeadFormsWrite(setMap(formId, key.trim()), (f) =>
    f === 'field_key' ? 'key' : f.startsWith('target') ? 'target' : null,
  );

  // a problem that belongs to a whole group of boxes (not one of them): the fieldset names it, and focus goes to it
  const optionsErrorId = useId();
  const valuesErrorId = useId();
  const optionsError = useRef<HTMLParagraphElement>(null);
  const valuesError = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (errors.key || errors.inquiry) return;
    const target = errors.options ? optionsError.current : errors.values ? valuesError.current : null;
    if (!target) return;
    const frame = requestAnimationFrame(() => target.focus());
    return () => cancelAnimationFrame(frame);
  }, [errors]);

  const choicesFor = (rows: { id: string; label: string }[], text: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const row of rows) for (const answer of answersOf(text[row.id] ?? '')) out[answer] = row.id;
    return out;
  };

  const submit = async () => {
    const found: Record<string, string | undefined> = {};
    const k = checkFieldKey(key);
    if (k === 'required') found.key = fieldMessage('required');
    else if (k === 'format')
      found.key = t(
        'leadForms.map.key.format',
        'Start with a lower-case letter, then use lower-case letters, digits and underscores (up to 100).',
      );
    else if (k === 'reserved')
      found.key = t(
        'leadForms.map.key.reserved',
        'This name is kept for the spam trap and cannot be mapped.',
      );
    let body: { kind: MapKind; target: Target } = { kind, target: {} };
    if (kind === 'contact') body = { kind, target: { field: contact } };
    if (kind === 'consent') body = { kind, target: { channel, purpose: 'marketing' } };
    if (kind === 'inquiry_field') {
      if (inquiry === NONE) found.inquiry = t('leadForms.map.inquiry.required', 'Choose a field.');
      else if (isChoice) {
        const options = choicesFor(
          (chosen?.options ?? []).filter((o) => !o.retired),
          optionText,
        );
        if (Object.keys(options).length === 0)
          found.options = t(
            'leadForms.map.options.required',
            'Match at least one answer to a choice, or the answers cannot be saved.',
          );
        body = { kind, target: { field_key: inquiry, options } };
      } else body = { kind, target: { field_key: inquiry } };
    }
    if (kind === 'location') {
      const values = choicesFor(
        (locations.data ?? []).map((l) => ({ id: l.id, label: l.name })),
        locationText,
      );
      if (Object.keys(values).length === 0)
        found.values = t('leadForms.map.locations.required', 'Match at least one answer to a Location.');
      body = { kind, target: { values } };
    }
    setErrors(found);
    if (Object.values(found).some(Boolean)) return;
    if (await write.submit(body as { kind: MapKind; target: Record<string, never> })) onClose();
  };

  return (
    <SheetForm
      write={write}
      submitLabel={
        existing ? t('leadForms.map.save', 'Save mapping') : t('leadForms.map.create', 'Map this question')
      }
      pendingLabel={t('leadForms.map.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="key"
        label={t('leadForms.map.key', 'Question key')}
        description={t(
          'leadForms.map.key.help',
          'The name your website form gives this question, for example full_name. It cannot be changed here once chosen.',
        )}
        value={key}
        onChange={setKey}
        isReadOnly={fieldKey !== null}
        autoFocus={fieldKey === null}
        isRequired
        validationBehavior="aria"
        {...(errors.key ? { error: errors.key } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <SelectField
        name="kind"
        label={t('leadForms.map.kind', 'Where the answer goes')}
        value={kind}
        options={KINDS.map((x) => ({ id: x, label: kindWords(x) }))}
        onChange={(v) => setKind(KINDS.find((x) => x === v) ?? 'contact')}
      />
      {kind === 'contact' ? (
        <SelectField
          name="contact"
          label={t('leadForms.map.contact', '{contact} field', { contact: entityLabel('contact', 'one') })}
          description={t(
            'leadForms.map.contact.help',
            'A phone number or e-mail is also how the CRM finds a person it already knows.',
          )}
          value={contact}
          options={CONTACT_FIELDS.map((x) => ({ id: x, label: contactFieldWords(x) }))}
          onChange={(v) => setContact(CONTACT_FIELDS.find((x) => x === v) ?? 'full_name')}
        />
      ) : null}
      {kind === 'inquiry_field' ? (
        <>
          <SelectField
            name="inquiry"
            label={t('leadForms.map.inquiry', 'Custom field of the {lead}', {
              lead: lower(entityLabel('inquiry', 'one')),
            })}
            value={inquiry}
            placeholder={
              fields.isPending
                ? t('leadForms.map.inquiry.loading', 'Loading fields…')
                : t('leadForms.map.inquiry.choose', 'Choose a field')
            }
            options={(fields.data ?? []).map((f) => ({ id: f.key, label: f.label }))}
            onChange={setInquiry}
            {...(errors.inquiry ? { error: errors.inquiry } : {})}
          />
          {fields.isError ? (
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'leadForms.map.inquiry.unavailable',
                'The list of custom fields could not be loaded. You may not be allowed to see it. Try again later.',
              )}
            </p>
          ) : null}
          {fields.data && fields.data.length === 0 ? (
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'leadForms.map.inquiry.none',
                'There are no custom fields for {leads} yet. Add one under Settings, Customisation.',
                { leads: lower(entityLabel('inquiry', 'many')) },
              )}
            </p>
          ) : null}
          {isChoice ? (
            <fieldset
              className="flex flex-col gap-3"
              aria-describedby={errors.options ? optionsErrorId : undefined}
            >
              <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {t('leadForms.map.options', 'Which answers mean which choice')}
              </legend>
              <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t(
                  'leadForms.map.options.help',
                  'Type the answers the form can send for each choice, one per line. An answer left out is listed as not matched.',
                )}
              </p>
              {(chosen?.options ?? [])
                .filter((o) => !o.retired)
                .map((o) => (
                  <FormField
                    key={o.id}
                    name={`option-${o.id}`}
                    label={o.label}
                    value={optionText[o.id] ?? ''}
                    onChange={(v) => setOptionText((prev) => ({ ...prev, [o.id]: v }))}
                    validationBehavior="aria"
                  >
                    <Textarea rows={2} autoComplete="off" spellCheck={false} />
                  </FormField>
                ))}
              {errors.options ? (
                <p
                  id={optionsErrorId}
                  ref={optionsError}
                  tabIndex={-1}
                  role="alert"
                  className="text-[length:var(--text-sm)] text-[var(--color-danger)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
                >
                  {errors.options}
                </p>
              ) : null}
            </fieldset>
          ) : null}
        </>
      ) : null}
      {kind === 'location' ? (
        <fieldset
          className="flex flex-col gap-3"
          aria-describedby={errors.values ? valuesErrorId : undefined}
        >
          <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('leadForms.map.locations', 'Which answers mean which Location')}
          </legend>
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'leadForms.map.locations.help',
              'For a question like “Which clinic?”. Type the answers the form can send for each Location, one per line.',
            )}
          </p>
          {locations.isError ? (
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'leadForms.map.locations.unavailable',
                'The Locations could not be loaded. Try again later.',
              )}
            </p>
          ) : null}
          {(locations.data ?? []).map((l) => (
            <FormField
              key={l.id}
              name={`location-${l.id}`}
              label={l.name}
              value={locationText[l.id] ?? ''}
              onChange={(v) => setLocationText((prev) => ({ ...prev, [l.id]: v }))}
              validationBehavior="aria"
            >
              <Textarea rows={2} autoComplete="off" spellCheck={false} />
            </FormField>
          ))}
          {errors.values ? (
            <p
              id={valuesErrorId}
              ref={valuesError}
              tabIndex={-1}
              role="alert"
              className="text-[length:var(--text-sm)] text-[var(--color-danger)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
            >
              {errors.values}
            </p>
          ) : null}
        </fieldset>
      ) : null}
      {kind === 'consent' ? (
        <SelectField
          name="channel"
          label={t('leadForms.map.channel', 'Channel the person agreed to')}
          description={t(
            'leadForms.map.channel.help',
            'For a tick box such as “I agree to be contacted for offers”. Consent counts only when the box is ticked and the form also gives the phone number or e-mail for this channel.',
          )}
          value={channel}
          options={CHANNELS.map((x) => ({ id: x, label: channelWords(x) }))}
          onChange={(v) => setChannel(CHANNELS.find((x) => x === v) ?? 'whatsapp')}
        />
      ) : null}
      {kind === 'ignore' ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'leadForms.map.ignore.help',
            'The answer is left out and no longer listed as not placed. You can map it later.',
          )}
        </p>
      ) : null}
    </SheetForm>
  );
}

/** Where a saved mapping sends its question, in a few words (never the answers of any lead). */
export function targetSummary(
  map: FieldMap,
  labels: {
    locationName: (id: string) => string | undefined;
    fieldLabel: (key: string) => string | undefined;
  },
): string {
  const target = map.target as Target;
  switch (map.kind) {
    case 'contact':
      return t('leadForms.summary.contact', '{contact}: {field}', {
        contact: entityLabel('contact', 'one'),
        field: contactFieldWords(
          (CONTACT_FIELDS.find((f) => f === target.field) ?? 'full_name') as ContactField,
        ),
      });
    case 'inquiry_field': {
      const key = typeof target.field_key === 'string' ? target.field_key : '';
      return t('leadForms.summary.inquiry', '{lead} field: {field}', {
        lead: entityLabel('inquiry', 'one'),
        field: labels.fieldLabel(key) ?? key,
      });
    }
    case 'location': {
      const values = (target.values ?? {}) as Record<string, string>;
      const names = [...new Set(Object.values(values))]
        .map((id) => labels.locationName(id))
        .filter((n): n is string => Boolean(n));
      return names.length > 0
        ? t('leadForms.summary.location', 'Location: {names}', { names: listWords(names) })
        : t(
            'leadForms.summary.locationCount',
            'Location, {count, plural, one {# matched answer} other {# matched answers}}',
            { count: Object.keys(values).length },
          );
    }
    case 'consent':
      return t('leadForms.summary.consent', 'Consent to be contacted by {channel}', {
        channel: channelWords((CHANNELS.find((c) => c === target.channel) ?? 'whatsapp') as Channel),
      });
    case 'ignore':
      return t('leadForms.summary.ignore', 'Ignored');
  }
}

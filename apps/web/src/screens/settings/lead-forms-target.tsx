// The "where does this answer go" part of a mapping, shared by the two screens that map answers: a hosted form's question
// (lead-forms-map-form.tsx) and a field of an incoming webhook (screens/integrations/incoming-map.tsx). One place, so
// the two cannot drift: a field of the contact, a custom field of the lead record (a choice field with its answers matched
// to its choices), a Location (answers matched to Locations), consent (the channel), a part of the lead's visit (incoming
// webhooks only), or nothing. The words typed here are the business's own setup words, not a lead's answers.
import { useEffect, useId, useRef, useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { entityLabel } from '@/nav/labels';
import { SelectField } from '@/records/form-fields';
import { useLocationsQuery } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { type CustomField, useInquiryFields } from './lead-forms-data';
import {
  CHANNELS,
  type Channel,
  CLICK_ID_NAMES,
  CONTACT_FIELDS,
  type ContactField,
  checkUrlValueName,
  hasTouch,
  KINDS,
  type MapKind,
  type PickKind,
  pickOf,
  SHARING_CHOICES,
  type SharingChoice,
  SOURCE_KINDS,
  sharingBody,
  type Touch,
  VISIT_PARTS,
  type VisitPart,
} from './lead-forms-rules';
import {
  channelWords,
  contactFieldWords,
  kindWords,
  listWords,
  sharingChoiceWords,
  sharingTickWords,
  touchWords,
  visitPartWords,
} from './lead-forms-words';

type Target = Record<string, unknown>;
const NONE = '';

/** A kind with its target, as the API takes and gives it. */
export interface TargetValue {
  kind: MapKind;
  target: Target;
}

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

type Errors = Record<string, string | undefined>;

export function useTarget(
  existing: TargetValue | undefined,
  options: { visit?: boolean; focusBlocked?: boolean } = {},
) {
  const target = (existing?.target ?? {}) as Target;
  const [kind, setKind] = useState<PickKind>(existing ? pickOf(existing) : 'contact');
  const [sharing, setSharing] = useState<SharingChoice | ''>(
    SHARING_CHOICES.find((c) => c === target.choice) ?? '',
  );
  const [contact, setContact] = useState<ContactField>(
    CONTACT_FIELDS.find((f) => f === target.field) ?? 'full_name',
  );
  const [inquiry, setInquiry] = useState<string>(
    typeof target.field_key === 'string' ? target.field_key : NONE,
  );
  const [optionText, setOptionText] = useState<Record<string, string>>(() => invert(target.options));
  const [locationText, setLocationText] = useState<Record<string, string>>(() => invert(target.values));
  const [channel, setChannel] = useState<Channel>(CHANNELS.find((c) => c === target.channel) ?? 'whatsapp');
  const [part, setPart] = useState<VisitPart>(VISIT_PARTS.find((p) => p === target.part) ?? 'value');
  const [urlName, setUrlName] = useState<string>(typeof target.name === 'string' ? target.name : '');
  const [touch, setTouch] = useState<Touch>(target.touch === 'latest' ? 'latest' : 'first');
  const [errors, setErrors] = useState<Errors>({});

  const fields = useInquiryFields(kind === 'inquiry_field');
  const locations = useLocationsQuery();
  const chosen: CustomField | undefined = fields.data?.find((f) => f.key === inquiry);
  const isChoice = chosen?.field_type === 'choice';

  // a problem that belongs to a whole group of boxes (not one of them): the fieldset names it, and focus goes to it
  const optionsErrorId = useId();
  const valuesErrorId = useId();
  const optionsError = useRef<HTMLParagraphElement>(null);
  const valuesError = useRef<HTMLParagraphElement>(null);
  const focusBlocked = options.focusBlocked === true;
  useEffect(() => {
    if (focusBlocked || errors.inquiry || errors.visit) return;
    const node = errors.options ? optionsError.current : errors.values ? valuesError.current : null;
    if (!node) return;
    const frame = requestAnimationFrame(() => node.focus());
    return () => cancelAnimationFrame(frame);
  }, [errors, focusBlocked]);

  const choicesFor = (rows: { id: string; label: string }[], text: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const row of rows) for (const answer of answersOf(text[row.id] ?? '')) out[answer] = row.id;
    return out;
  };

  /** The body to send, or null with the problems set on the boxes. */
  const validate = (): TargetValue | null => {
    const found: Errors = {};
    let body: TargetValue = { kind: kind === 'ad_sharing' ? 'consent' : kind, target: {} };
    if (kind === 'contact') body = { kind, target: { field: contact } };
    if (kind === 'consent') body = { kind, target: { channel, purpose: 'marketing' } };
    if (kind === 'ad_sharing') {
      // nothing is chosen for the person: a tick that means the wrong thing would stop, or allow, sharing by mistake
      if (sharing === '') found.sharing = t('leadForms.sharing.required', 'Choose what a ticked box means.');
      else body = sharingBody(sharing);
    }
    if (kind === 'inquiry_field') {
      if (inquiry === NONE) found.inquiry = t('leadForms.map.inquiry.required', 'Choose a field.');
      else if (isChoice) {
        const choices = choicesFor(
          (chosen?.options ?? []).filter((o) => !o.retired),
          optionText,
        );
        if (Object.keys(choices).length === 0)
          found.options = t(
            'leadForms.map.options.required',
            'Match at least one answer to a choice, or the answers cannot be saved.',
          );
        body = { kind, target: { field_key: inquiry, options: choices } };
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
    if (kind === 'visit') {
      const name = urlName.trim();
      const named = part === 'value' || part === 'click_id';
      if (part === 'value') {
        const c = checkUrlValueName(name);
        if (c === 'required') found.visit = fieldMessage('required');
        else if (c === 'format')
          found.visit = t(
            'leadForms.visit.name.format',
            'Start with a lower-case letter, then use lower-case letters, digits and underscores (up to 64).',
          );
        else if (c === 'click_id')
          found.visit = t(
            'leadForms.visit.name.clickId',
            'This name holds a click id. Choose “A click id” above instead.',
          );
      } else if (part === 'click_id' && !(CLICK_ID_NAMES as readonly string[]).includes(name)) {
        found.visit = t('leadForms.visit.clickId.choose', 'Choose a click id.');
      }
      body = {
        kind,
        target: { part, ...(named ? { name } : {}), ...(hasTouch(part) ? { touch } : {}) },
      };
    }
    setErrors(found);
    return Object.values(found).some(Boolean) ? null : body;
  };

  return {
    kind,
    setKind,
    contact,
    setContact,
    inquiry,
    setInquiry,
    optionText,
    setOptionText,
    locationText,
    setLocationText,
    channel,
    setChannel,
    sharing,
    setSharing: (choice: SharingChoice | '') => {
      setSharing(choice);
      setErrors((e) => ({ ...e, sharing: undefined }));
    },
    part,
    setPart,
    urlName,
    setUrlName,
    touch,
    setTouch,
    errors,
    fields,
    locations,
    chosen,
    isChoice,
    ids: { optionsErrorId, valuesErrorId },
    refs: { optionsError, valuesError },
    visit: options.visit === true,
    validate,
  };
}

export type TargetState = ReturnType<typeof useTarget>;

const ERROR_LINE =
  'text-[length:var(--text-sm)] text-[var(--color-danger)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';
const HELP = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

export function TargetFields({ s }: { s: TargetState }) {
  const { kind, errors, fields, locations, chosen, isChoice } = s;
  return (
    <>
      <SelectField
        name="kind"
        label={t('leadForms.map.kind', 'Where the answer goes')}
        value={kind}
        options={(s.visit ? SOURCE_KINDS : KINDS).map((x) => ({ id: x, label: kindWords(x) }))}
        onChange={(v) => s.setKind(SOURCE_KINDS.find((x) => x === v) ?? 'contact')}
      />
      {kind === 'contact' ? (
        <SelectField
          name="contact"
          label={t('leadForms.map.contact', '{contact} field', { contact: entityLabel('contact', 'one') })}
          description={t(
            'leadForms.map.contact.help',
            'A phone number or e-mail is also how the CRM finds a person it already knows.',
          )}
          value={s.contact}
          options={CONTACT_FIELDS.map((x) => ({ id: x, label: contactFieldWords(x) }))}
          onChange={(v) => s.setContact(CONTACT_FIELDS.find((x) => x === v) ?? 'full_name')}
        />
      ) : null}
      {kind === 'inquiry_field' ? (
        <>
          <SelectField
            name="inquiry"
            label={t('leadForms.map.inquiry', 'Custom field of the {lead}', {
              lead: lower(entityLabel('inquiry', 'one')),
            })}
            value={s.inquiry}
            placeholder={
              fields.isPending
                ? t('leadForms.map.inquiry.loading', 'Loading fields…')
                : t('leadForms.map.inquiry.choose', 'Choose a field')
            }
            options={(fields.data ?? []).map((f) => ({ id: f.key, label: f.label }))}
            onChange={s.setInquiry}
            {...(errors.inquiry ? { error: errors.inquiry } : {})}
          />
          {fields.isError ? (
            <p role="status" className={HELP}>
              {t(
                'leadForms.map.inquiry.unavailable',
                'The list of custom fields could not be loaded. You may not be allowed to see it. Try again later.',
              )}
            </p>
          ) : null}
          {fields.data && fields.data.length === 0 ? (
            <p role="status" className={HELP}>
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
              aria-describedby={errors.options ? s.ids.optionsErrorId : undefined}
            >
              <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {t('leadForms.map.options', 'Which answers mean which choice')}
              </legend>
              <p className={HELP}>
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
                    value={s.optionText[o.id] ?? ''}
                    onChange={(v) => s.setOptionText((prev) => ({ ...prev, [o.id]: v }))}
                    validationBehavior="aria"
                  >
                    <Textarea rows={2} autoComplete="off" spellCheck={false} />
                  </FormField>
                ))}
              {errors.options ? (
                <p
                  id={s.ids.optionsErrorId}
                  ref={s.refs.optionsError}
                  tabIndex={-1}
                  role="alert"
                  className={ERROR_LINE}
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
          aria-describedby={errors.values ? s.ids.valuesErrorId : undefined}
        >
          <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('leadForms.map.locations', 'Which answers mean which Location')}
          </legend>
          <p className={HELP}>
            {t(
              'leadForms.map.locations.help',
              'For a question like “Which clinic?”. Type the answers the form can send for each Location, one per line.',
            )}
          </p>
          {locations.isError ? (
            <p role="status" className={HELP}>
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
              value={s.locationText[l.id] ?? ''}
              onChange={(v) => s.setLocationText((prev) => ({ ...prev, [l.id]: v }))}
              validationBehavior="aria"
            >
              <Textarea rows={2} autoComplete="off" spellCheck={false} />
            </FormField>
          ))}
          {errors.values ? (
            <p
              id={s.ids.valuesErrorId}
              ref={s.refs.valuesError}
              tabIndex={-1}
              role="alert"
              className={ERROR_LINE}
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
          value={s.channel}
          options={CHANNELS.map((x) => ({ id: x, label: channelWords(x) }))}
          onChange={(v) => s.setChannel(CHANNELS.find((x) => x === v) ?? 'whatsapp')}
        />
      ) : null}
      {kind === 'ad_sharing' ? (
        <SelectField
          name="sharing"
          label={t('leadForms.map.sharing', 'What a ticked box means')}
          description={t(
            'leadForms.map.sharing.help',
            'For a tick box about ads. A tick that allows sharing is a box like “You may tell ad platforms what came of my enquiry”; one that stops it is a box like “Do not use my details for ads”. Only a ticked box counts; an unticked box records nothing. The choice is kept on the {contact}, not on a phone or e-mail, so the form need not give one. A yes from a form never overrides a no on record: it waits for staff.',
            { contact: lower(entityLabel('contact', 'one')) },
          )}
          value={s.sharing}
          placeholder={t('leadForms.map.sharing.choose', 'Choose what a tick means')}
          options={SHARING_CHOICES.map((x) => ({ id: x, label: sharingChoiceWords(x) }))}
          onChange={(v) => s.setSharing(SHARING_CHOICES.find((x) => x === v) ?? '')}
          {...(errors.sharing ? { error: errors.sharing } : {})}
        />
      ) : null}
      {kind === 'visit' ? (
        <>
          <SelectField
            name="visit-part"
            label={t('leadForms.visit.part', 'Which detail')}
            description={t(
              'leadForms.visit.part.help',
              'Fills the ad and website details of the {lead}, the same ones the website script fills.',
              { lead: lower(entityLabel('inquiry', 'one')) },
            )}
            value={s.part}
            options={VISIT_PARTS.map((x) => ({ id: x, label: visitPartWords(x) }))}
            onChange={(v) => s.setPart(VISIT_PARTS.find((x) => x === v) ?? 'value')}
          />
          {s.part === 'value' ? (
            <FormField
              name="visit-name"
              label={t('leadForms.visit.name', 'Name of the URL value')}
              description={t(
                'leadForms.visit.name.help',
                'For example utm_source. It must be a value you save under Ads, URL values.',
              )}
              value={s.urlName}
              onChange={s.setUrlName}
              validationBehavior="aria"
              {...(errors.visit ? { error: errors.visit } : {})}
            >
              <Input dir="ltr" autoComplete="off" spellCheck={false} />
            </FormField>
          ) : null}
          {s.part === 'click_id' ? (
            <SelectField
              name="visit-click-id"
              label={t('leadForms.visit.clickId.label', 'Click id')}
              value={s.urlName}
              placeholder={t('leadForms.visit.clickId.choose', 'Choose a click id.')}
              options={CLICK_ID_NAMES.map((x) => ({ id: x, label: x }))}
              onChange={s.setUrlName}
              {...(errors.visit ? { error: errors.visit } : {})}
            />
          ) : null}
          {hasTouch(s.part) ? (
            <SelectField
              name="visit-touch"
              label={t('leadForms.visit.touch', 'When the {lead} comes again', {
                lead: lower(entityLabel('inquiry', 'one')),
              })}
              value={s.touch}
              options={(['first', 'latest'] as const).map((x) => ({ id: x, label: touchWords(x) }))}
              onChange={(v) => s.setTouch(v === 'latest' ? 'latest' : 'first')}
            />
          ) : null}
        </>
      ) : null}
      {kind === 'ignore' ? (
        <p className={HELP}>
          {t(
            'leadForms.map.ignore.help',
            'The answer is left out and no longer listed as not placed. You can map it later.',
          )}
        </p>
      ) : null}
    </>
  );
}

/** Where a saved mapping sends its question, in a few words (never the answers of any lead). */
export function targetSummary(
  map: { kind: string; target: unknown },
  labels: {
    locationName: (id: string) => string | undefined;
    fieldLabel: (key: string) => string | undefined;
  },
): string {
  const target = map.target as Target;
  switch (map.kind as MapKind) {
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
      if (target.purpose === 'ad_sharing')
        return t('leadForms.summary.adSharing', 'Sharing with ad platforms: a tick {choice}', {
          choice: sharingTickWords(target.choice === 'no' ? 'no' : 'yes'),
        });
      return t('leadForms.summary.consent', 'Consent to be contacted by {channel}', {
        channel: channelWords((CHANNELS.find((c) => c === target.channel) ?? 'whatsapp') as Channel),
      });
    case 'ignore':
      return t('leadForms.summary.ignore', 'Ignored');
    case 'visit': {
      const part = VISIT_PARTS.find((p) => p === target.part) ?? 'value';
      return typeof target.name === 'string'
        ? t('leadForms.summary.visitNamed', '{part}: {name}', {
            part: visitPartWords(part),
            name: target.name,
          })
        : visitPartWords(part);
    }
  }
}

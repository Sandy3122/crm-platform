// The Lead (API: Inquiry) create and edit form (M1-18c2), a lazy chunk loaded when the sheet opens.
// - Create (POST /v1/inquiries, from the Contact's leads tab: the contact is fixed): Location is required; the source
//   category and the source (from the tenant's own list) are optional. A chosen source with no category sends the
//   source's own category. The patient kind is NOT offered (the server works it out) and neither are the
//   campaign, ad set, ad and form ids (the first touch is written once by the server). The referrer is not offered
//   either: it is set by its own route and the API lists referrers without a name to pick by.
// - Edit (PATCH, If-Match): the Location only. The assignee has no staff list to pick from and custom fields have no
//   definitions endpoint, so neither is offered and neither is ever sent (existing ones stay).
// The stage is changed by its own action (stage-form.tsx). Client checks are a convenience; the server's answer is
// final. State is React state in this component only: closing the sheet or signing out discards it.
import { useState } from 'react';
import { api } from '@/api/client';
import { entityLabel } from '@/nav/labels';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { adoptLatest } from '@/records/form-state';
import { useLocations, useSources } from '@/records/lookups';
import { mergedContactLink } from '@/records/merged-link';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { type Lead, sourceLabel } from './shared';

const CATEGORIES = [
  'meta_ads',
  'whatsapp_ad',
  'google_ads',
  'website',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
  'unknown',
] as const;
type Category = (typeof CATEGORIES)[number];
const isCategory = (value: string): value is Category => (CATEGORIES as readonly string[]).includes(value);

const valuesOf = (lead: Lead | undefined, defaultLocation: string) => ({
  loc: lead?.location_id ?? (defaultLocation || NONE),
  category: NONE,
  source: NONE,
});
type Values = ReturnType<typeof valuesOf>;

export interface LeadFormProps {
  /** a create: the contact the lead is for (fixed), and the Location to start with */
  contact?: { id: string; location_id?: string | null };
  /** an edit */
  lead?: Lead;
  /** an edit: the live ETag (from the record's query) */
  etag?: string | null;
  onClose: () => void;
  onSaved: (written: { id: string; version: number }) => void;
}

export default function LeadForm({ contact, lead, etag, onClose, onSaved }: LeadFormProps) {
  const edit = lead !== undefined;
  const locations = useLocations();
  const sources = useSources(!edit);
  const [base, setBase] = useState<Values>(() => valuesOf(lead, contact?.location_id ?? ''));
  const [values, setValues] = useState<Values>(base);
  const [nothing, setNothing] = useState(false);
  const lead1 = lower(entityLabel('inquiry', 'one'));

  const write = useWrite<Record<string, string>, { id: string; version: number }>({
    resource: 'inquiries',
    // a Contact's leads tab lives under ['contacts', id, 'inquiries']
    ...(contact ? { also: [['contacts']] } : {}),
    ...(lead ? { recordId: lead.id, etag } : {}),
    deferRefresh: true,
    place: (field) =>
      field === 'location_id'
        ? 'location_id'
        : field === 'source_category'
          ? 'source_category'
          : field === 'source_id'
            ? 'source_id'
            : null,
    // the stage is retired only when the tenant has no initial stage left: there is no stage field here to put it under
    messageFor: (error) =>
      error.code === 'inquiry_stage_retired'
        ? t(
            'leads.form.noInitialStage',
            'This organisation has no open starting stage, so a {lead} cannot be created. Ask an administrator.',
            { lead: lead1 },
          )
        : null,
    send: (body, h) =>
      lead
        ? api().PATCH('/v1/inquiries/{id}', {
            params: {
              path: { id: lead.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body: { location_id: body.location_id as string },
          })
        : api().POST('/v1/inquiries', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: {
              contact_id: body.contact_id as string,
              location_id: body.location_id as string,
              ...(body.source_category && isCategory(body.source_category)
                ? { source_category: body.source_category }
                : {}),
              ...(body.source_id ? { source_id: body.source_id } : {}),
            },
          }),
  });

  const set = <K extends keyof Values>(key: K, value: Values[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setNothing(false);
  };

  const submit = async () => {
    setNothing(false);
    if (values.loc === NONE) {
      // under the field, the same place a server refusal of it goes
      write.errors.applyProblem(
        { errors: { location_id: [t('leads.form.location.required', 'Pick a Location.')] } },
        400,
      );
      return;
    }
    if (edit) {
      if (values.loc === base.loc) {
        setNothing(true);
        return;
      }
      const written = await write.submit({ location_id: values.loc });
      if (written) onSaved(written);
      return;
    }
    if (!contact) return;
    const chosen = sources.sources.find((s) => s.id === values.source);
    const category = values.category !== NONE ? values.category : (chosen?.category ?? '');
    const written = await write.submit({
      contact_id: contact.id,
      location_id: values.loc,
      ...(category ? { source_category: category } : {}),
      ...(chosen ? { source_id: chosen.id } : {}),
    });
    if (written) onSaved(written);
  };

  /** 412: the latest Location goes in unless the person changed it; the baseline moves with it. */
  const reload = async () => {
    const read = await write.reload();
    if (!read) return;
    const latest = valuesOf(read.record as Lead, '');
    setValues((current) => adoptLatest(current, base, latest));
    setBase(latest);
  };

  const known = [...locations.byId.values()];
  const knownIds = new Set(known.map((l) => l.id));
  const places: SelectOption[] = [
    ...known.map((l) => ({ id: l.id, label: l.name })),
    // the lead has a Location this viewer cannot list: keep it as it is unless they change it
    ...[...new Set([base.loc, values.loc])]
      .filter((l) => l !== NONE && !knownIds.has(l) && !locations.isLoading)
      .map((l) => ({ id: l, label: t('leads.form.location.current', 'Current Location') })),
  ];
  const categories: SelectOption[] = [
    { id: NONE, label: t('leads.form.notSet', 'Not set') },
    ...CATEGORIES.map((c) => ({ id: c, label: sourceLabel(c) })),
  ];
  const sourceOptions: SelectOption[] = [
    { id: NONE, label: t('leads.form.notSet', 'Not set') },
    ...sources.sources.map((s) => ({ id: s.id, label: s.label })),
  ];

  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={
        edit ? t('form.save', 'Save changes') : t('leads.form.create', 'Create {lead}', { lead: lead1 })
      }
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
      action={mergedContactLink(write.mergedInto)}
    >
      <SelectField
        name="location_id"
        label={t('leads.form.location', 'Location')}
        description={
          edit
            ? undefined
            : t('leads.form.location.help', 'The Location that handles this {lead}.', { lead: lead1 })
        }
        value={values.loc}
        options={places}
        placeholder={t('leads.form.location.pick', 'Pick a Location')}
        isDisabled={locations.isLoading}
        onChange={(value) => set('loc', value)}
      />
      {edit ? null : (
        <>
          <SelectField
            name="source_category"
            label={t('leads.form.category', 'Source category (optional)')}
            value={values.category}
            options={categories}
            onChange={(value) => set('category', value)}
          />
          {sources.isError ? (
            <p className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'leads.form.sources.unavailable',
                'The list of sources could not be loaded, so none can be chosen now. The category above still works.',
              )}
            </p>
          ) : (
            <SelectField
              name="source_id"
              label={t('leads.form.source', 'Source (optional)')}
              value={values.source}
              options={sourceOptions}
              isDisabled={sources.isLoading}
              onChange={(value) => set('source', value)}
            />
          )}
        </>
      )}
    </SheetForm>
  );
}

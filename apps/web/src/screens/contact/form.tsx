// The Contact create and edit form (M1-18c1), a lazy chunk loaded when the sheet opens, so none of it is in the entry
// chunk. Fields, limits and patterns come from the API schema (ContactCreate, ContactUpdate):
// - name: 1 to 200 characters. date_of_birth: a calendar date (the native date input gives YYYY-MM-DD, which is what
//   the API takes: no time zone, so the day never moves). preferred_language: a language code (a short list: the API
//   has no list of languages; a value the record already holds is kept). location_id: one of the tenant's Locations.
// - contact_points (create only; ContactUpdate has none, an API gap the form says so): at most 20, each a phone or an
//   e-mail of 1 to 320 characters, one marked primary. Phones are read in the Location's phone country, or with a
//   +country code. Each entry has its own key: its errors, and the primary choice, follow the entry when another is
//   removed. The primary choice is its own radio group, apart from the entries' fields, so the arrow keys in a field
//   move the caret and never change the primary.
// - custom_fields are not in the form (no definitions endpoint yet) and are never sent, so existing ones stay.
// - no assignee: there is no staff list endpoint.
// An edit sends only what differs from its baseline: what the record held when the form opened, or when it was last
// reloaded after a 412 (then the fields the person did not touch take the latest values: form-state.ts). A field the
// API omitted for this viewer (a permission) is not shown. Client checks are a convenience: the server's answer is
// final, its field errors sit under the field, and one that fits no field (the server's `value` for a bad phone, with
// no row number, when there are several) goes into the form message. State is React state in this component only:
// closing the sheet or signing out discards it.
import { Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { i18n } from '@/lib/i18n';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { adoptLatest } from '@/records/form-state';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { dotted } from '@/records/write-rules';
import type { Contact } from './shared';

type Create = components['schemas']['ContactCreate'];
type Update = components['schemas']['ContactUpdate'];

const NAME_MAX = 200;
const POINT_MAX = 320;
const POINTS_MAX = 20;
/** The API has no list of languages; these are the common ones for the markets served. Any code the record already holds is added. */
const LANGUAGES = ['en', 'ar', 'hi', 'ur', 'ml', 'ta', 'te', 'bn', 'fr'];

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(i18n.locale || undefined, { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The form's fields as strings (a select's key, a date as YYYY-MM-DD): what the baseline and the screen hold. */
const valuesOf = (contact: Contact | undefined) => ({
  name: contact?.name ?? '',
  dob: contact?.date_of_birth ?? '',
  lang: contact?.preferred_language ?? NONE,
  loc: contact?.location_id ?? NONE,
});
type Values = ReturnType<typeof valuesOf>;

type Kind = 'phone' | 'email';
interface Row {
  key: string;
  kind: Kind;
  value: string;
}

const kindWord = (kind: Kind) =>
  kind === 'phone' ? t('contacts.point.phone', 'Phone') : t('contacts.point.email', 'E-mail');

export interface ContactFormProps {
  /** set for an edit; a create has none */
  contact?: Contact;
  /** an edit: the live ETag (from the record's query) */
  etag?: string | null;
  onClose: () => void;
  onSaved: (written: { id: string; version: number }) => void;
}

export default function ContactForm({ contact, etag, onClose, onSaved }: ContactFormProps) {
  const edit = contact !== undefined;
  const locations = useLocations();
  const [base, setBase] = useState<Values>(() => valuesOf(contact));
  const [values, setValues] = useState<Values>(base);
  const [rows, setRows] = useState<Row[]>([]);
  const [primary, setPrimary] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [nothing, setNothing] = useState(false);
  const counter = useRef(0);
  const addRef = useRef<HTMLButtonElement>(null);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setNothing(false);
  };

  // a field the API left out of the record (the viewer may not read it) is not offered for an edit
  const showDob = !edit || contact.date_of_birth !== undefined;
  const showLang = !edit || contact.preferred_language !== undefined;
  const showLoc = !edit || contact.location_id !== undefined;

  /** The name of an entry's field: by the entry's own key, so it never lands on another entry. */
  const pointField = (key: string) => `contact_points.${key}.value`;

  const write = useWrite<Create | Update, { id: string; version: number }>({
    resource: 'contacts',
    ...(contact ? { recordId: contact.id, etag } : {}),
    deferRefresh: true,
    place: (field) => {
      const f = dotted(field);
      if (f === 'name') return 'name';
      if (f === 'date_of_birth') return showDob ? f : null;
      if (f === 'preferred_language') return showLang ? f : null;
      if (f === 'location_id') return showLoc ? f : null;
      // the validator names an entry by its place in the list: that place is turned into the entry's own key
      const at = /^contact_points\.(\d+)\.value$/.exec(f);
      if (at) {
        const row = rows[Number(at[1])];
        return row ? pointField(row.key) : null;
      }
      // the domain check for a phone or e-mail names the field `value` with no entry: it is that entry if there is one
      if (f === 'value' && rows.length === 1 && rows[0]) return pointField(rows[0].key);
      return null;
    },
    send: (body, h) =>
      contact
        ? api().PATCH('/v1/contacts/{id}', {
            params: {
              path: { id: contact.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body: body as Update,
          })
        : api().POST('/v1/contacts', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: body as Create,
          }),
  });

  const dropError = (field: string) =>
    setErrors((prev) => {
      if (!(field in prev)) return prev;
      const { [field]: _gone, ...rest } = prev;
      return rest;
    });

  const submit = async () => {
    setNothing(false);
    const found: Record<string, string> = {};
    const trimmed = values.name.trim();
    if (trimmed.length === 0) found.name = t('contacts.form.name.required', 'Enter a name.');
    else if (trimmed.length > NAME_MAX)
      found.name = t('contacts.form.name.tooLong', 'Use {max} characters or fewer.', {
        max: String(NAME_MAX),
      });
    for (const row of rows) {
      const v = row.value.trim();
      if (v.length === 0)
        found[pointField(row.key)] =
          row.kind === 'phone'
            ? t('contacts.form.phone.required', 'Enter a phone number.')
            : t('contacts.form.email.required', 'Enter an e-mail address.');
      else if (v.length > POINT_MAX)
        found[pointField(row.key)] = t('contacts.form.point.tooLong', 'Use {max} characters or fewer.', {
          max: String(POINT_MAX),
        });
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    let body: Create | Update;
    if (edit) {
      const changes: Update = {};
      if (trimmed !== base.name) changes.name = trimmed;
      if (showDob && values.dob !== base.dob) changes.date_of_birth = values.dob === '' ? null : values.dob;
      if (showLang && values.lang !== base.lang)
        changes.preferred_language = values.lang === NONE ? null : values.lang;
      if (showLoc && values.loc !== base.loc) changes.location_id = values.loc === NONE ? null : values.loc;
      if (Object.keys(changes).length === 0) {
        setNothing(true);
        return;
      }
      body = changes;
    } else {
      body = {
        name: trimmed,
        ...(values.dob !== '' ? { date_of_birth: values.dob } : {}),
        ...(values.lang !== NONE ? { preferred_language: values.lang } : {}),
        ...(values.loc !== NONE ? { location_id: values.loc } : {}),
        ...(rows.length > 0
          ? {
              contact_points: rows.map((r) => ({
                kind: r.kind,
                value: r.value.trim(),
                ...(r.key === primary ? { primary: true } : {}),
              })),
            }
          : {}),
      };
    }
    const written = await write.submit(body);
    if (written) onSaved(written);
  };

  /** 412: the latest version goes into the fields the person did not touch; the baseline moves with it. */
  const reload = async () => {
    const read = await write.reload();
    if (!read) return;
    const latest = valuesOf(read.record as Contact);
    setValues((current) => adoptLatest(current, base, latest));
    setBase(latest);
  };

  const addRow = () => {
    counter.current += 1;
    const row: Row = { key: `row-${counter.current}`, kind: 'phone', value: '' };
    setRows((prev) => [...prev, row]);
    setPrimary((prev) => prev ?? row.key);
    setNothing(false);
  };
  const removeRow = (key: string) => {
    const left = rows.filter((r) => r.key !== key);
    setRows(left);
    setPrimary((prev) => (prev === key ? (left[0]?.key ?? null) : prev));
    dropError(pointField(key));
    // the Remove button that had focus is gone: focus goes to the button that adds an entry
    requestAnimationFrame(() => addRef.current?.focus());
  };
  const changeRow = (key: string, change: Partial<Row>) => {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...change } : r)));
    setNothing(false);
  };

  const languages: SelectOption[] = [
    { id: NONE, label: t('contacts.form.notSet', 'Not set') },
    ...[
      ...new Set([
        ...LANGUAGES,
        ...(base.lang !== NONE ? [base.lang] : []),
        ...(values.lang !== NONE ? [values.lang] : []),
      ]),
    ].map((code) => ({ id: code, label: languageName(code) })),
  ];
  const known = [...locations.byId.values()];
  const knownIds = new Set(known.map((l) => l.id));
  const places: SelectOption[] = [
    { id: NONE, label: t('contacts.form.notSet', 'Not set') },
    ...known.map((l) => ({ id: l.id, label: l.name })),
    // the record has a Location this viewer cannot list: keep it as it is unless they change it
    ...[...new Set([base.loc, values.loc])]
      .filter((l) => l !== NONE && !knownIds.has(l) && !locations.isLoading)
      .map((l) => ({ id: l, label: t('contacts.form.location.current', 'Current Location') })),
  ];

  const contact1 = lower(entityLabel('contact', 'one'));
  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={
        edit
          ? t('form.save', 'Save changes')
          : t('contacts.form.create', 'Create {contact}', { contact: contact1 })
      }
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
      action={
        write.mergedInto ? (
          <Link
            to={recordPath('contact', write.mergedInto)}
            className="shrink-0 rounded-[var(--radius-control)] text-[color:var(--color-accent)] underline underline-offset-4 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            {t('contacts.form.openMerged', 'Open the {contact} it was merged into', { contact: contact1 })}
          </Link>
        ) : undefined
      }
    >
      <FormField
        name="name"
        label={t('contacts.form.name', 'Name')}
        value={values.name}
        onChange={(value) => {
          set('name', value);
          dropError('name');
        }}
        error={errors.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input autoComplete="off" />
      </FormField>

      {showDob ? (
        <FormField
          name="date_of_birth"
          label={t('contacts.form.dob', 'Date of birth')}
          value={values.dob}
          onChange={(value) => set('dob', value)}
          validationBehavior="aria"
        >
          <Input type="date" />
        </FormField>
      ) : null}

      {showLang ? (
        <SelectField
          name="preferred_language"
          label={t('contacts.form.language', 'Preferred language')}
          value={values.lang}
          options={languages}
          onChange={(value) => set('lang', value)}
        />
      ) : null}

      {showLoc ? (
        <SelectField
          name="location_id"
          label={t('contacts.form.location', 'Location')}
          description={
            edit
              ? undefined
              : t('contacts.form.location.help', 'Phone numbers are read in the Location’s country.')
          }
          value={values.loc}
          options={places}
          isDisabled={locations.isLoading}
          onChange={(value) => set('loc', value)}
        />
      ) : null}

      {edit ? (
        <p className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'contacts.form.points.editNote',
            'Phones and e-mails cannot be changed here yet. Only the details above can.',
          )}
        </p>
      ) : (
        <fieldset className="flex flex-col gap-3">
          <legend className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
            {t('contacts.form.points', 'Phones and e-mails')}
          </legend>
          <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t('contacts.form.points.help', 'Add the country code if a phone number is not local.')}
          </p>
          {rows.map((row, index) => {
            return (
              <fieldset
                key={row.key}
                className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3"
              >
                <legend className="px-1 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
                  {row.key === primary
                    ? t('contacts.form.point.legendPrimary', 'Entry {n}: {kind}, primary', {
                        n: index + 1,
                        kind: kindWord(row.kind),
                      })
                    : t('contacts.form.point.legend', 'Entry {n}: {kind}', {
                        n: index + 1,
                        kind: kindWord(row.kind),
                      })}
                </legend>
                <SelectField
                  name={`contact_points.${row.key}.kind`}
                  label={t('contacts.form.point.kind', 'Type')}
                  value={row.kind}
                  options={[
                    { id: 'phone', label: kindWord('phone') },
                    { id: 'email', label: kindWord('email') },
                  ]}
                  onChange={(value) => {
                    changeRow(row.key, { kind: value === 'email' ? 'email' : 'phone' });
                    dropError(pointField(row.key));
                  }}
                />
                <FormField
                  name={pointField(row.key)}
                  label={
                    row.kind === 'phone'
                      ? t('contacts.form.point.phone', 'Phone number')
                      : t('contacts.form.point.email', 'E-mail address')
                  }
                  value={row.value}
                  onChange={(value) => {
                    changeRow(row.key, { value });
                    dropError(pointField(row.key));
                  }}
                  error={errors[pointField(row.key)]}
                  type={row.kind === 'phone' ? 'tel' : 'email'}
                  validationBehavior="aria"
                >
                  <Input dir="auto" autoComplete="off" />
                </FormField>
                <div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => removeRow(row.key)}
                    aria-label={t('contacts.form.point.remove', 'Remove entry {n}', { n: index + 1 })}
                  >
                    <Icon icon={Trash2} name="Trash2" className="size-4" />
                    {t('contacts.form.point.removeText', 'Remove')}
                  </Button>
                </div>
              </fieldset>
            );
          })}
          {rows.length > 0 ? (
            <RadioGroup
              value={primary ?? ''}
              onChange={(value) => {
                setPrimary(value);
                setNothing(false);
              }}
            >
              <Label>{t('contacts.form.points.primary', 'Primary phone or e-mail')}</Label>
              {rows.map((row, index) => (
                <Radio key={row.key} value={row.key}>
                  {t('contacts.form.primary.option', 'Entry {n}: {kind}', {
                    n: index + 1,
                    kind: kindWord(row.kind),
                  })}
                </Radio>
              ))}
            </RadioGroup>
          ) : null}
          <div>
            <Button ref={addRef} variant="outline" onPress={addRow} isDisabled={rows.length >= POINTS_MAX}>
              <Icon icon={Plus} name="Plus" className="size-4" />
              {t('contacts.form.point.add', 'Add phone or e-mail')}
            </Button>
            {rows.length >= POINTS_MAX ? (
              <p className="mt-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                {t('contacts.form.point.max', 'You can add up to {max} phones and e-mails.', {
                  max: String(POINTS_MAX),
                })}
              </p>
            ) : null}
          </div>
        </fieldset>
      )}
    </SheetForm>
  );
}

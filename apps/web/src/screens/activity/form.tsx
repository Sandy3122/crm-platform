// The Activity (API: Task) create and edit form (M1-18c2), a lazy chunk loaded when the sheet opens.
// - Create (POST /v1/tasks): a title (required here, up to 200 characters), a Location and an optional due time. It is
//   made from the Contact's page (the contact is fixed), a Lead's page (the lead is fixed; the server brings the lead's
//   contact, so only `inquiry_id` is sent) or the Activities list (then it stands alone). `type_code` is left to its
//   default (`manual`): there is no list of types to offer. The Location is always sent: an id, or `null` for "All
//   Locations" (tenant-wide), which is a different thing from leaving it out (the server then takes the contact's).
// - Edit (PATCH, If-Match): title, Location and due time. The assignee has no staff list and is not offered.
// The due time is a clock time on the Location's own clock (lib/format.ts), never the browser's zone, and the form
// says whose clock it is. If the Location changes while the due time is untouched, the same moment is shown on the new
// clock and nothing is re-sent. An untouched due time is never sent again (seconds would drift into a false change).
// State is React state in this component only: closing the sheet or signing out discards it.
import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { instantToZonedInput, zonedInputToInstant, zoneLabel } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { adoptLatest } from '@/records/form-state';
import { useLocations } from '@/records/lookups';
import { mergedContactLink } from '@/records/merged-link';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Activity } from './shared';

const TITLE_MAX = 200;

type Create = {
  title: string;
  contact_id?: string;
  inquiry_id?: string;
  location_id: string | null;
  due_at?: string;
};
type Update = { title?: string; location_id?: string | null; due_at?: string | null };

export interface ActivityFormProps {
  /** a create: what the activity belongs to, and the Location to start with */
  subject?: { contactId?: string; leadId?: string; locationId?: string | null };
  /** an edit */
  activity?: Activity;
  /** an edit: the live ETag (from the record's query) */
  etag?: string | null;
  onClose: () => void;
  onSaved: (written: { id: string; version: number }) => void;
}

export default function ActivityForm({ subject, activity, etag, onClose, onSaved }: ActivityFormProps) {
  const edit = activity !== undefined;
  const locations = useLocations();
  const startLoc = activity ? (activity.location_id ?? NONE) : (subject?.locationId ?? NONE);
  const original = activity?.due_at ?? null;
  const valuesOf = (record: Activity | undefined, loc: string) => ({
    title: record?.title ?? '',
    loc,
    due: record?.due_at ? instantToZonedInput(record.due_at, locations.zoneFor(record.location_id)) : '',
  });
  type Values = ReturnType<typeof valuesOf>;
  const [base, setBase] = useState<Values>(() => valuesOf(activity, startLoc));
  const [values, setValues] = useState<Values>(base);
  const [errors, setErrors] = useState<{ title?: string; due?: string }>({});
  const [nothing, setNothing] = useState(false);
  const activity1 = lower(entityLabel('task', 'one'));
  const zone = locations.zoneFor(values.loc === NONE ? null : values.loc);

  const write = useWrite<Create | Update, { id: string; version: number }>({
    resource: 'tasks',
    // a Contact's activities tab lives under ['contacts', id, 'tasks']
    ...(subject ? { also: [['contacts']] } : {}),
    ...(activity ? { recordId: activity.id, etag } : {}),
    deferRefresh: true,
    place: (field) =>
      field === 'title'
        ? 'title'
        : field === 'due_at'
          ? 'due'
          : field === 'location_id'
            ? 'location_id'
            : null,
    send: (body, h) =>
      activity
        ? api().PATCH('/v1/tasks/{id}', {
            params: {
              path: { id: activity.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body: body as Update,
          })
        : api().POST('/v1/tasks', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: body as Create,
          }),
  });

  // The Locations may answer after the form opens (until then every zone is UTC): once they have, an untouched due
  // time is shown on the right clock and its baseline moves with it, so it is not mistaken for a change. The due field
  // is disabled until then, so it cannot be touched first.
  const clockSet = useRef(!locations.isLoading);
  useEffect(() => {
    if (clockSet.current || locations.isLoading) return;
    clockSet.current = true;
    if (!original) return;
    const due = instantToZonedInput(original, locations.zoneFor(values.loc === NONE ? null : values.loc));
    setBase((b) => (b.due === values.due ? { ...b, due } : b));
    setValues((v) => (v.due === base.due ? { ...v, due } : v));
  }, [locations, original, values.loc, values.due, base.due]);

  const setLocation = (loc: string) => {
    setNothing(false);
    // an untouched due time stays the same MOMENT: it is shown on the new Location's clock, and is not re-sent
    if (original && values.due === base.due) {
      const due = instantToZonedInput(original, locations.zoneFor(loc === NONE ? null : loc));
      setBase((b) => ({ ...b, due }));
      setValues((v) => ({ ...v, loc, due }));
    } else {
      setValues((v) => ({ ...v, loc }));
    }
  };

  const submit = async () => {
    setNothing(false);
    const found: { title?: string; due?: string } = {};
    const title = values.title.trim();
    // an untitled activity stays untitled when only its due time or Location is edited
    if (title.length === 0 && !(edit && (activity.title ?? '') === ''))
      found.title = t('activities.form.title.required', 'Enter a title.');
    else if (title.length > TITLE_MAX)
      found.title = t('activities.form.title.tooLong', 'Use {max} characters or fewer.', {
        max: String(TITLE_MAX),
      });
    const dueChanged = values.due !== base.due;
    const dueIso = values.due === '' ? null : zonedInputToInstant(values.due, zone);
    if (values.due !== '' && dueIso === null && (dueChanged || !edit))
      found.due = t(
        'activities.form.due.invalid',
        'That time does not exist on this clock. Pick another time.',
      );
    setErrors(found);
    if (found.title || found.due) return;

    let body: Create | Update;
    if (edit) {
      const changes: Update = {};
      if (title !== (activity.title ?? '')) changes.title = title;
      if (values.loc !== base.loc) changes.location_id = values.loc === NONE ? null : values.loc;
      if (dueChanged) changes.due_at = dueIso;
      if (Object.keys(changes).length === 0) {
        setNothing(true);
        return;
      }
      body = changes;
    } else {
      body = {
        title,
        ...(subject?.leadId ? { inquiry_id: subject.leadId } : {}),
        ...(subject?.contactId && !subject.leadId ? { contact_id: subject.contactId } : {}),
        location_id: values.loc === NONE ? null : values.loc,
        ...(dueIso ? { due_at: dueIso } : {}),
      };
    }
    const written = await write.submit(body);
    if (written) onSaved(written);
  };

  /** 412: the latest values go into the fields the person did not touch; the baseline moves with it. */
  const reload = async () => {
    const read = await write.reload();
    if (!read) return;
    const record = read.record as Activity;
    const latest = valuesOf(record, record.location_id ?? NONE);
    setValues((current) => adoptLatest(current, base, latest));
    setBase(latest);
  };

  const known = [...locations.byId.values()];
  const knownIds = new Set(known.map((l) => l.id));
  const places: SelectOption[] = [
    { id: NONE, label: t('activities.form.allLocations', 'All Locations') },
    ...known.map((l) => ({ id: l.id, label: l.name })),
    ...[...new Set([base.loc, values.loc])]
      .filter((l) => l !== NONE && !knownIds.has(l) && !locations.isLoading)
      .map((l) => ({ id: l, label: t('activities.form.location.current', 'Current Location') })),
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
        edit
          ? t('form.save', 'Save changes')
          : t('activities.form.create', 'Create {activity}', { activity: activity1 })
      }
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
      action={mergedContactLink(write.mergedInto)}
    >
      <FormField
        name="title"
        label={t('activities.form.title', 'Title')}
        value={values.title}
        onChange={(value) => {
          setValues((v) => ({ ...v, title: value }));
          setErrors((e) => ({ ...e, title: undefined }));
          setNothing(false);
        }}
        error={errors.title}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <SelectField
        name="location_id"
        label={t('activities.form.location', 'Location')}
        description={t('activities.form.location.help', 'All Locations makes it visible to every Location.')}
        value={values.loc}
        options={places}
        isDisabled={locations.isLoading}
        onChange={setLocation}
      />
      <FormField
        name="due"
        label={t('activities.form.due', 'Due (optional)')}
        description={
          values.loc === NONE
            ? t('activities.form.due.help.all', 'For All Locations: time on the clock of {zone}.', {
                zone: zoneLabel(zone),
              })
            : t('activities.form.due.help', 'Time on the clock of {zone}.', { zone: zoneLabel(zone) })
        }
        value={values.due}
        onChange={(value) => {
          setValues((v) => ({ ...v, due: value }));
          setErrors((e) => ({ ...e, due: undefined }));
          setNothing(false);
        }}
        error={errors.due}
        isDisabled={locations.isLoading}
        validationBehavior="aria"
      >
        <Input type="datetime-local" />
      </FormField>
    </SheetForm>
  );
}

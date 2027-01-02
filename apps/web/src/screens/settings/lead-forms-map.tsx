// The mapping screen of one hosted form (M5-09): where each question goes, and the answers that went nowhere, with how
// many and why in plain words. The counts and reasons come from the server; the short examples (`samples`) are only there
// for people allowed to read every contact, and are shown only then (nothing is said about the others). Examples are a
// lead's own words: they are never put in the address, the title, a storage or a log.
import { ArrowLeft, CircleAlert, Pencil, Plus, Trash2, Waypoints } from 'lucide-react';
import { type Ref, useState } from 'react';
import { Link } from 'react-router';
import { LoadingState, OfflineBanner } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { SettingsPage } from './frame';
import {
  type FieldMap,
  type HostedForm,
  removeMap,
  type Unmapped,
  useFieldMaps,
  useInquiryFields,
  useLeadFormsWrite,
  useUnmapped,
} from './lead-forms-data';
import { MapForm } from './lead-forms-map-form';
import { fixableByMapping } from './lead-forms-rules';
import { targetSummary } from './lead-forms-target';
import { formName, isolate, LIST_PATH, listWords, mapActionWords, reasonWords } from './lead-forms-words';
import { LeadLogLink } from './lead-log-link';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const PANEL =
  'flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';
const ROW =
  'flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-[var(--color-line)] py-3 first:pt-0 last:border-b-0 last:pb-0';

function Key({ value }: { value: string }) {
  return (
    <code
      dir="ltr"
      data-field-key
      className="w-fit self-start break-all rounded-[var(--radius-control)] bg-[var(--color-canvas)] px-1.5 py-0.5 font-mono text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      {value}
    </code>
  );
}

function MappedRow({
  map,
  onChange,
  onRemove,
  labels,
  zone,
}: {
  map: FieldMap;
  onChange: () => void;
  onRemove: () => void;
  labels: Parameters<typeof targetSummary>[1];
  zone: Parameters<typeof formatDateTime>[1];
}) {
  return (
    <li data-mapped={map.field_key} className={ROW}>
      <div className="flex min-w-0 flex-col gap-1">
        <Key value={map.field_key} />
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">{targetSummary(map, labels)}</p>
        <p className={QUIET}>
          {t('leadForms.map.changed', 'Changed {when}', {
            when: isolate(formatDateTime(map.updated_at, zone)),
          })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={t('leadForms.map.changeFor', 'Change the mapping of {key}', {
            key: isolate(map.field_key),
          })}
          onPress={onChange}
        >
          <Icon icon={Pencil} name="Pencil" className="size-4" />
          {t('leadForms.map.change', 'Change')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('leadForms.map.removeFor', 'Remove the mapping of {key}', {
            key: isolate(map.field_key),
          })}
          onPress={onRemove}
        >
          <Icon icon={Trash2} name="Trash2" className="size-4" />
          {t('leadForms.map.remove', 'Remove')}
        </Button>
      </div>
    </li>
  );
}

function UnmappedRow({
  row,
  onMap,
  zone,
}: {
  row: Unmapped;
  onMap: () => void;
  zone: Parameters<typeof formatDateTime>[1];
}) {
  const why = reasonWords(row.reason);
  return (
    <li data-unmapped={row.field_key} data-reason={row.reason} className={ROW}>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Key value={row.field_key} />
          <Badge variant="warning" className="gap-1.5">
            <Icon icon={CircleAlert} name="CircleAlert" className="size-3.5" />
            {why.title}
          </Badge>
        </div>
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">{why.help}</p>
        <p className={QUIET}>
          {t('leadForms.unmapped.count', '{count, plural, one {# answer} other {# answers}}, last {when}', {
            count: row.count,
            when: isolate(formatDateTime(row.last_seen, zone)),
          })}
        </p>
        {row.samples.length > 0 ? (
          <div data-samples>
            <p className={QUIET}>{t('leadForms.unmapped.samples', 'Examples people gave')}</p>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {row.samples.map((s) => (
                <li
                  key={s}
                  className="rounded-[var(--radius-control)] border border-[var(--color-line)] px-2 py-0.5 text-[length:var(--text-sm)]"
                >
                  <bdi>{s}</bdi>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      {fixableByMapping(row.reason) ? (
        <Button
          variant="outline"
          size="sm"
          aria-label={t('leadForms.unmapped.actionFor', '{action}: {key}', {
            action: mapActionWords(row.reason),
            key: isolate(row.field_key),
          })}
          onPress={onMap}
        >
          <Icon icon={Waypoints} name="Waypoints" className="size-4" />
          {mapActionWords(row.reason)}
        </Button>
      ) : null}
    </li>
  );
}

export function MapScreen({ form, headingRef }: { form: HostedForm; headingRef: Ref<HTMLHeadingElement> }) {
  const maps = useFieldMaps(form.id);
  const unmapped = useUnmapped(form.id);
  const locations = useLocations();
  const inquiryFields = useInquiryFields(true);
  const zone = locations.placeFor(null);
  const name = formName(form.allowed_origins);
  const [editing, setEditing] = useState<{ key: string | null } | null>(null);
  const [removing, setRemoving] = useState<FieldMap | null>(null);
  const remove = useLeadFormsWrite(removeMap(form.id, removing?.field_key ?? ''));
  const existing = editing?.key ? maps.data?.find((m) => m.field_key === editing.key) : undefined;
  const loading = maps.status === 'pending' || unmapped.status === 'pending';
  const labels = {
    locationName: (id: string) => locations.nameOf(id),
    fieldLabel: (key: string) => inquiryFields.data?.find((f) => f.key === key)?.label,
  };

  return (
    <SettingsPage
      title={t('leadForms.map.titleFor', 'Field mapping for {name}', { name })}
      description={t(
        'leadForms.map.description',
        'Choose where each answer goes. Answers with no place are listed below, so nothing is lost without you seeing it.',
      )}
      headingRef={headingRef}
      actions={
        <>
          <Link
            to={LIST_PATH}
            data-back
            className="inline-flex h-9 items-center justify-center gap-2 rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-4 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            <Icon icon={ArrowLeft} name="ArrowLeft" className="size-4" />
            {t('leadForms.map.back', 'Back to forms')}
          </Link>
          <Button onPress={() => setEditing({ key: null })}>
            <Icon icon={Plus} name="Plus" className="size-4" />
            {t('leadForms.map.add', 'Map a question')}
          </Button>
        </>
      }
    >
      <OfflineBanner />
      <p className={QUIET}>
        {t('leadForms.map.formOrigins', 'Websites: {origins}', {
          origins: isolate(listWords(form.allowed_origins)),
        })}
      </p>
      {loading ? (
        <LoadingState variant="card" rows={3} />
      ) : maps.status === 'error' ? (
        <RecordProblem error={maps.error} onRetry={() => void maps.refetch()} />
      ) : (
        <>
          <section aria-labelledby="mapped-h" className={PANEL} data-section="mapped">
            <h2 id="mapped-h" className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
              {t('leadForms.mapped.title', 'Mapped questions')}
              <Badge variant="secondary" className="ms-2">
                {num(maps.data.length)}
              </Badge>
            </h2>
            {maps.data.length === 0 ? (
              <EmptyPlace
                icon={Waypoints}
                iconName="Waypoints"
                title={t('leadForms.mapped.empty.title', 'No questions mapped yet')}
                description={t(
                  'leadForms.mapped.empty.description',
                  'Until a question is mapped, its answers are kept but not placed on the {contact} or the {lead}. Map the phone number and name first.',
                  {
                    contact: lower(entityLabel('contact', 'one')),
                    lead: lower(entityLabel('inquiry', 'one')),
                  },
                )}
              />
            ) : (
              <ul aria-labelledby="mapped-h">
                {maps.data.map((m) => (
                  <MappedRow
                    key={m.field_key}
                    map={m}
                    zone={zone}
                    labels={labels}
                    onChange={() => setEditing({ key: m.field_key })}
                    onRemove={() => setRemoving(m)}
                  />
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="unmapped-h" className={PANEL} data-section="unmapped">
            <h2
              id="unmapped-h"
              className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]"
            >
              {t('leadForms.unmapped.title', 'Answers not placed')}
              {unmapped.status === 'success' ? (
                <Badge variant="secondary" className="ms-2">
                  {num(unmapped.data.length)}
                </Badge>
              ) : null}
            </h2>
            <p className={QUIET}>
              <LeadLogLink filter={{ sourceKind: 'website_form', sourceId: form.id }} />
            </p>
            {unmapped.status === 'error' ? (
              <RecordProblem error={unmapped.error} onRetry={() => void unmapped.refetch()} />
            ) : unmapped.data.length === 0 ? (
              <p className={QUIET} data-state="unmapped-empty">
                {t('leadForms.unmapped.empty', 'Every answer received so far has a place.')}
              </p>
            ) : (
              <ul aria-labelledby="unmapped-h">
                {unmapped.data.map((u) => (
                  <UnmappedRow
                    key={`${u.field_key}:${u.reason}`}
                    row={u}
                    zone={zone}
                    onMap={() => setEditing({ key: u.field_key })}
                  />
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      <FormSheet
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={
          existing
            ? t('leadForms.map.sheet.change', 'Change the mapping')
            : t('leadForms.map.sheet.add', 'Map a question')
        }
        description={t(
          'leadForms.map.sheet.description',
          'New answers follow this mapping. Answers that already arrived are not moved.',
        )}
        fields={3}
      >
        {editing ? (
          <MapForm
            key={editing.key ?? 'new'}
            formId={form.id}
            fieldKey={editing.key}
            existing={existing}
            onClose={() => setEditing(null)}
          />
        ) : null}
      </FormSheet>
      <ConfirmDialog
        open={removing !== null}
        onClose={() => {
          remove.reset();
          setRemoving(null);
        }}
        title={t('leadForms.map.remove.title', 'Remove this mapping?')}
        description={t(
          'leadForms.map.remove.description',
          'The next answers to this question are listed as not placed until you map it again. Answers already saved stay as they are.',
        )}
        confirmLabel={t('leadForms.map.remove.confirm', 'Remove mapping')}
        pendingLabel={t('leadForms.map.remove.pending', 'Removing…')}
        destructive
        write={remove}
        fallbackFocus={() => document.querySelector<HTMLElement>('h1')}
        onConfirm={() =>
          void remove.submit({}).then((r) => {
            if (r !== null) setRemoving(null);
          })
        }
      />
    </SettingsPage>
  );
}

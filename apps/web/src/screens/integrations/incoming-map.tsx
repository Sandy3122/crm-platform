// Step 3 of an incoming webhook: match the fields of the last test (M16-07, A4). Each field path of the test is listed with
// its type, its value only to a person who may see every contact (`values_shown`), and where it goes: a field of the
// contact, a custom field of the lead, a Location, consent, a part of the ad and website details, or nothing. A path the
// CRM places by itself says so. A name that looks like a phone number or an e-mail is hidden by the server; its count is
// said here and the person can type its path. The server takes the whole map in one request, so every other path is sent
// again; a saved map hides the test's values. Warnings are shown and never block.

import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2, Waypoints } from 'lucide-react';
import { useRef, useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { changedFirstWords } from '@/records/conflict-words';
import { EmptyPlace } from '@/records/display';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import { useInquiryFields } from '../settings/lead-forms-data';
import { TargetFields, type TargetValue, targetSummary, useTarget } from '../settings/lead-forms-target';
import {
  latestMap,
  type MapSet,
  type Source,
  saveMap,
  useLastTest,
  useSourceMap,
  useSourceWrite,
} from './incoming-data';
import { QUIET, SectionProblem } from './incoming-parts';
import {
  checkPath,
  type FieldRow,
  fieldRows,
  keysOfMap,
  type Mapping,
  mappingKey,
  mappingsAfter,
  pathChangedMeanwhile,
  pathOfRefusal,
  testStamp,
} from './incoming-rules';
import {
  automaticWords,
  hiddenFieldsWords,
  isolate,
  mapRefusalWords,
  typeWords,
  valuesEnded,
  valuesHidden,
} from './incoming-words';

const ROW =
  'flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-[var(--color-line)] py-3 first:pt-0 last:border-b-0 last:pb-0';

function Path({ value }: { value: string }) {
  return (
    <code
      dir="ltr"
      data-field-path
      className="w-fit max-w-full self-start break-all rounded-[var(--radius-control)] bg-[var(--color-canvas)] px-1.5 py-0.5 font-mono text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      {value}
    </code>
  );
}

/** The sheet that matches one path. `path` null: the person types one (a hidden name, or a field not sent yet). */
function MapSheet({
  source,
  path,
  row,
  map,
  version,
  onClose,
}: {
  source: Source;
  path: string | null;
  row: FieldRow | undefined;
  map: readonly Mapping[];
  /** the version the map was read at: the whole map is saved against it, so another person's matching is not dropped */
  version: number;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState(path ?? '');
  const [pathError, setPathError] = useState<string | undefined>(undefined);
  const existing: TargetValue | undefined = row?.mapping
    ? { kind: row.mapping.kind, target: (row.mapping.target ?? {}) as Record<string, unknown> }
    : undefined;
  const target = useTarget(existing, { visit: true, focusBlocked: Boolean(pathError) });
  const sent = useRef<readonly { path: string }[]>([]);
  // what every path held when the sheet showed it (and after Reload): a save over a matching that changed since is told about
  const queryClient = useQueryClient();
  const [seen, setSeen] = useState<Record<string, string>>(() => keysOfMap(map));
  const [note, setNote] = useState<string | null>(null);
  const write = useSourceWrite({
    id: source.id,
    version,
    send: saveMap(source.id),
    inSheet: true,
    // a refusal of one mapping of the list names the field it is about, taken from the list that was sent
    fieldWords: (field, code) => {
      const named = pathOfRefusal(field, sent.current);
      return named === null ? null : mapRefusalWords(named, code);
    },
  });

  const submit = async () => {
    const c = checkPath(typed);
    const problem =
      c === 'required'
        ? fieldMessage('required')
        : c === 'tooLong'
          ? t('incoming.map.path.long', 'A path can have up to 200 characters.')
          : undefined;
    setPathError(problem);
    const body = target.validate();
    if (problem || !body) return;
    // a colleague matched this field while the sheet was open (a refresh brought it in): say so, do not overwrite in silence
    if (pathChangedMeanwhile(map, typed.trim(), seen)) {
      setNote(null);
      write.errors.applyProblem({ title: changedFirstWords() }, 412);
      return;
    }
    setNote(null);
    const mappings = mappingsAfter(map, typed.trim(), body);
    sent.current = mappings;
    if (await write.submit({ mappings: mappings as MapSet['mappings'] })) {
      toast(t('incoming.map.saved', 'Matching saved'));
      onClose();
    }
  };

  // Reload: the map is read again. What every path holds now is what the person has been told about, so the next save may
  // replace it, and a third change after this is told again
  const reload = async () => {
    await write.refresh();
    const fresh = latestMap(queryClient, source.id);
    if (fresh) setSeen(keysOfMap(fresh.data));
    write.reset();
    setNote(t('incoming.map.reloaded', 'Read again. Your choices here are kept; save to replace theirs.'));
  };

  return (
    <SheetForm
      write={write}
      submitLabel={
        row?.mapping ? t('incoming.map.save', 'Save matching') : t('incoming.map.create', 'Match this field')
      }
      pendingLabel={t('incoming.map.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      <FormField
        name="path"
        label={t('incoming.map.path', 'Field name')}
        description={t(
          'incoming.map.path.help',
          'The name as the test shows it, for example {first} or {second}.',
          { first: 'contact.phone', second: 'answers[name=email].value' },
        )}
        value={typed}
        onChange={setTyped}
        isReadOnly={path !== null}
        autoFocus={path === null}
        isRequired
        validationBehavior="aria"
        {...(pathError ? { error: pathError } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <TargetFields s={target} />
      {note ? (
        <p role="status" data-state="reloaded" className={QUIET}>
          {note}
        </p>
      ) : null}
    </SheetForm>
  );
}

function FieldItem({
  row,
  labels,
  onMatch,
  onRemove,
}: {
  row: FieldRow;
  labels: Parameters<typeof targetSummary>[1];
  onMatch: () => void;
  onRemove: () => void;
}) {
  const shown = row.values?.slice(0, 3) ?? [];
  return (
    <li data-field={row.path} data-mapped={row.mapping ? row.mapping.kind : 'no'} className={ROW}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Path value={row.path} />
          <Badge variant="secondary">{typeWords(row.type)}</Badge>
        </div>
        {shown.length > 0 ? (
          <p className="break-words text-[length:var(--text-sm)] text-[var(--color-ink)]" data-test-values>
            <bdi>{shown.join(', ')}</bdi>
          </p>
        ) : null}
        {row.mapping ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {targetSummary(row.mapping, labels)}
          </p>
        ) : row.automatic ? (
          <p className={QUIET}>{automaticWords(row.automatic)}</p>
        ) : (
          <p className={QUIET}>
            {t('incoming.map.none', 'Not matched yet. Its value is kept but not placed.')}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={t('incoming.map.matchFor', '{action}: {path}', {
            action: row.mapping ? t('incoming.map.change', 'Change') : t('incoming.map.match', 'Match'),
            path: isolate(row.path),
          })}
          onPress={onMatch}
        >
          <Icon
            icon={row.mapping ? Pencil : Waypoints}
            name={row.mapping ? 'Pencil' : 'Waypoints'}
            className="size-4"
          />
          {row.mapping ? t('incoming.map.change', 'Change') : t('incoming.map.match', 'Match')}
        </Button>
        {row.mapping ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('incoming.map.removeFor', 'Remove the matching of {path}', {
              path: isolate(row.path),
            })}
            onPress={onRemove}
          >
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {t('incoming.map.remove', 'Remove')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function FieldStep({ source }: { source: Source }) {
  const stamp = testStamp(source);
  const test = useLastTest(source.id, stamp);
  const map = useSourceMap(source.id, stamp);
  const locations = useLocations();
  const rows = test.data && map.data ? fieldRows(test.data.fields, map.data.data) : [];
  const inquiryFields = useInquiryFields(rows.some((r) => r.mapping?.kind === 'inquiry_field'));
  const labels = {
    locationName: (id: string) => locations.nameOf(id),
    fieldLabel: (key: string) => inquiryFields.data?.find((f) => f.key === key)?.label,
  };
  const [editing, setEditing] = useState<{ path: string | null } | null>(null);
  // the path to remove, with what it held when the person pressed Remove: a matching changed since is told about first
  const [removing, setRemoving] = useState<{ path: string; key: string } | null>(null);
  const queryClient = useQueryClient();
  const removed = useRef<readonly { path: string }[]>([]);
  const remove = useSourceWrite({
    id: source.id,
    version: map.data?.version ?? source.version,
    send: saveMap(source.id),
    fieldWords: (field, code) => {
      const named = pathOfRefusal(field, removed.current);
      return named === null ? null : mapRefusalWords(named, code);
    },
  });
  const current = map.data?.data ?? [];
  const editRow = editing?.path ? rows.find((r) => r.path === editing.path) : undefined;
  const hidden = test.data?.hidden_fields ?? 0;
  const failed = test.status === 'error' ? test : map.status === 'error' ? map : null;

  return (
    <div className="flex flex-col gap-3">
      {failed ? (
        <SectionProblem error={failed.error} onRetry={() => void failed.refetch()} />
      ) : !test.data || !map.data ? (
        <LoadingState variant="card" rows={2} />
      ) : (
        <>
          {test.data.received_at === null ? (
            <p className={QUIET} data-state="no-test">
              {t('incoming.map.noTest', 'No test has arrived yet. Its fields will be listed here.')}
            </p>
          ) : null}
          {hidden > 0 ? (
            <p className={QUIET} data-hidden-fields={hidden}>
              {hiddenFieldsWords(hidden)}
            </p>
          ) : null}
          {test.data.received_at !== null && !test.data.values_shown ? (
            <p className={QUIET}>{valuesHidden()}</p>
          ) : null}
          {rows.length === 0 ? (
            test.data.received_at === null ? null : (
              <EmptyPlace
                icon={Waypoints}
                iconName="Waypoints"
                title={t('incoming.map.empty.title', 'No fields to match')}
                description={t(
                  'incoming.map.empty.description',
                  'The test had no field names this page can show. If its names are hidden, type a field name.',
                )}
              />
            )
          ) : (
            <ul aria-label={t('incoming.map.list', 'Fields of the last test')}>
              {rows.map((r) => (
                <FieldItem
                  key={r.path}
                  row={r}
                  labels={labels}
                  onMatch={() => setEditing({ path: r.path })}
                  onRemove={() => setRemoving({ path: r.path, key: mappingKey(r.mapping) })}
                />
              ))}
            </ul>
          )}
          {test.data.received_at !== null ? <p className={QUIET}>{valuesEnded()}</p> : null}
          <div>
            <Button variant="outline" size="sm" onPress={() => setEditing({ path: null })}>
              <Icon icon={Plus} name="Plus" className="size-4" />
              {t('incoming.map.typePath', 'Type a field name')}
            </Button>
          </div>
        </>
      )}
      <FormSheet
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={
          editRow?.mapping
            ? t('incoming.map.sheet.change', 'Change the matching')
            : t('incoming.map.sheet.add', 'Match a field')
        }
        description={t(
          'incoming.map.sheet.description',
          'New deliveries follow this matching. Deliveries that already arrived are not moved.',
        )}
        fields={3}
      >
        {editing ? (
          <MapSheet
            key={editing.path ?? 'typed'}
            source={source}
            path={editing.path}
            row={editRow}
            map={current}
            version={map.data?.version ?? source.version}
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
        title={t('incoming.map.remove.title', 'Remove this matching?')}
        description={t(
          'incoming.map.remove.description',
          'The next deliveries leave this field unplaced until you match it again. {leads} already made stay as they are.',
          { leads: entityLabel('inquiry', 'many') },
        )}
        confirmLabel={t('incoming.map.remove.confirm', 'Remove matching')}
        pendingLabel={t('incoming.map.remove.pending', 'Removing…')}
        destructive
        write={remove}
        onReload={() =>
          void remove.refresh().then(() => {
            const fresh = latestMap(queryClient, source.id);
            const now = removing ? fresh?.data.find((m) => m.path === removing.path) : undefined;
            if (removing) setRemoving({ path: removing.path, key: mappingKey(now) });
            remove.reset();
            remove.errors.applyProblem(
              {
                title: t('incoming.map.remove.reloaded', 'Read again. Confirm to remove what is there now.'),
              },
              400,
            );
          })
        }
        fallbackFocus={() => document.querySelector<HTMLElement>('h1')}
        onConfirm={() => {
          if (!removing) return;
          const live = current.find((m) => m.path === removing.path);
          if (mappingKey(live) !== removing.key) {
            remove.errors.applyProblem({ title: changedFirstWords() }, 412);
            return;
          }
          const mappings = mappingsAfter(current, removing.path, null);
          removed.current = mappings;
          void remove.submit({ mappings: mappings as MapSet['mappings'] }).then((r) => {
            if (r !== null) setRemoving(null);
          });
        }}
      />
    </div>
  );
}

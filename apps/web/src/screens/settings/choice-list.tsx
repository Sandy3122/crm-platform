// ChoiceList (UI1-02): the one pattern for a Settings page that lists a tenant's own choices (stages, sources, lost
// reasons) and lets a person add one, rename one and retire one. Each page gives it a `kind`: the API resource, the
// words, the extra columns and the three calls; the table, the sheet form and the designed states are here once.
//
// - Reads: the API's own list (retired items included, so history stays readable). It uses the SAME query key and
//   the same data shape as the lookups in records/lookups.ts, so one request serves both and a save refreshes both.
// - Writes go through useWrite (records/write.ts): one Idempotency-Key per submit, `If-Match` on an edit (the list
//   carries each row's version, which the API accepts as the strong ETag), refusals in words under the field or in
//   the form message, a 412 offers Reload. Retire is a status, not a deletion, so it runs at once without a dialog
//   (DESIGN_SYSTEM.md, "Confirming an action"); the item stays in the list as "Retired".
// - Delete (PADR-107) opens the shared Delete dialog: erased at once when nothing uses it, else its records move to another
//   live item of the same kind first (a stage: of the same category). A retired item can be deleted too.
// - The key is a code: chosen once at creation, never changed (the API never reuses one). The category of a stage or
//   source is also fixed at creation; the form says so before it is saved, not after.
// - Not permitted (403) and the other failures use the shared states; the buttons show for everyone because the
//   client has no permissions source: a refusal is shown in words (same rule as the record screens).
import { useQuery } from '@tanstack/react-query';
import { type LucideIcon, Pencil, Plus, Trash2 } from 'lucide-react';
import { type ReactNode, type RefObject, useMemo, useRef, useState } from 'react';
import { unwrap } from '@/api/client';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { DeleteDialog } from '@/records/delete-dialog';
import type { UsageCount } from '@/records/delete-rules';
import { EmptyPlace } from '@/records/display';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';
import { activeFirst, checkKey, checkLabel, etagOfVersion, LABEL_MAX, suggestKey } from './choice-rules';
import { SettingsPage } from './frame';
import { useRetireGate } from './used-by';

export interface ChoiceRow {
  id: string;
  key: string;
  label: string;
  retired_at: string | null;
  version: number;
}

type Written = { id: string; version: number };
type ApiResult<W> = { data?: W; error?: unknown; response: Response };

export interface ChoiceBody {
  key?: string;
  label?: string;
  category?: string;
  retired?: boolean;
}

export interface ChoiceKind<R extends ChoiceRow> {
  /** the API resource and the query key root, for example `inquiry-stages` (shared with records/lookups.ts) */
  resource: 'inquiry-stages' | 'inquiry-sources' | 'inquiry-lost-reasons' | 'contact-tags';
  /** the page's words, already translated */
  title: string;
  description: string;
  /** singular and plural, lower case, for sentences ("Add a stage", "No stages yet") */
  thing: string;
  things: string;
  icon: LucideIcon;
  iconName: string;
  /** a fixed-at-creation choice (a stage's category, a source's category), or none */
  category?: { label: string; description: string; options: SelectOption[] };
  /** extra columns after the label and the key (the stage's marks, for example) */
  extraColumns?: ColumnDef<R>[];
  /** the same extras as one line for the phone's card (below `md` the table becomes a list of cards) */
  cardDetail?: (row: R) => ReactNode;
  /**
   * How much room the table needs before it replaces the cards: `compact` (a list of up to five columns) from a list
   * 42rem wide, `wide` (many columns) from 56rem. The list's own width decides, not the window, so a list that fits
   * stays a table beside the Settings menu and one that does not becomes cards.
   */
  tableFrom?: 'compact' | 'wide';
  /** one sentence under the table, for what a column does (the stages' "Qualified" switch) */
  note?: ReactNode;
  fetch: () => Promise<R[]>;
  /** Delete (PADR-107): the kind's usage, delete and move-and-delete calls */
  deletion?: {
    usage: (id: string) => Promise<ApiResult<{ usage: UsageCount[] }>>;
    remove: (id: string, headers: WriteHeaders) => Promise<ApiResult<unknown>>;
    move: (id: string, replacementId: string, headers: WriteHeaders) => Promise<ApiResult<unknown>>;
    /** may `candidate` take the place of `item` (a stage: the same category); default any live one */
    sameKind?: (candidate: R, item: R) => boolean;
  };
  create: (body: ChoiceBody, headers: WriteHeaders) => Promise<ApiResult<Written>>;
  update: (row: R, body: ChoiceBody, headers: WriteHeaders) => Promise<ApiResult<Written>>;
}

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

export function ChoiceList<R extends ChoiceRow>({ kind }: { kind: ChoiceKind<R> }) {
  const query = useQuery({
    queryKey: [kind.resource],
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: kind.fetch,
  });
  const rows = useMemo(() => activeFirst(query.data ?? []), [query.data]);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  // the live row, so a Reload after a 412 puts the new version into the form
  const editing = rows.find((r) => r.id === editingId);
  // a deleted row takes its Delete button with it: focus goes to the page's Add button
  const addRef = useRef<HTMLButtonElement>(null);

  const columns = useMemo<ColumnDef<R>[]>(
    () => [
      {
        id: 'label',
        accessorFn: (r) => r.label,
        header: t('settings.choice.col.label', 'Name'),
        cell: ({ row }) => <span className="font-medium text-[var(--color-ink)]">{row.original.label}</span>,
      },
      {
        id: 'key',
        accessorFn: (r) => r.key,
        header: t('settings.choice.col.key', 'Code'),
        cell: ({ row }) => <code className="text-[length:var(--text-sm)]">{row.original.key}</code>,
      },
      ...(kind.extraColumns ?? []),
      {
        id: 'status',
        accessorFn: (r) => (r.retired_at ? 'retired' : 'active'),
        header: t('settings.choice.col.status', 'Status'),
        cell: ({ row }) =>
          row.original.retired_at ? (
            <Badge variant="secondary">{t('settings.choice.retired', 'Retired')}</Badge>
          ) : (
            <Badge variant="success">{t('status.active', 'Active')}</Badge>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.choice.col.actions', 'Actions')}</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex items-start justify-end gap-1">
            {row.original.retired_at ? null : (
              <>
                <RenameButton row={row.original} onPress={() => setEditingId(row.original.id)} />
                <RetireButton kind={kind} row={row.original} />
              </>
            )}
            <DeleteButton kind={kind} row={row.original} rows={rows} focusAfter={addRef} />
          </div>
        ),
      },
    ],
    [kind, rows],
  );

  const add = t('settings.choice.add', 'Add {thing}', { thing: kind.thing });
  return (
    <SettingsPage
      title={kind.title}
      description={kind.description}
      {...(query.status === 'success' ? { count: rows.length } : {})}
      actions={
        <Button ref={addRef} onPress={() => setCreating(true)}>
          <Icon icon={Plus} name="Plus" className="size-4" />
          {add}
        </Button>
      }
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={kind.icon}
            iconName={kind.iconName}
            title={t('settings.choice.empty.title', 'No {things} yet', { things: kind.things })}
            description={t('settings.choice.empty.description', 'Add the first one to start using it.')}
            action={
              <Button onPress={() => setCreating(true)}>
                <Icon icon={Plus} name="Plus" className="size-4" />
                {add}
              </Button>
            }
          />
        }
      >
        <div className="@container">
          {/* a table when the list is wide enough for its columns, else a list of cards, so Rename and Retire are never off-screen to the right */}
          <div className={kind.tableFrom === 'wide' ? 'hidden @4xl:block' : 'hidden @2xl:block'}>
            <DataTable
              aria-label={kind.title}
              columns={columns}
              data={rows}
              getRowId={(r) => r.id}
              pagination={{
                pageIndex: 0,
                pageSize: Math.max(rows.length, 1),
                total: rows.length,
                onPageChange: () => {},
              }}
              showPagination={false}
              maxBodyHeight="65svh"
            />
          </div>
          <ul
            aria-label={kind.title}
            className={`flex flex-col gap-3 ${kind.tableFrom === 'wide' ? '@4xl:hidden' : '@2xl:hidden'}`}
          >
            {rows.map((row) => (
              <li
                key={row.id}
                className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-words font-medium text-[var(--color-ink)]">{row.label}</span>
                  {row.retired_at ? (
                    <Badge variant="secondary">{t('settings.choice.retired', 'Retired')}</Badge>
                  ) : (
                    <Badge variant="success">{t('status.active', 'Active')}</Badge>
                  )}
                </div>
                <code className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{row.key}</code>
                {kind.cardDetail ? <div className="flex flex-wrap gap-1">{kind.cardDetail(row)}</div> : null}
                <div className="flex items-start justify-end gap-1">
                  {row.retired_at ? null : (
                    <>
                      <RenameButton row={row} onPress={() => setEditingId(row.id)} />
                      <RetireButton kind={kind} row={row} />
                    </>
                  )}
                  <DeleteButton kind={kind} row={row} rows={rows} focusAfter={addRef} />
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className={`${QUIET} mt-3`}>
          {t(
            'settings.choice.retireHelp',
            'Retiring keeps an item on the records that already use it, but it can no longer be picked. Deleting removes it: the records that use it move to another one first.',
          )}
        </p>
        {kind.note}
      </RecordList>
      <FormSheet
        open={creating}
        onClose={() => setCreating(false)}
        title={add}
        description={t(
          'settings.choice.create.description',
          'Choose a name people will see and a code the system keeps. The code cannot be changed later.',
        )}
        fields={kind.category ? 3 : 2}
      >
        <ChoiceForm
          kind={kind}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            toast(t('settings.choice.created', '{thing} added', { thing: capital(kind.thing) }));
          }}
        />
      </FormSheet>
      <FormSheet
        open={editing !== undefined}
        onClose={() => setEditingId(null)}
        title={t('settings.choice.rename.title', 'Rename {thing}', { thing: kind.thing })}
        description={t(
          'settings.choice.rename.description',
          'Only the name changes. The code and the records that use it stay as they are.',
        )}
      >
        {editing ? (
          <ChoiceForm
            kind={kind}
            row={editing}
            onClose={() => setEditingId(null)}
            onSaved={() => {
              setEditingId(null);
              toast(t('settings.choice.renamed', '{thing} renamed', { thing: capital(kind.thing) }));
            }}
          />
        ) : null}
      </FormSheet>
    </SettingsPage>
  );
}

const capital = (word: string): string => word.charAt(0).toLocaleUpperCase() + word.slice(1);

function RenameButton({ row, onPress }: { row: ChoiceRow; onPress: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onPress={onPress}
      aria-label={t('settings.choice.rename.named', 'Rename {name}', { name: row.label })}
    >
      <Icon icon={Pencil} name="Pencil" className="size-4" />
      {t('settings.choice.rename', 'Rename')}
    </Button>
  );
}

/** Delete (PADR-107): the shared dialog, with the live items of the same kind as the possible replacements. */
function DeleteButton<R extends ChoiceRow>({
  kind,
  row,
  rows,
  focusAfter,
}: {
  kind: ChoiceKind<R>;
  row: R;
  rows: readonly R[];
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const deletion = kind.deletion;
  if (!deletion) return null;
  const options = rows
    .filter((r) => r.id !== row.id && !r.retired_at && (deletion.sameKind?.(r, row) ?? true))
    .map((r) => ({ id: r.id, label: r.label }));
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setOpen(true)}
        aria-label={t('settings.choice.delete.named', 'Delete {name}', { name: row.label })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.choice.delete', 'Delete')}
      </Button>
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={row.label}
        thing={kind.thing}
        resource={kind.resource}
        usage={{ key: [kind.resource, row.id], load: () => deletion.usage(row.id) }}
        remove={(h) => deletion.remove(row.id, h)}
        move={{ options, send: (to, _extra, h) => deletion.move(row.id, to, h) }}
        fallbackFocus={() => focusAfter.current}
      />
    </>
  );
}

/** Retire: a status change that runs at once; the refusal (for example the initial stage) is said under the button. */
function RetireButton<R extends ChoiceRow>({ kind, row }: { kind: ChoiceKind<R>; row: R }) {
  const write = useWrite<ChoiceBody, Written>({
    resource: kind.resource,
    recordId: row.id,
    etag: etagOfVersion(row.version),
    place: () => null,
    refreshOnConflict: true,
    messageFor: (error) =>
      error.status === 412
        ? t(
            'settings.choice.retire.changed',
            'Someone else changed this {thing}. It now shows the latest version; press Retire again if you still want it.',
            { thing: kind.thing },
          )
        : null,
    send: (body, h) => kind.update(row, body, h),
  });
  // a stage may be used by an automation: it is asked first only then (a warning, never a block)
  const gate = useRetireGate('stage', {
    title: t('settings.choice.retire.usedTitle', 'Retire {name}?', { name: row.label }),
    confirm: t('settings.choice.retire.anyway', 'Retire anyway'),
    pending: t('settings.choice.retiring', 'Retiring…'),
  });
  const go = () => void write.submit({ retired: true });
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        isPending={write.pending || gate.checking}
        onPress={() => (kind.resource === 'inquiry-stages' ? void gate.ask(row.id, go) : go())}
        aria-label={t('settings.choice.retire.named', 'Retire {name}', { name: row.label })}
      >
        {write.pending ? t('settings.choice.retiring', 'Retiring…') : t('settings.choice.retire', 'Retire')}
      </Button>
      {write.message ? (
        <p role="alert" className="max-w-64 text-end text-[length:var(--text-xs)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
      {gate.dialog}
    </div>
  );
}

function ChoiceForm<R extends ChoiceRow>({
  kind,
  row,
  onClose,
  onSaved,
}: {
  kind: ChoiceKind<R>;
  /** set for a rename; a create has none */
  row?: R;
  onClose: () => void;
  onSaved: () => void;
}): ReactNode {
  const edit = row !== undefined;
  const [label, setLabel] = useState(row?.label ?? '');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [category, setCategory] = useState(NONE);
  const [nothing, setNothing] = useState(false);

  const write = useWrite<ChoiceBody, Written>({
    resource: kind.resource,
    ...(row ? { recordId: row.id, etag: etagOfVersion(row.version) } : {}),
    deferRefresh: true,
    // a tag's code arrives as `code`: it is the same field as the others' `key`
    place: (field) =>
      field === 'code' ? 'key' : field === 'label' || field === 'key' || field === 'category' ? field : null,
    send: (body, h) => (row ? kind.update(row, body, h) : kind.create(body, h)),
  });

  const problem = (field: string, message: string) =>
    write.errors.applyProblem({ errors: { [field]: [message] } }, 400);

  const submit = async () => {
    setNothing(false);
    const labelProblem = checkLabel(label);
    if (labelProblem) {
      problem(
        'label',
        labelProblem === 'required'
          ? t('settings.choice.label.required', 'Enter a name.')
          : t('settings.choice.label.tooLong', 'Use {max} characters or fewer.', { max: String(LABEL_MAX) }),
      );
      return;
    }
    const trimmed = label.trim();
    if (row) {
      if (trimmed === row.label) {
        setNothing(true);
        return;
      }
      const done = await write.submit({ label: trimmed });
      if (done) onSaved();
      return;
    }
    const keyProblem = checkKey(key);
    if (keyProblem) {
      problem(
        'key',
        keyProblem === 'required'
          ? t('settings.choice.key.required', 'Enter a code.')
          : t(
              'settings.choice.key.pattern',
              'Start with a lower-case letter, then use lower-case letters, digits and underscores (up to 64).',
            ),
      );
      return;
    }
    if (kind.category && category === NONE) {
      problem('category', t('settings.choice.category.required', 'Pick one.'));
      return;
    }
    const done = await write.submit({
      key,
      label: trimmed,
      ...(kind.category ? { category } : {}),
    });
    if (done) onSaved();
  };

  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={edit ? t('form.save', 'Save changes') : t('settings.choice.create', 'Add')}
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      // the list is read again; the live row (and its version) reaches this form through its parent
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="label"
        label={t('settings.choice.label', 'Name')}
        value={label}
        onChange={(value) => {
          setLabel(value);
          setNothing(false);
          if (!edit && !keyTouched) setKey(suggestKey(value));
        }}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      {edit ? (
        <p className={QUIET}>
          {t('settings.choice.key.fixed', 'Code: {key}. It is fixed and cannot be changed.', {
            key: row.key,
          })}
        </p>
      ) : (
        <>
          <FormField
            name="key"
            label={t('settings.choice.key', 'Code')}
            description={t(
              'settings.choice.key.help',
              'Used by the system and by imports. It is filled in from the name and cannot be changed after you save.',
            )}
            value={key}
            onChange={(value) => {
              setKey(value);
              setKeyTouched(true);
            }}
            isRequired
            validationBehavior="aria"
          >
            <Input />
          </FormField>
          {kind.category ? (
            <SelectField
              name="category"
              label={kind.category.label}
              description={kind.category.description}
              value={category}
              options={kind.category.options}
              placeholder={t('settings.choice.category.placeholder', 'Pick one')}
              onChange={setCategory}
            />
          ) : null}
        </>
      )}
    </SheetForm>
  );
}

/** Reads a list endpoint's `{data}` into rows (the same shape the lookups in records/lookups.ts cache). */
export async function readRows<R>(call: () => Promise<ApiResult<{ data: R[] }>>): Promise<R[]> {
  return (await unwrap(await call())).data;
}

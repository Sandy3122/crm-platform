// Settings > Customisation > Custom fields (UI1-12). API: GET/POST /v1/custom-field-definitions and PATCH
// /v1/custom-field-definitions/{id} (`custom_fields.manage`). Typed fields (text, number, date, choice, yes/no) per record
// type, listed in the order they were created (reordering needs a stored position: a later task). What the API fixes and
// the page says before saving: the code and the type cannot change after creation, and a code is never reused (also not
// after archiving); "Required" applies to new and edited records only, existing records are not changed; a choice is
// never deleted, only retired (stored values stay readable, nobody can pick it again); archiving is one way (saved values are kept but no longer shown on records), and this page
// does NOT check which workflows, saved views or API clients still use the field, so the dialog warns in words.

import { useQuery } from '@tanstack/react-query';
import { Archive, ListPlus, Pencil, SlidersHorizontal } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { SelectField } from '@/records/form-fields';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { RecordList } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import {
  checkFieldKey,
  checkOptions,
  FIELD_LABEL_MAX,
  optionLines,
  suggestFieldKey,
} from './custom-field-rules';
import { SettingsPage } from './frame';
import { UsedByNote } from './used-by';

type Def = components['schemas']['CustomFieldDefinition'];
type Entity = components['schemas']['CustomFieldDefinitionCreate']['entity_type'];
type FieldType = Def['field_type'];
type Classification = Def['classification'];
type Created = Def;

const ENTITIES: { id: Entity; key: 'contact' | 'inquiry' | 'company' | 'deal' }[] = [
  { id: 'contact', key: 'contact' },
  { id: 'inquiry', key: 'inquiry' },
  { id: 'company', key: 'company' },
  { id: 'deal', key: 'deal' },
];
const TYPES: FieldType[] = ['text', 'number', 'date', 'choice', 'boolean'];
const CLASSES: Classification[] = ['normal', 'sensitive', 'health'];
const RESOURCE = 'custom-field-definitions';

const typeWord = (type: FieldType): string => {
  switch (type) {
    case 'text':
      return t('settings.fields.type.text', 'Text');
    case 'number':
      return t('settings.fields.type.number', 'Number');
    case 'date':
      return t('settings.fields.type.date', 'Date');
    case 'choice':
      return t('settings.fields.type.choice', 'Choice');
    case 'boolean':
      return t('settings.fields.type.boolean', 'Yes or no');
  }
};
const classWord = (c: Classification): string => {
  switch (c) {
    case 'normal':
      return t('settings.fields.class.normal', 'Normal');
    case 'sensitive':
      return t('settings.fields.class.sensitive', 'Sensitive');
    case 'health':
      return t('settings.fields.class.health', 'Health');
  }
};

// The tier a new text field gets when the admin does not choose one (PADR-093, M10-06). Only shown here: the form leaves
// `classification` out unless the admin picks one, so the server's one rule decides (M10-18).
function useFreeTextDefault() {
  return useQuery({
    queryKey: ['custom-field-settings', 'free_text_default'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/custom-field-settings'))).free_text_default,
  });
}

function useDefinitions(entity: Entity) {
  return useQuery({
    queryKey: [RESOURCE, entity],
    retry: false,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/custom-field-definitions', { params: { query: { entity_type: entity } } }),
        )
      ).data,
  });
}

function problem(
  write: { errors: { applyProblem: (p: { errors: Record<string, string[]> }, status?: number) => void } },
  field: string,
  message: string,
) {
  write.errors.applyProblem({ errors: { [field]: [message] } }, 400);
}

function CreateForm({ entity, onClose }: { entity: Entity; onClose: () => void }) {
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [type, setType] = useState<FieldType>('text');
  const [options, setOptions] = useState('');
  const [required, setRequired] = useState(false);
  const [filterable, setFilterable] = useState(false);
  // null until the admin picks a tier: then nothing is sent and the server applies the tenant's default (M10-18)
  const [cls, setCls] = useState<Classification | null>(null);
  const freeTextDefault = useFreeTextDefault();
  const shownCls: Classification = cls ?? (type === 'text' ? (freeTextDefault.data ?? 'normal') : 'normal');
  const write = useWrite<components['schemas']['CustomFieldDefinitionCreate'], Created>({
    resource: RESOURCE,
    precondition: 'none',
    deferRefresh: true,
    place: (f) => (['label', 'key', 'field_type', 'options', 'classification'].includes(f) ? f : null),
    send: (body, h) =>
      api().POST('/v1/custom-field-definitions', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });
  const submit = async () => {
    const name = label.trim();
    if (name.length === 0 || name.length > FIELD_LABEL_MAX) {
      problem(
        write,
        'label',
        name.length === 0
          ? t('settings.fields.label.required', 'Enter a name.')
          : t('settings.choice.label.tooLong', 'Use {max} characters or fewer.', {
              max: String(FIELD_LABEL_MAX),
            }),
      );
      return;
    }
    const keyProblem = checkFieldKey(key);
    if (keyProblem) {
      problem(
        write,
        'key',
        keyProblem === 'required'
          ? t('settings.choice.key.required', 'Enter a code.')
          : t(
              'settings.fields.key.pattern',
              'Start with a lower-case letter, then use lower-case letters, digits and underscores (up to 40).',
            ),
      );
      return;
    }
    const lines = type === 'choice' ? optionLines(options) : [];
    const optionsProblem = type === 'choice' ? checkOptions(lines, [], true) : null;
    if (optionsProblem) {
      problem(write, 'options', optionsMessage(optionsProblem));
      return;
    }
    const done = await write.submit({
      entity_type: entity,
      key,
      label: name,
      field_type: type,
      required,
      filterable,
      ...(cls !== null ? { classification: cls } : {}),
      ...(type === 'choice' ? { options: lines.map((l) => ({ label: l })) } : {}),
    });
    if (done) {
      onClose();
      toast(t('settings.fields.added', 'Field added'));
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('settings.fields.add.submit', 'Add field')}
      pendingLabel={t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="label"
        label={t('settings.fields.label', 'Name')}
        value={label}
        onChange={(v) => {
          setLabel(v);
          if (!keyTouched) setKey(suggestFieldKey(v));
        }}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <FormField
        name="key"
        label={t('settings.fields.key', 'Code')}
        description={t(
          'settings.fields.key.help',
          'Used by imports and the API. It is filled in from the name. It cannot be changed after you save, and a code is never used again, even after the field is archived.',
        )}
        value={key}
        onChange={(v) => {
          setKey(v);
          setKeyTouched(true);
        }}
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <SelectField
        name="field_type"
        label={t('settings.fields.type', 'Type')}
        description={t('settings.fields.type.help', 'The type cannot be changed after you save.')}
        value={type}
        options={TYPES.map((x) => ({ id: x, label: typeWord(x) }))}
        onChange={(v) => setType(TYPES.find((x) => x === v) ?? 'text')}
      />
      {type === 'choice' ? (
        <FormField
          name="options"
          label={t('settings.fields.options', 'Choices')}
          description={t('settings.fields.options.help', 'One choice per line, up to 100.')}
          value={options}
          onChange={setOptions}
          validationBehavior="aria"
        >
          <Textarea rows={5} />
        </FormField>
      ) : null}
      <SelectField
        name="classification"
        label={t('settings.fields.class', 'Who can see the values')}
        description={t(
          'settings.fields.class.help',
          'Sensitive and health values are shown only to people with that data permission. It cannot be changed after you save.',
        )}
        value={shownCls}
        options={CLASSES.map((x) => ({ id: x, label: classWord(x) }))}
        onChange={(v) => setCls(CLASSES.find((x) => x === v) ?? null)}
      />
      <Checkbox isSelected={required} onChange={setRequired}>
        {t('settings.fields.required', 'Required on new and edited records')}
      </Checkbox>
      <Checkbox isSelected={filterable} onChange={setFilterable}>
        {t('settings.fields.filterable', 'Can be used to filter lists')}
      </Checkbox>
    </SheetForm>
  );
}

function optionsMessage(p: NonNullable<ReturnType<typeof checkOptions>>): string {
  switch (p) {
    case 'none':
      return t('settings.fields.options.none', 'Add at least one choice.');
    case 'tooMany':
      return t('settings.fields.options.tooMany', 'A field can have at most 100 choices.');
    case 'tooLong':
      return t('settings.fields.options.tooLong', 'A choice can have at most 120 characters.');
    case 'twice':
      return t('settings.fields.options.twice', 'The same choice is listed twice.');
  }
}

type Patch = {
  label?: string;
  required?: boolean;
  filterable?: boolean;
  add_options?: { label: string }[];
  retire_option_ids?: string[];
  status?: 'archived';
};

function usePatch(def: Def) {
  return useWrite<Patch, Created>({
    resource: RESOURCE,
    recordId: def.id,
    etag: def.etag,
    deferRefresh: true,
    place: (f) =>
      ['label', 'options', 'add_options'].includes(f) ? (f === 'add_options' ? 'options' : f) : null,
    send: (body, h) =>
      api().PATCH('/v1/custom-field-definitions/{id}', {
        params: {
          path: { id: def.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });
}

function EditForm({ def, onClose }: { def: Def; onClose: () => void }) {
  const [label, setLabel] = useState(def.label);
  const [required, setRequired] = useState(def.required);
  const [filterable, setFilterable] = useState(def.filterable);
  const [add, setAdd] = useState('');
  const [retire, setRetire] = useState<string[]>([]);
  const [nothing, setNothing] = useState(false);
  const write = usePatch(def);
  const active = def.options.filter((o) => !o.retired);
  const submit = async () => {
    const name = label.trim();
    if (name.length === 0 || name.length > FIELD_LABEL_MAX) {
      problem(write, 'label', t('settings.fields.label.required', 'Enter a name.'));
      return;
    }
    const lines = optionLines(add);
    const kept = active.filter((o) => !retire.includes(o.id)).map((o) => o.label);
    const optionsProblem = lines.length > 0 ? checkOptions(lines, kept) : null;
    if (optionsProblem) {
      problem(write, 'options', optionsMessage(optionsProblem));
      return;
    }
    const body: Patch = {
      ...(name !== def.label ? { label: name } : {}),
      ...(required !== def.required ? { required } : {}),
      ...(filterable !== def.filterable ? { filterable } : {}),
      ...(lines.length > 0 ? { add_options: lines.map((l) => ({ label: l })) } : {}),
      ...(retire.length > 0 ? { retire_option_ids: retire } : {}),
    };
    if (Object.keys(body).length === 0) {
      setNothing(true);
      return;
    }
    const done = await write.submit(body);
    if (done) {
      onClose();
      toast(t('settings.fields.saved', 'Field updated'));
    }
  };
  const touch = () => setNothing(false);
  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={t('form.save', 'Save changes')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="label"
        label={t('settings.fields.label', 'Name')}
        value={label}
        onChange={(v) => {
          setLabel(v);
          touch();
        }}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t('settings.fields.fixed', 'Code: {key}. Type: {type}. These are fixed and cannot be changed.', {
          key: def.key,
          type: typeWord(def.field_type),
        })}
      </p>
      <Checkbox
        isSelected={required}
        onChange={(v) => {
          setRequired(v);
          touch();
        }}
      >
        {t('settings.fields.required', 'Required on new and edited records')}
      </Checkbox>
      <p className="-mt-2 text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t('settings.fields.required.help', 'Records that already exist are not changed.')}
      </p>
      <Checkbox
        isSelected={filterable}
        onChange={(v) => {
          setFilterable(v);
          touch();
        }}
      >
        {t('settings.fields.filterable', 'Can be used to filter lists')}
      </Checkbox>
      {def.field_type === 'choice' ? (
        <>
          {active.length > 0 ? (
            <fieldset className="flex flex-col gap-2">
              <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {t('settings.fields.retire', 'Retire a choice')}
              </legend>
              <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t(
                  'settings.fields.retire.help',
                  'A retired choice stays on the records that have it, but nobody can pick it again.',
                )}
              </p>
              {active.map((o) => (
                <Checkbox
                  key={o.id}
                  isSelected={retire.includes(o.id)}
                  onChange={(on) => {
                    setRetire((all) => (on ? [...all, o.id] : all.filter((x) => x !== o.id)));
                    touch();
                  }}
                >
                  {o.label}
                </Checkbox>
              ))}
              {active
                .filter((o) => retire.includes(o.id))
                .map((o) => (
                  <div key={o.id} className="flex flex-col gap-1">
                    <p className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                      {o.label}
                    </p>
                    <UsedByNote kind="option" id={o.id} />
                  </div>
                ))}
            </fieldset>
          ) : null}
          <FormField
            name="options"
            label={t('settings.fields.options.add', 'Add choices')}
            description={t('settings.fields.options.help', 'One choice per line, up to 100.')}
            value={add}
            onChange={(v) => {
              setAdd(v);
              touch();
            }}
            validationBehavior="aria"
          >
            <Textarea rows={4} />
          </FormField>
        </>
      ) : null}
    </SheetForm>
  );
}

function RowActions({ def }: { def: Def }) {
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const write = usePatch(def);
  if (def.status === 'archived') return null;
  return (
    <div className="flex items-center justify-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setEditing(true)}
        aria-label={t('settings.fields.edit.named', 'Edit {name}', { name: def.label })}
      >
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('settings.fields.edit', 'Edit')}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setArchiving(true)}
        aria-label={t('settings.fields.archive.named', 'Archive {name}', { name: def.label })}
      >
        <Icon icon={Archive} name="Archive" className="size-4" />
        {t('settings.fields.archive', 'Archive')}
      </Button>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('settings.fields.edit.title', 'Edit field')}
        description={t('settings.fields.edit.description', 'Change the name, the rules or the choices.')}
      >
        <EditForm def={def} onClose={() => setEditing(false)} />
      </FormSheet>
      <ConfirmDialog
        open={archiving}
        onClose={() => {
          write.reset();
          setArchiving(false);
        }}
        title={t('settings.fields.archive.title', 'Archive "{name}"?', { name: def.label })}
        description={t(
          'settings.fields.archive.description',
          'It cannot be turned back on, and its code is never used again. Values already saved are kept, but they are no longer shown on records and nobody can add or change them. Automations that use it are named below; saved views and API connections are not checked here.',
        )}
        confirmLabel={t('settings.fields.archive.confirm', 'Archive field')}
        pendingLabel={t('settings.fields.archiving', 'Archiving…')}
        destructive
        write={write}
        onConfirm={() =>
          void write.submit({ status: 'archived' }).then((done) => {
            if (done) {
              setArchiving(false);
              toast(t('settings.fields.archived', 'Field archived'));
            }
          })
        }
      >
        <UsedByNote kind="field" id={def.id} enabled={archiving} />
      </ConfirmDialog>
    </div>
  );
}

export function Component() {
  const [entity, setEntity] = useState<Entity>('contact');
  const [creating, setCreating] = useState(false);
  const query = useDefinitions(entity);
  const rows = query.data ?? [];
  const columns = useMemo<ColumnDef<Def>[]>(
    () => [
      {
        id: 'label',
        accessorFn: (d) => d.label,
        header: t('settings.fields.col.name', 'Name'),
        cell: ({ row }) => (
          <span className="flex flex-col">
            <span className="font-medium text-[var(--color-ink)]">{row.original.label}</span>
            <span className="text-[length:var(--text-xs)] text-[var(--color-muted)]">{row.original.key}</span>
          </span>
        ),
      },
      {
        id: 'type',
        accessorFn: (d) => d.field_type,
        header: t('settings.fields.col.type', 'Type'),
        cell: ({ row }) => (
          <span>
            {typeWord(row.original.field_type)}
            {row.original.field_type === 'choice' ? (
              <span className="text-[var(--color-muted)]">
                {' · '}
                {t('settings.fields.choices', '{count} choices', {
                  count: num(row.original.options.filter((o) => !o.retired).length),
                })}
              </span>
            ) : null}
          </span>
        ),
      },
      {
        id: 'rules',
        header: t('settings.fields.col.rules', 'Rules'),
        enableSorting: false,
        cell: ({ row }) => (
          <span className="flex flex-wrap gap-1">
            {row.original.required ? (
              <Badge variant="outline">{t('settings.fields.badge.required', 'Required')}</Badge>
            ) : null}
            {row.original.filterable ? (
              <Badge variant="outline">{t('settings.fields.badge.filter', 'Filter')}</Badge>
            ) : null}
            {row.original.classification !== 'normal' ? (
              <Badge variant="warning">{classWord(row.original.classification)}</Badge>
            ) : null}
          </span>
        ),
      },
      {
        id: 'status',
        accessorFn: (d) => d.status,
        header: t('settings.fields.col.status', 'Status'),
        cell: ({ row }) =>
          row.original.status === 'active' ? (
            <Badge variant="outline">{t('settings.fields.active', 'Active')}</Badge>
          ) : (
            <Badge variant="secondary">{t('settings.fields.archivedBadge', 'Archived')}</Badge>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.fields.col.actions', 'Actions')}</span>,
        enableSorting: false,
        meta: { align: 'end' },
        cell: ({ row }) => <RowActions def={row.original} />,
      },
    ],
    [],
  );
  const things = lower(entityLabel(entity, 'many'));
  return (
    <SettingsPage
      title={t('settings.fields.title', 'Custom fields')}
      description={t(
        'settings.fields.description',
        'Extra details you keep on {things}. Fields show in the order they were created.',
        { things },
      )}
      {...(query.status === 'success' ? { count: rows.length } : {})}
      actions={
        <Button onPress={() => setCreating(true)}>
          <Icon icon={ListPlus} name="ListPlus" className="size-4" />
          {t('settings.fields.add', 'Add field')}
        </Button>
      }
    >
      <Tabs
        selectedKey={entity}
        onSelectionChange={(k) => setEntity(ENTITIES.find((e) => e.id === k)?.id ?? 'contact')}
      >
        <TabList
          aria-label={t('settings.fields.entity', 'Record type')}
          className="w-fit max-w-full overflow-x-auto"
        >
          {ENTITIES.map((e) => (
            <Tab key={e.id} id={e.id} className="whitespace-nowrap">
              {entityLabel(e.key, 'many')}
            </Tab>
          ))}
        </TabList>
        <TabPanel id={entity} className="pt-4">
          <RecordList
            query={query}
            isEmpty={rows.length === 0}
            padded={false}
            empty={
              <EmptyPlace
                icon={SlidersHorizontal}
                iconName="SlidersHorizontal"
                title={t('settings.fields.empty.title', 'No custom fields yet')}
                description={t(
                  'settings.fields.empty.description',
                  'Add a field to keep an extra detail on {things}.',
                  {
                    things,
                  },
                )}
              />
            }
          >
            <DataTable
              aria-label={t('settings.fields.title', 'Custom fields')}
              columns={columns}
              data={rows}
              getRowId={(d) => d.id}
              pagination={{
                pageIndex: 0,
                pageSize: Math.max(rows.length, 1),
                total: rows.length,
                onPageChange: () => {},
              }}
              showPagination={false}
              maxBodyHeight="65svh"
              density="compact"
            />
          </RecordList>
        </TabPanel>
      </Tabs>
      <FormSheet
        open={creating}
        onClose={() => setCreating(false)}
        title={t('settings.fields.add.title', 'Add a custom field')}
        description={t('settings.fields.add.description', 'For {things}.', { things })}
      >
        <CreateForm entity={entity} onClose={() => setCreating(false)} />
      </FormSheet>
    </SettingsPage>
  );
}

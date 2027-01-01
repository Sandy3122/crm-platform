// The forms of a saved view (UI1-07; M15-IX-6 reuses them for the inbox): save the filters applied now under a name, change a
// view's name and who may use it, and delete one. A view keeps filters only (ids and fixed words, never search text); each
// person who uses a shared one still sees only their own rows. Only the owner may change or delete a view (anyone else is
// answered "not found" by the API, said in words). Every write carries its own Idempotency-Key; an edit sends If-Match.
import { useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { SheetForm } from '@/records/form-sheet';
import type { SavedView, SavedViewEntity } from '@/records/saved-views';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';

export const VIEW_NAME_MAX = 200;

/** A name as typed, or the words that say why it cannot be used. */
function nameProblem(trimmed: string): string | null {
  if (trimmed.length === 0) return t('leads.views.name.required', 'Enter a name for this view.');
  if (trimmed.length > VIEW_NAME_MAX)
    return t('leads.views.name.tooLong', 'Use {max} characters or fewer.', { max: String(VIEW_NAME_MAX) });
  return null;
}

/** POST /v1/saved-views: the filters applied now, under a name, shared or not. */
export function SaveViewForm({
  entity,
  filters,
  shareLabel,
  onClose,
}: {
  entity: SavedViewEntity;
  filters: Record<string, string>;
  shareLabel: string;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const write = useWrite<
    { entity_type: SavedViewEntity; name: string; filters: Record<string, string>; shared: boolean },
    SavedView
  >({
    resource: 'saved-views',
    precondition: 'none',
    deferRefresh: true,
    place: (field) => (field === 'name' ? 'name' : null),
    send: (body, h) =>
      api().POST('/v1/saved-views', { params: { header: { 'Idempotency-Key': h.idempotencyKey } }, body }),
  });
  const submit = async () => {
    const trimmed = name.trim();
    const problem = nameProblem(trimmed);
    if (problem) {
      write.errors.applyProblem({ errors: { name: [problem] } }, 400);
      return;
    }
    const done = await write.submit({ entity_type: entity, name: trimmed, filters, shared });
    if (done) {
      onClose();
      toast(t('leads.views.saved', 'View saved'));
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('leads.views.save.submit', 'Save view')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="name"
        label={t('leads.views.name', 'Name')}
        value={name}
        onChange={setName}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <Checkbox isSelected={shared} onChange={setShared}>
        {shareLabel}
      </Checkbox>
    </SheetForm>
  );
}

const etagOf = (version: number) => `"${version}"`;

/** PATCH /v1/saved-views/{id}: the name and who may use it; the filters stay as they are. */
export function EditViewForm({
  view,
  shareLabel,
  onClose,
}: {
  view: SavedView;
  shareLabel: string;
  onClose: () => void;
}) {
  const [name, setName] = useState(view.name);
  const [shared, setShared] = useState(view.shared);
  const [nothing, setNothing] = useState(false);
  const write = useWrite<{ name?: string; shared?: boolean }, SavedView>({
    resource: 'saved-views',
    recordId: view.id,
    etag: etagOf(view.version),
    deferRefresh: true,
    place: (field) => (field === 'name' ? 'name' : null),
    send: (body, h) =>
      api().PATCH('/v1/saved-views/{id}', {
        params: {
          path: { id: view.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });
  const submit = async () => {
    const trimmed = name.trim();
    const problem = nameProblem(trimmed);
    if (problem) {
      write.errors.applyProblem({ errors: { name: [problem] } }, 400);
      return;
    }
    const body = {
      ...(trimmed !== view.name ? { name: trimmed } : {}),
      ...(shared !== view.shared ? { shared } : {}),
    };
    if (Object.keys(body).length === 0) {
      setNothing(true);
      return;
    }
    const done = await write.submit(body);
    if (done) {
      onClose();
      toast(t('settings.views.saved', 'View updated'));
    }
  };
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
        name="name"
        label={t('leads.views.name', 'Name')}
        value={name}
        onChange={(v) => {
          setName(v);
          setNothing(false);
        }}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <Checkbox
        isSelected={shared}
        onChange={(v) => {
          setShared(v);
          setNothing(false);
        }}
      >
        {shareLabel}
      </Checkbox>
    </SheetForm>
  );
}

/** DELETE /v1/saved-views/{id}, after a confirmation that says what goes and what stays. */
export function DeleteViewDialog({
  view,
  open,
  description,
  onClose,
}: {
  view: SavedView;
  open: boolean;
  description: string;
  onClose: () => void;
}) {
  const remove = useWrite<Record<string, never>, { id: string }>({
    resource: 'saved-views',
    recordId: view.id,
    precondition: 'none',
    place: () => null,
    send: (_body, h) =>
      api().DELETE('/v1/saved-views/{id}', {
        params: { path: { id: view.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
      }),
  });
  return (
    <ConfirmDialog
      open={open}
      onClose={() => {
        remove.reset();
        onClose();
      }}
      title={t('settings.views.delete.title', 'Delete "{name}"?', { name: view.name })}
      description={description}
      confirmLabel={t('settings.views.delete.confirm', 'Delete view')}
      pendingLabel={t('settings.views.deleting', 'Deleting…')}
      destructive
      write={remove}
      onConfirm={() =>
        void remove.submit({}).then((done) => {
          if (done) {
            onClose();
            toast(t('settings.views.deleted', 'View deleted'));
          }
        })
      }
    />
  );
}

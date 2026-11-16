// The Company create and edit form (M1-18c1), loaded on demand when the sheet opens (actions.tsx lazy import), so
// none of it is in the entry chunk. Fields come from the API schema: `name` is 1 to 200 characters.
// Custom fields have no definitions endpoint yet, so they are not in the form and a PATCH never sends them:
// existing ones are left untouched. Archive and restore are a PATCH of `archived` (actions.tsx), not a form.
// Client checks are a convenience; the server's answer is final and its field errors sit under the field.
// State is React state in this component only: closing the sheet or signing out discards it. An edit sends only
// what differs from its baseline (what the record held when the form opened, or when it was last reloaded after a
// 412: then the fields the person did not touch take the latest values, form-state.ts).
import { useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { entityLabel } from '@/nav/labels';
import { SheetForm } from '@/records/form-sheet';
import { adoptLatest } from '@/records/form-state';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Company } from './shared';

const NAME_MAX = 200;

const valuesOf = (company: Company | undefined) => ({ name: company?.name ?? '' });
type Values = ReturnType<typeof valuesOf>;

export interface CompanyFormProps {
  /** set for an edit; a create has none */
  company?: Company;
  /** an edit: the live ETag (from the record's query) */
  etag?: string | null;
  onClose: () => void;
  /** a create: the new id, so the screen can open it */
  onSaved: (written: { id: string; version: number }) => void;
}

export default function CompanyForm({ company, etag, onClose, onSaved }: CompanyFormProps) {
  const edit = company !== undefined;
  const [base, setBase] = useState<Values>(() => valuesOf(company));
  const [values, setValues] = useState<Values>(base);
  const [clientError, setClientError] = useState<string | null>(null);
  const [nothing, setNothing] = useState(false);

  const write = useWrite<{ name?: string }, { id: string; version: number }>({
    resource: 'companies',
    ...(company ? { recordId: company.id, etag } : {}),
    deferRefresh: true,
    place: (field) => (field === 'name' ? 'name' : null),
    send: (body, h) =>
      company
        ? api().PATCH('/v1/companies/{id}', {
            params: {
              path: { id: company.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body,
          })
        : api().POST('/v1/companies', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: { name: body.name ?? '' },
          }),
  });

  const submit = async () => {
    setNothing(false);
    const trimmed = values.name.trim();
    if (trimmed.length === 0) {
      setClientError(t('companies.form.name.required', 'Enter a name.'));
      return;
    }
    if (trimmed.length > NAME_MAX) {
      setClientError(
        t('companies.form.name.tooLong', 'Use {max} characters or fewer.', { max: String(NAME_MAX) }),
      );
      return;
    }
    setClientError(null);
    if (edit && trimmed === base.name) {
      setNothing(true);
      return;
    }
    const written = await write.submit({ name: trimmed });
    if (written) onSaved(written);
  };

  /** 412: the latest version goes into the fields the person did not touch; the baseline moves with it. */
  const reload = async () => {
    const read = await write.reload();
    if (!read) return;
    const latest = valuesOf(read.record as Company);
    setValues((current) => adoptLatest(current, base, latest));
    setBase(latest);
  };

  const company1 = lower(entityLabel('company', 'one'));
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
          : t('companies.form.create', 'Create {company}', { company: company1 })
      }
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      <FormField
        name="name"
        label={t('companies.form.name', 'Name')}
        value={values.name}
        onChange={(value) => {
          setValues((v) => ({ ...v, name: value }));
          setClientError(null);
          setNothing(false);
        }}
        error={clientError ?? undefined}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input autoComplete="off" />
      </FormField>
    </SheetForm>
  );
}

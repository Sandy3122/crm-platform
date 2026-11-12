// "Link a company" (M1-18c2): a lazy chunk in a side sheet on the Contact's companies tab. POST
// /v1/companies/{id}/contacts with `{contact_id, role?}`. The API has no search, so the company is picked from the
// paged list of Companies with "Load more" (active ones; an archived one would be refused, 409 company_archived).
// The role is a short code in the API; a person types words ("Billing contact") and roleCode turns them into the code.
// Linking a company the contact already belongs to changes the role (the API says so): the form says it plainly
// when that company is chosen, and that an empty role then clears the old one.
// State is React state in this component only: closing the sheet or signing out discards it.
import { Building2 } from 'lucide-react';
import { useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { entityLabel } from '@/nav/labels';
import { EmptyPlace } from '@/records/display';
import { FieldErrorText } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useCursorList } from '@/records/hooks';
import { LoadMoreFooter } from '@/records/load-more-table';
import { mergedContactLink } from '@/records/merged-link';
import { RecordList } from '@/records/record-states';
import { ROLE_MAX, roleCode } from '@/records/role-code';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';

export interface LinkFormProps {
  contactId: string;
  /** the Companies the contact already belongs to */
  linkedIds: ReadonlySet<string>;
  onClose: () => void;
  onSaved: () => void;
}

interface Sent {
  /** in the path, not the body */
  company_id: string;
  contact_id: string;
  role: string | null;
}

export default function LinkCompanyForm({ contactId, linkedIds, onClose, onSaved }: LinkFormProps) {
  const [companyId, setCompanyId] = useState('');
  const [roleText, setRoleText] = useState('');
  const [errors, setErrors] = useState<{ company?: string; role?: string }>({});
  const list = useCursorList({
    key: ['companies', 'picker'],
    fetcher: (cursor) => api().GET('/v1/companies', { params: { query: cursor ? { cursor } : {} } }),
  });
  const company1 = lower(entityLabel('company', 'one'));
  const things = lower(entityLabel('company', 'many'));

  const write = useWrite<Sent, { company_id: string; contact_id: string; role: string | null }>({
    // a contact's lists live under ['contacts', id, ...]; the company's own contacts list under ['companies', id, ...]
    resource: 'contacts',
    also: [['companies']],
    deferRefresh: true,
    place: (field) => (field === 'role' ? 'role' : null),
    send: (body, h) =>
      api().POST('/v1/companies/{id}/contacts', {
        params: { path: { id: body.company_id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body: { contact_id: body.contact_id, ...(body.role !== null ? { role: body.role } : {}) },
      }),
  });

  const submit = async () => {
    const found: { company?: string; role?: string } = {};
    if (!companyId)
      found.company = t('contacts.link.company.required', 'Pick a {company}.', { company: company1 });
    const role = roleCode(roleText);
    if (!role.ok)
      found.role =
        role.reason === 'long'
          ? t('contacts.link.role.tooLong', 'Use {max} characters or fewer.', { max: String(ROLE_MAX) })
          : t('contacts.link.role.shape', 'Start with a letter and use letters, digits and spaces only.');
    setErrors(found);
    if (found.company || found.role || !role.ok) return;
    const written = await write.submit({ company_id: companyId, contact_id: contactId, role: role.code });
    if (written) onSaved();
  };

  const already = companyId !== '' && linkedIds.has(companyId);
  return (
    <SheetForm
      write={write}
      submitLabel={t('contacts.link.submit', 'Link {company}', { company: company1 })}
      pendingLabel={t('contacts.link.pending', 'Linking…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => undefined}
      action={mergedContactLink(write.mergedInto)}
    >
      <div className="flex min-w-0 flex-col gap-2">
        <span
          id="link-company-label"
          className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]"
        >
          {entityLabel('company', 'one')}
        </span>
        <RecordList
          query={list}
          isEmpty={list.rows.length === 0}
          padded={false}
          empty={
            <EmptyPlace
              icon={Building2}
              iconName="Building2"
              title={t('contacts.link.empty.title', 'No {things} to link yet', { things })}
              description={t('contacts.link.empty.description', 'Add a {company} first, then link it here.', {
                company: company1,
              })}
            />
          }
        >
          <RadioGroup
            value={companyId}
            onChange={(value) => {
              setCompanyId(value);
              setErrors((e) => ({ ...e, company: undefined }));
            }}
            isInvalid={Boolean(errors.company)}
            aria-labelledby="link-company-label"
            aria-describedby={errors.company ? 'link-company-error' : undefined}
            className="max-h-72 gap-2 overflow-auto rounded-[var(--radius-control)] border border-[var(--color-line)] p-3"
          >
            {list.rows.map((c) => (
              <Radio key={c.id} value={c.id}>
                {c.name}
                {linkedIds.has(c.id) ? (
                  <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {' · '}
                    {t('contacts.link.linked', 'already linked')}
                  </span>
                ) : null}
              </Radio>
            ))}
          </RadioGroup>
          <LoadMoreFooter list={list} />
        </RecordList>
        {errors.company ? <FieldErrorText id="link-company-error">{errors.company}</FieldErrorText> : null}
      </div>

      {already ? (
        <p
          role="status"
          className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {t(
            'contacts.link.already',
            'This {contact} already belongs to this {company}. Linking it again replaces the role with the one below. Leave it empty to clear the role.',
            { contact: lower(entityLabel('contact', 'one')), company: company1 },
          )}
        </p>
      ) : null}

      <FormField
        name="role"
        label={t('contacts.link.role', 'Role (optional)')}
        description={t('contacts.link.role.help', 'A short label, for example billing or owner.')}
        value={roleText}
        onChange={(value) => {
          setRoleText(value);
          setErrors((e) => ({ ...e, role: undefined }));
        }}
        error={errors.role}
        validationBehavior="aria"
      >
        <Input />
      </FormField>
    </SheetForm>
  );
}

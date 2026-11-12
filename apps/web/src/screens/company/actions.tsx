// The Company record's actions (M1-18c1): Edit (a lazy form in a side sheet), and Archive or Restore (a PATCH of
// `archived`, a status and not a deletion, so there is no confirm dialog). The record's live ETag comes from its own
// query, which holds the new one after a save or a "Reload".
// `useCompanyActions` returns the buttons for the header and a banner for what goes wrong with Archive or Restore
// (409 company_archived, 412 and the like, in words), to draw under the header. While sending, the button says
// "Archiving…" or "Restoring…" and keeps focus; after a refusal focus goes to the banner, after Reload back to the
// button; after a 409 or 410 the record is read again at once, so the badge and the buttons agree with the server.
import { Archive, ArchiveRestore, Pencil, Plus, RefreshCw } from 'lucide-react';
import { lazy, type ReactNode, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '@/api/client';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { RecordHeader } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { FormSheet } from '@/records/form-sheet';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { type Company, useCompanyRecord } from './shared';

const CompanyForm = lazy(() => import('./form'));

/** "New company": for the list header. Opens the create form; after a save it opens the new record. */
export function NewCompanyButton() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const one = lower(entityLabel('company', 'one'));
  return (
    <>
      <Button onPress={() => setOpen(true)}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {t('companies.new', 'New {company}', { company: one })}
      </Button>
      <FormSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('companies.new', 'New {company}', { company: one })}
        description={t('companies.form.description', 'Name the {company}. You can change the name later.', {
          company: one,
        })}
      >
        <CompanyForm
          onClose={() => setOpen(false)}
          onSaved={(written) => {
            setOpen(false);
            toast(t('companies.created', '{company} created', { company: entityLabel('company', 'one') }));
            void navigate(recordPath('company', written.id));
          }}
        />
      </FormSheet>
    </>
  );
}

export function useCompanyActions(company: Company): { actions: ReactNode; banner: ReactNode } {
  const [editing, setEditing] = useState(false);
  const read = useCompanyRecord(company.id);
  const etag = read.data?.etag ?? null;
  const one = lower(entityLabel('company', 'one'));
  const archived = company.status === 'archived';
  const bannerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  const archive = useWrite<{ archived: boolean }, { id: string; version: number }>({
    resource: 'companies',
    recordId: company.id,
    etag,
    place: () => null,
    // the record page's own wording (the tenant's words for the record and its contacts)
    messageFor: (error) =>
      error.code === 'company_archived'
        ? t('companies.detail.archived.note', 'This {company} is archived and accepts no new {contacts}.', {
            company: one,
            contacts: lower(entityLabel('contact', 'many')),
          })
        : null,
    send: (body, h) =>
      api().PATCH('/v1/companies/{id}', {
        params: {
          path: { id: company.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body,
      }),
  });

  // after a refusal the message takes focus (the button is still there, so focus never falls to the page)
  useEffect(() => {
    if (archive.failures > 0) bannerRef.current?.focus();
  }, [archive.failures]);

  const toggle = async () => {
    const done = await archive.submit({ archived: !archived });
    if (done) {
      toast(
        archived
          ? t('companies.restored', '{company} restored', { company: entityLabel('company', 'one') })
          : t('companies.archived', '{company} archived', { company: entityLabel('company', 'one') }),
      );
    }
  };

  const reload = async () => {
    await archive.reload();
    toggleRef.current?.focus(); // the Reload button is gone: focus goes back to the action it belonged to
  };

  const actions = (
    <>
      <Button variant="outline" onPress={() => setEditing(true)}>
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('companies.edit', 'Edit {company}', { company: one })}
      </Button>
      <Button ref={toggleRef} variant="outline" onPress={() => void toggle()} isPending={archive.pending}>
        {({ isPending }) =>
          isPending ? (
            <>
              <Spinner decorative size="sm" />
              {archived ? t('companies.restoring', 'Restoring…') : t('companies.archiving', 'Archiving…')}
            </>
          ) : (
            <>
              <Icon
                icon={archived ? ArchiveRestore : Archive}
                name={archived ? 'ArchiveRestore' : 'Archive'}
                className="size-4"
              />
              {archived
                ? t('companies.restore', 'Restore {company}', { company: one })
                : t('companies.archive', 'Archive {company}', { company: one })}
            </>
          )
        }
      </Button>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('companies.edit', 'Edit {company}', { company: one })}
        // the name comes from the loaded record, never from what is typed in the form
        description={t(
          'companies.form.edit.description',
          'Change the name of {name}. Other details are not editable here yet.',
          { name: company.name },
        )}
      >
        <CompanyForm
          company={company}
          etag={etag}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            toast(t('companies.saved', '{company} saved', { company: entityLabel('company', 'one') }));
          }}
        />
      </FormSheet>
    </>
  );

  const banner = archive.message ? (
    <FormErrorSummary
      ref={bannerRef}
      message={archive.message}
      action={
        archive.conflict ? (
          <Button size="sm" variant="outline" onPress={() => void reload()} isDisabled={archive.reloading}>
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('form.reload', 'Reload')}
          </Button>
        ) : undefined
      }
    />
  ) : null;

  return { actions, banner };
}

/** The Company record's header with its actions: Edit, Archive or Restore. */
export function CompanyRecordHeader({ company }: { company: Company }) {
  const { actions, banner } = useCompanyActions(company);
  return (
    <>
      <RecordHeader title={company.name} actions={actions} />
      {banner}
    </>
  );
}

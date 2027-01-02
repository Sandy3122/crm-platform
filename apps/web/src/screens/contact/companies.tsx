// /contacts/:id/companies: the Companies a Contact belongs to. The API does not page this list (`{data}` only,
// no cursor), so useCursorList is used with a fetcher that ignores the cursor; there is never a "Load more".
// M1-18c2: "Link a company" (a lazy form in a side sheet) and, on every row, "Unlink" (a confirm dialog, then
// DELETE /v1/companies/{id}/contacts/{contactId}). Both buttons show for everyone: the client has no permissions
// source, so a 403 is shown in words.
import { Building2, Link2, Unlink } from 'lucide-react';
import { lazy, useRef, useState } from 'react';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace, RelatedList, StatusBadge } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { useCursorList } from '@/records/hooks';
import { mergedContactLink } from '@/records/merged-link';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { ContactTab, emptyTitle } from './shared';

// in the contact's overlay chunk (overlays.ts), loaded when the form is first opened
const LinkCompanyForm = lazy(() => import('./overlays').then((m) => ({ default: m.LinkCompanyForm })));

interface Row {
  id: string;
  name: string;
  status: string;
}

function CompaniesOfContact({ contactId }: { contactId: string }) {
  const list = useCursorList({
    key: ['contacts', contactId, 'companies'],
    fetcher: () => api().GET('/v1/contacts/{id}/companies', { params: { path: { id: contactId } } }),
  });
  const [linking, setLinking] = useState(false);
  const [target, setTarget] = useState<Row | null>(null);
  const [confirming, setConfirming] = useState(false);
  const linkRef = useRef<HTMLButtonElement>(null);
  const company1 = lower(entityLabel('company', 'one'));
  const contact1 = lower(entityLabel('contact', 'one'));
  const linkedIds = new Set(list.rows.map((c) => c.id));

  const unlink = useWrite<
    { company_id: string },
    { company_id: string; contact_id: string; role: string | null }
  >({
    resource: 'contacts',
    also: [['companies']],
    place: () => null,
    messageFor: (error) =>
      error.status === 404
        ? t(
            'contacts.unlink.gone',
            'This {contact} is not linked to this {company} any more. The list is up to date.',
            {
              contact: contact1,
              company: company1,
            },
          )
        : null,
    send: (body, h) =>
      api().DELETE('/v1/companies/{id}/contacts/{contactId}', {
        params: {
          path: { id: body.company_id, contactId },
          header: { 'Idempotency-Key': h.idempotencyKey },
        },
      }),
  });
  const confirmUnlink = async () => {
    if (!target) return;
    const done = await unlink.submit({ company_id: target.id });
    if (done) {
      setConfirming(false);
      toast(t('contacts.unlink.done', '{company} unlinked', { company: entityLabel('company', 'one') }));
    }
  };
  const closeUnlink = () => {
    // a 404 or 409 means the list on screen was out of date: read it again when the dialog goes
    if (unlink.failures > 0) void unlink.refresh();
    setConfirming(false);
  };

  return (
    <>
      <RelatedList
        title={entityLabel('company', 'many')}
        list={list}
        rowKey={(c) => c.id}
        to={(c) => recordPath('company', c.id)}
        primary={(c) => c.name}
        trailing={(c) => <StatusBadge status={c.status} />}
        paged={false}
        action={
          <Button ref={linkRef} variant="outline" size="sm" onPress={() => setLinking(true)}>
            <Icon icon={Link2} name="Link2" className="size-4" />
            {t('contacts.link.open', 'Link a {company}', { company: company1 })}
          </Button>
        }
        rowAction={(c) => (
          <Button
            variant="ghost"
            size="sm"
            onPress={() => {
              unlink.reset();
              setTarget(c);
              setConfirming(true);
            }}
            aria-label={t('contacts.unlink.row', 'Unlink {name}', { name: c.name })}
          >
            <Icon icon={Unlink} name="Unlink" className="size-4" />
            {t('contacts.unlink.open', 'Unlink')}
          </Button>
        )}
        empty={
          <EmptyPlace
            icon={Building2}
            iconName="Building2"
            title={emptyTitle('company')}
            description={t(
              'contacts.companies.empty.description',
              '{things} this {contact} belongs to will appear here.',
              { things: entityLabel('company', 'many'), contact: contact1 },
            )}
          />
        }
      />
      <FormSheet
        open={linking}
        onClose={() => setLinking(false)}
        title={t('contacts.link.open', 'Link a {company}', { company: company1 })}
        description={t(
          'contacts.link.description',
          'Pick the {company} this {contact} belongs to. You can add a role.',
          { company: company1, contact: contact1 },
        )}
        fields={3}
      >
        <LinkCompanyForm
          contactId={contactId}
          linkedIds={linkedIds}
          onClose={() => setLinking(false)}
          onSaved={() => {
            setLinking(false);
            toast(t('contacts.link.done', '{company} linked', { company: entityLabel('company', 'one') }));
          }}
        />
      </FormSheet>
      <ConfirmDialog
        open={confirming}
        onClose={closeUnlink}
        title={t('contacts.unlink.title', 'Unlink this {company}?', { company: company1 })}
        description={
          target
            ? t(
                'contacts.unlink.description',
                '{name} will no longer be linked to this {contact}. Neither the {company} nor the {contact} is deleted.',
                { name: target.name, contact: contact1, company: company1 },
              )
            : undefined
        }
        confirmLabel={t('contacts.unlink.confirm', 'Unlink {company}', { company: company1 })}
        pendingLabel={t('contacts.unlink.pending', 'Unlinking…')}
        onConfirm={() => void confirmUnlink()}
        write={unlink}
        action={mergedContactLink(unlink.mergedInto)}
        destructive
        fallbackFocus={() => linkRef.current}
      />
    </>
  );
}

export function Component() {
  return <ContactTab>{(contact) => <CompaniesOfContact contactId={contact.id} />}</ContactTab>;
}

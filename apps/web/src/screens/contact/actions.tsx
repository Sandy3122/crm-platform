// The Contact record's actions (M1-18c1): "New contact" for the list header and "Edit" for the record header. Both open
// the same lazy form in a side sheet (no route, so nothing about the person is ever in the address). The record's live
// ETag comes from its own query, which holds the new one after a save or a "Reload".
import { Pencil, Plus } from 'lucide-react';
import { lazy, useState } from 'react';
import { useNavigate } from 'react-router';
import { RecordHeader } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { minorBadge } from '@/records/age-group';
import { FormSheet } from '@/records/form-sheet';
import { lower, t } from '@/records/t';
import { type Contact, useContactRecord } from './shared';

const ContactForm = lazy(() => import('./form'));

/** "New contact": for the list header. After a save it opens the new record. */
export function NewContactButton() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const one = lower(entityLabel('contact', 'one'));
  return (
    <>
      <Button onPress={() => setOpen(true)}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {t('contacts.new', 'New {contact}', { contact: one })}
      </Button>
      <FormSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('contacts.new', 'New {contact}', { contact: one })}
        fields={5}
        description={t(
          'contacts.form.description',
          'Only the name is required. Phones and e-mails can be added now, but not changed here later.',
        )}
      >
        <ContactForm
          onClose={() => setOpen(false)}
          onSaved={(written) => {
            setOpen(false);
            toast(t('contacts.created', '{contact} created', { contact: entityLabel('contact', 'one') }));
            void navigate(recordPath('contact', written.id));
          }}
        />
      </FormSheet>
    </>
  );
}

/** The Contact record's header with its Edit action (the overview screen). */
export function ContactRecordHeader({ contact }: { contact: Contact }) {
  const [editing, setEditing] = useState(false);
  const read = useContactRecord(contact.id);
  const etag = read.data?.etag ?? null;
  const one = lower(entityLabel('contact', 'one'));
  return (
    <RecordHeader
      title={contact.name}
      status={minorBadge(contact.is_minor)}
      actions={
        <>
          <Button variant="outline" onPress={() => setEditing(true)}>
            <Icon icon={Pencil} name="Pencil" className="size-4" />
            {t('contacts.edit', 'Edit {contact}', { contact: one })}
          </Button>
          <FormSheet
            open={editing}
            onClose={() => setEditing(false)}
            title={t('contacts.edit', 'Edit {contact}', { contact: one })}
            fields={4}
            // the name comes from the loaded record, never from what is typed in the form
            description={t('contacts.form.edit.description', 'Change the details of {name}.', {
              name: contact.name,
            })}
          >
            <ContactForm
              contact={contact}
              etag={etag}
              onClose={() => setEditing(false)}
              onSaved={() => {
                setEditing(false);
                toast(t('contacts.saved', '{contact} saved', { contact: entityLabel('contact', 'one') }));
              }}
            />
          </FormSheet>
        </>
      }
    />
  );
}

// "Erase" on the Contact record (M8-10), lazy: the dialog is loaded only when the button is pressed. The decision is the
// tenant's and cannot be undone, so it goes through the one confirm dialog (Cancel has the focus). On success the
// "records to review" list (never changed automatically) is kept in memory (records/erasure-review.ts) and the person is
// taken to the review page; nothing about it goes into the address or browser storage. The write uses its own resource
// key so its success does not re-read the Contact (which now answers 410) under the open dialog. Before the move EVERY
// cached answer is forgotten, here and in the other open tabs, because the erased person's name can be in any of them
// and not only in their own record (api/clear.ts). So Back shows no name or date of birth from the cache, and the
// screens that are on display - including a list in another tab that nobody is touching - read again at once.
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { forgetCachedRecords } from '@/api/clear';
import { api } from '@/api/client';
import { isForbidden } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { toast } from '@/components/ui/toast';
import { formatDateOnly } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { addReview, erasedWords } from '@/records/erasure-review';
import { useLocations } from '@/records/lookups';
import { mergedContactLink } from '@/records/merged-link';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Contact } from './shared';

type Erasure = components['schemas']['ContactErasure'];

export default function EraseDialog({
  contact,
  open,
  onClose,
  returnFocus,
}: {
  contact: Contact;
  open: boolean;
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
}) {
  const contactId = contact.id;
  const locations = useLocations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const one = lower(entityLabel('contact', 'one'));
  const write = useWrite<Record<string, never>, Erasure>({
    resource: 'erasure',
    precondition: 'none',
    place: () => null,
    messageFor: (error) => {
      if (error.code === 'record_held')
        return t(
          'contacts.erase.held',
          'This {contact} is under a retention hold. Release the hold before erasing.',
          { contact: one },
        );
      if (error.code === 'record_merged')
        return t(
          'contacts.erase.merged',
          'This {contact} was merged into another. Erase the one it was merged into.',
          { contact: one },
        );
      if (error.status === 410)
        return t('contacts.erase.gone', 'This {contact} is already erased.', { contact: one });
      if (isForbidden(error))
        return t('contacts.erase.forbidden', 'You do not have permission to erase a {contact}.', {
          contact: one,
        });
      return null;
    },
    send: (_body, h) =>
      api().POST('/v1/contacts/{id}/erasure', {
        params: { path: { id: contactId }, header: { 'Idempotency-Key': h.idempotencyKey } },
      }),
  });

  const born = contact.date_of_birth
    ? formatDateOnly(contact.date_of_birth, locations.placeFor(contact.location_id))
    : '';
  const who = [contact.name, born, locations.nameOf(contact.location_id)].filter(Boolean).join(' · ');

  const confirm = async () => {
    const done = await write.submit({});
    if (!done) return;
    addReview({
      erased: done.erased_ids.length,
      truncated: done.review_truncated === true,
      // the reader's own reach, as the API read it: the list is incomplete for them and the page says so
      limited: done.review_limited === true,
      rows: done.review_record_ids,
    });
    // Every cached answer goes, in this tab and the others: an erased person's name can be in a Lead, a thread, a
    // booking's people or a search page, not only in their own record (M8-12 review, low).
    void forgetCachedRecords();
    toast(erasedWords(done.erased_ids.length));
    await navigate('/settings/data/erasure-review');
  };
  const close = () => {
    // a refusal means the record on screen may be out of date: read it again when the dialog goes
    if (write.failures > 0) void queryClient.invalidateQueries({ queryKey: ['contacts'] });
    onClose();
  };

  return (
    <ConfirmDialog
      open={open}
      onClose={close}
      title={t('contacts.erase.title', 'Erase this {contact}?', { contact: one })}
      description={t(
        'contacts.erase.description',
        '{who}. Their name, date of birth and other details are removed for good. Any {contacts} merged into this one are erased too. This cannot be undone. You will then see a list of other records that may mention this person.',
        { who, contacts: lower(entityLabel('contact', 'many')) },
      )}
      confirmLabel={t('contacts.erase.confirm', 'Erase {contact}', { contact: one })}
      pendingLabel={t('contacts.erase.pending', 'Erasing…')}
      onConfirm={() => void confirm()}
      write={write}
      action={mergedContactLink(write.mergedInto)}
      destructive
      fallbackFocus={returnFocus}
    />
  );
}

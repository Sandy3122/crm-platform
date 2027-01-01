// The Lead (API: Inquiry) actions (M1-18c2): "New lead" (on the Contact's leads tab; the contact is fixed), and on the
// Lead's page: "Edit" (the Location), "Change stage" (a sheet; the stage and, for a lost stage, the lost reason),
// "New deal" and "New activity". All run from side sheets (no route, so nothing about the person is in the address).
// The stage can be changed on any lead: moving a closed lead to an open stage is how it is reopened (the API has no
// separate reopen). The buttons show for everyone: the client has no permissions source, so a 403 is shown in words.
import { ArrowRightLeft, CalendarPlus, Pencil, Plus } from 'lucide-react';
import { lazy, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { useContactName } from '@/records/contact-name';
import { FormSheet } from '@/records/form-sheet';
import { lower, t } from '@/records/t';
import { NewActivityButton } from '../activity/actions';
import { NewDealButton } from '../deal/actions';
import { appointmentWord, bookTitle } from './book-words';
import { type Lead, useLeadRecord } from './shared';

// the forms share one chunk (overlays.ts), loaded when the first is opened, never with the page
const LeadForm = lazy(() => import('./overlays').then((m) => ({ default: m.LeadForm })));
const StageForm = lazy(() => import('./overlays').then((m) => ({ default: m.StageForm })));
// the booking sheet too: it carries the calendar's reads, so it never comes with the page
const BookForm = lazy(() => import('./overlays').then((m) => ({ default: m.BookForm })));

/** "New lead" for the Contact's leads tab. After a save it opens the new Lead. */
export function NewLeadButton({ contact }: { contact: { id: string; location_id?: string | null } }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const lead1 = lower(entityLabel('inquiry', 'one'));
  return (
    <>
      <Button variant="outline" size="sm" onPress={() => setOpen(true)}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {t('leads.new', 'New {lead}', { lead: lead1 })}
      </Button>
      <FormSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('leads.new', 'New {lead}', { lead: lead1 })}
        description={t(
          'leads.form.description',
          'A new {lead} for this {contact}. It starts in the first stage.',
          {
            lead: lead1,
            contact: lower(entityLabel('contact', 'one')),
          },
        )}
        fields={3}
      >
        <LeadForm
          contact={contact}
          onClose={() => setOpen(false)}
          onSaved={(written) => {
            setOpen(false);
            toast(t('leads.created', '{lead} created', { lead: entityLabel('inquiry', 'one') }));
            void navigate(recordPath('inquiry', written.id));
          }}
        />
      </FormSheet>
    </>
  );
}

/** The actions of the Lead's header (the overview screen). */
export function LeadActions({ lead }: { lead: Lead }) {
  const [editing, setEditing] = useState(false);
  const [staging, setStaging] = useState(false);
  const [booking, setBooking] = useState(false);
  // true while the booking and its link are being sent: the sheet cannot be closed by the person until it ends
  const bookingBusy = useRef(false);
  const read = useLeadRecord(lead.id);
  const etag = read.data?.etag ?? null;
  const lead1 = lower(entityLabel('inquiry', 'one'));
  // the contact's name comes from the loaded record, never from what is typed in the form
  const name = useContactName(lead.contact_id);
  return (
    <>
      <Button variant="outline" onPress={() => setEditing(true)}>
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('leads.edit', 'Edit {lead}', { lead: lead1 })}
      </Button>
      <Button onPress={() => setStaging(true)}>
        <Icon icon={ArrowRightLeft} name="ArrowRightLeft" className="size-4" />
        {t('leads.stage.open', 'Change stage')}
      </Button>
      <NewDealButton lead={{ id: lead.id, location_id: lead.location_id, contact_id: lead.contact_id }} />
      <NewActivityButton
        variant="outline"
        subject={{ leadId: lead.id, contactId: lead.contact_id, locationId: lead.location_id }}
      />
      <Button variant="outline" onPress={() => setBooking(true)}>
        <Icon icon={CalendarPlus} name="CalendarPlus" className="size-4" />
        {bookTitle()}
      </Button>
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('leads.edit', 'Edit {lead}', { lead: lead1 })}
        description={
          name
            ? t(
                'leads.form.edit.description.named',
                'Change the Location of the {lead} for {name}. Other details cannot be edited here.',
                { lead: lead1, name },
              )
            : t(
                'leads.form.edit.description',
                'Change the Location of this {lead}. Other details cannot be edited here.',
                { lead: lead1 },
              )
        }
      >
        <LeadForm
          lead={lead}
          etag={etag}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            toast(t('leads.saved', '{lead} saved', { lead: entityLabel('inquiry', 'one') }));
          }}
        />
      </FormSheet>
      <FormSheet
        open={staging}
        onClose={() => setStaging(false)}
        title={t('leads.stage.open', 'Change stage')}
        description={t('leads.stage.description', 'Move this {lead} to another stage.', { lead: lead1 })}
        fields={2}
      >
        <StageForm
          lead={lead}
          onClose={() => setStaging(false)}
          onSaved={() => {
            setStaging(false);
            toast(t('leads.stage.done', 'Stage changed'));
          }}
        />
      </FormSheet>
      <FormSheet
        open={booking}
        onClose={() => {
          if (!bookingBusy.current) setBooking(false);
        }}
        title={bookTitle()}
        description={
          name
            ? t(
                'leads.book.description.named',
                'Book a free time for {name}. The {appointment} is linked to this {lead}.',
                { name, lead: lead1, appointment: lower(appointmentWord()) },
              )
            : t('leads.book.description', 'Book a free time. The {appointment} is linked to this {lead}.', {
                lead: lead1,
                appointment: lower(appointmentWord()),
              })
        }
        fields={4}
      >
        <BookForm lead={lead} working={bookingBusy} onClose={() => setBooking(false)} />
      </FormSheet>
    </>
  );
}

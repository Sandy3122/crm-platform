// The Activity (API: Task) actions (M1-18c2): "New activity" (Activities list, a Contact's activities tab, a Lead's page),
// and on the record: "Edit", "Complete" (a sheet: the note is optional), "Reopen" (runs at once) and "Cancel activity"
// (a confirm dialog). Each is shown only where it is valid: Complete and Cancel on an open activity, Reopen on a done or
// cancelled one. Complete, Reopen and Cancel send `expected_version` (the version of the record on screen) in the body;
// a 412 is explained with Reload. The buttons show for everyone: the client has no permissions source, so a 403 is shown in words.
import { Ban, Check, Pencil, Plus, RotateCcw } from 'lucide-react';
import { lazy, type ReactNode, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { useRecordAction } from '@/records/action';
import { activityTitle } from '@/records/activity-title';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { useFallbackFocus } from '@/records/focus';
import { FormSheet } from '@/records/form-sheet';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { type Activity, useActivityRecord } from './shared';

// the forms share one chunk (overlays.ts), loaded when the first is opened, never with the page
const ActivityForm = lazy(() => import('./overlays').then((m) => ({ default: m.ActivityForm })));
const CompleteForm = lazy(() => import('./overlays').then((m) => ({ default: m.CompleteForm })));

export interface NewActivityProps {
  /** what it belongs to: a contact, a lead (which brings its contact), or nothing (it stands alone) */
  subject?: { contactId?: string; leadId?: string; locationId?: string | null };
  /** false on a Contact's tab, where the new row appears in the list; elsewhere the new Activity opens */
  openAfter?: boolean;
  variant?: 'default' | 'outline';
  size?: 'default' | 'sm';
}

/** "New activity". */
export function NewActivityButton({
  subject,
  openAfter = true,
  variant = 'default',
  size = 'default',
}: NewActivityProps) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const activity1 = lower(entityLabel('task', 'one'));
  return (
    <>
      <Button variant={variant} size={size} onPress={() => setOpen(true)}>
        <Icon icon={Plus} name="Plus" className="size-4" />
        {t('activities.new', 'New {activity}', { activity: activity1 })}
      </Button>
      <FormSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('activities.new', 'New {activity}', { activity: activity1 })}
        description={
          subject?.leadId
            ? t('activities.form.description.lead', 'A call or follow-up for this {lead}.', {
                lead: lower(entityLabel('inquiry', 'one')),
              })
            : subject?.contactId
              ? t('activities.form.description.contact', 'A call or follow-up for this {contact}.', {
                  contact: lower(entityLabel('contact', 'one')),
                })
              : t(
                  'activities.form.description.alone',
                  'It is not tied to a {contact} or {lead}. To tie it to one, add it from that record’s page.',
                  {
                    contact: lower(entityLabel('contact', 'one')),
                    lead: lower(entityLabel('inquiry', 'one')),
                  },
                )
        }
        fields={3}
      >
        <ActivityForm
          {...(subject ? { subject } : {})}
          onClose={() => setOpen(false)}
          onSaved={(written) => {
            setOpen(false);
            toast(t('activities.created', '{activity} created', { activity: entityLabel('task', 'one') }));
            if (openAfter) void navigate(recordPath('task', written.id));
          }}
        />
      </FormSheet>
    </>
  );
}

/** The Cancel dialog: sends `expected_version`; a 412 offers Reload inside the dialog. */
function CancelDialog({
  activity,
  open,
  onClose,
  fallbackFocus,
}: {
  activity: Activity;
  open: boolean;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const activity1 = lower(entityLabel('task', 'one'));
  const write = useWrite<{ expected_version: number }, { id: string; version: number }>({
    resource: 'tasks',
    recordId: activity.id,
    precondition: 'none',
    also: [['contacts']],
    place: () => null,
    send: (body, h) =>
      api().POST('/v1/tasks/{id}/cancel', {
        params: { path: { id: activity.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });
  const confirm = async () => {
    const done = await write.submit({ expected_version: activity.version });
    if (done) {
      write.reset();
      onClose();
      toast(t('activities.cancelled', '{activity} cancelled', { activity: entityLabel('task', 'one') }));
    }
  };
  return (
    <ConfirmDialog
      open={open}
      onClose={() => {
        write.reset();
        onClose();
      }}
      title={t('activities.cancel.title', 'Cancel this {activity}?', { activity: activity1 })}
      description={t(
        'activities.cancel.description',
        'It stays on record as cancelled. You can reopen it later.',
      )}
      cancelLabel={t('activities.cancel.keep', 'Keep {activity}', { activity: activity1 })}
      confirmLabel={t('activities.cancel.confirm', 'Cancel {activity}', { activity: activity1 })}
      pendingLabel={t('activities.cancel.pending', 'Cancelling…')}
      onConfirm={() => void confirm()}
      write={write}
      onReload={() => void write.reload()}
      destructive
      fallbackFocus={fallbackFocus}
    />
  );
}

/** The Activity record's header actions, and the message for what goes wrong with Reopen, to draw under the header. */
export function useActivityActions(activity: Activity): { actions: ReactNode; banner: ReactNode } {
  const [editing, setEditing] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const read = useActivityRecord(activity.id);
  const etag = read.data?.etag ?? null;
  const activity1 = lower(entityLabel('task', 'one'));
  const isOpen = activity.state === 'open';
  const completeRef = useRef<HTMLButtonElement>(null);

  const reopen = useRecordAction<{ expected_version: number }>({
    resource: 'tasks',
    recordId: activity.id,
    also: [['contacts']],
    send: (body, h) =>
      api().POST('/v1/tasks/{id}/reopen', {
        params: { path: { id: activity.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });
  const doReopen = async () => {
    const done = await reopen.write.submit({ expected_version: activity.version });
    if (done)
      toast(t('activities.reopened', '{activity} reopened', { activity: entityLabel('task', 'one') }));
  };
  // after Complete or Cancel the buttons that opened them are replaced by Reopen: focus goes there
  const toReopen = () => reopen.buttonRef.current ?? completeRef.current;
  useFallbackFocus(completing, toReopen);

  const actions = (
    <>
      <Button variant="outline" onPress={() => setEditing(true)}>
        <Icon icon={Pencil} name="Pencil" className="size-4" />
        {t('activities.edit', 'Edit {activity}', { activity: activity1 })}
      </Button>
      {isOpen ? (
        <>
          <Button
            ref={completeRef}
            variant="outline"
            onPress={() => {
              reopen.write.reset();
              setCompleting(true);
            }}
          >
            <Icon icon={Check} name="Check" className="size-4" />
            {t('activities.complete', 'Complete {activity}', { activity: activity1 })}
          </Button>
          <Button variant="outline" onPress={() => setCancelling(true)}>
            <Icon icon={Ban} name="Ban" className="size-4" />
            {t('activities.cancel', 'Cancel {activity}', { activity: activity1 })}
          </Button>
        </>
      ) : (
        <Button
          ref={reopen.buttonRef}
          variant="outline"
          onPress={() => void doReopen()}
          isPending={reopen.write.pending}
        >
          {({ isPending }) =>
            isPending ? (
              <>
                <Spinner decorative size="sm" />
                {t('activities.reopening', 'Reopening…')}
              </>
            ) : (
              <>
                <Icon icon={RotateCcw} name="RotateCcw" className="size-4" />
                {t('activities.reopen', 'Reopen {activity}', { activity: activity1 })}
              </>
            )
          }
        </Button>
      )}
      <FormSheet
        open={editing}
        onClose={() => setEditing(false)}
        title={t('activities.edit', 'Edit {activity}', { activity: activity1 })}
        // the title comes from the loaded record, never from what is typed in the form
        description={t(
          'activities.form.edit.description',
          'Change the title, Location or due time of {title}.',
          {
            title: activityTitle(activity),
          },
        )}
        fields={3}
      >
        <ActivityForm
          activity={activity}
          etag={etag}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            toast(t('activities.saved', '{activity} saved', { activity: entityLabel('task', 'one') }));
          }}
        />
      </FormSheet>
      <FormSheet
        open={completing}
        onClose={() => setCompleting(false)}
        title={t('activities.complete', 'Complete {activity}', { activity: activity1 })}
        description={t('activities.complete.description', 'Add a note if it helps, then mark it done.')}
        fields={1}
      >
        <CompleteForm
          activity={activity}
          onClose={() => setCompleting(false)}
          onSaved={() => {
            setCompleting(false);
            toast(
              t('activities.completed', '{activity} completed', { activity: entityLabel('task', 'one') }),
            );
          }}
        />
      </FormSheet>
      <CancelDialog
        activity={activity}
        open={cancelling}
        onClose={() => setCancelling(false)}
        fallbackFocus={toReopen}
      />
    </>
  );
  return { actions, banner: reopen.banner };
}

// "This was sent twice" (M6-18): staff report, from the patient's own thread, that one of the standard messages
// reached the patient twice. A lazy chunk, opened from the thread's actions.
//
// Why it lives here and not in Settings: the person who notices a duplicate is the one reading the thread. The report
// carries the thread's id, the message type and the time - never the message, never what the patient said, never a
// name (PADR-043, 059). One report per message type per thread: a second tap is the same report.
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { t } from '@/records/t';
import {
  flagDuplicate,
  TYPE_CODES,
  type TypeCode,
  useNotificationTypes,
  useNotificationWrite,
} from '../settings/notification-types-data';
import { typeName, typePurpose } from '../settings/notification-types-words';

export default function SentTwiceDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [picked, setPicked] = useState<TypeCode | null>(null);
  // Only a message that is switched on can have been sent twice. The read needs a permission the person at the front
  // desk may not hold: when it is refused the dialog cannot tell, so it offers all five rather than none.
  const types = useNotificationTypes();
  const offered: readonly TypeCode[] =
    types.status === 'success' ? types.data.filter((x) => x.enabled).map((x) => x.code) : TYPE_CODES;
  const nothingOn = types.status === 'success' && offered.length === 0;
  const write = useNotificationWrite<{ code: TypeCode; conversation_id: string }, undefined>({
    call: (body, headers) => flagDuplicate(body.code)({ conversation_id: body.conversation_id }, headers),
  });
  const submit = async () => {
    if (picked === null) return;
    const done = await write.submit({ code: picked, conversation_id: id });
    if (done !== null) {
      toast(t('inbox.sentTwice.done', 'Reported. Your administrator sees it on Standard messages.'));
      onClose();
    }
  };
  return (
    // controlled, like the other overlays of the thread: the parent mounts it only while it is open
    <DialogContent
      isOpen
      isDismissable={false}
      isKeyboardDismissDisabled={write.pending}
      onOpenChange={(open) => {
        if (!open && !write.pending) onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('inbox.sentTwice.title', 'Which message was sent twice?')}</DialogTitle>
        <DialogDescription>
          {t(
            'inbox.sentTwice.description',
            'This tells your administrator that a standard message reached this person more than once. Nothing from the conversation is sent with the report.',
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pt-2">
        {write.message ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {write.message}
          </p>
        ) : null}
        {types.status === 'pending' ? (
          <div className="flex items-center gap-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            <Spinner decorative size="sm" tone="current" />
            {t('inbox.sentTwice.loading', 'Reading which messages are switched on.')}
          </div>
        ) : nothingOn ? (
          <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
            {t(
              'inbox.sentTwice.none',
              'No standard message is switched on, so none of them can have been sent twice.',
            )}
          </p>
        ) : (
          <RadioGroup
            aria-label={t('inbox.sentTwice.group', 'Standard messages')}
            value={picked ?? ''}
            onChange={(v) => setPicked(v as TypeCode)}
          >
            {offered.map((code) => (
              <Radio
                key={code}
                value={code}
                className="rounded-[var(--radius-control)] border border-[var(--color-line)] p-2"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="break-words font-medium">{typeName(code)}</span>
                  <span className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                    {typePurpose(code)}
                  </span>
                </span>
              </Radio>
            ))}
          </RadioGroup>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={write.pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button isDisabled={picked === null || write.pending} onPress={() => void submit()}>
          {write.pending ? <Spinner decorative size="sm" tone="current" /> : null}
          {t('inbox.sentTwice.submit', 'Report it')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

// A Contact's contact-time preference on the Contact screen (M4-10, PADR-035). It is its own lazy chunk, read only when
// the Contact screen is open, and the Select is the only control: choosing saves at once (PUT /v1/contacts/{id}/contact-time).
// "Follow the default" clears the Contact's own preference, so the tenant's default applies. Only messages that can wait
// are held for the window; replies and messages that cannot wait are never delayed.
// When the API refuses the read (403, or the Contact is not reachable) nothing is drawn: no blank section, no error.
import { useId } from 'react';
import { ApiError } from '@/api/errors';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Select, SelectItem } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { t } from '@/records/t';
import { setContactPreference, useContactPreference, useWhatsAppWrite } from '../settings/whatsapp-data';
import type { Preference } from '../settings/whatsapp-rules';
import { preferenceWord } from '../settings/whatsapp-words';

const FOLLOW = '__follow__';
const CHOICES: Preference[] = ['any', 'morning', 'afternoon', 'evening'];

export default function ContactTime({ contactId }: { contactId: string }) {
  const query = useContactPreference(contactId);
  const write = useWhatsAppWrite(setContactPreference(contactId), undefined, [
    ['contacts', contactId, 'contact-time'],
  ]);
  const labelId = useId();
  const error = query.error;
  if (error instanceof ApiError && [403, 404, 410].includes(error.status)) return null;
  const data = query.data;
  return (
    <RecordSection
      title={t('contacts.detail.contactTime', 'When to message')}
      description={t(
        'contacts.detail.contactTime.help',
        'When messages that can wait, such as reminders, are sent. Replies are never delayed.',
      )}
      data-section="contact-time"
    >
      {query.status === 'pending' ? (
        <div role="status" aria-busy="true" data-state="loading">
          <span className="sr-only">{t('states.loading', 'Loading')}</span>
          <Skeleton className="h-9 w-56" />
        </div>
      ) : query.status === 'error' || !data ? (
        <p
          role="alert"
          data-state="error"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          {t('contacts.detail.contactTime.failed', 'The preferred time could not be loaded.')}
          <Button variant="outline" size="sm" onPress={() => void query.refetch()}>
            {t('states.error.retry', 'Try again')}
          </Button>
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('contacts.detail.contactTime.label', 'Preferred time')}
          </span>
          <div className="w-64 max-w-full">
            <Select
              aria-labelledby={labelId}
              selectedKey={data.preference ?? FOLLOW}
              isDisabled={write.pending}
              onSelectionChange={(key) => {
                if (key === null) return;
                const preference = key === FOLLOW ? null : (String(key) as Preference);
                void write.submit({ preference }).then((done) => {
                  if (done) toast(t('contacts.detail.contactTime.saved', 'Message time saved'));
                });
              }}
            >
              <SelectItem id={FOLLOW}>
                {t('contacts.detail.contactTime.follow', 'Follow the default')}
              </SelectItem>
              {CHOICES.map((p) => (
                <SelectItem key={p} id={p}>
                  {preferenceWord(p)}
                </SelectItem>
              ))}
            </Select>
          </div>
          <p
            data-effective={data.effective}
            className="text-[length:var(--text-sm)] text-[var(--color-muted)]"
          >
            {t('contacts.detail.contactTime.effective', 'Messages that can wait go out: {when}', {
              when: preferenceWord(data.effective),
            })}
          </p>
          {write.message ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {write.message}
            </p>
          ) : null}
        </div>
      )}
    </RecordSection>
  );
}

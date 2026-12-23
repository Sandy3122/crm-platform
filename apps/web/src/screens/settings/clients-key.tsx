// "New key" on a client's page (M12-25c): the partner's new PUBLIC key, with what happens to the old one said first. The new key
// works at once; the old key keeps working for 24 hours, then never again. It needs a second factor verified in the last
// 10 minutes; the message offers the way to verify in a new tab, so what was pasted is kept.
import { useState } from 'react';
import { toast } from '@/components/ui/toast';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { newKey, useClientWrite } from './clients-data';
import { KeyField, keyProblem } from './clients-key-field';
import { type Client, checkKey, type PublicJwk } from './clients-rules';
import { Note, SecondFactorLink } from './webhooks-parts';

/** `hasKey`: the client has a key now. Without one (an old row) the new key is its first, and nothing is left to overlap. */
export function NewKeyForm({
  client,
  hasKey,
  onClose,
}: {
  client: Client;
  hasKey: boolean;
  onClose: () => void;
}) {
  const [keyText, setKeyText] = useState('');
  const [problem, setProblem] = useState<string | undefined>();
  const [stepUp, setStepUp] = useState(false);
  const write = useClientWrite<{ public_jwk: PublicJwk }, Client>({
    client,
    send: (body, h) => newKey(client, body, h),
    onStepUp: setStepUp,
  });
  const submit = async () => {
    setStepUp(false);
    const k = checkKey(keyText);
    if (!k.ok) {
      setProblem(keyProblem(k.why));
      if (k.why === 'private') setKeyText('');
      return;
    }
    setProblem(undefined);
    const done = await write.submit({ public_jwk: k.jwk });
    if (done) {
      setKeyText('');
      onClose();
      toast(
        hasKey
          ? t('settings.clients.newKey.done', 'New key registered. The old key works for 24 more hours.')
          : t('settings.clients.newKey.doneFirst', 'Key registered.'),
      );
    }
  };
  return (
    <SheetForm
      write={write}
      {...(stepUp ? { action: <SecondFactorLink /> } : {})}
      submitLabel={
        hasKey
          ? t('settings.clients.newKey.submit', 'Register new key')
          : t('settings.clients.newKey.submitFirst', 'Register key')
      }
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      {hasKey ? (
        <Note
          tone="warning"
          state="new-key-warning"
          title={t('settings.clients.newKey.warnTitle', 'What happens to the old key')}
        >
          <p>
            {t(
              'settings.clients.newKey.warn',
              'The new key works at once. The old key keeps working for 24 hours, then never again, so the partner can change over without a break. If the old key may have been shared, stop it from this page as soon as the new key works.',
            )}
          </p>
          <p>
            {t(
              'settings.clients.newKey.sameClient',
              'The client keeps its id, its roles and its webhooks. A new key needs a second factor verified in the last 10 minutes.',
            )}
          </p>
        </Note>
      ) : (
        <Note
          tone="info"
          state="first-key"
          title={t('settings.clients.newKey.noneTitle', 'This client has no key yet')}
        >
          <p>
            {t(
              'settings.clients.newKey.none',
              'Without a key it cannot get an access token. This is its first key, so there is no old key to stop. It needs a second factor verified in the last 10 minutes.',
            )}
          </p>
        </Note>
      )}
      <KeyField value={keyText} onChange={setKeyText} error={problem} />
    </SheetForm>
  );
}

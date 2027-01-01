// Settings > AI assistant > Providers (M15-IX group C, PADR-110 points 4 and 5). One card per AI provider: whether the platform
// allows it, and the business's own key. A key is typed into a password field with a tick box that says the chat texts go to that
// provider, sent once, and checked by the server (ok or refused). The field is emptied the moment Save is pressed: the key is never
// in state after the request, never shown again (only its last 4 characters) and never put in an address, a title, storage or a log.
// Removing a key asks first, through the one confirm dialog.
import { useId, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { HEADING, PANEL, QUIET } from '../ads/parts';
import { AI_ROOT, type AiSetup, PROVIDERS, type Provider, removeKey, saveKey } from './ai-data';
import { useAiRun } from './ai-run';
import { keyStatusWords, providerName, saveRefusalWords } from './ai-words';

type Row = AiSetup['providers'][number];
const ERROR = 'text-[length:var(--text-sm)] text-[color:var(--color-danger)]';
const MIN_KEY = 20;

function KeyForm({ provider, onDone }: { provider: Provider; onDone: (saved: boolean) => void }) {
  const [value, setValue] = useState('');
  const [agreed, setAgreed] = useState(false);
  const { busy, message, run } = useAiRun();
  const name = providerName(provider);
  // sent from the button (or Enter in the box), not as a form submit: a browser must not offer to save the key as a password
  const submit = async () => {
    if (busy || !agreed || value.length < MIN_KEY) return;
    // the key leaves the field and this component's state before the request is made
    const key = value;
    setValue('');
    const done = await run(() => saveKey(provider, key));
    if (!done) return;
    setAgreed(false);
    const status = done.data?.status;
    toast(
      status === 'ok'
        ? t('ai.key.savedOk', 'Key saved and checked.')
        : t('ai.key.savedWarn', 'Key saved, but it did not pass the check. See the note on the card.'),
    );
    onDone(true);
  };
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <legend className="sr-only">{t('ai.key.form', 'Key for {provider}', { provider: name })}</legend>
      <Field
        label={t('ai.key.label', 'Key')}
        description={t(
          'ai.key.help',
          'Paste the key from your {provider} account. Keys are at least 20 characters. It is checked once, kept safe on the server and never shown again; only its last 4 characters are.',
          { provider: name },
        )}
        type="password"
        name="ai-key"
        autoComplete="off"
        value={value}
        onChange={setValue}
        isDisabled={busy}
      >
        <Input
          dir="ltr"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          data-part="ai-key"
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            void submit();
          }}
        />
      </Field>
      <Checkbox isSelected={agreed} onChange={setAgreed} isDisabled={busy} data-part="ai-disclosure">
        {t(
          'ai.key.disclosure',
          'I understand that the chat texts of this business are sent to {provider} when its AI is used.',
          { provider: name },
        )}
      </Checkbox>
      {message ? (
        <p role="alert" className={ERROR}>
          {message}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          isDisabled={busy || !agreed || value.length < MIN_KEY}
          onPress={() => void submit()}
        >
          {busy ? t('ai.key.saving', 'Checking the key…') : t('ai.key.save', 'Save key')}
        </Button>
        <Button size="sm" variant="outline" isDisabled={busy} onPress={() => onDone(false)}>
          {t('ai.key.cancel', 'Cancel')}
        </Button>
      </div>
    </fieldset>
  );
}

function Card({ row, onRemove }: { row: Row; onRemove: (p: Provider) => void }) {
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const name = providerName(row.provider);
  const key = row.key;
  return (
    <li
      aria-labelledby={headingId}
      data-provider={row.provider}
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className={HEADING}>
          {name}
        </h3>
        <Badge variant={row.allowed ? 'success' : 'warning'}>
          {row.allowed
            ? t('ai.provider.allowed', 'Allowed on this platform')
            : t('ai.provider.notAllowed', 'Switched off on this platform')}
        </Badge>
      </div>
      {row.allowed ? null : (
        <p className={QUIET}>
          {t(
            'ai.provider.notAllowed.help',
            'You can save a key now. It works once the platform team switches this provider on.',
          )}
        </p>
      )}
      {key ? (
        <div className="flex flex-col gap-1">
          <p className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
            {t('ai.key.ending', 'Key ending in')}
            <span dir="ltr" className="font-medium">
              {key.last4}
            </span>
            <Badge
              variant={key.status === 'ok' ? 'success' : key.status === 'invalid' ? 'danger' : 'secondary'}
            >
              {key.status === 'ok'
                ? t('ai.key.badge.ok', 'Accepted')
                : key.status === 'invalid'
                  ? t('ai.key.badge.invalid', 'Refused')
                  : t('ai.key.badge.unchecked', 'Not checked')}
            </Badge>
          </p>
          <p className={QUIET}>{keyStatusWords(key.status)}</p>
        </div>
      ) : (
        <p className={QUIET}>{t('ai.key.none', 'No key saved.')}</p>
      )}
      {editing ? (
        <KeyForm
          provider={row.provider}
          onDone={() => {
            setEditing(false);
            queueMicrotask(() => opener.current?.focus());
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            ref={opener}
            size="sm"
            variant="outline"
            data-add-key={row.provider}
            aria-label={
              key
                ? t('ai.key.replaceFor', 'Replace key for {provider}', { provider: name })
                : t('ai.key.addFor', 'Add key for {provider}', { provider: name })
            }
            onPress={() => setEditing(true)}
          >
            {key ? t('ai.key.replace', 'Replace key') : t('ai.key.add', 'Add key')}
          </Button>
          {key ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={t('ai.key.removeOf', 'Remove the {provider} key', { provider: name })}
              onPress={() => onRemove(row.provider)}
            >
              {t('ai.key.remove', 'Remove key')}
            </Button>
          ) : null}
        </div>
      )}
    </li>
  );
}

export function ProvidersPanel({ setup }: { setup: AiSetup }) {
  const [removing, setRemoving] = useState<Provider | null>(null);
  const remove = useWrite<Record<string, never>, unknown>({
    resource: AI_ROOT,
    precondition: 'none',
    goneOn404: true,
    place: () => null,
    messageFor: saveRefusalWords,
    send: (_body, h) => removeKey(removing ?? 'anthropic', h.idempotencyKey),
  });
  const rows = PROVIDERS.flatMap((p) => setup.providers.find((r) => r.provider === p) ?? []);
  const name = removing ? providerName(removing) : '';
  // the Card's remove button is the opener; when the card is gone, focus goes to the add button of that provider
  const back = () => document.querySelector<HTMLElement>(`[data-add-key="${removing ?? ''}"]`);
  return (
    <section
      aria-labelledby="ai-providers-h"
      className={`${PANEL} flex flex-col gap-3`}
      data-part="providers"
    >
      <div>
        <h2 id="ai-providers-h" className={HEADING}>
          {t('ai.providers.title', 'Providers and keys')}
        </h2>
        <p className={QUIET}>
          {t(
            'ai.providers.help',
            'The AI runs on your own account with each provider. Add a key for the ones you use; the platform team decides which providers are allowed.',
          )}
        </p>
      </div>
      <ul className="grid gap-3 lg:grid-cols-2">
        {rows.map((r) => (
          <Card
            key={r.provider}
            row={r}
            onRemove={(p) => {
              remove.reset();
              setRemoving(p);
            }}
          />
        ))}
      </ul>
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={t('ai.key.removeTitle', 'Remove the {provider} key?', { provider: name })}
        description={t(
          'ai.key.removeText',
          'The AI jobs that use {provider} stop working until you save a key again. The key is deleted from the server.',
          { provider: name },
        )}
        confirmLabel={t('ai.key.remove', 'Remove key')}
        pendingLabel={t('ai.key.removing', 'Removing…')}
        destructive
        write={remove}
        fallbackFocus={back}
        onConfirm={() =>
          void remove.submit({}).then((done) => {
            if (!done) return;
            setRemoving(null);
            toast(t('ai.key.removed', 'Key removed.'));
          })
        }
      />
    </section>
  );
}

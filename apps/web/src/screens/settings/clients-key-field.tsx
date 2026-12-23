// The field for a partner's PUBLIC key, used by "Register client" and "New key" (M12-25b, M12-25c). The key is pasted as text
// and lives in the state of the sheet that holds it: no storage, no address, no title, no log. A private key is stopped before
// anything is sent and the field is cleared (the caller does that when `checkKey` says `private`).
import { FormField } from '@/components/patterns/form-pattern';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/records/t';
import type { KeyCheck } from './clients-rules';

export const keyProblem = (why: Exclude<KeyCheck, { ok: true }>['why']): string =>
  why === 'empty'
    ? t('settings.clients.key.empty', 'Paste the partner’s public key.')
    : why === 'private'
      ? t(
          'settings.clients.key.private',
          'This is a private key. Nothing was sent and the field was cleared. Never share a private key: ask the partner for the public key of the pair.',
        )
      : why === 'list'
        ? t('settings.clients.key.list', 'This holds a list of keys. Paste one key.')
        : why === 'type'
          ? t(
              'settings.clients.key.type',
              'This key type is not accepted. Use an EC (P-256), Ed25519 or RSA key.',
            )
          : t(
              'settings.clients.key.json',
              'This is not a key in JSON form. Paste the public key as the partner gave it.',
            );

export function KeyField({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (text: string) => void;
  error?: string | undefined;
}) {
  return (
    <FormField
      name="public_jwk"
      label={t('settings.clients.key', 'Public key')}
      description={t(
        'settings.clients.key.help',
        'The partner’s PUBLIC key in JSON form (EC P-256, Ed25519 or RSA of 2048 bits or more). Never paste a private key.',
      )}
      value={value}
      onChange={onChange}
      isRequired
      {...(error ? { error } : {})}
    >
      <Textarea
        dir="ltr"
        rows={6}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        className="text-start font-mono text-[length:var(--text-sm)]"
      />
    </FormField>
  );
}

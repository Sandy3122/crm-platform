// The field for a partner's PUBLIC key, used by "Register client" and "New key" (M12-25b, M12-25c). The key is pasted as text
// and lives in the state of the sheet that holds it: no storage, no address, no title, no log. Anything that is or holds a
// private key is stopped before anything is sent and the field is cleared (the caller does that when `checkKey` says
// `private`). The text is also emptied when the client forgets what it holds (sign-out, tenant switch, a session that ended).
import { useEffect } from 'react';
import { registerClearable } from '@/api/clear';
import { FormField } from '@/components/patterns/form-pattern';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/records/t';
import type { KeyCheck } from './clients-rules';
import { QUIET } from './webhooks-parts';

/** How a locked field looks: not the look of a field to type in. */
export const LOCKED =
  'read-only:border-dashed read-only:bg-[var(--color-canvas)] read-only:text-[color:var(--color-muted)]';

export const keyProblem = (why: Exclude<KeyCheck, { ok: true }>['why']): string =>
  why === 'empty'
    ? t('settings.clients.key.empty', 'Paste the partner’s public key.')
    : why === 'private'
      ? t(
          'settings.clients.key.private',
          'This is, or holds, a private key. Nothing was sent and the field was cleared. Never share a private key: ask the partner for the public key of the pair.',
        )
      : why === 'pem'
        ? t(
            'settings.clients.key.pem',
            'This key is in PEM form. Ask the partner for the same key in JSON form (a JWK) and paste that.',
          )
        : why === 'list'
          ? t('settings.clients.key.list', 'This holds a list of keys. Paste one key.')
          : why === 'size'
            ? t(
                'settings.clients.key.size',
                'An RSA key must be between 2048 and 8192 bits. Ask the partner for a key of that size.',
              )
            : why === 'type'
              ? t(
                  'settings.clients.key.type',
                  'This key type is not accepted. Use an EC (P-256), Ed25519 or RSA key.',
                )
              : t(
                  'settings.clients.key.json',
                  'This is not one complete public key in JSON form. Paste the public key as the partner gave it.',
                );

export function KeyField({
  value,
  onChange,
  error,
  locked,
  readOnly,
}: {
  value: string;
  onChange: (text: string) => void;
  error?: string | undefined;
  /** read-only, visibly and to assistive technology, with the reason in the field's description */
  locked?: string | undefined;
  /** read-only without the reason (a request is out) */
  readOnly?: boolean | undefined;
}) {
  useEffect(() => registerClearable(() => onChange('')), [onChange]);
  return (
    <>
      <FormField
        name="public_jwk"
        label={t('settings.clients.key', 'Public key')}
        description={
          locked ??
          t(
            'settings.clients.key.help',
            'Paste the partner’s public key in JSON form. A private key is refused.',
          )
        }
        value={value}
        onChange={onChange}
        isRequired
        isReadOnly={Boolean(locked) || Boolean(readOnly)}
        {...(error ? { error } : {})}
      >
        <Textarea
          dir="ltr"
          rows={6}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className={`text-start font-mono text-[length:var(--text-sm)] ${locked ? LOCKED : ''}`}
        />
      </FormField>
      <p className={QUIET}>
        {t(
          'settings.clients.key.kinds',
          'Accepted key kinds: EC P-256, Ed25519, or RSA of 2048 to 8192 bits.',
        )}
      </p>
    </>
  );
}

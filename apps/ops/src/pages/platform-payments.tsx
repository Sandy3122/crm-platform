// Platform, Payments (M17-12): Razorpay and Stripe, on or off, test or live, keys entered or not. An owner enters the keys
// (they go into the secret store and are never shown again, here or anywhere) and switches each provider on or off; both
// ask for the authenticator code again (the console's one prompt opens by itself). With a provider off no payment link or
// renewal can start; recording payments by hand works either way.

import { money, type ProviderName, type ProviderSetting } from '@ops/api/money';
import { LabelledSelect } from '@ops/components/business-form-parts';
import { type FieldErrors, MoneyAction, MoneyResults } from '@ops/components/money-action';
import { PageStates } from '@ops/components/page-states';
import { dateTimeWord } from '@ops/lib/business-words';
import { isolate } from '@ops/lib/money';
import { moneyFieldWord, moneyProblemWords, providerWord } from '@ops/lib/money-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';

export default function PlatformPaymentsPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'platform');
  useTitle(t('ops.money.payments', 'Payments'));
  const [data, setData] = useState<{ providers: ProviderSetting[]; production: boolean } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reload = () => setAttempt((n) => n + 1);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt reloads
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    money.providers().then(
      (r) => {
        if (!live) return;
        setData(r);
        setFailure(null);
      },
      (e) => live && setFailure(moneyProblemWords(e)),
    );
    return () => {
      live = false;
    };
  }, [allowed, attempt]);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <Link
        to="/platform"
        className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
      >
        {t('ops.money.backPlatform', 'Back to Platform')}
      </Link>
      <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
        {t('ops.money.payments', 'Payments')}
      </h1>
      {!allowed ? (
        <PageStates state={{ kind: 'forbidden' }} />
      ) : failure ? (
        <PageStates state={{ kind: 'error', description: failure, onRetry: reload }} />
      ) : data === null ? (
        <PageStates state={{ kind: 'loading' }} />
      ) : (
        <>
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {data.production
              ? t(
                  'ops.money.payments.leadLive',
                  'Businesses pay their bundles online through these providers. This server takes live keys only.',
                )
              : t(
                  'ops.money.payments.lead',
                  'Businesses pay their bundles online through these providers. This server also takes test keys.',
                )}
          </p>
          <MoneyResults>
            {data.providers.map((p) => (
              <Provider key={p.provider} setting={p} onChanged={reload} />
            ))}
          </MoneyResults>
        </>
      )}
    </div>
  );
}

function Provider({ setting, onChanged }: { setting: ProviderSetting; onChanged: () => void }) {
  const name = providerWord(setting.provider);
  const heading = useId();
  return (
    <section
      aria-labelledby={heading}
      className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={heading} className="text-[length:var(--text-lg)] font-medium">
          {name}
        </h2>
        <Badge variant={setting.enabled ? 'success' : 'secondary'}>
          {setting.enabled ? t('ops.money.on', 'On') : t('ops.money.off', 'Off')}
        </Badge>
        <Badge variant="outline">
          {setting.mode === 'live' ? t('ops.money.mode.live', 'Live') : t('ops.money.mode.test', 'Test')}
        </Badge>
      </div>
      <dl className="grid gap-4 sm:grid-cols-2 text-[length:var(--text-sm)]">
        <div className="flex flex-col gap-0.5">
          <dt className="text-[var(--color-muted)]">{t('ops.money.keys', 'Keys')}</dt>
          <dd>
            {setting.keysEntered
              ? t('ops.money.keys.entered', 'Entered (never shown again)')
              : t('ops.money.keys.missing', 'Not entered yet')}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[var(--color-muted)]">{t('ops.money.changed', 'Last changed')}</dt>
          <dd>{setting.changedAt ? dateTimeWord(setting.changedAt) : '—'}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-3">
        <Keys provider={setting.provider} onDone={onChanged} />
        <MoneyAction
          label={
            setting.enabled
              ? t('ops.money.provider.turnOff', 'Turn {name} off', { name })
              : t('ops.money.provider.turnOn', 'Turn {name} on', { name })
          }
          doLabel={setting.enabled ? t('ops.money.turnOff', 'Turn off') : t('ops.money.turnOn', 'Turn on')}
          busyLabel={t('ops.money.saving', 'Saving…')}
          reasons="keys"
          run={async (why) => {
            const r = await money.setEnabled(setting.provider, { ...why, enabled: !setting.enabled });
            return r.enabled
              ? t('ops.money.provider.isOn', '{name} is on. Businesses can pay online.', {
                  name: isolate(name),
                })
              : t('ops.money.provider.isOff', '{name} is off. No new payment link or renewal can start.', {
                  name: isolate(name),
                });
          }}
          onDone={onChanged}
        />
      </div>
    </section>
  );
}

function Keys({ provider, onDone }: { provider: ProviderName; onDone: () => void }) {
  const [mode, setMode] = useState('');
  const [keyId, setKeyId] = useState('');
  const [secret, setSecret] = useState('');
  const [hook, setHook] = useState('');
  const razorpay = provider === 'razorpay';
  const forget = () => {
    setKeyId('');
    setSecret('');
    setHook('');
  };
  const check = (): FieldErrors => {
    const e: FieldErrors = {};
    if (!mode) e.mode = 'required';
    if (razorpay && !keyId.trim()) e.keyId = 'required';
    if (!secret.trim()) e.secret = 'required';
    if (!hook.trim()) e.hookSecret = 'required';
    return e;
  };
  const secretField = (
    field: string,
    label: string,
    value: string,
    set: (v: string) => void,
    errors: FieldErrors,
    clear: (f: string) => void,
  ) => (
    <div data-field={field}>
      <FormField
        name={field}
        label={label}
        value={value}
        onChange={(v) => {
          set(v);
          clear(field);
          clear('apiKeys');
        }}
        error={
          errors[field]
            ? moneyFieldWord(field, errors[field] as string)
            : errors.apiKeys && field !== 'hookSecret'
              ? moneyFieldWord('apiKeys', 'bad_keys')
              : undefined
        }
        isRequired
        validationBehavior="aria"
      >
        <Input type="password" dir="ltr" autoComplete="new-password" spellCheck={false} />
      </FormField>
    </div>
  );
  return (
    <MoneyAction
      label={t('ops.money.keys.enter', 'Enter keys')}
      doLabel={t('ops.money.keys.save', 'Save keys')}
      busyLabel={t('ops.money.saving', 'Saving…')}
      reasons="keys"
      check={check}
      onClose={forget}
      fields={(errors, clear) => (
        <>
          <div data-field="mode">
            <LabelledSelect
              label={t('ops.money.mode', 'Mode')}
              selectedKey={mode || null}
              onChange={(v) => {
                setMode(v);
                clear('mode');
              }}
              error={errors.mode ? moneyFieldWord('mode', errors.mode) : undefined}
              isRequired
            >
              <SelectItem id="test">{t('ops.money.mode.test', 'Test')}</SelectItem>
              <SelectItem id="live">{t('ops.money.mode.live', 'Live')}</SelectItem>
            </LabelledSelect>
          </div>
          {razorpay ? (
            <div data-field="keyId">
              <FormField
                name="keyId"
                label={t('ops.money.keys.keyId', 'Key id')}
                value={keyId}
                onChange={(v) => {
                  setKeyId(v);
                  clear('keyId');
                }}
                error={errors.keyId ? moneyFieldWord('keyId', errors.keyId) : undefined}
                isRequired
                validationBehavior="aria"
              >
                <Input dir="ltr" autoComplete="new-password" spellCheck={false} />
              </FormField>
            </div>
          ) : null}
          {secretField(
            'secret',
            razorpay
              ? t('ops.money.keys.keySecret', 'Key secret')
              : t('ops.money.keys.secretKey', 'Secret key'),
            secret,
            setSecret,
            errors,
            clear,
          )}
          {secretField(
            'hookSecret',
            t('ops.money.keys.hook', 'Callback signing secret'),
            hook,
            setHook,
            errors,
            clear,
          )}
        </>
      )}
      run={async (why) => {
        try {
          await money.storeKeys(provider, {
            ...why,
            mode: mode as 'test' | 'live',
            ...(razorpay ? { keyId: keyId.trim(), keySecret: secret.trim() } : { secretKey: secret.trim() }),
            hookSecret: hook.trim(),
          });
        } finally {
          // the keys leave the page after each try: never kept in memory longer than the request
          forget();
        }
        return t('ops.money.keys.saved', 'Keys saved for {name}. They are not shown again.', {
          name: isolate(providerWord(provider)),
        });
      }}
      onDone={onDone}
    />
  );
}

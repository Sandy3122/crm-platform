// Platform -> Settings (M17-20): the sign-up daily limit, the Unite addresses (M15-S2, live: no restart), the platform app keys
// (put into the secret store, never shown back: set / not set and the date only) and one business's switches (ad results to
// Meta and Google). Owners only.

import { OpsError } from '@ops/api/client';
import {
  type InboxSearchSettings,
  type PlatformKeyState,
  type PlatformSettings,
  platform,
  type UniteEnvironment,
  type UniteHost,
} from '@ops/api/platform';
import { PageStates } from '@ops/components/page-states';
import {
  checkReason,
  isBusinessId,
  isKeyValue,
  parseSignupLimit,
  parseWhole,
  type ReasonProblems,
  reasonBody,
  type SwitchState,
  switchAction,
  type UniteHostProblem,
  uniteHostProblem,
} from '@ops/lib/platform';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { type FormEvent, useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { AiProviders } from './ai';
import {
  ActionButton,
  PlatformFrame,
  ReasonFields,
  Result,
  ScrollRegion,
  Section,
  useFocusInvalid,
  useFocusOn,
  useLoad,
  When,
  whenInText,
} from './parts';

function keyLabel(name: string): string {
  switch (name) {
    case 'meta_app_secret':
      return t('ops.platform.key.metaAppSecret', 'Meta app secret');
    case 'meta_verify_token':
      return t('ops.platform.key.metaVerifyToken', 'Meta webhook verify token');
    case 'google_oauth_client_secret':
      return t('ops.platform.key.googleClientSecret', 'Google sign-in client secret');
    case 'webhook_park_key':
      return t('ops.platform.key.webhookParkKey', 'Webhook storage key');
    case 'smtp_password':
      return t('ops.platform.key.smtpPassword', 'Mail server password');
    default:
      return name;
  }
}

export function PlatformSettingsPage() {
  return (
    <PlatformFrame title={t('ops.platform.settings.title', 'Platform settings')}>
      <SettingsBody />
    </PlatformFrame>
  );
}

/** Inside the owner gate, so another role's page asks the API nothing. */
function SettingsBody() {
  const [state, reload] = useLoad(platform.settings);
  return (
    <>
      {state.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
      {state.kind === 'error' && <PageStates state={{ kind: 'error', onRetry: reload }} />}
      {state.kind === 'ready' && (
        <>
          <SignupLimit data={state.data} onSaved={reload} />
          {state.data.inboxSearch ? <InboxSearch current={state.data.inboxSearch} onSaved={reload} /> : null}
          <AiProviders />
          <UniteHosts data={state.data} onSaved={reload} />
          <Keys data={state.data} onSaved={reload} />
          <Switches />
        </>
      )}
    </>
  );
}

function SignupLimit({ data, onSaved }: { data: PlatformSettings; onSaved: () => void }) {
  const current = data.signupDailyLimit;
  const [value, setValue] = useState(String(current.value ?? current.deploymentValue));
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems & { value?: boolean }>({});
  const [result, setResult] = useState<{ tone: 'ok' | 'problem'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const invalid = useFocusInvalid();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const n = parseSignupLimit(value);
    const p = { ...checkReason({ reason, ticket }, false), ...(n === null ? { value: true } : {}) };
    setProblems(p);
    if (Object.keys(p).length > 0 || n === null) {
      invalid.refuse();
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      await platform.setSignupLimit(n, reasonBody({ reason, ticket }));
      setResult({
        tone: 'ok',
        text: t('ops.platform.signup.saved', 'Saved. New sign-ups use this limit now.'),
      });
      onSaved();
    } catch (err) {
      setResult({ tone: 'problem', text: problemWords(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={t('ops.platform.signup.title', 'Sign-up daily limit')}
      description={t(
        'ops.platform.signup.description',
        'How many new businesses may sign up on their own in one day, across the platform. 0 stops self sign-up.',
      )}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {current.changedAt
          ? t('ops.platform.signup.changed', 'Last changed {date}. The deployment default is {value}.', {
              date: whenInText(current.changedAt),
              value: current.deploymentValue,
            })
          : t('ops.platform.signup.default', 'Using the deployment default of {value}.', {
              value: current.deploymentValue,
            })}
      </p>
      <form ref={invalid.ref} className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <FormField
          name="signup-limit"
          label={t('ops.platform.signup.label', 'Sign-ups per day')}
          value={value}
          onChange={(v) => {
            setValue(v);
            setProblems((p) => ({ ...p, value: undefined }));
          }}
          isRequired
          validationBehavior="aria"
          error={
            problems.value
              ? t('ops.platform.signup.invalid', 'Enter a whole number from 0 to 100000.')
              : undefined
          }
          className="max-w-48"
        >
          <Input inputMode="numeric" dir="ltr" autoComplete="off" />
        </FormField>
        <ReasonFields
          name="signup"
          reason={reason}
          ticket={ticket}
          onReason={setReason}
          onTicket={setTicket}
          problems={problems}
        />
        {result && (
          <Result tone={result.tone} focusKey={result}>
            {result.text}
          </Result>
        )}
        <div>
          <ActionButton type="submit" busy={busy}>
            {t('ops.platform.signup.save', 'Save limit')}
          </ActionButton>
        </div>
      </form>
    </Section>
  );
}

/** M15-IX-5 (PADR-109 point 6): how far back the inbox search reads message text, and how many characters it needs. */
function InboxSearch({ current, onSaved }: { current: InboxSearchSettings; onSaved: () => void }) {
  const [days, setDays] = useState(String(current.windowDays));
  const [chars, setChars] = useState(String(current.minChars));
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems & { days?: boolean; chars?: boolean }>({});
  const [result, setResult] = useState<{ tone: 'ok' | 'problem'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const invalid = useFocusInvalid();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const d = parseWhole(days, 1, 730);
    const c = parseWhole(chars, 3, 20);
    const p = {
      ...checkReason({ reason, ticket }, false),
      ...(d === null ? { days: true } : {}),
      ...(c === null ? { chars: true } : {}),
    };
    setProblems(p);
    if (Object.keys(p).length > 0 || d === null || c === null) {
      invalid.refuse();
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      await platform.setInboxSearch(d, c, reasonBody({ reason, ticket }));
      setResult({
        tone: 'ok',
        text: t('ops.platform.inboxSearch.saved', 'Saved. The next inbox search uses these values.'),
      });
      onSaved();
    } catch (err) {
      setResult({ tone: 'problem', text: problemWords(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={t('ops.platform.inboxSearch.title', 'Inbox search')}
      description={t(
        'ops.platform.inboxSearch.description',
        'How far back the inbox search reads message text, and how many characters a search needs. Applies to every business.',
      )}
    >
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {current.changedAt
          ? t(
              'ops.platform.inboxSearch.changed',
              'Last changed {date}. The defaults are {days} days and {chars} characters.',
              {
                date: whenInText(current.changedAt),
                days: current.defaultWindowDays,
                chars: current.defaultMinChars,
              },
            )
          : t('ops.platform.inboxSearch.default', 'Using the defaults: {days} days and {chars} characters.', {
              days: current.defaultWindowDays,
              chars: current.defaultMinChars,
            })}
      </p>
      <form ref={invalid.ref} className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <div className="flex flex-wrap gap-4">
          <FormField
            name="inbox-search-days"
            label={t('ops.platform.inboxSearch.days', 'Days of messages searched')}
            value={days}
            onChange={(v) => {
              setDays(v);
              setProblems((p) => ({ ...p, days: undefined }));
            }}
            isRequired
            validationBehavior="aria"
            error={
              problems.days
                ? t('ops.platform.inboxSearch.daysInvalid', 'Enter a whole number from 1 to 730.')
                : undefined
            }
            className="max-w-56"
          >
            <Input inputMode="numeric" dir="ltr" autoComplete="off" />
          </FormField>
          <FormField
            name="inbox-search-chars"
            label={t('ops.platform.inboxSearch.chars', 'Shortest search (characters)')}
            value={chars}
            onChange={(v) => {
              setChars(v);
              setProblems((p) => ({ ...p, chars: undefined }));
            }}
            isRequired
            validationBehavior="aria"
            error={
              problems.chars
                ? t('ops.platform.inboxSearch.charsInvalid', 'Enter a whole number from 3 to 20.')
                : undefined
            }
            className="max-w-56"
          >
            <Input inputMode="numeric" dir="ltr" autoComplete="off" />
          </FormField>
        </div>
        <ReasonFields
          name="inbox-search"
          reason={reason}
          ticket={ticket}
          onReason={setReason}
          onTicket={setTicket}
          problems={problems}
        />
        {result && (
          <Result tone={result.tone} focusKey={result}>
            {result.text}
          </Result>
        )}
        <div>
          <ActionButton type="submit" busy={busy}>
            {t('ops.platform.inboxSearch.save', 'Save inbox search')}
          </ActionButton>
        </div>
      </form>
    </Section>
  );
}

function uniteProblemWords(p: UniteHostProblem): string {
  switch (p) {
    case 'not_https':
      return t('ops.platform.unite.notHttps', 'Use an address that starts with https://.');
    case 'credentials':
      return t('ops.platform.unite.credentials', 'Remove the user name or password from the address.');
    case 'port':
      return t('ops.platform.unite.port', 'Remove the port number from the address.');
    case 'path':
    case 'query':
    case 'fragment':
      return t(
        'ops.platform.unite.path',
        'Enter the address only, with nothing after the host name. For example https://api.uniteuae.care',
      );
    case 'host_not_allowed':
      return t(
        'ops.platform.unite.hostNotAllowed',
        'Enter a Unite address, on uniteuae.care or uniteemr.org. Unite keys are never sent anywhere else.',
      );
    case 'format':
      return t('ops.platform.unite.format', 'Enter a full address, for example https://api.uniteuae.care');
  }
}

function uniteSourceWords(h: UniteHost): string {
  switch (h.source) {
    case 'console':
      return h.changedAt
        ? t('ops.platform.unite.fromConsole', 'Set here, last changed {date}.', {
            date: whenInText(h.changedAt),
          })
        : t('ops.platform.unite.fromConsoleNoDate', 'Set here.');
    case 'server':
      return t('ops.platform.unite.fromServer', 'From the server settings.');
    case 'built_in':
      return t('ops.platform.unite.fromBuiltIn', 'The built-in address.');
    case 'none':
      return t(
        'ops.platform.unite.none',
        'No address yet. Unite connections of this kind wait until one is set.',
      );
  }
}

/** What clearing the value falls back to, in words (so the owner knows before pressing Clear). */
function uniteFallbackWords(h: UniteHost): string {
  if (h.serverValue)
    return t('ops.platform.unite.fallbackServer', 'Clearing it uses the server setting: {value}', {
      value: h.serverValue,
    });
  if (h.builtInValue)
    return t('ops.platform.unite.fallbackBuiltIn', 'Clearing it uses the built-in address: {value}', {
      value: h.builtInValue,
    });
  return t('ops.platform.unite.fallbackNone', 'Clearing it leaves no address: connections wait.');
}

function UniteHosts({ data, onSaved }: { data: PlatformSettings; onSaved: () => void }) {
  return (
    <Section
      title={t('ops.platform.unite.title', 'Unite addresses')}
      description={t(
        'ops.platform.unite.description',
        'The Unite API address every business connects to. A change applies at once, with no restart: new requests use it within a minute.',
      )}
    >
      <UniteHostForm
        environment="sandbox"
        label={t('ops.platform.unite.sandbox', 'Sandbox')}
        host={data.uniteHosts.sandbox}
        onSaved={onSaved}
      />
      <UniteHostForm
        environment="production"
        label={t('ops.platform.unite.production', 'Production')}
        host={data.uniteHosts.production}
        onSaved={onSaved}
      />
    </Section>
  );
}

function UniteHostForm({
  environment,
  label,
  host,
  onSaved,
}: {
  environment: UniteEnvironment;
  label: string;
  host: UniteHost;
  onSaved: () => void;
}) {
  const [value, setValue] = useState(host.consoleValue ?? '');
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems & { value?: UniteHostProblem }>({});
  const [result, setResult] = useState<{ tone: 'ok' | 'problem'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const invalid = useFocusInvalid();

  const send = async (typed: string) => {
    if (busy) return;
    const valueProblem = uniteHostProblem(typed);
    const p = { ...checkReason({ reason, ticket }, false), ...(valueProblem ? { value: valueProblem } : {}) };
    setProblems(p);
    if (Object.keys(p).length > 0) {
      invalid.refuse();
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const saved = await platform.setUniteHost(environment, typed.trim(), reasonBody({ reason, ticket }));
      setValue(saved.consoleValue ?? '');
      setResult({
        tone: 'ok',
        text:
          typed.trim() === ''
            ? t('ops.platform.unite.cleared', 'Cleared. Unite connections now use: {value}', {
                value: saved.value ?? t('ops.platform.unite.noAddress', 'no address'),
              })
            : t('ops.platform.unite.saved', 'Saved. Unite connections use this address now.'),
      });
      onSaved();
    } catch (err) {
      const code =
        err instanceof OpsError && err.code === 'validation_failed'
          ? err.errors.find((x) => x.field === 'value')?.code
          : undefined;
      if (code) setProblems((q) => ({ ...q, value: code as UniteHostProblem }));
      setResult({
        tone: 'problem',
        text: code ? uniteProblemWords(code as UniteHostProblem) : problemWords(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(value);
  };

  return (
    <form
      ref={invalid.ref}
      className="flex flex-col gap-4 border-t border-[var(--color-line)] pt-4 first:border-t-0 first:pt-0"
      onSubmit={submit}
      noValidate
      aria-label={label}
    >
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">{label}</h3>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('ops.platform.unite.inForce', 'In use:')}{' '}
          <span dir="ltr" className="font-mono">
            {host.value ?? '—'}
          </span>
          {'. '}
          {uniteSourceWords(host)}
        </p>
      </div>
      <FormField
        name={`unite-${environment}`}
        type="url"
        label={t('ops.platform.unite.label', '{name} address', { name: label })}
        description={
          host.consoleValue
            ? uniteFallbackWords(host)
            : t(
                'ops.platform.unite.hint',
                'Leave empty to use the server setting or the built-in address. Example: https://api.uniteuae.care',
              )
        }
        value={value}
        onChange={(v) => {
          setValue(v);
          setProblems((p) => ({ ...p, value: undefined }));
        }}
        validationBehavior="aria"
        error={problems.value ? uniteProblemWords(problems.value) : undefined}
        className="max-w-xl"
      >
        <Input inputMode="url" dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <ReasonFields
        name={`unite-${environment}`}
        reason={reason}
        ticket={ticket}
        onReason={setReason}
        onTicket={setTicket}
        problems={problems}
      />
      {result && (
        <Result tone={result.tone} focusKey={result}>
          {result.text}
        </Result>
      )}
      <div className="flex flex-wrap gap-3">
        <ActionButton type="submit" busy={busy}>
          {t('ops.platform.unite.save', 'Save address')}
        </ActionButton>
        {host.consoleValue && (
          <Button variant="outline" isDisabled={busy} onPress={() => void send('')}>
            {t('ops.platform.unite.clear', 'Clear')}
          </Button>
        )}
      </div>
    </form>
  );
}

function Keys({ data, onSaved }: { data: PlatformSettings; onSaved: () => void }) {
  const [editing, setEditing] = useState<PlatformKeyState | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  return (
    <Section
      title={t('ops.platform.keys.title', 'Platform app keys')}
      description={t(
        'ops.platform.keys.description',
        'Keys of the apps every business uses (Meta, Google, mail). A saved key goes into the secret store and is never shown again, here or anywhere.',
      )}
    >
      {!data.secretStore && (
        <Result tone="problem">
          {t(
            'ops.platform.keys.noStore',
            'This deployment has no secret store, so keys cannot be saved here.',
          )}
        </Result>
      )}
      {saved && (
        <Result tone="ok" focusKey={saved}>
          {saved}
        </Result>
      )}
      <ScrollRegion label={t('ops.platform.keys.title', 'Platform app keys')}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('ops.platform.keys.name', 'Key')}</TableHead>
              <TableHead>{t('ops.platform.keys.state', 'State')}</TableHead>
              <TableHead>{t('ops.platform.keys.changed', 'Last changed')}</TableHead>
              <TableHead>
                <span className="sr-only">{t('ops.platform.keys.actions', 'Actions')}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.keys.map((k) => (
              <TableRow key={k.name}>
                <TableCell className="font-medium">{keyLabel(k.name)}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={k.set ? 'success' : 'secondary'}>
                      {k.set ? t('ops.platform.keys.set', 'Set') : t('ops.platform.keys.notSet', 'Not set')}
                    </Badge>
                    {k.inDeployment && (
                      <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                        {t('ops.platform.keys.inDeployment', 'Also in the deployment settings')}
                      </span>
                    )}
                  </div>
                </TableCell>
                <TableCell>{k.set ? <When iso={k.changedAt} /> : '—'}</TableCell>
                <TableCell className="text-end">
                  <Button
                    variant="outline"
                    size="sm"
                    isDisabled={!data.secretStore}
                    onPress={() => {
                      setSaved(null);
                      setEditing(k);
                    }}
                    aria-label={
                      k.set
                        ? t('ops.platform.keys.replaceOne', 'Replace {name}', { name: keyLabel(k.name) })
                        : t('ops.platform.keys.addOne', 'Add {name}', { name: keyLabel(k.name) })
                    }
                  >
                    {k.set ? t('ops.platform.keys.replace', 'Replace') : t('ops.platform.keys.add', 'Add')}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </ScrollRegion>
      {editing && (
        <KeyDialog
          k={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setSaved(t('ops.platform.keys.saved', '{name} saved.', { name: keyLabel(editing.name) }));
            setEditing(null);
            onSaved();
          }}
        />
      )}
    </Section>
  );
}

function KeyDialog({
  k,
  onClose,
  onSaved,
}: {
  k: PlatformKeyState;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems & { value?: boolean }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const invalid = useFocusInvalid();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const p = { ...checkReason({ reason, ticket }, false), ...(isKeyValue(value) ? {} : { value: true }) };
    setProblems(p);
    if (Object.keys(p).length > 0) {
      invalid.refuse();
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await platform.setKey(k.name, value, reasonBody({ reason, ticket }));
      setValue(''); // the value leaves the page with the request
      onSaved();
    } catch (err) {
      setBusy(false);
      setFailure(
        err instanceof OpsError && err.code === 'validation_failed'
          ? t(
              'ops.platform.keys.tooShort',
              'This key is too short for its kind or has spaces. Check what you pasted.',
            )
          : problemWords(err),
      );
    }
  };

  return (
    <DialogContent isOpen onOpenChange={(o) => (o || busy ? undefined : onClose())} isDismissable={!busy}>
      <form ref={invalid.ref} onSubmit={submit} noValidate>
        <DialogHeader>
          <DialogTitle>{keyLabel(k.name)}</DialogTitle>
          <DialogDescription>
            {t(
              'ops.platform.keys.dialog',
              'Paste the new key. It is saved in the secret store and cannot be shown again. You need your authenticator code.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pt-4">
          {failure && (
            <Result tone="problem" focusKey={failure}>
              {failure}
            </Result>
          )}
          <FormField
            name="key-value"
            label={t('ops.platform.keys.value', 'New key')}
            type="password"
            value={value}
            onChange={(v) => {
              setValue(v);
              setProblems((p) => ({ ...p, value: undefined }));
            }}
            isRequired
            validationBehavior="aria"
            error={
              problems.value
                ? t(
                    'ops.platform.keys.valueInvalid',
                    'Paste the whole key: at least 8 characters, no spaces.',
                  )
                : undefined
            }
            autoFocus
          >
            <Input dir="ltr" autoComplete="off" spellCheck={false} />
          </FormField>
          <ReasonFields
            name="key"
            reason={reason}
            ticket={ticket}
            onReason={setReason}
            onTicket={setTicket}
            problems={problems}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onPress={onClose} isDisabled={busy}>
            {t('ops.platform.cancel', 'Cancel')}
          </Button>
          <ActionButton type="submit" busy={busy}>
            {t('ops.platform.keys.save', 'Save key')}
          </ActionButton>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function switchWords(s: SwitchState): { text: string; variant: 'success' | 'warning' | 'secondary' } {
  switch (s) {
    case 'running':
      return { text: t('ops.platform.switch.running', 'On'), variant: 'success' };
    case 'stopped_business':
      return {
        text: t('ops.platform.switch.stoppedBusiness', 'Stopped for this business'),
        variant: 'warning',
      };
    case 'stopped_platform':
      return {
        text: t('ops.platform.switch.stoppedPlatform', 'Stopped for every business'),
        variant: 'warning',
      };
    case 'none':
      return { text: t('ops.platform.switch.none', 'Not set up'), variant: 'secondary' };
  }
}

function Switches() {
  const [id, setId] = useState('');
  const [idError, setIdError] = useState(false);
  const [found, setFound] = useState<{ id: string; meta: SwitchState; google: SwitchState } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [change, setChange] = useState<{ platform: 'meta' | 'google'; mode: 'stop' | 'resume' } | null>(null);
  const [busy, setBusy] = useState(false);
  const foundRef = useFocusOn<HTMLUListElement>(found);
  const invalid = useFocusInvalid();

  const look = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!isBusinessId(id)) {
      setIdError(true);
      invalid.refuse();
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const r = await platform.switches(id.trim());
      setFound({ id: id.trim(), meta: r.adResultsMeta, google: r.adResultsGoogle });
    } catch (err) {
      setFound(null);
      setFailure(
        err instanceof OpsError && err.code === 'not_found'
          ? t('ops.platform.switch.notFound', 'No business has this id.')
          : problemWords(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={t('ops.platform.switch.title', 'Switches of a business')}
      description={t(
        'ops.platform.switch.description',
        'Sending ad results back to Meta and Google, for one business. Every other feature is on for every business; the business chooses in its own settings.',
      )}
    >
      <form ref={invalid.ref} className="flex flex-wrap items-end gap-3" onSubmit={look} noValidate>
        <FormField
          name="switch-business"
          label={t('ops.platform.businessId', 'Business id')}
          value={id}
          onChange={(v) => {
            setId(v);
            setIdError(false);
          }}
          isRequired
          validationBehavior="aria"
          error={
            idError ? t('ops.platform.businessIdInvalid', 'Paste the business id from its page.') : undefined
          }
          className="min-w-72 flex-1"
        >
          <Input dir="ltr" autoComplete="off" spellCheck={false} />
        </FormField>
        <ActionButton type="submit" variant="outline" busy={busy}>
          {t('ops.platform.switch.look', 'Show switches')}
        </ActionButton>
      </form>
      {failure && (
        <Result tone="problem" focusKey={failure}>
          {failure}
        </Result>
      )}
      {found && (
        <ul
          ref={foundRef}
          tabIndex={-1}
          aria-label={t('ops.platform.switch.listLabel', 'Switches of this business')}
          className="flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          {(
            [
              ['meta', t('ops.platform.switch.meta', 'Ad results to Meta'), found.meta],
              ['google', t('ops.platform.switch.google', 'Ad results to Google'), found.google],
            ] as const
          ).map(([p, label, s]) => {
            const w = switchWords(s);
            const action = switchAction(s);
            return (
              <li key={p} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-medium">{label}</span>
                  <Badge variant={w.variant}>{w.text}</Badge>
                </div>
                {action && (
                  <Button
                    variant={action === 'stop' ? 'destructive' : 'outline'}
                    size="sm"
                    onPress={() => setChange({ platform: p, mode: action })}
                  >
                    {action === 'stop'
                      ? t('ops.platform.switch.stop', 'Stop')
                      : t('ops.platform.switch.resume', 'Resume')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {change && found && (
        <SwitchDialog
          businessId={found.id}
          platform={change.platform}
          mode={change.mode}
          onClose={() => setChange(null)}
          onDone={() => {
            setChange(null);
            void look();
          }}
        />
      )}
    </Section>
  );
}

function SwitchDialog({
  businessId,
  platform: which,
  mode,
  onClose,
  onDone,
}: {
  businessId: string;
  platform: 'meta' | 'google';
  mode: 'stop' | 'resume';
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [problems, setProblems] = useState<ReasonProblems>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const invalid = useFocusInvalid();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const p = checkReason({ reason, ticket }, false);
    setProblems(p);
    if (Object.keys(p).length > 0) {
      invalid.refuse();
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await platform.adResultsStop(
        {
          mode,
          platform: which,
          stopReason: reason === 'abuse' ? 'abuse' : reason === 'incident' ? 'incident' : 'other',
          ...reasonBody({ reason, ticket }),
        },
        businessId,
      );
      onDone();
    } catch (err) {
      setBusy(false);
      setFailure(problemWords(err));
    }
  };
  return (
    <DialogContent
      isOpen
      onOpenChange={(o) => (o || busy ? undefined : onClose())}
      isDismissable={!busy}
      role="alertdialog"
    >
      <form ref={invalid.ref} onSubmit={submit} noValidate>
        <DialogHeader>
          <DialogTitle>
            {mode === 'stop'
              ? t('ops.platform.switch.stopTitle', 'Stop sending ad results?')
              : t('ops.platform.switch.resumeTitle', 'Resume sending ad results?')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'stop'
              ? t(
                  'ops.platform.switch.stopText',
                  'Results waiting to be sent stay waiting. The business sees that our team stopped them.',
                )
              : t('ops.platform.switch.resumeText', 'Results waiting to be sent go out again.')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pt-4">
          {failure && (
            <Result tone="problem" focusKey={failure}>
              {failure}
            </Result>
          )}
          <ReasonFields
            name="switch"
            reason={reason}
            ticket={ticket}
            onReason={setReason}
            onTicket={setTicket}
            problems={problems}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onPress={onClose} isDisabled={busy}>
            {t('ops.platform.cancel', 'Cancel')}
          </Button>
          <ActionButton type="submit" variant={mode === 'stop' ? 'destructive' : 'default'} busy={busy}>
            {mode === 'stop'
              ? t('ops.platform.switch.stop', 'Stop')
              : t('ops.platform.switch.resume', 'Resume')}
          </ActionButton>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

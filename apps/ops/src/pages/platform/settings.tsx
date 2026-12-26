// Platform -> Settings (M17-20): the sign-up daily limit, the platform app keys (put into the secret store, never shown
// back: set / not set and the date only) and one business's switches (ad results to Meta and Google). Owners only.

import { OpsError } from '@ops/api/client';
import { type PlatformKeyState, type PlatformSettings, platform } from '@ops/api/platform';
import { PageStates } from '@ops/components/page-states';
import {
  checkReason,
  isBusinessId,
  isKeyValue,
  parseSignupLimit,
  type ReasonProblems,
  reasonBody,
  type SwitchState,
  switchAction,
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

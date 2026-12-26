// Platform -> E-mail (M17-21): the mail sender, a test send to one typed address, the system e-mails with a preview made of
// sample values, delivery counts (numbers only) and the last deliveries to ONE whole address. An address is typed, sent in a
// request body and kept in this page's memory only: never in the URL, the title, browser storage or the activity log.

import { OpsError } from '@ops/api/client';
import { type Delivery, platform } from '@ops/api/platform';
import { PageStates } from '@ops/components/page-states';
import { isWholeAddress } from '@ops/lib/platform';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { type FormEvent, useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  ActionButton,
  PlatformFrame,
  Result,
  ScrollRegion,
  Section,
  useLoad,
  useReasonFields,
  When,
} from './parts';

function mailLabel(kind: string): string {
  switch (kind) {
    case 'login_code':
      return t('ops.email.kind.loginCode', 'Sign-in code');
    case 'signup_code':
      return t('ops.email.kind.signupCode', 'Sign-up code');
    case 'invite':
      return t('ops.email.kind.invite', 'Staff invite');
    case 'second_factor_changed':
      return t('ops.email.kind.secondFactorChanged', 'Second factor changed');
    case 'operator_code':
      return t('ops.email.kind.operatorCode', 'Console sign-in code');
    case 'operator_sign_in':
      return t('ops.email.kind.operatorSignIn', 'Console sign-in notice');
    case 'operator_invite':
      return t('ops.email.kind.operatorInvite', 'Console invite');
    case 'test_message':
      return t('ops.email.kind.testMessage', 'Test e-mail');
    default:
      return t('ops.email.kind.other', 'Another system e-mail');
  }
}

/** The mail server's error code of a failed delivery, in words; a code we do not know gets one neutral sentence. */
function deliveryErrorWords(code: string): string {
  switch (code) {
    case 'ETLS':
      return t('ops.email.error.tls', 'The secure connection to the mail server failed.');
    case 'EAUTH':
      return t('ops.email.error.auth', 'The mail server refused our sign-in.');
    case 'ESOCKET':
    case 'ECONNECTION':
    case 'ETIMEDOUT':
    case 'EDNS':
      return t('ops.email.error.connection', 'We could not reach the mail server.');
    case 'EENVELOPE':
    case 'EADDRESS':
      return t('ops.email.error.address', 'The mail server did not accept the address.');
    case 'EMESSAGE':
      return t('ops.email.error.message', 'The mail server did not accept the e-mail.');
    default:
      return t('ops.email.error.other', 'The e-mail was not sent.');
  }
}

export function PlatformEmailPage() {
  return (
    <PlatformFrame title={t('ops.email.title', 'E-mail')}>
      <EmailBody />
    </PlatformFrame>
  );
}

/** Inside the owner gate, so another role's page asks the API nothing. */
function EmailBody() {
  const [state, reload] = useLoad(platform.email);
  return (
    <>
      {state.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
      {state.kind === 'error' && <PageStates state={{ kind: 'error', onRetry: reload }} />}
      {state.kind === 'ready' && (
        <>
          <Sender sender={state.data.sender} />
          <Mails mails={state.data.mails} />
          <Counts />
          <Lookup />
        </>
      )}
    </>
  );
}

function Sender({ sender }: { sender: { from: string; server: string; tls: string } | null }) {
  const why = useReasonFields();
  const [to, setTo] = useState('');
  const [toInvalid, setToInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ tone: 'ok' | 'problem'; text: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const body = why.check();
    const bad = !isWholeAddress(to);
    setToInvalid(bad);
    if (!body || bad) {
      why.refuse();
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      await platform.testSend(to.trim(), body);
      setOut({
        tone: 'ok',
        text: t('ops.email.test.sent', 'Sent to the mail server. Check the inbox in a minute.'),
      });
      setTo('');
    } catch (err) {
      setOut({
        tone: 'problem',
        text:
          err instanceof OpsError && err.code === 'unavailable'
            ? t(
                'ops.email.test.unavailable',
                'The mail server did not take the e-mail. Check the sender settings.',
              )
            : problemWords(err),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={t('ops.email.sender.title', 'Sender')}
      description={t(
        'ops.email.sender.text',
        'The address and mail server every system e-mail is sent from. They are set in the deployment settings.',
      )}
    >
      {sender ? (
        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_1fr]">
          <dt className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.email.sender.from', 'From')}
          </dt>
          <dd>
            <bdi>{sender.from}</bdi>
          </dd>
          <dt className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.email.sender.server', 'Mail server')}
          </dt>
          <dd>
            <bdi>{sender.server}</bdi>
          </dd>
          <dt className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.email.sender.tls', 'Encryption')}
          </dt>
          <dd>
            <bdi>{sender.tls}</bdi>
          </dd>
        </dl>
      ) : (
        <Result tone="problem">
          {t(
            'ops.email.sender.none',
            'No mail server is set for this deployment. System e-mails are not sent.',
          )}
        </Result>
      )}
      <form ref={why.formRef} className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <h3 className="text-[length:var(--text-base)] font-semibold">
          {t('ops.email.test.title', 'Send a test e-mail')}
        </h3>
        <FormField
          name="test-to"
          label={t('ops.email.test.to', 'Send to')}
          type="email"
          value={to}
          onChange={(v) => {
            setTo(v);
            setToInvalid(false);
          }}
          isRequired
          validationBehavior="aria"
          description={t(
            'ops.email.test.hint',
            'The activity log records that a test was sent, never the address.',
          )}
          error={toInvalid ? t('ops.email.addressInvalid', 'Type one whole e-mail address.') : undefined}
        >
          <Input dir="ltr" autoComplete="off" inputMode="email" spellCheck={false} />
        </FormField>
        {why.fields('test')}
        {out && (
          <Result tone={out.tone} focusKey={out}>
            {out.text}
          </Result>
        )}
        <div>
          <ActionButton type="submit" busy={busy} isDisabled={!sender}>
            {t('ops.email.test.send', 'Send test e-mail')}
          </ActionButton>
        </div>
      </form>
    </Section>
  );
}

function Mails({ mails }: { mails: { kind: string; group: string }[] }) {
  const [kind, setKind] = useState<string | null>(null);
  const [preview, setPreview] = useState<
    { kind: 'loading' } | { kind: 'ready'; subject: string; text: string } | { kind: 'error' } | null
  >(null);
  const open = async (k: string) => {
    setKind(k);
    setPreview({ kind: 'loading' });
    try {
      const r = await platform.mailPreview(k);
      setPreview({ kind: 'ready', subject: r.subject, text: r.text });
    } catch {
      setPreview({ kind: 'error' });
    }
  };
  return (
    <Section
      title={t('ops.email.mails.title', 'System e-mails')}
      description={t(
        'ops.email.mails.text',
        'The e-mails the platform sends by itself. The preview shows the exact words with made-up sample values.',
      )}
    >
      <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
        <ul className="flex flex-col gap-1" aria-label={t('ops.email.mails.list', 'System e-mails')}>
          {mails.map((m) => (
            <li key={m.kind}>
              <Button
                variant={kind === m.kind ? 'secondary' : 'ghost'}
                className="w-full justify-start"
                aria-pressed={kind === m.kind}
                onPress={() => void open(m.kind)}
              >
                {mailLabel(m.kind)}
              </Button>
            </li>
          ))}
        </ul>
        <div
          aria-live="polite"
          className="min-h-32 rounded-[var(--radius-control)] border border-[var(--color-line)] p-4"
        >
          {preview === null && (
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('ops.email.mails.choose', 'Choose an e-mail to see its words.')}
            </p>
          )}
          {preview?.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
          {preview?.kind === 'error' && (
            <PageStates state={{ kind: 'error', onRetry: () => kind && void open(kind) }} />
          )}
          {preview?.kind === 'ready' && (
            <article className="flex flex-col gap-3">
              <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t('ops.email.mails.subject', 'Subject')}
              </p>
              <p className="font-semibold">{preview.subject}</p>
              <pre className="whitespace-pre-wrap font-[inherit] text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {preview.text}
              </pre>
            </article>
          )}
        </div>
      </div>
    </Section>
  );
}

const DAYS = [1, 7, 30, 90] as const;

function Counts() {
  const [days, setDays] = useState<number>(7);
  const [state, reload] = useLoad(() => platform.deliveries(days), [days]);
  const row = (c: { sent: number; failed: number; bounced: number }) => (
    <>
      <TableCell className="text-end tabular-nums">{c.sent}</TableCell>
      <TableCell className="text-end tabular-nums">{c.failed}</TableCell>
      <TableCell className="text-end tabular-nums">{c.bounced}</TableCell>
    </>
  );
  const heads = (
    <>
      <TableHead className="text-end">{t('ops.email.counts.sent', 'Sent')}</TableHead>
      <TableHead className="text-end">{t('ops.email.counts.failed', 'Failed')}</TableHead>
      <TableHead className="text-end">{t('ops.email.counts.bounced', 'Bounced')}</TableHead>
    </>
  );
  return (
    <Section
      title={t('ops.email.counts.title', 'Deliveries')}
      description={t(
        'ops.email.counts.text',
        "How many system e-mails were sent, failed or bounced, per kind and per business. Numbers only. Bounces need the mail provider's report and show 0 until it is connected.",
      )}
    >
      <div className="max-w-48">
        <span id="counts-days" className="text-[length:var(--text-sm)] font-medium">
          {t('ops.email.counts.days', 'Period')}
        </span>
        <Select
          aria-labelledby="counts-days"
          selectedKey={String(days)}
          onSelectionChange={(k) => setDays(Number(k))}
        >
          {DAYS.map((d) => (
            <SelectItem key={d} id={String(d)}>
              {t('ops.email.counts.lastDays', '{count, plural, one {Last day} other {Last # days}}', {
                count: d,
              })}
            </SelectItem>
          ))}
        </Select>
      </div>
      {state.kind === 'loading' && <PageStates state={{ kind: 'loading' }} />}
      {state.kind === 'error' && <PageStates state={{ kind: 'error', onRetry: reload }} />}
      {state.kind === 'ready' &&
        (state.data.byKind.length === 0 ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.email.counts.none', 'No system e-mail was sent in this period.')}
          </p>
        ) : (
          <div className="grid gap-6 lg:grid-cols-2">
            <ScrollRegion label={t('ops.email.counts.byKind', 'Per kind')}>
              <Table>
                <TableCaption>{t('ops.email.counts.byKind', 'Per kind')}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('ops.email.counts.kind', 'E-mail')}</TableHead>
                    {heads}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {state.data.byKind.map((r) => (
                    <TableRow key={r.kind}>
                      <TableCell>{mailLabel(r.kind)}</TableCell>
                      {row(r)}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollRegion>
            <ScrollRegion label={t('ops.email.counts.byBusiness', 'Per business')}>
              <Table>
                <TableCaption>{t('ops.email.counts.byBusiness', 'Per business')}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('ops.platform.businessId', 'Business id')}</TableHead>
                    {heads}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {state.data.byBusiness.map((r) => (
                    <TableRow key={r.businessId}>
                      <TableCell
                        dir="ltr"
                        className="whitespace-nowrap font-mono text-[length:var(--text-sm)]"
                      >
                        {r.businessId}
                      </TableCell>
                      {row(r)}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollRegion>
          </div>
        ))}
    </Section>
  );
}

/** The rows have no id of their own: a key from their values, with a count for rows that are the same in every value. */
function keyed(rows: Delivery[]): { d: Delivery; key: string }[] {
  const seen = new Map<string, number>();
  return rows.map((d) => {
    const base = `${d.at}|${d.kind}|${d.result}|${d.businessId ?? ''}|${d.errorCode ?? ''}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { d, key: `${base}|${n}` };
  });
}

function resultBadge(r: Delivery['result']) {
  if (r === 'sent') return <Badge variant="success">{t('ops.email.result.sent', 'Sent')}</Badge>;
  if (r === 'failed') return <Badge variant="danger">{t('ops.email.result.failed', 'Failed')}</Badge>;
  return <Badge variant="warning">{t('ops.email.result.bounced', 'Bounced')}</Badge>;
}

function Lookup() {
  const why = useReasonFields();
  const [address, setAddress] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<Delivery[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const body = why.check();
    const bad = !isWholeAddress(address);
    setInvalid(bad);
    if (!body || bad) {
      why.refuse();
      return;
    }
    setBusy(true);
    setFailure(null);
    setFound(null);
    try {
      setFound((await platform.lookup(address.trim(), body)).deliveries);
    } catch (err) {
      setFound(null);
      setFailure(
        err instanceof OpsError && err.code === 'validation_failed'
          ? t('ops.email.addressInvalid', 'Type one whole e-mail address.')
          : problemWords(err),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={t('ops.email.lookup.title', 'Deliveries to one address')}
      description={t(
        'ops.email.lookup.text',
        'The last system e-mails sent to one address, for example when someone says a code never arrived. Type the whole address: a part of an address finds nothing. Kept 90 days.',
      )}
    >
      <form ref={why.formRef} className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <FormField
          name="lookup-address"
          label={t('ops.email.lookup.address', 'E-mail address')}
          type="email"
          value={address}
          onChange={(v) => {
            setAddress(v);
            setInvalid(false);
            // the results belong to the address they were found for: a changed address clears them
            setFound(null);
            setFailure(null);
          }}
          isRequired
          validationBehavior="aria"
          description={t('ops.email.lookup.hint', 'The activity log records the lookup, never the address.')}
          error={invalid ? t('ops.email.addressInvalid', 'Type one whole e-mail address.') : undefined}
        >
          <Input dir="ltr" autoComplete="off" inputMode="email" spellCheck={false} />
        </FormField>
        {why.fields('lookup')}
        <div>
          <ActionButton type="submit" variant="outline" busy={busy}>
            {t('ops.email.lookup.find', 'Find deliveries')}
          </ActionButton>
        </div>
      </form>
      {failure && (
        <Result tone="problem" focusKey={failure}>
          {failure}
        </Result>
      )}
      {found &&
        (found.length === 0 ? (
          <Result tone="ok" focusKey={found}>
            {t('ops.email.lookup.none', 'No system e-mail went to this address in the last 90 days.')}
          </Result>
        ) : (
          <ScrollRegion label={t('ops.email.lookup.results', 'Deliveries found')} focusKey={found}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('ops.email.lookup.when', 'When')}</TableHead>
                  <TableHead>{t('ops.email.counts.kind', 'E-mail')}</TableHead>
                  <TableHead>{t('ops.email.lookup.result', 'Result')}</TableHead>
                  <TableHead>{t('ops.platform.businessId', 'Business id')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keyed(found).map(({ d, key }) => (
                  <TableRow key={key}>
                    <TableCell>
                      <When iso={d.at} />
                    </TableCell>
                    <TableCell>{mailLabel(d.kind)}</TableCell>
                    <TableCell>
                      <span className="inline-flex items-center gap-2">
                        {resultBadge(d.result)}
                        {d.errorCode && (
                          <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                            {deliveryErrorWords(d.errorCode)}
                          </span>
                        )}
                      </span>
                    </TableCell>
                    <TableCell dir="ltr" className="font-mono text-[length:var(--text-sm)]">
                      {d.businessId ?? '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ScrollRegion>
        ))}
    </Section>
  );
}

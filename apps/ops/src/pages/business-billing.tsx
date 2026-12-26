// A business's billing on its page (M17-11 to M17-13), loaded only when an owner or a billing operator opens the page.
// Manual billing records bundles, payments and corrections through the SAME function as tools/ops/record-bundle.ts (one
// invoice number sequence, corrections as new entries), with the server's dry run first. Online: send a payment link for a
// due bundle, choose the provider (owner), switch automatic renewal on or off. With the provider off the server refuses
// the link and the screen says so; manual billing works either way. Amounts are typed in major units, sent in minor units.

import { type BusinessBilling, money, type PanelBundle, type ProviderName } from '@ops/api/money';
import { LabelledSelect } from '@ops/components/business-form-parts';
import { type FieldErrors, MoneyAction, MoneyResults } from '@ops/components/money-action';
import { PaymentIssueList } from '@ops/components/payment-issues';
import { dateTimeWord, dateWord } from '@ops/lib/business-words';
import {
  CURRENCY,
  correctable,
  dueBundles,
  isolate,
  minorToInput,
  nextStart,
  openLinkOf,
  parseAmount,
  renewalLive,
  TERMS,
} from '@ops/lib/money';
import {
  linkStateTone,
  linkStateWord,
  moneyFieldWord,
  moneyProblemWords,
  paymentStateTone,
  paymentStateWord,
  providerWord,
  renewalStateWord,
  renewalTone,
} from '@ops/lib/money-words';
import { t } from '@ops/lib/t';
import { session } from '@ops/session/store';
import { type ReactNode, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';
import { formatMoney } from '@/lib/format';

const money$ = (minor: number, currency: string) => formatMoney(minor, currency);
const months = (n: number) =>
  t('ops.business.bundle.months', '{count, plural, one {# month} other {# months}}', { count: n });

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[length:var(--text-base)] font-medium">{title}</h3>
      {children}
    </section>
  );
}

/** A table that scrolls on its own when narrow: keyboard-reachable, named by its caption. */
function ScrollTable({ caption, children }: { caption: string; children: ReactNode }) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="max-w-full overflow-x-auto rounded-[var(--radius-control)] focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
      tabIndex={0}
    >
      <table className="w-full text-[length:var(--text-sm)]">
        <caption id={id} className="sr-only">
          {caption}
        </caption>
        {children}
      </table>
    </section>
  );
}

/** A link to the provider's own page, in a new tab, said so to a screen reader. */
function NewTabLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--color-accent)] underline-offset-4 hover:underline"
    >
      {children}
      <span className="sr-only">{t('ops.money.newTab', ' (opens in a new tab)')}</span>
    </a>
  );
}

const th = 'px-2 py-2 text-start font-medium text-[var(--color-muted)] whitespace-nowrap';
const td = 'px-2 py-2 text-start align-top whitespace-nowrap';

export default function BusinessBillingPanel({ businessId }: { businessId: string }) {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const isOwner = me?.role === 'owner';
  const [data, setData] = useState<BusinessBilling | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reload = () => setAttempt((n) => n + 1);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt reloads
  useEffect(() => {
    let live = true;
    money.billing(businessId).then(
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
  }, [businessId, attempt]);

  return (
    <section
      aria-labelledby={`billing-${businessId}`}
      className="flex flex-col gap-6 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <h2 id={`billing-${businessId}`} className="text-[length:var(--text-lg)] font-medium">
        {t('ops.money.billing', 'Billing')}
      </h2>
      {failure ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {failure}
          </p>
          <Button variant="outline" size="sm" onPress={reload}>
            {t('ops.money.retry', 'Try again')}
          </Button>
        </div>
      ) : data === null ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('ops.money.loading', 'Loading…')}
        </p>
      ) : (
        <MoneyResults>
          <Billing data={data} isOwner={isOwner} onChanged={reload} />
        </MoneyResults>
      )}
    </section>
  );
}

function Billing({
  data,
  isOwner,
  onChanged,
}: {
  data: BusinessBilling;
  isOwner: boolean;
  onChanged: () => void;
}) {
  const id = data.businessId;
  const due = dueBundles(data.bundles);
  return (
    <>
      <Section title={t('ops.money.online', 'Online payments')}>
        {data.provider ? (
          <p className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)]">
            <span>
              {data.provider.chosen
                ? t('ops.money.provider.chosen', 'Provider: {name}, chosen by an owner.', {
                    name: isolate(providerWord(data.provider.name)),
                  })
                : t('ops.money.provider.byCurrency', 'Provider: {name}, from the billing currency.', {
                    name: isolate(providerWord(data.provider.name)),
                  })}
            </span>
            <Badge variant={data.provider.enabled ? 'success' : 'secondary'}>
              {data.provider.enabled ? t('ops.money.on', 'On') : t('ops.money.off', 'Off')}
            </Badge>
          </p>
        ) : (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.money.provider.none', 'The provider is picked from the currency of the first invoice.')}
          </p>
        )}
        {isOwner ? (
          <ChooseProvider businessId={id} current={data.provider?.name ?? null} onDone={onChanged} />
        ) : null}
      </Section>

      <Section title={t('ops.money.bundles', 'Bundles and invoices')}>
        {data.bundles.length === 0 ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.money.bundles.none', 'No bundle has been recorded for this business.')}
          </p>
        ) : (
          <ScrollTable caption={t('ops.money.bundles', 'Bundles and invoices')}>
            <thead>
              <tr className="border-b border-[var(--color-line)]">
                <th scope="col" className={th}>
                  {t('ops.money.col.invoice', 'Invoice')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.money.col.period', 'Period')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.business.bundle.term', 'Term')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.money.col.amount', 'Amount')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.business.bundle.payment', 'Payment')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-line)]">
              {data.bundles.map((b) => (
                <tr key={b.id}>
                  <th scope="row" className={`${td} font-medium tabular-nums`}>
                    {b.invoice ? <span dir="ltr">{`#${b.invoice.number}`}</span> : '—'}
                  </th>
                  <td className={td}>
                    {t('ops.money.period', '{from} to {to}', {
                      from: isolate(dateWord(b.startsOn)),
                      to: isolate(dateWord(b.endsOn)),
                    })}
                  </td>
                  <td className={td}>{months(b.termMonths)}</td>
                  <td className={`${td} tabular-nums`}>
                    {b.invoice ? money$(b.invoice.amountMinor, b.invoice.currency) : '—'}
                  </td>
                  <td className={td}>
                    <Badge variant={paymentStateTone(b.paymentState)}>
                      {paymentStateWord(b.paymentState)}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </ScrollTable>
        )}
        <RecordBundle key={`record-${data.bundles.length}`} data={data} onDone={onChanged} />
      </Section>

      {due.length > 0 ? (
        <Section title={t('ops.money.due', 'Waiting for payment')}>
          <ul className="flex flex-col divide-y divide-[var(--color-line)]">
            {due.map((b) => (
              <DueBundle key={b.id} businessId={id} bundle={b} data={data} onDone={onChanged} />
            ))}
          </ul>
        </Section>
      ) : null}

      {data.links.length > 0 ? (
        <Section title={t('ops.money.links', 'Payment links')}>
          <ScrollTable caption={t('ops.money.links', 'Payment links')}>
            <thead>
              <tr className="border-b border-[var(--color-line)]">
                <th scope="col" className={th}>
                  {t('ops.money.col.made', 'Made')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.money.col.provider', 'Provider')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.money.col.amount', 'Amount')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.money.col.state', 'State')}
                </th>
                <th scope="col" className={th}>
                  {t('ops.money.col.page', 'Payment page')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-line)]">
              {data.links.map((l) => (
                <tr key={l.id}>
                  <th scope="row" className={`${td} font-normal`}>
                    <time dateTime={l.createdAt}>{dateTimeWord(l.createdAt)}</time>
                  </th>
                  <td className={td}>{providerWord(l.provider)}</td>
                  <td className={`${td} tabular-nums`}>{money$(l.amountMinor, l.currency)}</td>
                  <td className={td}>
                    <Badge variant={linkStateTone(l.state)}>{linkStateWord(l.state)}</Badge>
                  </td>
                  <td className={td}>
                    {l.state === 'open' && l.url ? (
                      <NewTabLink href={l.url}>
                        {t('ops.money.link.openPage', 'Open the payment page')}
                      </NewTabLink>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </ScrollTable>
        </Section>
      ) : null}

      <Renewal
        key={`renewal-${data.bundles.length}-${data.renewal?.state ?? 'none'}`}
        data={data}
        onDone={onChanged}
      />

      <Section title={t('ops.money.issues', 'Payments that need a look')}>
        <PaymentIssueList items={data.attention} onCleared={onChanged} showBusiness={false} />
      </Section>
    </>
  );
}

function DueBundle({
  businessId,
  bundle,
  data,
  onDone,
}: {
  businessId: string;
  bundle: PanelBundle;
  data: BusinessBilling;
  onDone: () => void;
}) {
  const link = openLinkOf(data, bundle.id);
  const amount = bundle.invoice ? money$(bundle.invoice.amountMinor, bundle.invoice.currency) : '';
  return (
    <li className="flex flex-col gap-3 py-3">
      <span className="text-[length:var(--text-sm)]">
        {t('ops.money.due.line', 'Invoice {number}, {amount}, for {from} to {to}.', {
          number: isolate(`#${bundle.invoice?.number ?? ''}`),
          amount: isolate(amount),
          from: isolate(dateWord(bundle.startsOn)),
          to: isolate(dateWord(bundle.endsOn)),
        })}
      </span>
      <div className="flex flex-wrap gap-3">
        <MoneyAction
          label={t('ops.money.pay.record', 'Record the payment')}
          doLabel={t('ops.money.pay.recordDo', 'Record payment')}
          busyLabel={t('ops.money.saving', 'Saving…')}
          reasons="payment"
          body={bundle.id}
          preview={async (why) => {
            await money.recordPayment(businessId, { ...why, bundleId: bundle.id, confirm: false });
            return t(
              'ops.money.pay.preview',
              'This records invoice {number} as paid. The invoice itself does not change.',
              {
                number: isolate(`#${bundle.invoice?.number ?? ''}`),
              },
            );
          }}
          run={async (why) => {
            await money.recordPayment(businessId, { ...why, bundleId: bundle.id, confirm: true });
            return t('ops.money.pay.done', 'Payment recorded for invoice {number}.', {
              number: isolate(`#${bundle.invoice?.number ?? ''}`),
            });
          }}
          onDone={onDone}
        />
        {link ? (
          <p className="self-center text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.money.link.has', 'Payment link: {state}.', { state: isolate(linkStateWord(link.state)) })}
          </p>
        ) : (
          <MoneyAction
            label={t('ops.money.link.send', 'Send a payment link')}
            doLabel={t('ops.money.link.sendDo', 'Send link')}
            busyLabel={t('ops.money.sending', 'Sending…')}
            reasons="link"
            run={async (why) => {
              const r = await money.sendLink(businessId, { ...why, bundleId: bundle.id });
              return t(
                'ops.money.link.sent',
                'The payment link is being made at {provider}. It shows here when it is ready.',
                {
                  provider: isolate(providerWord(r.provider)),
                },
              );
            }}
            onDone={onDone}
          />
        )}
      </div>
    </li>
  );
}

function RecordBundle({ data, onDone }: { data: BusinessBilling; onDone: () => void }) {
  const [term, setTerm] = useState('');
  const [startsOn, setStartsOn] = useState(() => nextStart(data.bundles));
  const [currency, setCurrency] = useState(data.currency ?? '');
  const [amount, setAmount] = useState('');
  const [paid, setPaid] = useState(false);
  const [replaces, setReplaces] = useState('');
  const fix = correctable(data.bundles);

  const check = (): FieldErrors => {
    const e: FieldErrors = {};
    if (!term) e.termMonths = 'required';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startsOn)) e.startsOn = startsOn ? 'format' : 'required';
    const cur = currency.trim().toUpperCase();
    if (!CURRENCY.test(cur)) e.currency = cur ? 'format' : 'required';
    else if (parseAmount(amount, cur) === null) e.amountMinor = amount ? 'format' : 'required';
    return e;
  };
  const body = (confirm: boolean) => {
    const cur = currency.trim().toUpperCase();
    return {
      termMonths: Number(term),
      startsOn,
      amountMinor: parseAmount(amount, cur) as number,
      currency: cur,
      paid,
      ...(replaces ? { replacesBundleId: replaces } : {}),
      confirm,
    };
  };

  return (
    <MoneyAction
      label={t('ops.money.bundle.record', 'Record a bundle')}
      doLabel={t('ops.money.bundle.recordDo', 'Record bundle')}
      busyLabel={t('ops.money.saving', 'Saving…')}
      reasons="bundle"
      body={{ term, startsOn, currency, amount, paid, replaces }}
      check={check}
      fields={(errors, clear) => {
        const w = (f: string) => (errors[f] ? moneyFieldWord(f, errors[f] as string) : undefined);
        return (
          <>
            <div data-field="termMonths">
              <LabelledSelect
                label={t('ops.business.bundle.term', 'Term')}
                selectedKey={term || null}
                onChange={(v) => {
                  setTerm(v);
                  clear('termMonths');
                }}
                error={w('termMonths')}
                isRequired
              >
                {TERMS.map((n) => (
                  <SelectItem key={n} id={String(n)}>
                    {months(n)}
                  </SelectItem>
                ))}
              </LabelledSelect>
            </div>
            <div data-field="startsOn">
              <FormField
                name="startsOn"
                label={t('ops.money.bundle.starts', 'First day')}
                value={startsOn}
                onChange={(v) => {
                  setStartsOn(v);
                  clear('startsOn');
                }}
                error={w('startsOn')}
                isRequired
                validationBehavior="aria"
              >
                <Input type="date" dir="ltr" />
              </FormField>
            </div>
            <div data-field="amountMinor">
              <FormField
                name="amount"
                label={t('ops.money.bundle.amount', 'Amount agreed')}
                description={t('ops.money.bundle.amountHelp', 'In the currency, like 1200.00.')}
                value={amount}
                onChange={(v) => {
                  setAmount(v);
                  clear('amountMinor');
                }}
                error={w('amountMinor')}
                isRequired
                validationBehavior="aria"
              >
                <Input inputMode="decimal" dir="ltr" autoComplete="off" />
              </FormField>
            </div>
            <div data-field="currency">
              <FormField
                name="currency"
                label={t('ops.money.bundle.currency', 'Currency')}
                value={currency}
                onChange={(v) => {
                  setCurrency(v.toUpperCase());
                  clear('currency');
                }}
                error={w('currency')}
                isRequired
                validationBehavior="aria"
              >
                <Input dir="ltr" autoComplete="off" maxLength={3} spellCheck={false} />
              </FormField>
            </div>
            {fix.length > 0 ? (
              <div data-field="replacesBundleId">
                <LabelledSelect
                  label={t('ops.money.bundle.corrects', 'Corrects (optional)')}
                  description={t(
                    'ops.money.bundle.correctsHelp',
                    'Pick the entry this one replaces. The old entry and its invoice stay, marked as replaced.',
                  )}
                  selectedKey={replaces || 'none'}
                  onChange={(v) => setReplaces(v === 'none' ? '' : v)}
                >
                  {[
                    <SelectItem key="none" id="none">
                      {t('ops.money.bundle.notCorrection', 'Nothing: a new bundle')}
                    </SelectItem>,
                    ...fix.map((b) => (
                      <SelectItem key={b.id} id={b.id}>
                        {t('ops.money.bundle.option', 'Invoice {number}, from {from}', {
                          number: isolate(`#${b.invoice?.number ?? ''}`),
                          from: isolate(dateWord(b.startsOn)),
                        })}
                      </SelectItem>
                    )),
                  ]}
                </LabelledSelect>
              </div>
            ) : null}
            <div className="self-end">
              <Checkbox isSelected={paid} onChange={setPaid}>
                {t('ops.money.bundle.paid', 'The payment has been received')}
              </Checkbox>
            </div>
          </>
        );
      }}
      preview={async (why) => {
        const r = await money.recordBundle(data.businessId, { ...why, ...body(false) });
        return t(
          'ops.money.bundle.preview',
          'This records {term} from {from} to {to} for {amount}, {paid}, and issues the next invoice number.',
          {
            term: isolate(months(r.termMonths)),
            from: isolate(dateWord(r.startsOn)),
            to: isolate(dateWord(r.endsOn)),
            amount: isolate(money$(body(false).amountMinor, body(false).currency)),
            paid: isolate(paymentStateWord(r.paymentState)),
          },
        );
      }}
      run={async (why) => {
        const r = await money.recordBundle(data.businessId, { ...why, ...body(true) });
        return t('ops.money.bundle.done', 'Bundle recorded. Invoice {number} was issued.', {
          number: isolate(`#${r.invoiceNumber ?? ''}`),
        });
      }}
      onDone={onDone}
    />
  );
}

function ChooseProvider({
  businessId,
  current,
  onDone,
}: {
  businessId: string;
  current: ProviderName | null;
  onDone: () => void;
}) {
  const [provider, setProvider] = useState<string>('');
  return (
    <MoneyAction
      label={t('ops.money.provider.change', 'Change the provider')}
      doLabel={t('ops.money.provider.changeDo', 'Change provider')}
      busyLabel={t('ops.money.saving', 'Saving…')}
      reasons="provider"
      body={provider}
      check={(): FieldErrors => (provider ? {} : { provider: 'required' })}
      fields={(errors, clear) => (
        <div data-field="provider">
          <LabelledSelect
            label={t('ops.money.col.provider', 'Provider')}
            selectedKey={provider || null}
            onChange={(v) => {
              setProvider(v);
              clear('provider');
            }}
            error={errors.provider ? moneyFieldWord('provider', errors.provider) : undefined}
            isRequired
          >
            {(['razorpay', 'stripe'] as const)
              .filter((p) => p !== current)
              .map((p) => (
                <SelectItem key={p} id={p}>
                  {providerWord(p)}
                </SelectItem>
              ))}
          </LabelledSelect>
        </div>
      )}
      run={async (why) => {
        const r = await money.setProvider(businessId, { ...why, provider: provider as ProviderName });
        return t('ops.money.provider.changed', 'This business now pays through {name}.', {
          name: isolate(providerWord(r.provider)),
        });
      }}
      onDone={onDone}
    />
  );
}

function Renewal({ data, onDone }: { data: BusinessBilling; onDone: () => void }) {
  const live = renewalLive(data);
  const latest = correctable(data.bundles)[0];
  const [term, setTerm] = useState(latest ? String(latest.termMonths) : '');
  const cur = data.currency ?? '';
  const [amount, setAmount] = useState(latest?.invoice ? minorToInput(latest.invoice.amountMinor, cur) : '');
  const r = data.renewal;
  return (
    <Section title={t('ops.money.renewal', 'Automatic renewal')}>
      <p className="flex flex-wrap items-center gap-2 text-[length:var(--text-sm)]">
        <span>{t('ops.money.renewal.state', 'State:')}</span>
        <Badge variant={r ? renewalTone(r.state) : 'secondary'}>
          {r ? renewalStateWord(r.state) : t('ops.money.renewal.never', 'Never turned on')}
        </Badge>
        {r && live ? (
          <span className="text-[var(--color-muted)]">
            {t('ops.money.renewal.terms', '{term} for {amount}, through {provider}.', {
              term: isolate(months(r.termMonths)),
              amount: isolate(money$(r.amountMinor, r.currency)),
              provider: isolate(providerWord(r.provider)),
            })}
          </span>
        ) : null}
      </p>
      {r?.state === 'awaiting_customer' && r.url ? (
        <p className="text-[length:var(--text-sm)]">
          <NewTabLink href={r.url}>
            {t('ops.money.renewal.page', 'The page where the business agrees')}
          </NewTabLink>
        </p>
      ) : null}
      {live ? (
        <MoneyAction
          label={t('ops.money.renewal.stop', 'Turn off automatic renewal')}
          doLabel={t('ops.money.renewal.stopDo', 'Turn off')}
          busyLabel={t('ops.money.saving', 'Saving…')}
          reasons="renewal"
          run={async (why) => {
            await money.stopRenewal(data.businessId, why);
            return t(
              'ops.money.renewal.stopped',
              'Automatic renewal is being turned off. No further charge is made.',
            );
          }}
          onDone={onDone}
        />
      ) : r?.state === 'cancel_requested' ? null : (
        <MoneyAction
          label={t('ops.money.renewal.start', 'Turn on automatic renewal')}
          doLabel={t('ops.money.renewal.startDo', 'Turn on')}
          busyLabel={t('ops.money.saving', 'Saving…')}
          reasons="renewal"
          body={{ term, amount }}
          preview={async () =>
            t(
              'ops.money.renewal.preview',
              'This charges {amount} every {term} through {provider}, once the business agrees on the provider’s page.',
              {
                amount: isolate(money$(parseAmount(amount, cur) as number, cur)),
                term: isolate(months(Number(term))),
                // with none chosen, the one the server picks from the billing currency (online.ts: INR is Razorpay, else Stripe)
                provider: isolate(
                  providerWord(data.provider?.name ?? (cur === 'INR' ? 'razorpay' : 'stripe')),
                ),
              },
            )
          }
          check={() => {
            const e: FieldErrors = {};
            if (!term) e.termMonths = 'required';
            if (!CURRENCY.test(cur)) e.amountMinor = 'format';
            else if (parseAmount(amount, cur) === null) e.amountMinor = amount ? 'format' : 'required';
            return e;
          }}
          fields={(errors, clear) => {
            const w = (f: string) => (errors[f] ? moneyFieldWord(f, errors[f] as string) : undefined);
            return (
              <>
                <div data-field="termMonths">
                  <LabelledSelect
                    label={t('ops.business.bundle.term', 'Term')}
                    selectedKey={term || null}
                    onChange={(v) => {
                      setTerm(v);
                      clear('termMonths');
                    }}
                    error={w('termMonths')}
                    isRequired
                  >
                    {TERMS.map((n) => (
                      <SelectItem key={n} id={String(n)}>
                        {months(n)}
                      </SelectItem>
                    ))}
                  </LabelledSelect>
                </div>
                <div data-field="amountMinor">
                  <FormField
                    name="amount"
                    label={t('ops.money.renewal.amount', 'Amount each term ({currency})', {
                      currency: cur || '—',
                    })}
                    value={amount}
                    onChange={(v) => {
                      setAmount(v);
                      clear('amountMinor');
                    }}
                    error={w('amountMinor')}
                    isRequired
                    validationBehavior="aria"
                  >
                    <Input inputMode="decimal" dir="ltr" autoComplete="off" />
                  </FormField>
                </div>
              </>
            );
          }}
          run={async (why) => {
            const res = await money.startRenewal(data.businessId, {
              ...why,
              termMonths: Number(term),
              amountMinor: parseAmount(amount, cur) as number,
              currency: cur,
            });
            return res.state === 'requested'
              ? t(
                  'ops.money.renewal.started',
                  'Automatic renewal is being set up. The business agrees on the provider’s page.',
                )
              : '';
          }}
          onDone={onDone}
        />
      )}
    </Section>
  );
}

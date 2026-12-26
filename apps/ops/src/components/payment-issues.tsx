// Open payment matters (M17-13; PADR-097 amendment 1): a failed automatic charge, a wrong amount, a double payment. They are
// part of "Needs a decision": every role reads them, owner and billing mark one dealt with (a reason, never deleted). Used on
// the Money page and on a business's billing panel; Home (M17-09) can show it as it is: <PaymentIssues />.

import { money, type PaymentIssue } from '@ops/api/money';
import { MoneyAction, MoneyResults } from '@ops/components/money-action';
import { dateTimeWord } from '@ops/lib/business-words';
import { isolate } from '@ops/lib/money';
import { issueWord, moneyProblemWords, providerWord } from '@ops/lib/money-words';
import { t } from '@ops/lib/t';
import { session } from '@ops/session/store';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';

export function PaymentIssueList({
  items,
  onCleared,
  showBusiness,
}: {
  items: PaymentIssue[];
  onCleared: () => void;
  showBusiness: boolean;
}) {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const canClear = me?.role === 'owner' || me?.role === 'billing';
  if (items.length === 0)
    return (
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t('ops.money.issues.none', 'No payment needs a look.')}
      </p>
    );
  return (
    <ul className="flex flex-col divide-y divide-[var(--color-line)]">
      {items.map((i) => (
        <li key={i.id} className="flex flex-col gap-2 py-3">
          <span className="font-medium">{issueWord(i.reason)}</span>
          <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {showBusiness ? (
              <>
                <Link
                  to={`/businesses/${i.businessId}`}
                  className="text-[var(--color-accent)] underline underline-offset-4"
                >
                  {i.businessName ?? t('ops.money.issues.business', 'Open the business')}
                </Link>
                {' · '}
              </>
            ) : null}
            {providerWord(i.provider)}
            {' · '}
            <bdi>
              <time dateTime={i.createdAt}>{dateTimeWord(i.createdAt)}</time>
            </bdi>
          </span>
          {canClear ? (
            <MoneyAction
              label={t('ops.money.issues.clear', 'Mark as dealt with')}
              doLabel={t('ops.money.issues.clearDo', 'Mark as dealt with')}
              busyLabel={t('ops.money.saving', 'Saving…')}
              reasons="clear"
              run={async (why) => {
                await money.clearIssue(i.id, why);
                return t('ops.money.issues.cleared', 'Marked as dealt with: {what}.', {
                  what: isolate(issueWord(i.reason)),
                });
              }}
              onDone={onCleared}
            />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** Every business's open payment matters, loaded on its own (the Money page; Home can use it as it is). */
export function PaymentIssues() {
  const [items, setItems] = useState<PaymentIssue[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt reloads
  useEffect(() => {
    let live = true;
    money.issues().then(
      (r) => live && setItems(r.items),
      (e) => live && setFailure(moneyProblemWords(e)),
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  if (failure)
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {failure}
        </p>
        <Button
          variant="outline"
          size="sm"
          onPress={() => {
            setFailure(null);
            setItems(null);
            setAttempt((n) => n + 1);
          }}
        >
          {t('ops.money.retry', 'Try again')}
        </Button>
      </div>
    );
  if (items === null)
    return (
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t('ops.money.loading', 'Loading…')}
      </p>
    );
  return (
    <MoneyResults>
      <PaymentIssueList items={items} onCleared={() => setAttempt((n) => n + 1)} showBusiness />
    </MoneyResults>
  );
}

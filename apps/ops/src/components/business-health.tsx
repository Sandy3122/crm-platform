// The health section of a business's page (M17-19): what is in trouble in this business, counts and ages only, with a link
// to System health. Owner and support (the page loads it only for them); loaded on first visit.

import { health, type OneBusinessHealth } from '@ops/api/health';
import { HealthSignals } from '@ops/components/health-signals';
import { dateTimeWord } from '@ops/lib/business-words';
import { inTrouble } from '@ops/lib/health-words';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';

type Load =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: OneBusinessHealth };

export default function BusinessHealthPanel({ businessId }: { businessId: string }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const failure = useRef<HTMLParagraphElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const id = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again
  useEffect(() => {
    let live = true;
    setLoad({ kind: 'loading' });
    health.business(businessId).then(
      (data) => live && setLoad({ kind: 'ready', data }),
      (e) => live && setLoad({ kind: 'error', message: problemWords(e) }),
    );
    return () => {
      live = false;
    };
  }, [businessId, attempt]);

  // a failure takes the focus; after Try again the result does
  useEffect(() => {
    if (load.kind === 'error') failure.current?.focus();
    else if (load.kind === 'ready' && attempt > 0) result.current?.focus();
  }, [load, attempt]);

  const trouble = load.kind === 'ready' ? inTrouble(load.data.signals) : [];
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={id} className="text-[length:var(--text-lg)] font-medium">
          {t('ops.health.section', 'System health')}
        </h2>
        <Link
          to="/health"
          className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
        >
          {t('ops.health.openPage', 'Open System health')}
        </Link>
      </div>
      {load.kind === 'loading' ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" aria-live="polite">
          {t('ops.health.loading', 'Checking…')}
        </p>
      ) : load.kind === 'error' ? (
        <div className="flex flex-wrap items-center gap-3">
          <p
            ref={failure}
            tabIndex={-1}
            role="alert"
            className="text-[length:var(--text-sm)] text-[var(--color-danger)] outline-none"
          >
            {load.message}
          </p>
          <Button variant="outline" size="sm" onPress={() => setAttempt((n) => n + 1)}>
            {t('ops.health.retry', 'Try again')}
          </Button>
        </div>
      ) : (
        <div ref={result} tabIndex={-1} role="status" className="flex flex-col gap-2 outline-none">
          {trouble.length === 0 ? (
            <p className="text-[var(--color-ink)]">
              {t('ops.health.business.clear', 'Nothing needs a look.')}
            </p>
          ) : (
            <HealthSignals signals={trouble} />
          )}
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t('ops.health.checkedAt', 'Checked at {time}', {
              time: `\u2068${dateTimeWord(load.data.checkedAt)}\u2069`,
            })}
          </p>
        </div>
      )}
    </section>
  );
}

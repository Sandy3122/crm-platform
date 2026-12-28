// System health (M17-19): what is in trouble across the platform, in total and per business: failed and stuck background
// tasks, failing partner deliveries, broken connections and held messages. Counts and ages only; each business links to
// its page (its id in the address, never its name). Owner and support; a typed address by billing shows the no-permission
// state. Loaded on first visit (the console's bundle stays small).

import { type HealthEntry, health, type SystemHealth } from '@ops/api/health';
import { AgeOf, HealthSignals } from '@ops/components/health-signals';
import { PageStates } from '@ops/components/page-states';
import { stateTone } from '@ops/lib/business-filters';
import { dateTimeWord, stateWord } from '@ops/lib/business-words';
import { AREA_OF, AREAS, areaWord, healthLabel, troubleCount } from '@ops/lib/health-words';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { HeartPulse } from 'lucide-react';
import { type RefObject, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';

const th = 'px-3 py-2 text-start font-medium text-[var(--color-muted)] whitespace-nowrap';
const td = 'px-3 py-2 text-start align-top';
const region =
  'max-w-full overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]';

type Load = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; data: SystemHealth };

/** The totals, one row group per part of the platform. */
function Totals({ totals, captionId }: { totals: HealthEntry[]; captionId: string }) {
  return (
    <section
      aria-labelledby={captionId}
      className={region}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
      tabIndex={0}
    >
      <table className="w-full text-[length:var(--text-sm)]">
        <thead>
          <tr className="border-b border-[var(--color-line)]">
            <th scope="col" className={th}>
              {t('ops.health.col.what', 'What')}
            </th>
            <th scope="col" className={th}>
              {t('ops.health.col.count', 'How many')}
            </th>
            <th scope="col" className={th}>
              {t('ops.health.col.since', 'Since')}
            </th>
          </tr>
        </thead>
        {AREAS.map((area) => (
          <tbody key={area} className="border-b border-[var(--color-line)] last:border-b-0">
            <tr>
              <th
                scope="rowgroup"
                colSpan={3}
                className="px-3 pt-3 pb-1 text-start font-semibold text-[var(--color-ink)]"
              >
                {areaWord(area)}
              </th>
            </tr>
            {totals
              .filter((e) => AREA_OF[e.code] === area)
              .map((e) => (
                <tr key={e.code}>
                  <th scope="row" className={`${td} font-normal`}>
                    {healthLabel(e.code)}
                  </th>
                  <td className={`${td} tabular-nums`}>
                    {e.count > 0 ? (
                      <Badge variant="warning">{e.count}</Badge>
                    ) : (
                      <span className="text-[var(--color-muted)]">0</span>
                    )}
                  </td>
                  <td className={td}>
                    {e.count > 0 && e.oldestSeconds !== null ? (
                      <AgeOf code={e.code} seconds={e.oldestSeconds} />
                    ) : (
                      <>
                        <span aria-hidden="true" className="text-[var(--color-muted)]">
                          —
                        </span>
                        <span className="sr-only">{t('ops.health.none', 'none')}</span>
                      </>
                    )}
                  </td>
                </tr>
              ))}
          </tbody>
        ))}
      </table>
    </section>
  );
}

export default function HealthPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'health');
  useTitle(t('ops.menu.health', 'System health'));
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const result = useRef<HTMLParagraphElement>(null);
  const failure = useRef<HTMLDivElement>(null);
  const totalsId = useId();
  const listId = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Check again
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    setBusy(true);
    // Try again after a failure shows the loading state again (Check again keeps the last answer, marked busy)
    setLoad((l) => (l.kind === 'error' ? { kind: 'loading' } : l));
    health.system().then(
      (data) => {
        if (!live) return;
        setLoad({ kind: 'ready', data });
        setBusy(false);
      },
      (e) => {
        if (!live) return;
        setLoad({ kind: 'error', message: problemWords(e) });
        setBusy(false);
      },
    );
    return () => {
      live = false;
    };
  }, [allowed, attempt]);

  // after a check the result line gets the focus (a screen reader hears it); a failure moves the focus to the error
  useEffect(() => {
    if (load.kind === 'error') failure.current?.focus();
    else if (load.kind === 'ready' && attempt > 0) result.current?.focus();
  }, [load, attempt]);

  const heading = (
    <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
      {t('ops.menu.health', 'System health')}
    </h1>
  );
  if (!allowed)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {heading}
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {heading}
        {load.kind === 'ready' ? (
          <Button
            variant="outline"
            aria-disabled={busy || undefined}
            onPress={() => {
              if (!busy) setAttempt((n) => n + 1);
            }}
          >
            {busy ? t('ops.health.checking', 'Checking…') : t('ops.health.again', 'Check again')}
          </Button>
        ) : null}
      </div>
      <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t(
          'ops.health.intro',
          'Counts and ages only. Open a business to see where it stands; nothing here shows a customer, a message or a payload.',
        )}
      </p>

      {load.kind === 'loading' ? (
        <PageStates state={{ kind: 'loading' }} />
      ) : load.kind === 'error' ? (
        <div ref={failure} tabIndex={-1} className="outline-none">
          <PageStates
            state={{ kind: 'error', description: load.message, onRetry: () => setAttempt((n) => n + 1) }}
          />
        </div>
      ) : (
        <Ready data={load.data} busy={busy} result={result} totalsId={totalsId} listId={listId} />
      )}
    </div>
  );
}

function Ready({
  data,
  busy,
  result,
  totalsId,
  listId,
}: {
  data: SystemHealth;
  busy: boolean;
  result: RefObject<HTMLParagraphElement | null>;
  totalsId: string;
  listId: string;
}) {
  const count = troubleCount(data.totals);
  // a partial read never says that everything is fine
  const partial = !data.complete || data.unreadable > 0;
  const time = `\u2068${dateTimeWord(data.checkedAt)}\u2069`;
  return (
    <div className="flex flex-col gap-6" aria-busy={busy || undefined}>
      <p ref={result} tabIndex={-1} role="status" className="outline-none text-[var(--color-ink)]">
        {partial
          ? t(
              'ops.health.summaryPartial',
              '{businesses, plural, =0 {Partly checked at {time}. No business that was checked needs a look.} one {Partly checked at {time}. # business needs a look.} other {Partly checked at {time}. # businesses need a look.}}',
              { businesses: data.businesses.length, time },
            )
          : count === 0
            ? t('ops.health.allClear', 'Nothing needs a look. Checked at {time}.', { time })
            : t(
                'ops.health.summary',
                '{businesses, plural, =0 {Problems found, checked at {time}.} one {# business needs a look. Checked at {time}.} other {# businesses need a look. Checked at {time}.}}',
                { businesses: data.businesses.length, time },
              )}
      </p>

      {data.unreadable > 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-warning)]">
          {t(
            'ops.health.unreadable',
            '{count, plural, one {# business could not be read just now and is left out.} other {# businesses could not be read just now and are left out.}}',
            { count: data.unreadable },
          )}
        </p>
      ) : null}
      {data.notOpened > 0 ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-warning)]">
          {t(
            'ops.health.notOpened',
            '{count, plural, one {# more business was not checked this time.} other {# more businesses were not checked this time.}}',
            { count: data.notOpened },
          )}
        </p>
      ) : null}

      <section className="flex flex-col gap-3">
        <h2 id={totalsId} className="text-[length:var(--text-lg)] font-medium">
          {t('ops.health.totals', 'In total')}
        </h2>
        <Totals totals={data.totals} captionId={totalsId} />
      </section>

      <section className="flex flex-col gap-3">
        <h2 id={listId} className="text-[length:var(--text-lg)] font-medium">
          {t('ops.health.businesses', 'Businesses that need a look')}
        </h2>
        {data.businesses.length === 0 ? (
          <PageStates
            state={{
              kind: 'empty',
              title: partial
                ? t('ops.health.empty.partialTitle', 'No business that was checked needs a look')
                : t('ops.health.empty.title', 'Every business is running smoothly'),
              description: t(
                'ops.health.empty.description',
                'A business shows up here when one of its background tasks fails, a partner delivery or a connection breaks, or messages are held.',
              ),
              icon: <Icon icon={HeartPulse} name="HeartPulse" />,
            }}
          />
        ) : (
          <section
            aria-labelledby={listId}
            className={region}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
            tabIndex={0}
          >
            <table className="w-full text-[length:var(--text-sm)]">
              <thead>
                <tr className="border-b border-[var(--color-line)]">
                  <th scope="col" className={th}>
                    {t('ops.health.col.business', 'Business')}
                  </th>
                  <th scope="col" className={th}>
                    {t('ops.health.col.state', 'State')}
                  </th>
                  <th scope="col" className={th}>
                    {t('ops.health.col.needs', 'What needs a look')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-line)]">
                {data.businesses.map((b) => (
                  <tr key={b.id}>
                    <th scope="row" className={`${td} font-medium`}>
                      <Link
                        to={`/businesses/${b.id}`}
                        className="text-[var(--color-accent)] underline-offset-4 hover:underline"
                      >
                        {b.name}
                      </Link>
                    </th>
                    <td className={`${td} whitespace-nowrap`}>
                      <span className="flex flex-wrap gap-1">
                        <Badge variant={stateTone(b.state)}>{stateWord(b.state)}</Badge>
                        {b.mode === 'maintenance' ? (
                          <Badge variant="secondary">
                            {t('ops.business.mode.maintenance', 'Maintenance')}
                          </Badge>
                        ) : null}
                      </span>
                    </td>
                    <td className={td}>
                      <HealthSignals signals={b.signals} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </section>
    </div>
  );
}

// Settings > Workspace > Usage and plan (M11-05). API: GET /v1/usage (`usage.view`). It answers three plain questions
// for an administrator: what does my plan include, how much of it have I used this month, and what happens when I
// reach the end. Each monthly allowance is a meter with its numbers and a state in words (the bar and its colour are
// never the only signal); each capacity (locations, staff seats, tag names) is a count against its limit; WhatsApp
// volume is this month's messages by kind; the last block says who to ask for more and links to the Automations page
// where a clinic can pause what it does not need. Nothing here changes anything: raising an allowance or changing the
// plan is done by the platform operator.
//
// Designed states: loading (the generic table skeleton), error with a retry, not permitted (403), a limit that
// is over (the row, the badge and a line at the top say so, and what happens next), a cap that is not counted, and the
// time the counts were read.
import { CircleAlert } from 'lucide-react';
import { useId } from 'react';
import { Link } from 'react-router';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { formatDateOnly, formatDateTime } from '@/lib/format';
import { RecordList } from '@/records/record-states';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';
import { AUTOMATIONS_PATH, type Usage, useUsage } from './usage-data';
import {
  countOver,
  isTrouble,
  meterBounds,
  meterState,
  nextPeriod,
  percentUsed,
  splitLimits,
  type UsageLimit,
  usedOf,
} from './usage-rules';
import {
  limitHelp,
  limitName,
  monthName,
  ofWord,
  percentWord,
  planName,
  stateImpact,
  stateTone,
  stateWord,
  WHATSAPP,
} from './usage-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const LINK =
  'inline-flex h-8 items-center justify-center rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)] outline-none transition-controls duration-[var(--duration-normal)] hover:border-[color:var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

/** The native meter, painted with the design tokens. Its text twin (numbers and a state word) sits beside it. */
function Meter({
  used,
  limit,
  labelledBy,
  valueText,
  cap,
}: {
  used: number;
  limit: number;
  labelledBy: string;
  valueText: string;
  cap: boolean;
}) {
  const b = meterBounds(used, limit, cap);
  return (
    <meter
      min={b.min}
      max={b.max}
      low={b.low}
      high={b.high}
      optimum={0}
      value={b.value}
      aria-labelledby={labelledBy}
      aria-valuetext={valueText}
      className="block h-2 w-full appearance-none overflow-hidden rounded-full border-0 bg-none bg-[var(--color-line)] [&::-moz-meter-bar]:rounded-full [&::-moz-meter-bar]:bg-none [&::-webkit-meter-bar]:h-2 [&::-webkit-meter-bar]:rounded-full [&::-webkit-meter-bar]:border-0 [&::-webkit-meter-bar]:bg-none [&::-webkit-meter-bar]:bg-[var(--color-line)] [&::-webkit-meter-even-less-good-value]:bg-none [&::-webkit-meter-even-less-good-value]:bg-[var(--color-danger)] [&::-webkit-meter-optimum-value]:bg-none [&::-webkit-meter-optimum-value]:bg-[var(--color-accent)] [&::-webkit-meter-suboptimum-value]:bg-none [&::-webkit-meter-suboptimum-value]:bg-[var(--color-warning)] [&:-moz-meter-optimum::-moz-meter-bar]:bg-[var(--color-accent)] [&:-moz-meter-sub-optimum::-moz-meter-bar]:bg-[var(--color-warning)] [&:-moz-meter-sub-sub-optimum::-moz-meter-bar]:bg-[var(--color-danger)]"
    />
  );
}

function LimitRow({ limit, now }: { limit: UsageLimit; now: number }) {
  const nameId = useId();
  const used = usedOf(limit);
  const name = limitName(limit.name);
  const help = limitHelp(limit.name);
  const max = limit.effective;
  if (used === null) {
    // a cap the platform does not count per workspace: the limit is real, there is just no count to draw
    return (
      <li data-limit={limit.name} data-state="not-counted" className="flex flex-col gap-1 px-4 py-4">
        <h3 className="min-w-0 break-words font-medium text-[var(--color-ink)]">{name}</h3>
        {help ? <p className={QUIET}>{help}</p> : null}
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('usage.cap.upTo', 'Up to {limit}.', { limit: num(max) })}{' '}
          <span className="text-[var(--color-muted)]">
            {t('usage.cap.notCounted', 'This one is not counted for the whole workspace.')}
          </span>
        </p>
      </li>
    );
  }
  const state = meterState({ used, limit: max, graceEndsAt: limit.grace_ends_at, now, kind: limit.kind });
  const percent = percentUsed(used, max);
  const trouble = isTrouble(state);
  const impact = stateImpact(limit, state);
  const numbers = ofWord(used, max);
  return (
    <li
      data-limit={limit.name}
      data-state={state}
      className={`flex flex-col gap-2 px-4 py-4 ${trouble ? 'border-s-4 border-s-[var(--color-danger)] bg-[color-mix(in_srgb,var(--color-danger)_6%,transparent)]' : ''}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h3 id={nameId} className="min-w-0 break-words font-medium text-[var(--color-ink)]">
            {name}
          </h3>
          {help ? <p className={QUIET}>{help}</p> : null}
        </div>
        <Badge variant={stateTone(state)} className="shrink-0">
          {stateWord(state, limit.kind, used, max)}
        </Badge>
      </div>
      {max > 0 ? (
        <Meter used={used} limit={max} labelledBy={nameId} valueText={numbers} cap={limit.kind === 'cap'} />
      ) : null}
      <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
        <span className="font-medium tabular-nums">{numbers}</span>
        {percent !== null ? (
          <span className="text-[var(--color-muted)] tabular-nums"> ({percentWord(percent)})</span>
        ) : null}
        {limit.override !== null && limit.kind !== 'rate' ? (
          <span className="text-[var(--color-muted)]">
            {' '}
            {t('usage.override', 'The limit was set for this workspace; the plan alone gives {plan}.', {
              plan: num(limit.plan_value),
            })}
          </span>
        ) : null}
      </p>
      {impact ? <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">{impact}</p> : null}
    </li>
  );
}

function LimitList({ title, limits, now }: { title: string; limits: UsageLimit[]; now: number }) {
  return (
    <ul
      aria-label={title}
      className="divide-y divide-[var(--color-line)] overflow-hidden rounded-[var(--radius-control)] border border-[var(--color-line)]"
    >
      {limits.map((l) => (
        <LimitRow key={l.name} limit={l} now={now} />
      ))}
    </ul>
  );
}

function WhatsappVolume({ usage }: { usage: Usage }) {
  const counts = usage.whatsapp.by_category;
  const total = counts.transactional + counts.marketing + counts.service;
  return (
    <RecordSection
      stacked
      title={t('usage.whatsapp.title', 'WhatsApp messages this month')}
      description={t(
        'usage.whatsapp.description',
        'Messages WhatsApp accepted for sending, by kind. There is no limit on these here.',
      )}
    >
      {total === 0 ? (
        <p className={QUIET}>{t('usage.whatsapp.none', 'No WhatsApp messages have gone out this month.')}</p>
      ) : null}
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
        {WHATSAPP.map((c) => (
          <div key={c.key} data-category={c.key} className="min-w-0">
            <dt className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">{c.name()}</dt>
            <dd className="text-[length:var(--text-2xl)] font-semibold tabular-nums text-[var(--color-ink)]">
              {num(counts[c.key])}
            </dd>
            <dd className={QUIET}>{c.help()}</dd>
          </div>
        ))}
      </dl>
    </RecordSection>
  );
}

function Body({ usage, readAt }: { usage: Usage; readAt: number }) {
  const { allowances, caps } = splitLimits(usage.limits);
  const over = countOver(usage.limits, readAt);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <>
      {over > 0 ? (
        <p
          data-over={over}
          className="flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--color-danger)] bg-[color-mix(in_srgb,var(--color-danger)_6%,transparent)] px-4 py-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          <Icon
            icon={CircleAlert}
            name="CircleAlert"
            className="mt-0.5 size-4 shrink-0 text-[var(--color-danger)]"
          />
          <span>
            <span className="font-medium">
              {t(
                'usage.over.lead',
                '{count, plural, one {# limit has} other {# limits have}} been reached.',
                {
                  count: over,
                },
              )}
            </span>{' '}
            {t('usage.over.body', 'What that means for each one is written below it.')}
          </span>
        </p>
      ) : null}
      <RecordSection title={t('usage.plan.title', 'Your plan')} stacked>
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
          <div>
            <dt className={QUIET}>{t('usage.plan.label', 'Plan')}</dt>
            <dd className="font-medium text-[var(--color-ink)]" data-plan={usage.plan}>
              {planName(usage.plan)}
            </dd>
          </div>
          <div>
            <dt className={QUIET}>{t('usage.plan.month', 'Counting')}</dt>
            <dd className="font-medium text-[var(--color-ink)]">{monthName(usage.period)}</dd>
          </div>
          <div>
            <dt className={QUIET}>{t('usage.plan.asOf', 'Counts read at')}</dt>
            <dd className="font-medium text-[var(--color-ink)]">
              {formatDateTime(new Date(readAt).toISOString(), zone)}
            </dd>
          </div>
        </dl>
      </RecordSection>
      {allowances.length > 0 ? (
        <RecordSection
          title={t('usage.allowances.title', 'Used each month')}
          description={t('usage.allowances.description', 'These start again from zero on {date}.', {
            date: formatDateOnly(nextPeriod(usage.period)),
          })}
        >
          <LimitList
            title={t('usage.allowances.title', 'Used each month')}
            limits={allowances}
            now={readAt}
          />
        </RecordSection>
      ) : null}
      {caps.length > 0 ? (
        <RecordSection
          title={t('usage.caps.title', 'How many you can have')}
          description={t(
            'usage.caps.description',
            'At the limit you cannot add more. What you already have keeps working.',
          )}
        >
          <LimitList title={t('usage.caps.title', 'How many you can have')} limits={caps} now={readAt} />
        </RecordSection>
      ) : null}
      {allowances.length === 0 && caps.length === 0 ? (
        <p className={QUIET}>{t('usage.none', 'There are no limits to show for this plan.')}</p>
      ) : null}
      <WhatsappVolume usage={usage} />
      <RecordSection stacked title={t('usage.actions.title', 'Raising a limit')}>
        <p className="max-w-3xl text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('usage.actions.raise', 'To raise an allowance or change your plan, ask your platform operator.')}
        </p>
        <p className="max-w-3xl text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {t('usage.actions.pause', 'To use less, pause an automation you do not need.')}
        </p>
        <div>
          <Link to={AUTOMATIONS_PATH} className={LINK} data-action="automations">
            {t('usage.actions.open', 'Open automations')}
          </Link>
        </div>
      </RecordSection>
    </>
  );
}

export function Component() {
  const query = useUsage();
  return (
    <SettingsPage
      title={t('usage.title', 'Usage and plan')}
      description={t(
        'usage.description',
        'What your plan includes, how much of it you have used this month, and what happens at the limit.',
      )}
    >
      <RecordList query={query} isEmpty={false} empty={null} padded={false}>
        {query.data ? <Body usage={query.data} readAt={query.dataUpdatedAt} /> : null}
      </RecordList>
    </SettingsPage>
  );
}

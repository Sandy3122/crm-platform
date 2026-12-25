// /reports: the funnel by Location and month, the funnel by source, and the records behind each count (M7-13); then
// outcomes, the referral report, the queues and workflow runs (M7-14); then the funnel by ad, lost leads and who started
// what was done (M7-18); then the campaigns report, by campaign, source or medium (M16-09).
// The months shown are the only thing in the address (`from` and `to`, first-of-month dates, and `month`, the referral
// report's month once someone picks one). Every section loads on
// its own: one that is refused or fails says so in its own place and the others still draw. The page title is the
// route's fixed one (nav/routes.tsx), never data from the screen. No money appears anywhere on this screen.
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { RecordPage } from '@/components/patterns/record-page';
import { Input } from '@/components/ui/input';
import { ListHeader } from '@/records/display';
import { t } from '@/records/t';
import { ActivityOriginSection } from './activity-origin';
import { AttributionSection } from './attribution';
import { SourceSection } from './by-source';
import { CampaignSection } from './campaigns';
import type { CellRef } from './data';
import { CellSheet } from './drill';
import { FunnelSection } from './funnel';
import { LostSection } from './lost';
import { OutcomesSection } from './outcomes';
import { QueuesSection } from './queues';
import {
  addressParams,
  checkRange,
  fromMonthInput,
  type MonthRange,
  type RangeProblem,
  rangeFromParams,
  referralMonthFromParams,
  toMonthInput,
} from './range';
import { ReferralSection } from './referrals';
import { rangeProblemWord, reportsIntro } from './words';
import { WorkflowsSection } from './workflows';

export function Component() {
  const [params, setParams] = useSearchParams();
  // the clock is read once: the default range does not move under a person who is reading
  const [now] = useState(() => new Date());
  const range = rangeFromParams(params, now);
  const [cell, setCell] = useState<CellRef | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);

  const referralMonth = referralMonthFromParams(params, now);

  // the address is rebuilt with `from`, `to` and `month` only: any other key is dropped (addressParams)
  const apply = (next: MonthRange) => {
    if (next.from === range.from && next.to === range.to && params.get('from') && params.get('to')) return;
    setParams(addressParams(params, { from: next.from, to: next.to }), { replace: true });
  };
  const applyMonth = (month: string) => {
    if (month === referralMonth && params.get('month')) return;
    setParams(addressParams(params, { month }), { replace: true });
  };

  return (
    <RecordPage className="@container">
      <ListHeader title={t('reports.title', 'Reports')} description={reportsIntro()} />
      <RangeControl range={range} onApply={apply} />
      <div className="flex flex-col gap-6">
        <FunnelSection
          range={range}
          onOpen={(next, from) => {
            trigger.current = from;
            setCell(next);
            setSheetOpen(true);
          }}
        />
        <SourceSection range={range} />
        <CampaignSection range={range} />
        <AttributionSection range={range} />
        <OutcomesSection range={range} />
        <LostSection range={range} />
        <ReferralSection month={referralMonth} now={now} onMonth={applyMonth} />
        <QueuesSection />
        <WorkflowsSection range={range} />
        <ActivityOriginSection range={range} />
      </div>
      <CellSheet
        cell={cell}
        isOpen={sheetOpen}
        onOpenChange={(open) => {
          setSheetOpen(open);
          // put focus back on the count that opened the sheet
          if (!open) window.setTimeout(() => trigger.current?.isConnected && trigger.current.focus(), 0);
        }}
      />
    </RecordPage>
  );
}

const LABEL = 'text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]';

/** Two month fields. A range that is not valid says why and keeps the last valid one on screen. */
function RangeControl({ range, onApply }: { range: MonthRange; onApply: (range: MonthRange) => void }) {
  const [from, setFrom] = useState(toMonthInput(range.from));
  const [to, setTo] = useState(toMonthInput(range.to));
  const [problem, setProblem] = useState<RangeProblem | null>(null);
  useEffect(() => {
    setFrom(toMonthInput(range.from));
    setTo(toMonthInput(range.to));
    setProblem(null);
  }, [range.from, range.to]);

  // A value is judged once both fields hold a whole month. While one is still being typed (a browser whose month field
  // is a plain text box sends every keystroke) nothing is said; leaving a field that is not a whole month says so.
  const change = (nextFrom: string, nextTo: string) => {
    setFrom(nextFrom);
    setTo(nextTo);
    const a = fromMonthInput(nextFrom);
    const b = fromMonthInput(nextTo);
    if (!a || !b) return;
    const bad = checkRange(a, b);
    setProblem(bad);
    if (!bad) onApply({ from: a, to: b });
  };
  const leave = () => {
    if (!fromMonthInput(from) || !fromMonthInput(to)) setProblem('invalid');
  };
  const describedBy = problem ? 'reports-range-problem reports-range-hint' : 'reports-range-hint';

  return (
    <form
      className="flex flex-col gap-2"
      aria-label={t('reports.range.title', 'Months shown')}
      onSubmit={(e) => e.preventDefault()}
    >
      <div className="flex flex-col gap-3 @md:flex-row @md:items-end">
        <div className="flex flex-col gap-1">
          <label htmlFor="reports-from" className={LABEL}>
            {t('reports.range.from', 'From month')}
          </label>
          <Input
            id="reports-from"
            type="month"
            value={from}
            placeholder={t('reports.range.placeholder', 'YYYY-MM')}
            aria-invalid={problem !== null || undefined}
            aria-describedby={describedBy}
            className="w-full @md:w-44 aria-[invalid=true]:border-[color:var(--color-danger)]"
            onChange={(e) => change(e.target.value, to)}
            onBlur={leave}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="reports-to" className={LABEL}>
            {t('reports.range.to', 'To month')}
          </label>
          <Input
            id="reports-to"
            type="month"
            value={to}
            placeholder={t('reports.range.placeholder', 'YYYY-MM')}
            aria-invalid={problem !== null || undefined}
            aria-describedby={describedBy}
            className="w-full @md:w-44 aria-[invalid=true]:border-[color:var(--color-danger)]"
            onChange={(e) => change(from, e.target.value)}
            onBlur={leave}
          />
        </div>
      </div>
      {problem ? (
        <p
          id="reports-range-problem"
          role="alert"
          className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          {rangeProblemWord(problem)}
        </p>
      ) : null}
      <p id="reports-range-hint" className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
        {t('reports.range.hint', 'Up to 36 months.')}
      </p>
    </form>
  );
}

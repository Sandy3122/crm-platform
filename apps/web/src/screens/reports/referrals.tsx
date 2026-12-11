// The referral report: one month, a row per referrer, the steps split new and existing. A finished month can be closed:
// that freezes it, and later changes to it appear as +1 / -1 lines in the next open month (listed under the table).
// The answer names a referrer only when the viewer may read that referrer's Contact; an id is never shown as a name, so
// every other referrer is numbered within the report ("Referrer 2"). Named referrers come first, by name. The Close
// button is shown for a finished, open month to everyone who can read the report: the browser has no permissions source
// (see settings/unite.tsx), so a refusal is shown in the dialog in words and the month stays open. No money appears here.
import { i18n } from '@lingui/core';
import { Lock } from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import { isForbidden } from '@/api/errors';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { type ReferralData, useReferralReport } from './data';
import { isolated } from './isolated';
import { NothingComputed, ReportBody, TableRegion } from './parts';
import { fromMonthInput, isFinishedMonth, monthOf, toMonthInput } from './range';
import { STEPS, type Step } from './rows';
import {
  type AdjustmentView,
  orderAdjustments,
  orderReferralRows,
  PATIENT_KINDS,
  type ReferralRowView,
  referrerNames,
  referrerNumbers,
} from './rows-more';
import { monthLabel, stepWord } from './words';
import { changeWord, kindWord, noReferrerWord, referrerWord } from './words-more';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const LABEL = 'text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]';

const stepCounts = (row: ReferralRowView, step: Step) => (step === 'enquiries' ? row.enquiries : row[step]);

export function ReferralSection({
  month,
  now,
  onMonth,
}: {
  month: string;
  now: Date;
  onMonth: (month: string) => void;
}) {
  const query = useReferralReport(month);
  const data: ReferralData | undefined = query.data;
  const input = useRef<HTMLInputElement>(null);
  const [confirming, setConfirming] = useState(false);
  const finished = isFinishedMonth(month, now);
  const closed = data?.closed === true;

  // a 403 says what to do next, under the server's own message
  const [refused, setRefused] = useState(false);
  const write = useWrite<Record<string, never>, { month: string; closed: boolean }>({
    resource: 'reports',
    recordId: month,
    precondition: 'none',
    place: () => null,
    messageFor: (error) => {
      setRefused(isForbidden(error));
      return null;
    },
    send: (_body, h) =>
      api().POST('/v1/reports/referrals/{month}/close', {
        params: { path: { month }, header: { 'Idempotency-Key': h.idempotencyKey } },
      }),
  });

  const close = async () => {
    const done = await write.submit({});
    if (done) {
      write.reset();
      setConfirming(false);
      toast(
        done.closed
          ? t('reports.referrals.closed.done', '{month} is closed', { month: monthLabel(month) })
          : t('reports.referrals.closed.already', '{month} was already closed', { month: monthLabel(month) }),
      );
    }
  };

  return (
    <DashboardSection
      title={t('reports.referrals.title', 'Referral report')}
      subtitle={t('reports.referrals.subtitle', 'Where each {lead} came from, by referrer, for one month.', {
        lead: lower(entityLabel('inquiry', 'one')),
      })}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <MonthControl month={month} now={now} onMonth={onMonth} inputRef={input} />
        {data && closed ? (
          <Badge variant="success" className="gap-1 self-center" data-state-badge="closed">
            <Icon icon={Lock} name="Lock" className="size-3" />
            {t('reports.referrals.closed', 'Closed')}
          </Badge>
        ) : null}
        {data && !closed && finished ? (
          <Button
            variant="outline"
            onPress={() => {
              write.reset();
              setRefused(false);
              setConfirming(true);
            }}
          >
            {t('reports.referrals.close.open', 'Close this month')}
          </Button>
        ) : null}
      </div>
      {data ? (
        <p className="mb-3 text-[length:var(--text-xs)] text-[var(--color-muted)]">
          {closed
            ? t(
                'reports.referrals.note.closed',
                'This month is closed and frozen. Later changes to it appear as lines in the next open month.',
              )
            : finished
              ? t(
                  'reports.referrals.note.open',
                  'This month is over but not closed. Closing it freezes these numbers.',
                )
              : t(
                  'reports.referrals.note.running',
                  'This month is still running. It can be closed once it is over.',
                )}
        </p>
      ) : null}
      <ReportBody
        query={query}
        isEmpty={data !== undefined && data.rows.length === 0 && data.adjustments.length === 0}
        empty={
          <EmptyPlace
            title={t('reports.referrals.empty.title', 'Nothing to show for this month')}
            description={t('reports.referrals.empty.description', 'Choose another month to look at.')}
          />
        }
      >
        {data ? <ReferralBody data={data} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
      <ConfirmDialog
        open={confirming}
        onClose={() => {
          write.reset();
          setConfirming(false);
        }}
        title={t('reports.referrals.close.title', 'Close {month}?', { month: monthLabel(month) })}
        description={t(
          'reports.referrals.close.description',
          'A closed month is frozen: its numbers are never rewritten and it cannot be reopened. Later changes to it appear as lines in the next open month.',
        )}
        confirmLabel={t('reports.referrals.close.confirm', 'Close month')}
        pendingLabel={t('reports.referrals.close.pending', 'Closing…')}
        onConfirm={() => void close()}
        write={write}
        // a closed month cannot be reopened, so the main button is the red one
        destructive
        action={
          refused && write.message ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {t('reports.referrals.close.askManager', 'Ask a manager who can close reports.')}
            </p>
          ) : undefined
        }
        fallbackFocus={() => input.current}
      />
    </DashboardSection>
  );
}

/** One month field. A value that is not a month up to this one says why and changes nothing. */
function MonthControl({
  month,
  now,
  onMonth,
  inputRef,
}: {
  month: string;
  now: Date;
  onMonth: (month: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const [value, setValue] = useState(toMonthInput(month));
  const [problem, setProblem] = useState(false);
  useEffect(() => {
    setValue(toMonthInput(month));
    setProblem(false);
  }, [month]);
  const latest = toMonthInput(monthOf(now));
  const change = (next: string) => {
    setValue(next);
    const picked = fromMonthInput(next);
    if (!picked) return;
    const ok = next <= latest && picked >= '2000-01-01';
    setProblem(!ok);
    if (ok) onMonth(picked);
  };
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="reports-referral-month" className={LABEL}>
        {t('reports.referrals.month', 'Referral month')}
      </label>
      <Input
        ref={inputRef}
        id="reports-referral-month"
        type="month"
        value={value}
        max={latest}
        placeholder={t('reports.range.placeholder', 'YYYY-MM')}
        aria-invalid={problem || undefined}
        aria-describedby={problem ? 'reports-referral-month-problem' : undefined}
        className="w-full @md:w-44 aria-[invalid=true]:border-[color:var(--color-danger)]"
        onChange={(e) => change(e.target.value)}
        onBlur={() => {
          if (!fromMonthInput(value)) setProblem(true);
        }}
      />
      {problem ? (
        <p
          id="reports-referral-month-problem"
          role="alert"
          className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          {t('reports.referrals.month.invalid', 'Choose a month up to this month.')}
        </p>
      ) : null}
    </div>
  );
}

/** How the table and the adjustment lines name a referrer: its name, else its number, else "No referrer". */
type LabelOf = (id: string | null) => { text: string; named: boolean };

function ReferralBody({ data }: { data: ReferralData }) {
  const locale = i18n.locale || undefined;
  const rows = useMemo(() => orderReferralRows(data.rows, locale), [data.rows, locale]);
  // every referrer's place in that order: the adjustment lines follow it
  const places = useMemo(() => referrerNumbers(rows, data.adjustments), [rows, data.adjustments]);
  const names = useMemo(() => referrerNames(rows, data.adjustments), [rows, data.adjustments]);
  // the shown numbers count only the referrers without a name, so they run 1, 2, 3 down the table
  const shownNumbers = useMemo(() => {
    const unnamed = (r: { referrerId: string | null }) => r.referrerId === null || !names.has(r.referrerId);
    return referrerNumbers(rows.filter(unnamed), data.adjustments.filter(unnamed));
  }, [rows, data.adjustments, names]);
  const lines = useMemo(() => orderAdjustments(data.adjustments, places), [data.adjustments, places]);
  const labelOf: LabelOf = (id) => {
    const name = id === null ? undefined : names.get(id);
    if (name !== undefined) return { text: name, named: true };
    return { text: id === null ? noReferrerWord() : referrerWord(shownNumbers.get(id) ?? 0), named: false };
  };
  return (
    <div className="flex flex-col gap-6">
      {rows.length > 0 ? <ReferralTable rows={rows} labelOf={labelOf} /> : null}
      {lines.length > 0 ? <Adjustments lines={lines} labelOf={labelOf} /> : null}
      {/* once, under everything, whenever a label on screen is a number */}
      {shownNumbers.size > 0 ? (
        <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
          {t(
            'reports.referrals.numbering.note',
            'Some referrers are shown by number. These numbers are for this report only.',
          )}
        </p>
      ) : null}
    </div>
  );
}

function ReferralTable({ rows, labelOf }: { rows: ReferralRowView[]; labelOf: LabelOf }) {
  const caption = t('reports.referrals.caption', 'By referrer: steps for new and existing {contacts}', {
    contacts: lower(entityLabel('contact', 'many')),
  });
  return (
    <div className="flex flex-col gap-2">
      <TableRegion label={caption}>
        <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col" rowSpan={2} className="align-bottom">
              {t('reports.referrals.col.referrer', 'Referrer')}
            </TableHead>
            {STEPS.map((step) => (
              <TableHead key={step} scope="colgroup" colSpan={2} className="border-s text-center">
                {stepWord(step)}
              </TableHead>
            ))}
          </TableRow>
          <TableRow>
            {STEPS.flatMap((step) =>
              PATIENT_KINDS.map((kind) => (
                <TableHead
                  key={`${step}-${kind}`}
                  scope="col"
                  className={`text-end ${kind === 'new' ? 'border-s' : ''}`}
                >
                  {kind === 'new'
                    ? t('reports.referrals.col.new', 'New')
                    : t('reports.referrals.col.existing', 'Existing')}
                </TableHead>
              )),
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, i) => {
            const label = labelOf(row.referrerId);
            return (
              <TableRow
                key={row.referrerId ?? 'none'}
                data-referrer={row.referrerId === null ? 'none' : i + 1}
              >
                <TableHead
                  scope="row"
                  className={`h-auto max-w-40 whitespace-normal py-2 font-normal wrap-anywhere sm:max-w-64 ${
                    label.named ? 'text-[var(--color-ink)]' : 'text-[var(--color-muted)]'
                  }`}
                >
                  {/* a name may be in another script than the page: isolate it */}
                  <bdi>{label.text}</bdi>
                </TableHead>
                {STEPS.flatMap((step) =>
                  PATIENT_KINDS.map((kind) => (
                    <td
                      key={`${step}-${kind}`}
                      className={`${NUM} ${kind === 'new' ? 'border-s' : ''}`}
                      data-step={step}
                      data-kind={kind}
                    >
                      {num(stepCounts(row, step)[kind])}
                    </td>
                  )),
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </TableRegion>
    </div>
  );
}

function Adjustments({ lines, labelOf }: { lines: AdjustmentView[]; labelOf: LabelOf }) {
  return (
    <div>
      <h3 className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">
        {t('reports.referrals.adjustments.title', 'Changes from closed months')}
      </h3>
      <p className="mt-0.5 mb-2 text-[length:var(--text-xs)] text-[var(--color-muted)]">
        {t(
          'reports.referrals.adjustments.description',
          'A closed month is never rewritten. Later changes to it are counted here, in this month.',
        )}
      </p>
      <ul className="flex flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-ink)]">
        {lines.map((l) => (
          <li
            key={`${l.sourceMonth}|${l.referrerId ?? ''}|${l.step}|${l.kind}`}
            className="tabular-nums"
            data-delta={l.delta}
          >
            {isolated(
              'reports.referrals.adjustments.line',
              '{referrer}: {change} {step} ({kind}), from {month}',
              {
                referrer: labelOf(l.referrerId).text,
                change: changeWord(l.delta),
                step: stepWord(l.step),
                kind: kindWord(l.kind),
                month: monthLabel(l.sourceMonth),
              },
              ['referrer', 'change', 'month'],
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

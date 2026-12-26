// /reports, Campaigns: what each campaign cost (M16-16, web part), its own lazy chunk under the counts table. The business
// TYPES the amounts per option and month; nothing comes from Google or Meta. API: GET /v1/reports/campaigns/costs
// (`reports.view` at every Location), PUT (one month's rows, each with the version it was read at) and DELETE with If-Match
// (`tracking.manage`). Columns: cost, cost per lead and cost per qualified lead over the months of the page; one line per
// currency, never added together; a dash where the cost or the count is missing, hidden or 0 (campaign-costs-rules.ts).
// Costs are for the whole business, so they show only for "All Locations". Without `tracking.manage` it is read only. A
// retired option, and an option taken out of the field, keep their amounts: shown, and removable. When someone else changed
// an amount meanwhile (412 or 428), the form shows what they typed and the person chooses.
import { i18n } from '@lingui/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { moneyInputValue } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { isCurrencyCode, normaliseCurrency } from '@/records/currency';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { useMayChangeTracking } from '../ads/data';
import {
  type CostRow,
  changedSince,
  costOf,
  type Drafts,
  draftKey,
  type Money,
  merged,
  money,
  monthsOf,
  perCount,
  planSave,
  strayOptions,
  totals,
  unsavedElsewhere,
  withoutConflicts,
  withoutMonth,
} from './campaign-costs-rules';
import type { CampaignRowView } from './campaigns-rules';
import { Note, TableRegion } from './parts';
import type { MonthRange } from './range';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums align-top';
const STICKY = 'sticky start-0 bg-[var(--color-surface)] h-auto py-2 font-normal text-[var(--color-ink)]';
const lead = (): string => lower(entityLabel('inquiry', 'one'));

interface Props {
  fieldId: string;
  group: string;
  range: MonthRange;
  /** the option rows of the report, in its order */
  options: CampaignRowView[];
  qualifiedMarked: boolean;
  allLocations: boolean;
}

function useCosts(fieldId: string, range: MonthRange, enabled: boolean) {
  return useQuery<CostRow[]>({
    queryKey: ['reports', 'campaign-costs', fieldId, range.from, range.to],
    enabled,
    retry: false,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/reports/campaigns/costs', {
            params: { query: { field_id: fieldId, from: range.from, to: range.to } },
          }),
        )
      ).data.map(toRow),
  });
}

type Wire = {
  id: string;
  option_id: string;
  month: string;
  currency: string;
  amount_minor: number;
  version: number;
  option_retired: boolean;
};
const toRow = (r: Wire): CostRow => ({
  id: r.id,
  optionId: r.option_id,
  month: r.month,
  currency: r.currency,
  amountMinor: r.amount_minor,
  version: r.version,
  optionRetired: r.option_retired,
});

const dash = (why: string): ReactNode => (
  <>
    <span aria-hidden="true">—</span>
    <span className="sr-only">{why}</span>
  </>
);

/** One cell: one line per currency, or a dash. */
function Lines({ lines, why }: { lines: (Money | null)[]; why: string }) {
  const shown = lines.filter((m): m is Money => m !== null);
  return (
    <td className={NUM}>
      {shown.length === 0
        ? dash(why)
        : lines.map((m, i) => (
            <span key={m?.currency ?? i} className="block">
              {m ? money(m) : dash(why)}
            </span>
          ))}
    </td>
  );
}

function CostCells({
  cost,
  leads,
  qualified,
}: {
  cost: Money[];
  leads: number | null;
  qualified: number | null;
}) {
  const none = t('reports.costs.none', 'No cost typed');
  const noCount = t('reports.costs.noCount', 'No count to divide by');
  return (
    <>
      <Lines lines={cost} why={none} />
      <Lines lines={cost.map((m) => perCount(m, leads))} why={cost.length ? noCount : none} />
      <Lines lines={cost.map((m) => perCount(m, qualified))} why={cost.length ? noCount : none} />
    </>
  );
}

export default function CampaignCosts({
  fieldId,
  group,
  range,
  options,
  qualifiedMarked,
  allLocations,
}: Props) {
  const costs = useCosts(fieldId, range, allLocations);
  const may = useMayChangeTracking();
  const [editing, setEditing] = useState(false);
  const [closed, setClosed] = useState(false);
  const typeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (closed && !editing) typeButton.current?.focus();
  }, [closed, editing]);
  if (!allLocations)
    return (
      <Note kind="campaign-cost-locations">
        {t('reports.costs.allOnly', 'Costs are for the whole business. Choose All Locations to see them.')}
      </Note>
    );
  if (costs.status === 'error')
    return (
      <Note kind="campaign-cost-refused">
        {costs.error instanceof ApiError && costs.error.status === 403
          ? t('reports.costs.refused', 'Costs show to people who may see reports for every Location.')
          : t('reports.costs.failed', 'Costs could not be loaded.')}
      </Note>
    );
  if (costs.status !== 'success') return null;
  const rows = costs.data;
  const stray = strayOptions(
    rows,
    options.map((o) => o.optionId ?? ''),
  );
  const named = (id: string): string =>
    options.find((o) => o.optionId === id)?.label ?? t('reports.costs.removed', 'Choice no longer offered');
  const all = [...options.map((o) => o.optionId ?? ''), ...stray];
  const qualifiedOf = (n: number): number | null => (qualifiedMarked ? n : null);
  const total = totals(
    rows,
    options.map((o) => ({ optionId: o.optionId ?? '', leads: o.leads, qualified: qualifiedOf(o.qualified) })),
  );
  const caption = t('reports.costs.caption', 'Cost by {group}', { group });
  const none = t('reports.costs.none', 'No cost typed');
  const noCount = t('reports.costs.noCount', 'No count to divide by');
  const leads = lower(entityLabel('inquiry', 'many'));
  return (
    <div className="mt-6" data-part="campaign-costs">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">{caption}</h3>
        {may.may && !editing ? (
          <Button
            ref={typeButton}
            variant="outline"
            size="sm"
            isDisabled={may.waiting}
            onPress={() => {
              setClosed(false);
              setEditing(true);
            }}
          >
            {t('reports.costs.type', 'Type costs')}
          </Button>
        ) : null}
      </div>
      <TableRegion label={caption}>
        <TableCaption className="sr-only">{caption}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="sticky start-0 bg-[var(--color-surface)]">
              {group}
            </TableHead>
            <TableHead scope="col" className="text-end">
              {t('reports.costs.col.cost', 'Cost')}
            </TableHead>
            <TableHead scope="col" className="text-end">
              {t('reports.costs.col.perLead', 'Cost per {lead}', { lead: lead() })}
            </TableHead>
            <TableHead scope="col" className="text-end">
              {t('reports.costs.col.perQualified', 'Cost per qualified {lead}', { lead: lead() })}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow data-row="cost-total" className="font-semibold">
            <TableHead scope="row" className={`${STICKY} font-semibold`}>
              {t('reports.campaigns.total', 'Total')}
            </TableHead>
            <Lines lines={total.map((x) => x.cost)} why={none} />
            <Lines lines={total.map((x) => x.perLead)} why={noCount} />
            <Lines lines={total.map((x) => x.perQualified)} why={noCount} />
          </TableRow>
          {all.map((id) => {
            const o = options.find((x) => x.optionId === id);
            return (
              <TableRow key={id} data-row={o ? 'cost-option' : 'cost-removed'}>
                <TableHead scope="row" className={STICKY}>
                  <bdi>{named(id)}</bdi>
                  {o?.retired ? (
                    <Badge variant="secondary" className="ms-2 align-middle">
                      {t('settings.choice.retired', 'Retired')}
                    </Badge>
                  ) : null}
                </TableHead>
                <CostCells
                  cost={costOf(rows, id)}
                  leads={o?.leads ?? null}
                  qualified={o ? qualifiedOf(o.qualified) : null}
                />
              </TableRow>
            );
          })}
        </TableBody>
      </TableRegion>
      <Note kind="campaign-cost-rules">
        {t(
          'reports.costs.note',
          'Typed by your team for the months shown; each currency on its own line, never added together. The total divides by the {leads} of the choices that have a cost. A dash means no cost was typed, or there are no {leads} to divide by.',
          { leads },
        )}
        {stray.length
          ? ` ${t('reports.costs.strayNote', 'The total per {lead} leaves out choices no longer offered.', { lead: lead() })}`
          : null}
      </Note>
      <p role="status" className="sr-only">
        {editing ? t('reports.costs.opened', 'The form to type costs is open.') : ''}
      </p>
      {editing ? (
        <CostForm
          fieldId={fieldId}
          range={range}
          rows={rows}
          ids={all}
          named={named}
          onDone={() => {
            setEditing(false);
            setClosed(true);
          }}
        />
      ) : null}
    </div>
  );
}

type Conflict = ReturnType<typeof changedSince>;

function CostForm({
  fieldId,
  range,
  rows,
  ids,
  named,
  onDone,
}: {
  fieldId: string;
  range: MonthRange;
  rows: CostRow[];
  ids: string[];
  named: (id: string) => string;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const locations = useLocations();
  const months = monthsOf(range.from, range.to);
  const [month, setMonth] = useState(months.at(-1) ?? range.to);
  // the Locations' currency until the person types one, also when the Locations load after the form opened
  const [chosen, setChosen] = useState<string | null>(null);
  const currency =
    chosen ?? [...locations.byId.values()].find((l) => l.currency)?.currency ?? rows[0]?.currency ?? '';
  const [base, setBase] = useState(rows);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const boxes = useRef(new Map<string, HTMLInputElement>());
  const monthLabel = useId();
  const code = normaliseCurrency(currency);
  const typedOf = (id: string): string => {
    const typed = drafts[draftKey(month, code, id)];
    if (typed !== undefined) return typed;
    const r = base.find((x) => x.optionId === id && x.month === month && x.currency === code);
    return r ? moneyInputValue(r.amountMinor, r.currency) : '';
  };
  const fmt = new Intl.DateTimeFormat(i18n.locale || undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const monthName = (m: string) => fmt.format(new Date(`${m}T00:00:00Z`));
  const elsewhere = unsavedElsewhere(drafts, base, month, code);

  async function save(from: CostRow[], e?: FormEvent) {
    e?.preventDefault();
    setError(null);
    if (!isCurrencyCode(code))
      return setError(
        t('reports.costs.error.currency', 'Enter the three-letter currency code, for example AED.'),
      );
    const plan = planSave(drafts, from, month, code, ids);
    if (plan.bad !== null) {
      setError(t('reports.costs.error.amount', 'Check the amount for {name}.', { name: named(plan.bad) }));
      boxes.current.get(plan.bad)?.focus();
      return;
    }
    setBusy(true);
    let now = from;
    try {
      if (plan.put.length) {
        const answer = await unwrap(
          await api().PUT('/v1/reports/campaigns/costs', {
            params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
            body: { field_id: fieldId, month, rows: plan.put },
          }),
        );
        now = merged(now, answer.data.map(toRow));
      }
      for (const r of plan.gone) {
        await unwrap(
          await api().DELETE('/v1/reports/campaigns/costs/{id}', {
            params: {
              path: { id: r.id },
              header: { 'If-Match': `"${r.version}"`, 'Idempotency-Key': crypto.randomUUID() },
            },
          }),
        );
        now = now.filter((x) => x.id !== r.id);
      }
      await queryClient.invalidateQueries({ queryKey: ['reports', 'campaign-costs', fieldId] });
      const rest = withoutMonth(drafts, month, code);
      if (!unsavedElsewhere(rest, now, month, code)) return onDone();
      setDrafts(rest);
      setBase(now);
    } catch (err) {
      const key = ['reports', 'campaign-costs', fieldId, range.from, range.to];
      const stale = err instanceof ApiError && [404, 412, 428].includes(err.status);
      if (stale) await queryClient.refetchQueries({ queryKey: key, exact: true });
      const fresh = stale ? queryClient.getQueryData<CostRow[]>(key) : undefined;
      if (fresh) {
        const mine = (list: CostRow[]) => list.filter((r) => r.month === month && r.currency === code);
        const changed = changedSince(mine(now), mine(fresh));
        setBase(fresh);
        if (changed.length) setConflict(changed);
        else
          setError(
            t('reports.costs.error.meantime', 'Someone else saved in the meantime. Check and save again.'),
          );
      } else setError(t('reports.costs.error.save', 'The costs could not be saved. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-label={t('reports.costs.type', 'Type costs')}
      className="mt-4 flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] p-4"
      onSubmit={(e) => void save(base, e)}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-40 flex-col gap-1">
          <span id={monthLabel} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {t('reports.costs.month', 'Month')}
          </span>
          <Select
            autoFocus
            aria-labelledby={monthLabel}
            selectedKey={month}
            onSelectionChange={(k) => typeof k === 'string' && setMonth(k)}
          >
            {months.map((m) => (
              <SelectItem key={m} id={m}>
                {monthName(m)}
              </SelectItem>
            ))}
          </Select>
        </div>
        <Field
          label={t('reports.costs.currency', 'Currency')}
          value={currency}
          onChange={setChosen}
          className="w-28"
        >
          <Input maxLength={3} autoComplete="off" />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {ids.map((id) => (
          <Field
            key={id}
            label={t('reports.costs.box', '{name}, {month}, {currency}', {
              name: named(id),
              month: monthName(month),
              currency: code,
            })}
            value={typedOf(id)}
            onChange={(v) => {
              setError(null);
              setDrafts({ ...drafts, [draftKey(month, code, id)]: v });
            }}
          >
            <Input
              ref={(el) => {
                if (el) boxes.current.set(id, el);
              }}
              inputMode="decimal"
              autoComplete="off"
            />
          </Field>
        ))}
      </div>
      {conflict ? (
        <div
          role="alert"
          data-state="conflict"
          className="flex flex-col gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          <p className="font-medium">
            {t('reports.costs.conflict', 'Someone else changed these costs while you were typing:')}
          </p>
          <ul className="list-disc ps-5">
            {conflict.map((c) => (
              <li key={`${c.optionId}|${c.currency}`}>
                <bdi>{named(c.optionId)}</bdi>:{' '}
                {c.now
                  ? money({ currency: c.now.currency, minor: BigInt(c.now.amountMinor) })
                  : t('reports.costs.conflict.removed', 'removed')}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                setDrafts(withoutConflicts(drafts, month, conflict));
                setConflict(null);
              }}
            >
              {t('reports.costs.keepTheirs', 'Use theirs')}
            </Button>
            <Button
              size="sm"
              onPress={() => {
                setConflict(null);
                void save(base);
              }}
            >
              {t('reports.costs.keepMine', 'Save mine')}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[color:var(--color-danger)]">
          {error}
        </p>
      ) : null}
      <p
        role="status"
        data-state="elsewhere"
        className="text-[length:var(--text-sm)] text-[var(--color-ink)]"
      >
        {elsewhere
          ? t('reports.costs.elsewhere', 'Amounts you typed for another month or currency are not saved yet.')
          : ''}
      </p>
      <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
        {t(
          'reports.costs.help',
          'Save stores the month and currency shown. Leave a box empty to remove its amount. Amounts are for the whole business.',
        )}
      </p>
      <div className="flex gap-2">
        <Button type="submit" isDisabled={busy || conflict !== null}>
          {t('reports.costs.save', 'Save costs')}
        </Button>
        <Button variant="ghost" onPress={onDone}>
          {t('reports.costs.cancel', 'Cancel')}
        </Button>
      </div>
    </form>
  );
}

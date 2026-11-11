// The filter controls of the Lead and Deal lists: a labelled select kept in memory (component state and the query
// key), never in the address or storage. A list screen puts them OUTSIDE RecordList so they stay when a filter has
// no rows, while loading or when refused, and a filter can always be undone. Values are ids or API categories,
// never search text.
import { useId } from 'react';
import type { Key } from 'react-aria-components';
import { Button } from '@/components/ui/button';
import { Select, SelectItem } from '@/components/ui/select';
import { t } from './t';

/** The outcomes the list APIs accept for `outcome` (enum of GET /v1/inquiries and GET /v1/deals). */
export const OUTCOMES = ['open', 'won', 'lost'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export function outcomeWord(outcome: Outcome): string {
  switch (outcome) {
    case 'open':
      return t('status.open', 'Open');
    case 'won':
      return t('status.won', 'Won');
    case 'lost':
      return t('status.lost', 'Lost');
  }
}

const ALL = 'all';

/** A select with a visible label and an "all" choice that sends nothing. `value` is null for "all". */
export function FilterSelect({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  label: string;
  allLabel: string;
  value: string | null;
  options: { id: string; label: string }[];
  onChange: (value: string | null) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex min-w-36 flex-1 flex-col gap-1 sm:w-48 sm:flex-none">
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {label}
      </span>
      <Select
        aria-labelledby={labelId}
        selectedKey={value ?? ALL}
        onSelectionChange={(key: Key | null) => {
          const next = options.find((o) => o.id === key);
          onChange(next ? next.id : null);
        }}
      >
        <SelectItem id={ALL}>{allLabel}</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.id} id={o.id}>
            {o.label}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** The Outcome filter, the same on both lists. */
export function OutcomeFilter({
  value,
  onChange,
}: {
  value: Outcome | null;
  onChange: (value: Outcome | null) => void;
}) {
  return (
    <FilterSelect
      label={t('records.filter.outcome', 'Outcome')}
      allLabel={t('records.filter.outcome.all', 'All outcomes')}
      value={value}
      options={OUTCOMES.map((o) => ({ id: o, label: outcomeWord(o) }))}
      onChange={(next) => onChange(OUTCOMES.find((o) => o === next) ?? null)}
    />
  );
}

/**
 * The "Clear filter" / "Clear filters" button of a filtered empty state (`filters` is how many filters the list has). The caller resets its filters and then calls
 * `focusFirstFilter` on the row that holds them: the button leaves the page with the empty state, so focus must
 * go somewhere that is still there (WCAG 2.4.3).
 */
export function ClearFiltersButton({ onPress, filters }: { onPress: () => void; filters: number }) {
  return (
    <Button variant="outline" onPress={onPress}>
      {filters === 1
        ? t('records.filter.clear.one', 'Clear filter')
        : t('records.filter.clear.many', 'Clear filters')}
    </Button>
  );
}

/** Puts focus on the first filter of a row of filters (the select's own button). */
export function focusFirstFilter(row: HTMLElement | null): void {
  row?.querySelector<HTMLElement>('button')?.focus();
}

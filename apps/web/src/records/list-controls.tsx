// The controls above a record list (UI1-06): outcome tabs with a count pill, and a Filters panel with Reset and Apply.
//
// - OutcomeTabs: All / Open / Won / Lost, the API's `outcome` query as tabs. The selected tab can carry a count pill.
//   The API gives no total, so the pill is the rows LOADED so far ("20", or "20+" while more can be loaded); the other
//   tabs show none, because a count we do not have must not be invented. The list sits inside the selected tab's panel.
// - FilterPanel: a "Filters" button (with the number of applied filters) that opens a panel of selects. The selects
//   change a DRAFT; Apply sends it, Reset clears everything. Each select is single choice because the list API takes
//   one id or category per filter (multi-select needs an API change). Values are ids or categories, never search text,
//   kept in memory only (never in the address or storage).
// Both sit OUTSIDE RecordList, so they stay when a filter has no rows, while loading and when refused.
import { SlidersHorizontal } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { OUTCOMES, type Outcome, outcomeWord } from './filters';
import { num, t } from './t';

const ALL = 'all';
const TABS = [ALL, 'open', 'won', 'lost'] as const;

/** "20", or "20+" while a next page exists: the rows loaded so far, never a total the API did not give. */
export function loadedPill(loaded: number, hasMore: boolean): string {
  return `${num(loaded)}${hasMore ? '+' : ''}`;
}

export function OutcomeTabs({
  value,
  onChange,
  count,
  children,
}: {
  value: Outcome | null;
  onChange: (value: Outcome | null) => void;
  /** the pill on the selected tab; omit while the list is loading or refused */
  count?: string;
  /** the list: drawn inside the selected tab's panel */
  children: ReactNode;
}) {
  const selected = value ?? ALL;
  const label = (key: (typeof TABS)[number]) =>
    key === ALL ? t('records.tabs.all', 'All') : outcomeWord(key);
  return (
    <Tabs
      selectedKey={selected}
      onSelectionChange={(key) => onChange(OUTCOMES.find((o) => o === key) ?? null)}
    >
      <TabList aria-label={t('records.tabs.label', 'Outcome')} className="w-fit max-w-full overflow-x-auto">
        {TABS.map((key) => (
          <Tab key={key} id={key} className="inline-flex items-center gap-2 whitespace-nowrap">
            {label(key)}
            {key === selected && count ? (
              <Badge variant="secondary" className="tabular-nums">
                {count}
              </Badge>
            ) : null}
          </Tab>
        ))}
      </TabList>
      <TabPanel id={selected} className="flex flex-col gap-4 pt-4">
        {children}
      </TabPanel>
    </Tabs>
  );
}

export function FilterPanel({
  open,
  onOpenChange,
  appliedCount,
  onApply,
  onReset,
  children,
  actions,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** how many filters are applied right now, shown on the button */
  appliedCount: number;
  onApply: () => void;
  onReset: () => void;
  /** the selects (FilterSelect), bound to the screen's draft */
  children: ReactNode;
  /** a screen's own button on the same row, for example "New contact" */
  actions?: ReactNode;
}) {
  const panelId = useId();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          variant="outline"
          aria-expanded={open}
          aria-controls={panelId}
          onPress={() => onOpenChange(!open)}
        >
          <Icon icon={SlidersHorizontal} name="SlidersHorizontal" className="size-4" />
          {t('records.filters.button', 'Filters')}
          {appliedCount > 0 ? (
            <Badge variant="secondary" className="tabular-nums">
              <span className="sr-only">{t('records.filters.applied', 'applied: ')}</span>
              {num(appliedCount)}
            </Badge>
          ) : null}
        </Button>
        {actions}
      </div>
      {open ? (
        <section
          id={panelId}
          aria-label={t('records.filters.panel', 'Filters')}
          className="flex flex-wrap items-end gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
        >
          {children}
          <div className="ms-auto flex items-center gap-2">
            <Button variant="outline" onPress={onReset}>
              {t('records.filters.reset', 'Reset')}
            </Button>
            <Button onPress={onApply}>{t('records.filters.apply', 'Apply')}</Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

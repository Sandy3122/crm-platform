// The frame of every Settings page (UI1-01): the heading with its purpose line, a count pill and the page's one
// primary action, then the content. Same header as a record list (records/display.tsx ListHeader) so Settings and
// the lists look like one product. The count is a number of items, never a name.
import type { ReactNode } from 'react';
import { RecordPage } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { num } from '@/records/t';

export function SettingsPage({
  title,
  description,
  count,
  actions,
  children,
}: {
  title: string;
  description: string;
  /** how many items the page lists; the pill is left out while it is unknown (loading, refused) */
  count?: number;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <RecordPage>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
            {count !== undefined ? <Badge variant="secondary">{num(count)}</Badge> : null}
          </div>
          <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-muted)]">{description}</p>
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </header>
      {children}
    </RecordPage>
  );
}

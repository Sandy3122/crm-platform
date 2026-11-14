// The grid of the Calendar (M2-10): a time axis on the inline-start side and one column per resource (day view) or per
// day (week view). Pure drawing: it gets finished columns and blocks and reports a press; the screen decides what
// goes where. Positions are percentages of the axis, so the density setting only has to change `--row-height`:
// an hour is two rows high, and the logical properties mirror the axis and the lanes in right-to-left.
//
// States drawn here: a closed day (a closure or a weekday with no opening hours) is a labelled band over the whole
// column, with the words, never colour alone; hours outside the opening hours are a hatched band; "now" is a line
// in today's column. Bookings are drawn over all of it, so none ever disappears under a band.
import { CalendarOff } from 'lucide-react';
import type { CSSProperties, ReactNode, Ref } from 'react';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import type { Place } from '@/lib/format';
import { cn } from '@/lib/utils';
import { t } from '@/records/t';
import { type BlockView, BookingBlock } from './booking-block';
import { closedBands, type MinuteRange, toPercent } from './calendar-math';
import type { DragApi } from './drag';
import { clockText } from './time-text';

export interface GridColumn {
  key: string;
  /** the heading of the column: a resource name, or a day */
  title: ReactNode;
  /** a second line under the title (a badge, "Today") */
  note?: ReactNode;
  /** the accessible name of the column's group */
  label: string;
  /** minutes of the day that are open (empty with `hoursKnown` false = nothing is known, so nothing is shaded) */
  open: MinuteRange[];
  /** the whole column is closed, and why (the words) */
  closedLabel: string | null;
  /** minutes since midnight when this column is today, else null */
  nowMin: number | null;
  blocks: BlockView[];
}

const HOUR_LINES =
  'repeating-linear-gradient(to bottom, var(--color-line) 0, var(--color-line) 1px, transparent 1px, transparent var(--hour-h))';
const HATCH =
  'repeating-linear-gradient(135deg, var(--color-line) 0, var(--color-line) 1px, transparent 1px, transparent 7px)';

/** The narrowest a column may get before the grid scrolls sideways: a day of the week view is narrower than a resource. */
export type ColumnWidth = 'resource' | 'day';
const MIN_COLUMN: Record<ColumnWidth, string> = { resource: '10.5rem', day: '7.5rem' };

const gridStyle = (columns: number, width: ColumnWidth = 'resource'): CSSProperties =>
  ({
    gridTemplateColumns: `4.25rem repeat(${columns}, minmax(${MIN_COLUMN[width]}, 1fr))`,
    '--hour-h': 'calc(var(--row-height) * 2)',
  }) as CSSProperties;

const bodyHeight = (axis: MinuteRange): CSSProperties => ({
  blockSize: `calc(${(axis.to - axis.from) / 60} * var(--hour-h))`,
});

const CELL = 'border-[color:var(--color-line)]';

export function CalendarGrid({
  columns,
  axis,
  place,
  hoursKnown,
  columnWidth = 'resource',
  regionLabel,
  onOpen,
  regionRef,
  drag,
}: {
  columns: GridColumn[];
  axis: MinuteRange;
  place: Place;
  /** the Location has opening hours: only then are the hours outside them shaded */
  hoursKnown: boolean;
  columnWidth?: ColumnWidth;
  regionLabel: string;
  onOpen: (bookingId: string, element: HTMLButtonElement) => void;
  regionRef?: Ref<HTMLElement>;
  /** dragging a block to move it (M2-11); absent: no dragging */
  drag?: DragApi;
}) {
  const dragging = drag?.view ?? null;
  const hours = Array.from({ length: (axis.to - axis.from) / 60 }, (_, i) => axis.from + i * 60);
  return (
    // a scrolling region must be reachable by keyboard so it can be scrolled without a pointer
    <section
      ref={regionRef}
      aria-label={regionLabel}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region has to take focus so the arrow keys can scroll it
      tabIndex={0}
      // while a block is dragged: the cursor says whether the pointer is over a place it can go
      data-drag={dragging && !dragging.pending ? (dragging.target ? 'ok' : 'blocked') : undefined}
      className="data-[drag=blocked]:cursor-not-allowed data-[drag=blocked]:[&_*]:cursor-not-allowed data-[drag=ok]:cursor-grabbing data-[drag=ok]:[&_*]:cursor-grabbing max-h-[min(74dvh,60rem)] scroll-pt-16 scroll-ps-20 overflow-auto rounded-[var(--radius-panel)] border border-[color:var(--color-line)] bg-[var(--color-surface)]"
    >
      <div className="grid min-w-full" style={gridStyle(columns.length, columnWidth)}>
        <div className={cn('sticky start-0 top-0 z-30 border-b border-e bg-[var(--color-surface)]', CELL)} />
        {columns.map((c) => (
          <div
            key={`h-${c.key}`}
            data-grid-header=""
            className={cn(
              'sticky top-0 z-20 flex min-h-11 flex-col justify-center gap-0.5 border-b border-e bg-[var(--color-surface)] px-2 py-1.5 last:border-e-0',
              CELL,
            )}
          >
            <div className="break-words text-[length:var(--text-sm)] font-semibold text-[color:var(--color-ink)]">
              {c.title}
            </div>
            {c.note}
          </div>
        ))}

        <div
          data-grid-axis=""
          className={cn('sticky start-0 z-10 border-e bg-[var(--color-surface)]', CELL)}
          style={bodyHeight(axis)}
        >
          <div className="relative size-full" aria-hidden>
            {hours.map((h, i) => (
              <span
                key={h}
                className="absolute end-2 text-[length:var(--text-xs)] leading-none tabular-nums text-[color:var(--color-muted)]"
                style={{ insetBlockStart: `calc(${(i / hours.length) * 100}% + 4px)` }}
              >
                {clockText(h, place)}
              </span>
            ))}
          </div>
        </div>
        {columns.map((c) => (
          // biome-ignore lint/a11y/useSemanticElements: a grid column is a named group of blocks, not a form fieldset
          <div
            key={`b-${c.key}`}
            role="group"
            aria-label={c.label}
            data-column-key={c.key}
            className={cn('relative border-e last:border-e-0', CELL)}
            style={{ ...bodyHeight(axis), backgroundImage: HOUR_LINES }}
          >
            {c.closedLabel ? (
              <>
                <div
                  aria-hidden
                  className="absolute inset-0 bg-[var(--color-canvas)]"
                  style={{ backgroundImage: HATCH }}
                />
                <div className="absolute inset-x-2 top-2 z-[1] flex items-center gap-1.5 rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-2 py-1 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
                  <Icon
                    icon={CalendarOff}
                    name="CalendarOff"
                    className="size-4 shrink-0 text-[color:var(--color-muted)]"
                  />
                  {c.closedLabel}
                </div>
              </>
            ) : hoursKnown ? (
              closedBands(c.open, axis).map((band) => {
                const p = toPercent(band.from, band.to, axis);
                return (
                  <div
                    key={band.from}
                    aria-hidden
                    className="absolute inset-x-0 bg-[var(--color-canvas)]"
                    style={{
                      insetBlockStart: `${p.start}%`,
                      blockSize: `${p.size}%`,
                      backgroundImage: HATCH,
                    }}
                  />
                );
              })
            ) : null}
            {c.nowMin !== null && c.nowMin >= axis.from && c.nowMin <= axis.to ? (
              <div
                aria-hidden
                data-now=""
                className="absolute inset-x-0 z-[1] h-0.5 bg-[var(--color-accent)]"
                style={{ insetBlockStart: `${toPercent(c.nowMin, c.nowMin, axis).start}%` }}
              />
            ) : null}
            {c.blocks.map((b) => (
              <BookingBlock
                key={b.key}
                block={b}
                {...(drag ? { drag, columnKey: c.key } : {})}
                {...(dragging?.sourceId === b.bookingId
                  ? { moving: dragging.pending ? 'pending' : 'drag' }
                  : {})}
                onPress={(e) => {
                  if (drag?.consumePress(e.pointerType)) return; // the end of a drag opens nothing
                  onOpen(b.bookingId, e.target as HTMLButtonElement);
                }}
              />
            ))}
            {dragging?.target && dragging.target.columnKey === c.key ? (
              <DropOutline
                axis={axis}
                startMin={dragging.target.startMin}
                endMin={dragging.target.endMin}
                label={dragging.target.label}
                pending={dragging.pending}
              />
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Where a dragged booking would land: a dashed outline with the time written in it (never colour alone). It takes no pointer, so hit-testing sees the column. */
function DropOutline({
  axis,
  startMin,
  endMin,
  label,
  pending,
}: {
  axis: MinuteRange;
  startMin: number;
  endMin: number;
  label: string;
  pending: boolean;
}) {
  const p = toPercent(startMin, endMin, axis);
  return (
    <div
      aria-hidden
      data-drop-outline=""
      data-pending={pending ? '' : undefined}
      className="pointer-events-none absolute inset-x-1 z-20 flex items-start gap-1.5 overflow-hidden rounded-[var(--radius-control)] border-2 border-dashed border-[color:var(--color-accent)] bg-[color-mix(in_srgb,var(--color-accent)_12%,var(--color-surface))] px-2 py-1 text-[length:var(--text-xs)] font-semibold leading-tight text-[color:var(--color-ink)]"
      style={{ insetBlockStart: `${p.start}%`, blockSize: `${p.size}%` }}
    >
      <bdi className="tabular-nums">{label}</bdi>
      {pending ? (
        <span className="font-normal text-[color:var(--color-muted)]">{t('calendar.moving', 'Moving…')}</span>
      ) : null}
    </div>
  );
}

const SKELETON_KEYS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

/** The grid as a skeleton in its final layout (DESIGN_SYSTEM.md section 5): same frame, axis and columns, no blank page. */
export function CalendarSkeleton({ columns = 4, hours = 10 }: { columns?: number; hours?: number }) {
  const axis: MinuteRange = { from: 0, to: hours * 60 };
  const positions = [
    { top: 8, height: 12, lane: 0 },
    { top: 34, height: 9, lane: 0 },
    { top: 58, height: 14, lane: 0 },
  ];
  return (
    <div
      role="status"
      aria-busy="true"
      data-state="loading"
      data-variant="calendar"
      className="overflow-hidden rounded-[var(--radius-panel)] border border-[color:var(--color-line)] bg-[var(--color-surface)]"
    >
      <span className="sr-only">{t('calendar.loading', 'Loading the calendar')}</span>
      <div className="grid min-w-full" style={gridStyle(columns)}>
        <div className={cn('border-b border-e', CELL)} />
        {SKELETON_KEYS.slice(0, columns).map((key) => (
          <div
            key={`h-${key}`}
            className={cn('flex min-h-11 items-center border-b border-e px-2 last:border-e-0', CELL)}
          >
            <Skeleton className="h-4 w-24" />
          </div>
        ))}
        <div className={cn('border-e', CELL)} style={bodyHeight(axis)} />
        {SKELETON_KEYS.slice(0, columns).map((key, i) => (
          <div
            key={`b-${key}`}
            className={cn('relative border-e last:border-e-0', CELL)}
            style={{ ...bodyHeight(axis), backgroundImage: HOUR_LINES }}
          >
            {positions.slice(0, 1 + ((i + 1) % 3)).map((p) => (
              <Skeleton
                key={p.top}
                className="absolute inset-x-1.5"
                style={{ insetBlockStart: `${p.top + (i % 2) * 6}%`, blockSize: `${p.height}%` }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

// One booking on the grid (M2-10): a real button, so it is in the tab order, has a name and opens with Enter or
// Space. It is built on the registered Button's React Aria base (`Button` of react-aria-components), which is also
// what drag will use in M2-11 (useDrag needs an element it can attach to and a press handler beside it): the block
// takes `ref` and passes through any extra props, so drag handlers can be added without changing this component.
//
// Colour is the service's (a stripe and a light tint) and is never the only signal: the service name is always
// written in the block. A cancelled booking is neutral, dashed and says "Cancelled".
import { ChevronsDown, ChevronsUp } from 'lucide-react';
import { type CSSProperties, type PointerEvent, type Ref, useState } from 'react';
import type { MoveEndEvent, MoveMoveEvent } from 'react-aria';
import { useMove } from 'react-aria/useMove';
import { Button, type ButtonProps } from 'react-aria-components';
import { Icon } from '@/components/ui/icon';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { syncIcon } from './sync-badge';
import type { SyncKind } from './sync-state';
import { cancelledWord } from './words';

export interface BlockView {
  /** unique on the grid (a booking with two resources appears once per resource column) */
  key: string;
  bookingId: string;
  serviceName: string;
  /** "09:00 – 09:30": the language's own range text on the Location's clock */
  timeRange: string;
  /** just the start, "09:00", for a block too narrow for the range */
  startText: string;
  /** everything the block says, for the hover text of a block that is too small to show it all */
  fullText: string;
  /** "2 of 4" for a group, else null */
  group: string | null;
  cancelled: boolean;
  /** not in step with Unite (never in_sync or no link): the state and its words; a block shows an icon, wider ones the words */
  sync: { kind: SyncKind; label: string } | null;
  /** 0 to 7 palette index, or null for a service we cannot name or a cancelled booking (neutral) */
  colour: number | null;
  /** the full name a screen reader hears: service, time, resource, group, state */
  accessibleName: string;
  clippedStart: boolean;
  clippedEnd: boolean;
  /** placement, percent of the axis and of the lane */
  top: number;
  height: number;
  lane: number;
  lanes: number;
  /** minutes since the day's local midnight, as placed (the same numbers `top` and `height` are made from) */
  startMin: number;
  endMin: number;
  /** the pointer may drag it: booked, whole inside the day, and in a column of a resource or a day */
  draggable: boolean;
}

/** What a block needs of the grid's drag (drag.ts gives it): ask to press, then follow the pointer. */
export interface BlockDrag {
  press: (block: BlockView, columnKey: string, e: PointerEvent<HTMLElement>) => boolean;
  move: (e: MoveMoveEvent) => void;
  end: (e: MoveEndEvent) => void;
}

interface BlockProps extends Omit<ButtonProps, 'className' | 'style' | 'children' | 'ref'> {
  ref?: Ref<HTMLButtonElement>;
  block: BlockView;
  /** the drag of the grid and this block's column, when dragging is available */
  drag?: BlockDrag;
  columnKey?: string;
  /** being dragged: shown faint (and busy while the move is sent) */
  moving?: 'drag' | 'pending';
}

/** The icon of a booking that is not in step with Unite, with its words where the block is wide enough. The words are also in the block's name and hover text. */
function SyncMark({ sync }: { sync: { kind: SyncKind; label: string } }) {
  const look = syncIcon(sync.kind);
  return (
    <span className="inline-flex items-center gap-1 font-medium text-[color:var(--color-ink)]">
      <Icon icon={look.icon} name={look.name} className="size-3 shrink-0" />
      <span className="hidden @[9rem]:inline">{sync.label}</span>
    </span>
  );
}

export function BookingBlock({ block, ref, drag, columnKey, moving, ...rest }: BlockProps) {
  // The hover text is kept closed from the press of a drag until the pointer comes back: the pointer is captured while
  // dragging, so no "leave" ever reaches the block and the text would stay on screen after the drop.
  const [tipOpen, setTipOpen] = useState(false);
  const { moveProps } = useMove({
    onMove: (e) => drag?.move(e),
    onMoveEnd: (e) => {
      setTipOpen(false);
      drag?.end(e);
    },
  });
  const dragProps =
    drag && columnKey && block.draggable
      ? {
          onPointerDown: (e: PointerEvent<HTMLElement>) => {
            // the grid decides (mouse or pen, not busy); if so useMove follows the pointer from here
            if (drag.press(block, columnKey, e)) {
              setTipOpen(false);
              moveProps.onPointerDown?.(e as never);
            }
          },
        }
      : {};
  const style = {
    insetBlockStart: `${block.top}%`,
    blockSize: `${block.height}%`,
    insetInlineStart: `calc(${(block.lane / block.lanes) * 100}% + 2px)`,
    inlineSize: `calc(${100 / block.lanes}% - 4px)`,
    ...(block.colour !== null ? { '--svc': `var(--color-svc-${block.colour + 1})` } : {}),
  } as CSSProperties;
  const muted = 'text-[color:var(--color-muted)] group-data-[hovered]:text-[color:var(--color-ink)]';
  return (
    <TooltipTrigger isOpen={tipOpen && !moving} onOpenChange={(open) => setTipOpen(open && !moving)}>
      <Button
        {...rest}
        {...dragProps}
        ref={ref}
        aria-label={block.accessibleName}
        aria-haspopup="dialog"
        data-booking-id={block.bookingId}
        data-cancelled={block.cancelled ? '' : undefined}
        data-sync={block.sync?.kind}
        data-moving={moving}
        style={style}
        className={cn(
          // absolutely placed inside its column; the lane decides the inline position, the times the block position.
          // It is its own container, so a narrow block can show the start time only (`@[5.5rem]` below).
          '@container group absolute data-[moving]:opacity-50 box-border flex min-h-6 flex-col items-start gap-0 overflow-hidden rounded-[var(--radius-control)] border px-2 py-1 text-start text-[length:var(--text-xs)] leading-tight outline-none transition-colors duration-[var(--duration-fast)] data-[focus-visible]:z-10 data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-1 data-[focus-visible]:outline-[color:var(--color-focus)]',
          block.cancelled
            ? 'border-dashed border-[color:var(--color-control-border)] bg-[var(--color-surface)] text-[color:var(--color-muted)] data-[hovered]:bg-[var(--color-canvas)]'
            : block.colour === null
              ? 'border-[color:var(--color-control-border)] bg-[var(--color-canvas)] text-[color:var(--color-ink)] data-[hovered]:bg-[var(--color-line)]'
              : 'border-[color:color-mix(in_srgb,var(--svc)_35%,var(--color-surface))] border-s-[3px] border-s-[color:var(--svc)] bg-[color-mix(in_srgb,var(--svc)_14%,var(--color-surface))] text-[color:var(--color-ink)] data-[hovered]:bg-[color-mix(in_srgb,var(--svc)_20%,var(--color-surface))]',
        )}
      >
        <span className="flex w-full min-w-0 flex-wrap items-baseline gap-x-1.5">
          {/* the start time first, so a narrow block never loses it; the end time and the rest are in the hover text and the name */}
          <bdi className={cn('tabular-nums', muted)}>
            <span className="@[5.5rem]:hidden">{block.startText}</span>
            <span className="hidden @[5.5rem]:inline">{block.timeRange}</span>
          </bdi>
          <span className={cn('min-w-0 break-words font-semibold', block.cancelled && 'line-through')}>
            {block.serviceName}
          </span>
          {block.sync ? <SyncMark sync={block.sync} /> : null}
        </span>
        {block.group || block.cancelled ? (
          <span className={cn('flex flex-wrap items-center gap-x-2', muted)}>
            {block.group ? <bdi className="tabular-nums">{block.group}</bdi> : null}
            {block.cancelled ? <span className="font-medium">{cancelledWord()}</span> : null}
          </span>
        ) : null}
        {block.clippedStart ? (
          <Icon
            icon={ChevronsUp}
            name="ChevronsUp"
            className="absolute end-1 top-0.5 size-3 text-[color:var(--color-muted)]"
          />
        ) : null}
        {block.clippedEnd ? (
          <Icon
            icon={ChevronsDown}
            name="ChevronsDown"
            className="absolute bottom-0.5 end-1 size-3 text-[color:var(--color-muted)]"
          />
        ) : null}
      </Button>
      {/* the full text on hover and focus, for a block too small to show it; the accessible name is complete without it */}
      <Tooltip placement="top">{block.fullText}</Tooltip>
    </TooltipTrigger>
  );
}

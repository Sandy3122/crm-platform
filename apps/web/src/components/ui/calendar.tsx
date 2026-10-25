import { ChevronLeft, ChevronRight } from 'lucide-react';
import type {
  CalendarCellProps,
  CalendarGridBodyProps,
  CalendarGridHeaderProps,
  CalendarGridProps,
  CalendarHeaderCellProps,
  CalendarProps,
  DateInputProps,
  DateSegmentProps,
  DateValue,
  RangeCalendarProps,
} from 'react-aria-components';
import {
  Calendar as AriaCalendar,
  CalendarCell as AriaCalendarCell,
  CalendarGrid as AriaCalendarGrid,
  CalendarGridBody as AriaCalendarGridBody,
  CalendarGridHeader as AriaCalendarGridHeader,
  CalendarHeaderCell as AriaCalendarHeaderCell,
  DateInput as AriaDateInput,
  DateSegment as AriaDateSegment,
  RangeCalendar as AriaRangeCalendar,
  Button,
  Heading,
} from 'react-aria-components';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';

const navButton =
  'inline-flex size-8 items-center justify-center rounded-[var(--radius-control)] text-[var(--color-ink)] outline-none hover:bg-[var(--color-canvas)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-[var(--color-focus)] data-[disabled]:opacity-50';

function CalendarHeader() {
  return (
    <header className="flex items-center justify-between gap-2 pb-2">
      <Button slot="previous" className={navButton}>
        <Icon icon={ChevronLeft} name="ChevronLeft" className="size-4" />
      </Button>
      <Heading className="text-center text-sm font-medium text-[var(--color-ink)]" />
      <Button slot="next" className={navButton}>
        <Icon icon={ChevronRight} name="ChevronRight" className="size-4" />
      </Button>
    </header>
  );
}

export function CalendarHeaderCell({ className, ...props }: CalendarHeaderCellProps) {
  return (
    <AriaCalendarHeaderCell
      className={cn('size-8 text-center text-xs font-medium text-[var(--color-muted)]', className)}
      {...props}
    />
  );
}

export function CalendarGridHeader({ children, ...props }: Partial<CalendarGridHeaderProps>) {
  return (
    <AriaCalendarGridHeader {...props}>
      {children ?? ((day: string) => <CalendarHeaderCell>{day}</CalendarHeaderCell>)}
    </AriaCalendarGridHeader>
  );
}

export function CalendarCell({ className, ...props }: CalendarCellProps) {
  return (
    <AriaCalendarCell
      className={(values) =>
        cn(
          'flex size-8 cursor-default items-center justify-center rounded-[var(--radius-full)] text-sm text-[var(--color-ink)] outline-none',
          'data-[hovered]:bg-[var(--color-canvas)]',
          'data-[today]:font-semibold data-[today]:underline data-[today]:underline-offset-4',
          'data-[selected]:bg-[var(--color-accent)] data-[selected]:text-[var(--color-on-accent)]',
          'data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-[var(--color-focus)]',
          'data-[outside-month]:invisible',
          'data-[disabled]:opacity-40 data-[unavailable]:text-[var(--color-danger)] data-[unavailable]:line-through',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    />
  );
}

export function CalendarGridBody({ children, ...props }: Partial<CalendarGridBodyProps>) {
  return (
    <AriaCalendarGridBody {...props}>
      {children ?? ((date: ReturnType<typeof Object>) => <CalendarCell date={date as never} />)}
    </AriaCalendarGridBody>
  );
}

export function CalendarGrid({ className, children, ...props }: Partial<CalendarGridProps>) {
  return (
    <AriaCalendarGrid className={cn('border-collapse', className as string)} {...props}>
      {children ?? (
        <>
          <CalendarGridHeader />
          <CalendarGridBody />
        </>
      )}
    </AriaCalendarGrid>
  );
}

export function Calendar<T extends DateValue>({ className, ...props }: Omit<CalendarProps<T>, 'children'>) {
  return (
    <AriaCalendar className={cn('w-fit p-3', className as string)} {...props}>
      <CalendarHeader />
      <CalendarGrid />
    </AriaCalendar>
  );
}

export function RangeCalendar<T extends DateValue>({
  className,
  ...props
}: Omit<RangeCalendarProps<T>, 'children'>) {
  return (
    <AriaRangeCalendar className={cn('w-fit p-3', className as string)} {...props}>
      <CalendarHeader />
      <CalendarGrid />
    </AriaRangeCalendar>
  );
}

export function DateSegment({ className, ...props }: DateSegmentProps) {
  return (
    <AriaDateSegment
      className={(values) =>
        cn(
          'rounded-[2px] px-0.5 text-sm tabular-nums text-[var(--color-ink)] outline-none',
          'data-[placeholder]:text-[var(--color-muted)]',
          'data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]',
          'data-[type=literal]:px-0 data-[disabled]:opacity-50',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    />
  );
}

export function DateInput({
  className,
  children,
  ...props
}: Omit<DateInputProps, 'children'> & { children?: DateInputProps['children'] }) {
  return (
    <AriaDateInput
      className={(values) =>
        cn(
          'flex min-h-8 items-center whitespace-nowrap',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    >
      {children ?? ((segment) => <DateSegment segment={segment} />)}
    </AriaDateInput>
  );
}

import { CalendarDays } from 'lucide-react';
import type { DatePickerProps, DateRangePickerProps, DateValue } from 'react-aria-components';
import {
  DatePicker as AriaDatePicker,
  DateRangePicker as AriaDateRangePicker,
  Button,
  Dialog,
  Group,
  Popover,
} from 'react-aria-components';
import { Calendar, DateInput, RangeCalendar } from '@/components/ui/calendar';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';

const group =
  'inline-flex h-9 items-center gap-1 rounded-[var(--radius-control)] border border-[var(--color-control-border)] bg-[var(--color-surface)] ps-3 pe-1 data-[focus-within]:outline-2 data-[focus-within]:outline-offset-2 data-[focus-within]:outline-[var(--color-focus)]';

const trigger =
  'inline-flex size-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--color-muted)] outline-none hover:bg-[var(--color-canvas)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-[var(--color-focus)]';

const popover =
  'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-float)]';

export function DatePicker<T extends DateValue>({
  className,
  ...props
}: Omit<DatePickerProps<T>, 'children'>) {
  return (
    <AriaDatePicker className={cn('group flex flex-col gap-1', className as string)} {...props}>
      <Group className={group}>
        <DateInput />
        <Button className={trigger}>
          <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
        </Button>
      </Group>
      <Popover className={popover}>
        <Dialog className="outline-none">
          <Calendar />
        </Dialog>
      </Popover>
    </AriaDatePicker>
  );
}

export function DateRangePicker<T extends DateValue>({
  className,
  ...props
}: Omit<DateRangePickerProps<T>, 'children'>) {
  return (
    <AriaDateRangePicker className={cn('group flex flex-col gap-1', className as string)} {...props}>
      <Group className={group}>
        <DateInput slot="start" />
        <span aria-hidden className="px-1 text-[var(--color-muted)]">
          –
        </span>
        <DateInput slot="end" className="flex-1" />
        <Button className={trigger}>
          <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
        </Button>
      </Group>
      <Popover className={popover}>
        <Dialog className="outline-none">
          <RangeCalendar />
        </Dialog>
      </Popover>
    </AriaDateRangePicker>
  );
}

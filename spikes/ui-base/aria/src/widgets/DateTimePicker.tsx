import { useState } from 'react';
import {
  DatePicker,
  Label,
  Group,
  DateInput,
  DateSegment,
  Button,
  Popover,
  Dialog,
  Calendar,
  CalendarGrid,
  CalendarGridHeader,
  CalendarHeaderCell,
  CalendarGridBody,
  CalendarCell,
  Heading,
  TimeField,
} from 'react-aria-components';
import {
  now,
  toZoned,
  getLocalTimeZone,
  toCalendarDate,
  toTime,
  type ZonedDateTime,
} from '@internationalized/date';

const DUBAI_TZ = 'Asia/Dubai';

export function DateTimePicker() {
  const [dubaiDateTime, setDubaiDateTime] = useState<ZonedDateTime>(
    now(DUBAI_TZ)
  );

  const localTz = getLocalTimeZone();
  const localEquivalent = toZoned(dubaiDateTime.toAbsoluteString() as never, localTz);

  return (
    <div style={{ border: '1px solid #ccc', padding: 16, borderRadius: 8 }}>
      <h2>1. Date &amp; Time Picker (Dubai → Local)</h2>

      <DatePicker
        value={toCalendarDate(dubaiDateTime)}
        onChange={(date) => {
          if (date) {
            const updated = dubaiDateTime.set({
              year: date.year,
              month: date.month,
              day: date.day,
            });
            setDubaiDateTime(updated);
          }
        }}
      >
        <Label>Booking date (Dubai)</Label>
        <Group style={{ display: 'flex', gap: 4, border: '1px solid #888', padding: '4px 8px', borderRadius: 4 }}>
          <DateInput>{(segment) => <DateSegment segment={segment} />}</DateInput>
          <Button>▼</Button>
        </Group>
        <Popover>
          <Dialog>
            <Calendar>
              <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Button slot="previous">◀</Button>
                <Heading />
                <Button slot="next">▶</Button>
              </header>
              <CalendarGrid>
                <CalendarGridHeader>
                  {(day) => <CalendarHeaderCell>{day}</CalendarHeaderCell>}
                </CalendarGridHeader>
                <CalendarGridBody>
                  {(date) => <CalendarCell date={date} />}
                </CalendarGridBody>
              </CalendarGrid>
            </Calendar>
          </Dialog>
        </Popover>
      </DatePicker>

      <div style={{ marginTop: 12 }}>
        <TimeField
          value={toTime(dubaiDateTime)}
          onChange={(time) => {
            if (time) {
              setDubaiDateTime(
                dubaiDateTime.set({ hour: time.hour, minute: time.minute, second: time.second })
              );
            }
          }}
        >
          <Label>Booking time (Dubai, {DUBAI_TZ})</Label>
          <DateInput>{(segment) => <DateSegment segment={segment} />}</DateInput>
        </TimeField>
      </div>

      <p style={{ marginTop: 8, fontSize: 14, color: '#666' }}>
        Local equivalent ({localTz}):{' '}
        <strong>{localEquivalent.toString()}</strong>
      </p>
    </div>
  );
}

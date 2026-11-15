// "When to sync" on one Unite connection (M3-19): how often the CRM reads from Unite, the last and the next time, and
// "Sync now". Three ways: every few minutes (the default), at set times on set days (in each Location's own time zone),
// or only when someone presses Sync now. The times are typed as `HH:MM` on a 24 hour clock in a plain text field (a
// time input would show AM and PM in some browsers), up to eight; the days are seven checkboxes, Monday first like the
// calendar. Nothing is sent that the form can refuse itself; a refusal from the server is put on its field in words.
//
// The page has no permission source, so the controls show for everyone and a 403 is said in words, like Pause and
// Resume. Focus stays on the button that was pressed (a pending Button keeps it); a refusal moves it to the first
// field to fix, or to the message.
import { CircleAlert, Info, Plus, RefreshCw, X } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { CheckboxGroup, Label, TextField } from 'react-aria-components';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FieldError } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { toast } from '@/components/ui/toast';
import { listWords, weekdayName, zoneCity, zoneOffset } from '@/lib/format';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import {
  type Connection,
  type ConnectionDetail,
  setSyncSchedule,
  syncNow,
  useUniteWrite,
} from './unite-data';
import { Fact } from './unite-parts';
import {
  checkSchedule,
  type HealthKind,
  MAX_TIMES,
  normalizeTime,
  refusedCodes,
  type ScheduleInput,
  type SyncMode,
  scheduleBody,
  scheduleChanged,
  scheduleIsClean,
  summaryOf,
  syncBlock,
  syncOf,
  type TimeCheck,
  WEEKDAYS,
  weekdayRun,
} from './unite-rules';
import { notHealthyWords } from './unite-sync-words';
import { bookingsWord } from './unite-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const LABEL = 'text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]';

/* ---- words ---- */

/** A place a connection is bound to: its name and its IANA time zone. */
export interface Place {
  name: string;
  zone: string;
}

const uniqueZones = (places: readonly Place[]): string[] => [...new Set(places.map((p) => p.zone))];

/** "Dubai time", or "each Location’s own time" when the zones differ; null when no Location is bound. */
function zoneShort(places: readonly Place[]): string | null {
  const zones = uniqueZones(places);
  const only = zones[0];
  if (only === undefined) return null;
  return zones.length === 1
    ? t('unite.sync.zone.short', '{city} time', { city: zoneCity(only) })
    : t('unite.sync.zone.many', 'each Location’s own time');
}

/** Which clock the times are on, in one sentence, or null when no Location is bound (so no zone exists to name). */
function zoneSentence(places: readonly Place[]): string | null {
  const zones = uniqueZones(places);
  const only = zones[0];
  if (only === undefined) return null;
  if (zones.length === 1) {
    return t('unite.sync.zone.one', 'Times are in {city} time ({offset}).', {
      city: zoneCity(only),
      offset: zoneOffset(only),
    });
  }
  const each = places.map((p) =>
    t('unite.sync.zone.place', '{name}: {city} time ({offset})', {
      name: p.name,
      city: zoneCity(p.zone),
      offset: zoneOffset(p.zone),
    }),
  );
  return t('unite.sync.zone.each', 'Each Location uses its own clock. {places}.', {
    places: listWords(each),
  });
}

/** How a connection syncs, in one short line (the list card and the facts). The zone is named when times are set. */
export function syncLine(c: Parameters<typeof summaryOf>[0], places: readonly Place[] = []): string {
  const s = summaryOf(c);
  if (s.kind === 'continuous') return t('unite.sync.line.continuous', 'Every few minutes');
  if (s.kind === 'manual') return t('unite.sync.line.manual', 'Only when you press Sync now');
  const times = listWords(s.times);
  let line = t('unite.sync.line.scheduled', 'Syncs at {times}', { times });
  if (!s.everyDay) {
    const run = weekdayRun(s.days);
    const days = run
      ? t('unite.sync.line.run', '{from} to {to}', {
          from: weekdayName(run.from, 'short'),
          to: weekdayName(run.to, 'short'),
        })
      : listWords(s.days.map((d) => weekdayName(d, 'short')));
    line = t('unite.sync.line.scheduledDays', 'Syncs at {times}, {days}', { times, days });
  }
  const zone = zoneShort(places);
  return zone ? t('unite.sync.line.zone', '{line} ({zone})', { line, zone }) : line;
}

const MODES: { mode: SyncMode; label: () => string; help: (bound: boolean) => string }[] = [
  {
    mode: 'continuous',
    label: () => t('unite.sync.mode.continuous', 'Every few minutes'),
    help: () => t('unite.sync.mode.continuous.help', 'Checks Unite every few minutes. This is the default.'),
  },
  {
    mode: 'scheduled',
    label: () => t('unite.sync.mode.scheduled', 'At set times'),
    help: (bound) =>
      [
        bound
          ? t(
              'unite.sync.mode.scheduled.help',
              'Syncs at the times and on the days you choose, in each Location’s own time zone.',
            )
          : t('unite.sync.mode.scheduled.help.none', 'Syncs at the times and on the days you choose.'),
        t(
          'unite.sync.stale.scheduled',
          'Between syncs, changes made in Unite (new or moved {bookings}) do not show in the CRM yet.',
          { bookings: bookingsWord() },
        ),
      ].join(' '),
  },
  {
    mode: 'manual',
    label: () => t('unite.sync.mode.manual', 'Only when you press Sync now'),
    help: () =>
      [
        t('unite.sync.mode.manual.help', 'Nothing is read from Unite until you press Sync now.'),
        t(
          'unite.sync.stale.manual',
          'Until someone presses it, changes made in Unite (new or moved {bookings}) do not show in the CRM, and the copy only gets older.',
          { bookings: bookingsWord() },
        ),
      ].join(' '),
  },
];

function rowWords(check: TimeCheck): string {
  switch (check) {
    case 'required':
      return t('unite.sync.time.required', 'Enter a time, for example 08:30.');
    case 'invalid':
      return t('unite.sync.time.invalid', 'Enter a time like 08:30, on a 24 hour clock.');
    case 'duplicate':
      return t('unite.sync.time.duplicate', 'This time is already in the list.');
  }
}

/** The words of a server refusal on one field, from its code. Never the code itself, never a value. */
function refusedWords(field: string, code: string): string {
  if (field === 'times') {
    if (code === 'too_many') {
      return t('unite.sync.times.tooMany', 'Use at most {max} times.', { max: MAX_TIMES });
    }
    if (code === 'required') return t('unite.sync.times.required', 'Add at least one time.');
    return t('unite.sync.times.invalid', 'Check the times. Use a 24 hour clock, like 08:30.');
  }
  if (field === 'days') {
    return code === 'required'
      ? t('unite.sync.days.required', 'Choose at least one day.')
      : t('unite.sync.days.invalid', 'Choose days from Monday to Sunday.');
  }
  return t('unite.sync.mode.invalid', 'Choose when to sync.');
}

/* ---- the form ---- */

interface Problems {
  mode?: string;
  times?: string;
  days?: string;
  /** by the key of the row */
  rows: Record<number, string>;
}

const NO_PROBLEMS: Problems = { rows: {} };

function ErrorLine({ id, role, children }: { id: string; role?: 'alert'; children: string }) {
  return (
    <p
      id={id}
      role={role}
      className="flex items-start gap-1 text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
    >
      <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

interface Row {
  key: number;
  text: string;
}

function ScheduleForm({ connection, places }: { connection: ConnectionDetail; places: readonly Place[] }) {
  const start = syncOf(connection);
  const nextKey = useRef(0);
  const makeRow = (text: string): Row => ({ key: nextKey.current++, text });
  const [mode, setMode] = useState<SyncMode>(start.mode);
  const [rows, setRows] = useState<Row[]>(() => (start.times.length > 0 ? start.times : ['']).map(makeRow));
  const [days, setDays] = useState<number[]>(start.days);
  const [problems, setProblems] = useState<Problems>(NO_PROBLEMS);
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const inputs = useRef(new Map<number, HTMLInputElement>());
  const [focusRequest, setFocusRequest] = useState<{ target: number | 'add' } | null>(null);
  const refusal = useRef<Record<string, string>>({});
  const ids = { times: useId(), timesHelp: useId(), timesError: useId(), modeError: useId() };

  const write = useUniteWrite<ReturnType<typeof scheduleBody>, Connection>({
    op: 'schedule',
    id: connection.id,
    place: (field) => (field === 'mode' || field === 'times' || field === 'days' ? field : null),
    call: async (body, headers) => {
      const result = await setSyncSchedule(connection.id)(body, headers);
      refusal.current = result.response.ok ? {} : refusedCodes(result.error);
      return result;
    },
  });

  // after Add or Remove, focus goes to the field that was added, or to the one next to the removed row
  useEffect(() => {
    if (!focusRequest) return;
    const { target } = focusRequest;
    (target === 'add' ? addRef.current : inputs.current.get(target))?.focus();
  }, [focusRequest]);

  const input = (): ScheduleInput => ({ mode, rows: rows.map((r) => r.text), days });

  const focusFirstProblem = (p: Problems) => {
    requestAnimationFrame(() => {
      const form = formRef.current;
      const first = (selector: string) => form?.querySelector<HTMLElement>(selector);
      const target = p.mode
        ? first('[data-group="mode"] input:checked')
        : Object.keys(p.rows).length > 0 || p.times
          ? (first('[data-group="times"] input[aria-invalid="true"]') ??
            first('[data-group="times"] input') ??
            addRef.current)
          : p.days
            ? first('[data-group="days"] input')
            : null;
      (target ?? alertRef.current)?.focus();
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = checkSchedule(input());
    if (!scheduleIsClean(found)) {
      const next: Problems = { rows: {} };
      found.rows.forEach((check, i) => {
        const row = rows[i];
        if (check && row) next.rows[row.key] = rowWords(check);
      });
      if (found.times === 'required') next.times = refusedWords('times', 'required');
      if (found.times === 'too_many') next.times = refusedWords('times', 'too_many');
      if (found.days) next.days = refusedWords('days', 'required');
      setProblems(next);
      focusFirstProblem(next);
      return;
    }
    setProblems(NO_PROBLEMS);
    // the times are written the way they are sent, so what is on the screen is what was saved
    setRows((current) => current.map((r) => ({ ...r, text: normalizeTime(r.text) ?? r.text })));
    const body = scheduleBody(input());
    const done = await write.submit(body);
    if (done) {
      toast(t('unite.sync.saved', 'Sync schedule saved'));
      // in order of the day, as the summary says them
      if (body.mode === 'scheduled') setRows(body.times.map(makeRow));
      return;
    }
    const next: Problems = { rows: {} };
    for (const [field, code] of Object.entries(refusal.current)) {
      if (field === 'mode' || field === 'times' || field === 'days') next[field] = refusedWords(field, code);
    }
    setProblems(next);
    focusFirstProblem(next);
  };

  const changeRow = (key: number, text: string) => {
    setRows((current) => current.map((r) => (r.key === key ? { ...r, text } : r)));
    setProblems((p) => {
      const { [key]: _gone, ...rest } = p.rows;
      const { times: _times, ...others } = p;
      return { ...others, rows: rest };
    });
  };

  const addRow = () => {
    const row = makeRow('');
    setFocusRequest({ target: row.key });
    setRows((current) => [...current, row]);
    setProblems((p) => ({ ...p, times: undefined }));
  };

  const removeRow = (key: number) => {
    const at = rows.findIndex((r) => r.key === key);
    const neighbour = rows[at + 1] ?? rows[at - 1];
    setFocusRequest({ target: neighbour ? neighbour.key : 'add' });
    setRows((current) => current.filter((r) => r.key !== key));
    setProblems((p) => {
      const { [key]: _gone, ...rest } = p.rows;
      return { ...p, times: undefined, rows: rest };
    });
  };

  const scheduled = mode === 'scheduled';
  const bound = connection.locations.length > 0;
  const changed = scheduleChanged(input(), start);
  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={(e) => void submit(e)}
      aria-busy={write.pending}
      className="flex flex-col gap-5"
    >
      <FormErrorSummary ref={alertRef} message={write.message} />
      <div data-group="mode" className="flex flex-col gap-1.5">
        <RadioGroup
          aria-label={t('unite.sync.mode.group', 'How to sync')}
          aria-describedby={problems.mode ? ids.modeError : undefined}
          value={mode}
          isInvalid={Boolean(problems.mode)}
          onChange={(value) => {
            setMode(value as SyncMode);
            setProblems((p) => ({ ...p, mode: undefined }));
          }}
          className="gap-3"
        >
          {MODES.map((m) => (
            <div key={m.mode} className="flex flex-col gap-0.5">
              <Radio value={m.mode} aria-describedby={`${ids.times}-${m.mode}`} data-mode={m.mode}>
                {m.label()}
              </Radio>
              <p id={`${ids.times}-${m.mode}`} className={`ps-6 ${QUIET}`}>
                {m.help(bound)}
              </p>
            </div>
          ))}
        </RadioGroup>
        {problems.mode ? <ErrorLine id={ids.modeError}>{problems.mode}</ErrorLine> : null}
      </div>

      {scheduled ? (
        <div className="flex flex-col gap-5 border-s-2 border-[var(--color-line)] ps-4">
          <fieldset
            data-group="times"
            aria-labelledby={ids.times}
            aria-describedby={problems.times ? ids.timesError : undefined}
            className="flex min-w-0 flex-col gap-2"
          >
            <div>
              <p id={ids.times} className={LABEL}>
                {t('unite.sync.times.label', 'Times')}
              </p>
              <p id={ids.timesHelp} className={QUIET}>
                {[
                  t('unite.sync.times.help', '24 hour clock, for example 08:00 or 18:30. Up to {max}.', {
                    max: MAX_TIMES,
                  }),
                  zoneSentence(places) ??
                    (bound
                      ? t('unite.sync.zone.own', 'Each Location uses its own time zone.')
                      : t('unite.sync.zone.none', 'Connect a Location to set the time zone.')),
                  t('unite.sync.times.next', 'A change made in Unite shows up at the next of these times.'),
                ].join(' ')}
              </p>
            </div>
            <ul className="flex flex-col gap-2">
              {rows.map((row, i) => (
                <li
                  key={row.key}
                  className="grid grid-cols-[7rem_auto] items-center justify-start gap-x-2 gap-y-1"
                >
                  <TextField
                    aria-label={t('unite.sync.time.n', 'Time {n}', { n: i + 1 })}
                    aria-describedby={ids.timesHelp}
                    value={row.text}
                    onChange={(text) => changeRow(row.key, text)}
                    isInvalid={Boolean(problems.rows[row.key])}
                    validationBehavior="aria"
                    className="contents"
                  >
                    <Input
                      ref={(el) => {
                        if (el) inputs.current.set(row.key, el);
                        else inputs.current.delete(row.key);
                      }}
                      dir="ltr"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={5}
                      placeholder={t('unite.sync.time.placeholder', 'HH:MM')}
                      className="col-start-1 row-start-1 w-full"
                      onBlur={() => {
                        const time = normalizeTime(row.text);
                        if (time && time !== row.text) changeRow(row.key, time);
                      }}
                    />
                    <FieldError className="col-span-2 row-start-2">{problems.rows[row.key] ?? ''}</FieldError>
                  </TextField>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="col-start-2 row-start-1"
                    aria-label={t('unite.sync.time.remove', 'Remove time {n}', { n: i + 1 })}
                    onPress={() => removeRow(row.key)}
                  >
                    <Icon icon={X} name="X" className="size-4" />
                  </Button>
                </li>
              ))}
            </ul>
            {problems.times ? <ErrorLine id={ids.timesError}>{problems.times}</ErrorLine> : null}
            <div>
              <Button
                ref={addRef}
                variant="outline"
                size="sm"
                isDisabled={rows.length >= MAX_TIMES}
                onPress={addRow}
              >
                <Icon icon={Plus} name="Plus" className="size-4" />
                {t('unite.sync.time.add', 'Add a time')}
              </Button>
            </div>
          </fieldset>

          <CheckboxGroup
            data-group="days"
            value={days.map(String)}
            onChange={(value) => {
              setDays(value.map(Number).sort((a, b) => a - b));
              setProblems((p) => ({ ...p, days: undefined }));
            }}
            isInvalid={Boolean(problems.days)}
            validationBehavior="aria"
            className="flex flex-col gap-2"
          >
            <Label className={LABEL}>{t('unite.sync.days.label', 'Days')}</Label>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {WEEKDAYS.map((d) => (
                <Checkbox key={d} value={String(d)}>
                  {weekdayName(d)}
                </Checkbox>
              ))}
            </div>
            <FieldError>{problems.days ?? ''}</FieldError>
          </CheckboxGroup>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button type="submit" isPending={write.pending}>
          {write.pending ? t('unite.sync.saving', 'Saving…') : t('unite.sync.save', 'Save schedule')}
        </Button>
        {/* always on the page, so a screen reader hears the words when they appear */}
        <span role="status" data-unsaved={changed} className={`${QUIET} empty:hidden`}>
          {changed ? t('unite.sync.unsaved', 'Not saved yet') : ''}
        </span>
      </div>
    </form>
  );
}

/* ---- the facts and Sync now ---- */

function nextWords(
  c: ConnectionDetail,
  block: ReturnType<typeof syncBlock>,
  when: (iso: string | null) => string | null,
): string {
  switch (block) {
    case 'paused':
      return t('unite.sync.next.paused', 'Not until the connection is resumed');
    case 'failing':
      return t(
        'unite.sync.next.failing',
        'Not until the credentials are replaced and the connection is resumed',
      );
    case 'off':
      return t('unite.sync.next.off', 'Not while the connection is turned off');
    case 'noLocation':
      return t('unite.sync.next.noLocation', 'Not until a Location is connected');
  }
  if (syncOf(c).mode === 'manual') return t('unite.sync.next.manual', 'Only when you press Sync now');
  return when(c.next_sync_at ?? null) ?? t('unite.sync.next.none', 'Nothing planned yet');
}

/** The short reason Sync now cannot be pressed yet, said next to the button and tied to it. */
function blockWords(block: NonNullable<ReturnType<typeof syncBlock>>): string {
  switch (block) {
    case 'paused':
      return t('unite.sync.now.blocked.paused', 'Resume the connection to sync');
    case 'failing':
      return t('unite.sync.now.blocked.failing', 'Replace the credentials to sync');
    case 'off':
      return t('unite.sync.now.blocked.off', 'The connection is turned off');
    case 'noLocation':
      return t('unite.sync.now.blocked.noLocation', 'Connect a Location to start syncing');
  }
}

function SyncNow({
  connection,
  kind,
  block,
}: {
  connection: ConnectionDetail;
  kind: HealthKind;
  block: ReturnType<typeof syncBlock>;
}) {
  const write = useUniteWrite({
    op: 'syncNow',
    id: connection.id,
    call: syncNow(connection.id),
    words: (error) => (error.code === 'unite_sync_not_healthy' ? notHealthyWords(kind === 'failing') : null),
  });
  const [requested, setRequested] = useState(false);
  const noteId = useId();
  const errorId = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <Button
        variant="outline"
        isPending={write.pending}
        isDisabled={block !== null}
        aria-describedby={noteId}
        onPress={() => {
          setRequested(false);
          void write.submit({}).then((done) => {
            if (done) setRequested(true);
          });
        }}
      >
        <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
        {write.pending ? t('unite.sync.now.pending', 'Starting…') : t('unite.sync.now', 'Sync now')}
      </Button>
      {block ? (
        <span id={noteId} data-blocked={block} className={`flex items-center gap-1.5 ${QUIET}`}>
          <Icon icon={Info} name="Info" className="size-4 shrink-0" />
          {blockWords(block)}
        </span>
      ) : (
        <span id={noteId} className={QUIET}>
          {t('unite.sync.now.help', 'Reads Unite now, in any mode. It can be pressed once every 5 minutes.')}
        </span>
      )}
      {write.message ? (
        <div className="basis-full">
          <ErrorLine id={errorId} role="alert">
            {write.message}
          </ErrorLine>
        </div>
      ) : null}
      {/* always on the page, so a screen reader hears the words when they appear */}
      <p
        role="status"
        className="basis-full text-[length:var(--text-sm)] text-[var(--color-ink)] empty:hidden"
      >
        {requested && !write.message
          ? t(
              'unite.sync.now.requested',
              'Sync started. New data from Unite arrives over the next few minutes.',
            )
          : ''}
      </p>
    </div>
  );
}

export function SyncSection({
  connection,
  kind,
  when,
}: {
  connection: ConnectionDetail;
  kind: HealthKind;
  when: (iso: string | null) => string | null;
}) {
  const lookup = useLocations();
  const places = connection.locations.flatMap((b): Place[] => {
    const place = lookup.byId.get(b.location_id);
    return place ? [{ name: place.name, zone: place.time_zone }] : [];
  });
  const block = syncBlock(kind, connection.locations.length);
  const last = when(connection.last_success_at);
  return (
    <RecordSection
      title={t('unite.sync.title', 'When to sync')}
      description={t('unite.sync.description', 'Choose how often the CRM reads from Unite.')}
    >
      <div className="flex flex-col gap-6">
        <ScheduleForm connection={connection} places={places} />
        <dl className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-x-6 gap-y-4 border-t border-[var(--color-line)] pt-5">
          <Fact label={t('unite.sync.last', 'Last synced')}>
            {last ?? t('unite.sync.last.never', 'No successful read yet')}
          </Fact>
          <Fact label={t('unite.sync.next', 'Next sync')}>{nextWords(connection, block, when)}</Fact>
          <Fact label={t('unite.sync.how', 'Current schedule')}>{syncLine(connection, places)}</Fact>
        </dl>
        <SyncNow connection={connection} kind={kind} block={block} />
      </div>
    </RecordSection>
  );
}

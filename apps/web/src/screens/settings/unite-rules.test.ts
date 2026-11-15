import { describe, expect, it } from 'vitest';
import {
  checkOptional,
  checkSchedule,
  checkText,
  checkTimes,
  credentialBody,
  freeLocations,
  healthActions,
  healthKind,
  isConnectionId,
  LIMITS,
  liftRefusal,
  mappableServices,
  normalizeTime,
  refusedCodes,
  scheduleBody,
  scheduleChanged,
  scheduleIsClean,
  sortTimes,
  summaryOf,
  syncBlock,
  syncOf,
  weekdayRun,
} from './unite-rules';

const body = (code: string, over: Record<string, unknown> = {}) => ({
  status: 400,
  code: 'bad_request',
  title: 'Bad request',
  errors: [{ field: 'location_id', code }],
  ...over,
});

describe('the connection id in the address', () => {
  it('accepts a UUID and nothing else', () => {
    expect(isConnectionId('01900000-0000-7000-8000-d00000000001')).toBe(true);
    expect(isConnectionId('test.person@example.test')).toBe(false);
    expect(isConnectionId('')).toBe(false);
    expect(isConnectionId(null)).toBe(false);
    expect(isConnectionId('01900000-0000-7000-8000-d00000000001/../x')).toBe(false);
  });
});

describe('health', () => {
  it('tells the four states apart; a turned-off connection is "off" whatever its health', () => {
    expect(healthKind({ health: 'healthy', state: 'active' })).toBe('healthy');
    expect(healthKind({ health: 'unhealthy', state: 'active' })).toBe('failing');
    expect(healthKind({ health: 'paused', state: 'active' })).toBe('paused');
    expect(healthKind({ health: 'healthy', state: 'disabled' })).toBe('off');
  });

  it('offers Pause while it runs, Resume while it is paused, both while it fails, neither when off', () => {
    expect(healthActions('healthy')).toEqual({ pause: true, resume: false });
    expect(healthActions('paused')).toEqual({ pause: false, resume: true });
    expect(healthActions('failing')).toEqual({ pause: true, resume: true });
    expect(healthActions('off')).toEqual({ pause: false, resume: false });
  });
});

describe('liftRefusal', () => {
  it('words live_bookings_exist for the action it came from', () => {
    expect((liftRefusal('bind', body('live_bookings_exist')) as { code: string }).code).toBe(
      'unite_bind_live_bookings',
    );
    expect((liftRefusal('unbind', body('live_bookings_exist')) as { code: string }).code).toBe(
      'unite_unbind_bookings_ahead',
    );
  });

  it('lifts already_bound (bind) and already_exists (create), and drops the field errors', () => {
    const bound = liftRefusal('bind', body('already_bound')) as { code: string; errors: unknown[] };
    expect(bound.code).toBe('unite_already_bound');
    expect(bound.errors).toEqual([]);
    const name = liftRefusal('create', {
      ...body('already_exists'),
      errors: [{ field: 'name', code: 'already_exists' }],
    });
    expect((name as { code: string }).code).toBe('unite_name_in_use');
  });

  it('leaves everything else as it is', () => {
    const other = body('unknown_reference');
    expect(liftRefusal('bind', other)).toBe(other);
    const same = body('live_bookings_exist');
    expect(liftRefusal('pause', same)).toBe(same);
    expect(liftRefusal('create', same)).toBe(same);
    expect(liftRefusal('bind', null)).toBeNull();
    expect(liftRefusal('bind', 'text')).toBe('text');
    expect(liftRefusal('bind', { code: 'forbidden' })).toEqual({ code: 'forbidden' });
  });

  it('copies no value out of the body: a secret placed in it does not reach the result code', () => {
    const lifted = liftRefusal('bind', body('already_bound', { detail: 'KEY-123' })) as Record<
      string,
      unknown
    >;
    expect(lifted.code).toBe('unite_already_bound');
  });
});

describe('checks and lists', () => {
  it('checkText trims, and names the two problems', () => {
    expect(checkText('   ', 10)).toBe('required');
    expect(checkText('abc', 10)).toBeNull();
    expect(checkText(' abcdefghijk ', 10)).toBe('tooLong');
    expect(checkText('abcdefghij', 10)).toBeNull();
  });

  it('freeLocations leaves out the bound ones', () => {
    expect(freeLocations([{ id: 'a' }, { id: 'b' }], ['a'])).toEqual([{ id: 'b' }]);
    expect(freeLocations([{ id: 'a' }], [])).toEqual([{ id: 'a' }]);
  });

  it('mappableServices leaves out the fallback service', () => {
    expect(mappableServices([{ id: 'a' }, { id: 'f' }], 'f')).toEqual([{ id: 'a' }]);
    expect(mappableServices([{ id: 'a' }], null)).toEqual([{ id: 'a' }]);
  });
});

describe('the optional first token', () => {
  const base = { appId: ' TEST-APP ', appKey: ' TEST-KEY ' };
  it('is not part of the body when empty or only spaces', () => {
    expect(credentialBody({ ...base, initialToken: '' })).toEqual({
      app_id: 'TEST-APP',
      app_key: 'TEST-KEY',
    });
    expect('initial_token' in credentialBody({ ...base, initialToken: '   ' })).toBe(false);
  });
  it('is sent trimmed when something was typed', () => {
    expect(credentialBody({ ...base, initialToken: ' TEST-TOKEN ' })).toEqual({
      app_id: 'TEST-APP',
      app_key: 'TEST-KEY',
      initial_token: 'TEST-TOKEN',
    });
  });
  it('is checked only for length: empty is allowed, the server limit is not exceeded', () => {
    expect(checkOptional('', LIMITS.token)).toBeNull();
    expect(checkOptional('   ', LIMITS.token)).toBeNull();
    expect(checkOptional('x'.repeat(LIMITS.token), LIMITS.token)).toBeNull();
    expect(checkOptional('x'.repeat(LIMITS.token + 1), LIMITS.token)).toBe('tooLong');
  });
  it('the app key stays required', () => {
    expect(checkText('', LIMITS.credential)).toBe('required');
  });
});

describe('Sync now refusals', () => {
  const refused = (code: string) => ({
    status: 400,
    code: 'bad_request',
    errors: [{ field: 'connection_id', code }],
  });
  it('lifts each known code to a code of its own and drops the field errors', () => {
    expect(liftRefusal('syncNow', refused('not_healthy'))).toMatchObject({
      code: 'unite_sync_not_healthy',
      errors: [],
    });
    expect(liftRefusal('syncNow', refused('no_locations'))).toMatchObject({
      code: 'unite_sync_no_locations',
    });
    expect(liftRefusal('syncNow', refused('sync_too_soon'))).toMatchObject({ code: 'unite_sync_too_soon' });
  });
  it('leaves an unknown code and the other actions alone', () => {
    const other = refused('something_new');
    expect(liftRefusal('syncNow', other)).toBe(other);
    expect(liftRefusal('pause', refused('not_healthy'))).toEqual(refused('not_healthy'));
    expect(liftRefusal('schedule', refused('not_healthy'))).toEqual(refused('not_healthy'));
  });
});

describe('what a connection says about its sync', () => {
  it('defaults to every few minutes, no times and every day when the fields are absent', () => {
    expect(syncOf({})).toEqual({ mode: 'continuous', times: [], days: [1, 2, 3, 4, 5, 6, 7] });
    expect(syncOf({ sync_days: [] }).days).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
  it('sorts the times and the days and drops repeats', () => {
    expect(
      syncOf({ sync_mode: 'scheduled', sync_times: ['18:30', '08:00', '08:00'], sync_days: [5, 1, 1, 3] }),
    ).toEqual({
      mode: 'scheduled',
      times: ['08:00', '18:30'],
      days: [1, 3, 5],
    });
  });
  it('shapes the summary: nothing for the other modes, the times and days for a scheduled one', () => {
    expect(summaryOf({})).toEqual({ kind: 'continuous' });
    expect(summaryOf({ sync_mode: 'manual', sync_times: ['08:00'] })).toEqual({ kind: 'manual' });
    expect(summaryOf({ sync_mode: 'scheduled', sync_times: ['18:30', '08:00'] })).toEqual({
      kind: 'scheduled',
      times: ['08:00', '18:30'],
      days: [1, 2, 3, 4, 5, 6, 7],
      everyDay: true,
    });
    expect(
      summaryOf({ sync_mode: 'scheduled', sync_times: ['08:00'], sync_days: [1, 2, 3, 4, 5] }),
    ).toMatchObject({
      everyDay: false,
      days: [1, 2, 3, 4, 5],
    });
  });
  it('finds a run of weekdays', () => {
    expect(weekdayRun([1, 2, 3, 4, 5])).toEqual({ from: 1, to: 5 });
    expect(weekdayRun([1, 2])).toBeNull();
    expect(weekdayRun([1, 3, 4, 5])).toBeNull();
    expect(weekdayRun([])).toBeNull();
  });
});

describe('times of day', () => {
  it('accepts 24 hour times in the usual ways and gives HH:MM', () => {
    expect(normalizeTime('08:30')).toBe('08:30');
    expect(normalizeTime('8:30')).toBe('08:30');
    expect(normalizeTime(' 0830 ')).toBe('08:30');
    expect(normalizeTime('23:59')).toBe('23:59');
    expect(normalizeTime('00:00')).toBe('00:00');
  });
  it('refuses what is not a time', () => {
    for (const bad of ['', '24:00', '12:60', '8', '8.30', '8:3', 'ab:cd', '1230pm', '123:45']) {
      expect(normalizeTime(bad)).toBeNull();
    }
  });
  it('sorts in order of the day, each once', () => {
    expect(sortTimes(['18:30', '08:00', '08:00', '12:15'])).toEqual(['08:00', '12:15', '18:30']);
  });
  it('checks each row: empty is required, bad is invalid, a repeat is duplicate (the later row)', () => {
    expect(checkTimes(['08:00', '', 'xx', '8:00', '09:00'])).toEqual([
      null,
      'required',
      'invalid',
      'duplicate',
      null,
    ]);
  });
});

describe('the schedule form', () => {
  const ok = { mode: 'scheduled', rows: ['08:00', '18:30'], days: [1, 3] } as const;
  it('needs at least one time and one day, only when scheduled', () => {
    expect(scheduleIsClean(checkSchedule(ok))).toBe(true);
    expect(checkSchedule({ ...ok, rows: [] }).times).toBe('required');
    expect(checkSchedule({ ...ok, days: [] }).days).toBe('required');
    expect(scheduleIsClean(checkSchedule({ mode: 'manual', rows: [], days: [] }))).toBe(true);
    expect(scheduleIsClean(checkSchedule({ mode: 'continuous', rows: ['zz'], days: [] }))).toBe(true);
  });
  it('allows at most eight times', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `0${i + 1}:00`);
    expect(checkSchedule({ ...ok, rows: nine }).times).toBe('too_many');
    expect(checkSchedule({ ...ok, rows: nine.slice(0, 8) }).times).toBeNull();
  });
  it('flags a bad or repeated row', () => {
    expect(scheduleIsClean(checkSchedule({ ...ok, rows: ['08:00', '8:00'] }))).toBe(false);
    expect(scheduleIsClean(checkSchedule({ ...ok, rows: ['25:00'] }))).toBe(false);
  });
  it('builds the body: times and days only for a scheduled connection, normalised and sorted', () => {
    expect(scheduleBody({ mode: 'continuous', rows: ['08:00'], days: [1] })).toEqual({ mode: 'continuous' });
    expect(scheduleBody({ mode: 'manual', rows: ['08:00'], days: [1] })).toEqual({ mode: 'manual' });
    expect(scheduleBody({ mode: 'scheduled', rows: ['18:30', '8:00', '0800'], days: [5, 1, 1] })).toEqual({
      mode: 'scheduled',
      times: ['08:00', '18:30'],
      days: [1, 5],
    });
  });
});

describe('the codes of a refused schedule', () => {
  it('keeps field and code only, the first code of a field', () => {
    expect(
      refusedCodes({
        errors: [
          { field: 'times', code: 'invalid', value: '25:00' },
          { field: 'times', code: 'too_many' },
          { field: 'days', code: 'required' },
        ],
      }),
    ).toEqual({ times: 'invalid', days: 'required' });
  });
  it('gives nothing for any other body', () => {
    expect(refusedCodes(null)).toEqual({});
    expect(refusedCodes({ errors: 'x' })).toEqual({});
    expect(refusedCodes({ errors: [{ field: 3, code: 'x' }, null] })).toEqual({});
  });
});

describe('the form against what is saved', () => {
  const saved = syncOf({ sync_mode: 'scheduled', sync_times: ['08:00', '18:30'], sync_days: [1, 2, 3] });
  const same = { mode: 'scheduled', rows: ['18:30', '8:00'], days: [3, 2, 1] } as const;
  it('is not a change when only the order or the way a time is typed differs', () => {
    expect(scheduleChanged(same, saved)).toBe(false);
  });
  it('is a change in the mode, a time or a day', () => {
    expect(scheduleChanged({ ...same, mode: 'manual' }, saved)).toBe(true);
    expect(scheduleChanged({ ...same, rows: ['08:00'] }, saved)).toBe(true);
    expect(scheduleChanged({ ...same, rows: ['08:00', '18:30', ''] }, saved)).toBe(true);
    expect(scheduleChanged({ ...same, rows: ['08:00', 'xx'] }, saved)).toBe(true);
    expect(scheduleChanged({ ...same, days: [1, 2] }, saved)).toBe(true);
  });
  it('ignores times and days while the connection is not scheduled', () => {
    expect(
      scheduleChanged({ mode: 'manual', rows: ['01:00'], days: [] }, syncOf({ sync_mode: 'manual' })),
    ).toBe(false);
    expect(scheduleChanged({ mode: 'continuous', rows: [''], days: [1] }, syncOf({}))).toBe(false);
  });
});

describe('what stops Sync now before it is pressed', () => {
  it('names the state of the connection first, then a missing Location', () => {
    expect(syncBlock('paused', 1)).toBe('paused');
    expect(syncBlock('failing', 0)).toBe('failing');
    expect(syncBlock('off', 1)).toBe('off');
    expect(syncBlock('healthy', 0)).toBe('noLocation');
    expect(syncBlock('healthy', 2)).toBeNull();
  });
});

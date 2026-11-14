import { describe, expect, it } from 'vitest';
import {
  checkText,
  freeLocations,
  healthActions,
  healthKind,
  isConnectionId,
  liftRefusal,
  mappableServices,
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

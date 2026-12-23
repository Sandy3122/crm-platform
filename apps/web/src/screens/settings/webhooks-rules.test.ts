// M12-15: the rules of the Webhooks screen. What the screen offers must follow the state the API reported, and the form
// must send exactly the change the person made. Wording and looks are not tested here.
import { describe, expect, it } from 'vitest';
import {
  activeClients,
  addressChanged,
  answerTime,
  canEnable,
  canReplay,
  capOf,
  capReached,
  checkAddress,
  checkPicked,
  ifMatchOf,
  isEndpointId,
  type Picked,
  pausedAtLatest,
  pickedFrom,
  replacedKey,
  replayNeedsEnable,
  sameSubscriptions,
  shownState,
  takesMessages,
  toSubscriptions,
  withChange,
  withType,
} from './webhooks-rules';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-23T12:00:00Z');
const ok = { state: 'healthy', service_client_status: 'active' } as const;

describe('what the screen offers follows the state', () => {
  it('a disabled client wins over the state: nothing can be done but delete', () => {
    const e = { state: 'healthy', service_client_status: 'disabled' } as const;
    expect(shownState(e)).toBe('client_disabled');
    expect(canEnable({ state: 'paused', service_client_status: 'disabled' })).toBe(false);
    expect(takesMessages(e)).toBe(false);
  });

  it('enable again is for paused and turned off webhooks only; messages go out for healthy and failing ones', () => {
    for (const state of ['paused', 'disabled'] as const) {
      expect(canEnable({ state, service_client_status: 'active' })).toBe(true);
      expect(takesMessages({ state, service_client_status: 'active' })).toBe(false);
    }
    for (const state of ['healthy', 'failing'] as const) {
      expect(canEnable({ state, service_client_status: 'active' })).toBe(false);
      expect(takesMessages({ state, service_client_status: 'active' })).toBe(true);
    }
  });

  it('only a change that was not delivered, within 30 days, on a webhook that takes messages, can be sent again', () => {
    const dead = {
      kind: 'change',
      state: 'dead',
      created_at: new Date(NOW - 2 * HOUR).toISOString(),
    } as const;
    expect(canReplay(ok, dead, NOW)).toBe(true);
    expect(canReplay(ok, { ...dead, kind: 'ping' }, NOW)).toBe(false);
    for (const state of ['waiting', 'sending', 'delivered', 'dropped'] as const)
      expect(canReplay(ok, { ...dead, state }, NOW)).toBe(false);
    expect(canReplay({ ...ok, state: 'paused' }, dead, NOW)).toBe(false);
    expect(canReplay(ok, { ...dead, created_at: new Date(NOW - 31 * 24 * HOUR).toISOString() }, NOW)).toBe(
      false,
    );
    expect(canReplay(ok, { ...dead, created_at: 'not a date' }, NOW)).toBe(false);
  });

  it('on a paused webhook the page says to enable it first, only when a change could be sent again', () => {
    const paused = { state: 'paused', service_client_status: 'active' } as const;
    expect(replayNeedsEnable(paused, [{ kind: 'change', state: 'dead' }])).toBe(true);
    expect(replayNeedsEnable(paused, [{ kind: 'ping', state: 'dead' }])).toBe(false);
    expect(replayNeedsEnable(ok, [{ kind: 'change', state: 'dead' }])).toBe(false);
  });

  it('a failing webhook is paused at the latest 91 hours after the failing time began; others have no such time', () => {
    const since = '2026-12-20T00:00:00Z';
    expect(pausedAtLatest({ state: 'failing', failing_since: since })).toBe(Date.parse(since) + 91 * HOUR);
    expect(pausedAtLatest({ state: 'failing', failing_since: null })).toBeNull();
    expect(pausedAtLatest({ state: 'paused', failing_since: since })).toBeNull();
  });

  it('a replaced key counts only until its time is over', () => {
    const keys = (expires: string | null) =>
      [
        { id: 'a', public_key: null, created_at: '2026-12-01T00:00:00Z', expires_at: null },
        { id: 'b', public_key: null, created_at: '2026-11-01T00:00:00Z', expires_at: expires },
      ] as never;
    expect(replacedKey({ keys: keys(new Date(NOW + HOUR).toISOString()) }, NOW)?.id).toBe('b');
    expect(replacedKey({ keys: keys(new Date(NOW - HOUR).toISOString()) }, NOW)).toBeNull();
    expect(replacedKey({ keys: [keys(null)[0]] as never }, NOW)).toBeNull();
  });

  it('If-Match is the etag in quotes, and an id in the address must be a UUID', () => {
    expect(ifMatchOf({ etag: 'abc' })).toBe('"abc"');
    expect(isEndpointId('0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee')).toBe(true);
    expect(isEndpointId('<script>')).toBe(false);
    expect(isEndpointId(null)).toBe(false);
  });
});

describe('the answer time reads as the contract describes it', () => {
  it('no answer, fewer than 20 answers (the slowest), and the 95th percentile', () => {
    expect(answerTime({ response_time_p95_ms: null, response_time_sample: 0 })).toEqual({ kind: 'none' });
    expect(answerTime({ response_time_p95_ms: 900, response_time_sample: 19 })).toEqual({
      kind: 'slowest',
      ms: 900,
      sample: 19,
    });
    expect(answerTime({ response_time_p95_ms: 900, response_time_sample: 20 })).toEqual({
      kind: 'p95',
      ms: 900,
      sample: 20,
    });
  });
});

describe('the form sends what the person chose', () => {
  const subs = [
    { resource_type: 'contact', change_types: ['created', 'updated'] },
    { resource_type: 'future_thing', change_types: ['created', 'future_change'] },
  ];

  it('choosing a record starts with every change, and an unchosen one is left out', () => {
    const picked = withType({}, 'deal', true);
    expect(picked.deal).toEqual(['created', 'updated', 'merged', 'erased', 'removed_from_scope']);
    expect(withType(picked, 'deal', false)).toEqual({});
  });

  it('a change that was switched off stays off, in the contract order', () => {
    let picked: Picked = withType({}, 'contact', true);
    picked = withChange(picked, 'contact', 'updated', false);
    expect(picked.contact).toEqual(['created', 'merged', 'erased', 'removed_from_scope']);
    expect(withChange(picked, 'deal', 'created', true)).toBe(picked);
  });

  it('a record or change this screen does not know is kept, so editing never drops it', () => {
    const picked = pickedFrom(subs as never);
    expect(toSubscriptions(picked)).toEqual(subs);
    expect(sameSubscriptions(picked, pickedFrom(subs as never))).toBe(true);
    expect(sameSubscriptions(withChange(picked, 'contact', 'updated', false), picked)).toBe(false);
  });

  it('needs one record, and each chosen record needs one change', () => {
    expect(checkPicked({})).toBe('none');
    expect(checkPicked({ contact: [] })).toBe('empty_type');
    expect(checkPicked({ contact: ['created'] })).toBeNull();
  });

  it('the address needs https; the server decides the rest', () => {
    expect(checkAddress('')).toBe('required');
    expect(checkAddress('http://hooks.example.com/')).toBe('not_https');
    expect(checkAddress('https://hooks.example.com/in')).toBeNull();
    expect(checkAddress(`https://${'a'.repeat(2050)}`)).toBe('too_long');
    expect(addressChanged('https://a.example/x', ' https://a.example/x ')).toBe(false);
    expect(addressChanged('https://a.example/x', 'https://b.example/x')).toBe(true);
  });

  it('only active clients can be chosen', () => {
    expect(activeClients([{ status: 'active' }, { status: 'disabled' }])).toEqual([{ status: 'active' }]);
  });
});

describe('the plan cap', () => {
  it('reads the webhook endpoints cap, and is unknown when the usage answer does not carry it', () => {
    const limits = [
      { name: 'locations', current: 1, effective: 3 },
      { name: 'webhook_endpoints', current: 3, effective: 3 },
    ];
    expect(capOf(limits)).toEqual({ current: 3, max: 3 });
    expect(capReached(capOf(limits))).toBe(true);
    expect(capReached({ current: 2, max: 3 })).toBe(false);
    expect(capOf([{ name: 'webhook_endpoints', effective: 3 }])).toBeNull();
    expect(capReached(null)).toBe(false);
  });
});

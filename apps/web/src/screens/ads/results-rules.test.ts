// The pure rules of the ad-result screens (M16-12b): what a connection is, a rule form checked and cut down to what changed, and the
// log filters. Plain node.
import { describe, expect, it } from 'vitest';
import {
  type AdConnection,
  type AdPlatformRow,
  type AdRule,
  bodyOfRule,
  canChangeOf,
  checkRule,
  connectionFor,
  connectionState,
  emptyRule,
  logQuery,
  mergeReloaded,
  minutesOf,
  NO_FILTER,
  patchOfRule,
  usualNames,
  valuesOfRule,
  waysOf,
} from './results-rules';

const conn = (over: Partial<AdConnection> = {}): AdConnection => ({
  id: '11111111-1111-4111-8111-111111111111',
  platform: 'meta',
  purpose: 'results',
  account_id: '123456789012345',
  wa_account_id: null,
  status: 'active',
  health: 'ok',
  health_code: null,
  health_changed_at: null,
  connected_at: '2030-03-05T09:30:00Z',
  token_set: true,
  version: 3,
  ...over,
});

const rule = (over: Partial<AdRule> = {}): AdRule => ({
  id: '22222222-2222-4222-8222-222222222222',
  platform: 'meta',
  channel: 'main',
  location_id: null,
  event: 'lead_received',
  stage_id: null,
  target: 'Lead',
  wait_minutes: 1440,
  value_mode: 'none',
  value_amount: null,
  value_field_id: null,
  currency: null,
  enabled: true,
  on_since: null,
  in_force: true,
  version: 2,
  warnings: [],
  created_at: '2030-03-05T09:30:00Z',
  updated_at: '2030-03-05T09:30:00Z',
  ...over,
});

describe('a connection', () => {
  it('is read from its status and health; a health the screen does not know is "other"', () => {
    expect(connectionState(undefined)).toBe('not_connected');
    expect(connectionState(conn())).toBe('working');
    expect(connectionState(conn({ status: 'needs_token' }))).toBe('needs_token');
    expect(connectionState(conn({ health: 'access_expired' }))).toBe('access_expired');
    expect(connectionState(conn({ health: 'blocked' }))).toBe('blocked');
    expect(connectionState(conn({ health: 'something_new' }))).toBe('other');
  });

  it('is found by its purpose and never from a removed row', () => {
    const p = {
      connections: [conn({ status: 'removed' }), conn({ purpose: 'test', id: 'b' })],
    } as unknown as AdPlatformRow;
    expect(connectionFor(p, 'results')).toBeUndefined();
    expect(connectionFor(p, 'test')?.id).toBe('b');
  });
});

describe('a rule form', () => {
  it('asks for a stage only on "moves to a stage", and for a name and a waiting time in range', () => {
    expect(checkRule({ ...emptyRule(), event: 'stage_entered', target: 'QualifiedLead' })).toEqual({
      stage_id: 'required',
    });
    expect(checkRule({ ...emptyRule(), target: ' ' })).toEqual({ target: 'required' });
    expect(checkRule({ ...emptyRule(), target: 'x'.repeat(201) })).toEqual({ target: 'length' });
    expect(checkRule({ ...emptyRule(), target: 'Lead', wait: '145' })).toEqual({
      wait_minutes: 'out_of_range',
    });
    expect(checkRule({ ...emptyRule(), target: 'Lead', wait: '1,5' })).toEqual({});
  });

  it('never refuses a name a platform may not know', () => {
    expect(checkRule({ ...emptyRule(), target: 'Booked a consultation for a tooth' })).toEqual({});
  });

  it('wants an amount and a currency only when a value is sent', () => {
    const v = { ...emptyRule(), target: 'Purchase', valueMode: 'fixed' as const };
    expect(checkRule(v)).toEqual({ value_amount: 'required', currency: 'required' });
    expect(checkRule({ ...v, valueAmount: '100,50', currency: 'AED' })).toEqual({});
    expect(checkRule({ ...v, valueAmount: 'ten', currency: 'DIRHAM' })).toEqual({
      value_amount: 'invalid',
      currency: 'invalid',
    });
  });

  it('turns hours into minutes, with a comma or a point', () => {
    expect(minutesOf('24')).toBe(1440);
    expect(minutesOf('1,5')).toBe(90);
    expect(minutesOf('144')).toBe(8640);
    expect(minutesOf('abc')).toBeNull();
  });

  it('sends the whole rule on add and only what changed on a change', () => {
    const v = {
      ...emptyRule(),
      target: ' Lead ',
      valueMode: 'fixed' as const,
      valueAmount: '10,5',
      currency: 'aed',
    };
    expect(bodyOfRule('meta', v)).toEqual({
      platform: 'meta',
      channel: 'main',
      event: 'lead_received',
      target: 'Lead',
      wait_minutes: 1440,
      value_mode: 'fixed',
      value_amount: '10.5',
      currency: 'AED',
    });
    const base = valuesOfRule(rule());
    expect(patchOfRule(base, base)).toBeNull();
    expect(patchOfRule({ ...base, target: 'Contact', wait: '2' }, base)).toEqual({
      target: 'Contact',
      wait_minutes: 120,
    });
    // a rule whose value comes from a number field keeps it while its mode is not touched
    const field = valuesOfRule(rule({ value_mode: 'field', currency: 'AED' }));
    expect(patchOfRule({ ...field, target: 'Purchase' }, field)).toEqual({ target: 'Purchase' });
  });

  it("keeps what the person typed after a Reload and takes the colleague's value for the rest", () => {
    const base = valuesOfRule(rule());
    const typed = { ...base, target: 'Mine' };
    const latest = { ...base, target: 'Theirs', wait: '48' };
    expect(mergeReloaded(typed, base, latest)).toEqual({ ...base, target: 'Mine', wait: '48' });
  });
});

describe('the names a platform usually takes', () => {
  it('are offered for Meta by event and channel, and not for Google', () => {
    expect(usualNames('meta', 'main', 'lead_received')).toEqual(['Lead']);
    expect(usualNames('meta', 'whatsapp', 'lead_received')).toEqual(['LeadSubmitted']);
    expect(usualNames('meta', 'whatsapp', 'won')).toEqual([]);
    expect(usualNames('google', 'main', 'won')).toEqual([]);
  });
});

describe('the log filters', () => {
  it('send codes only, and drop a reason this page does not know', () => {
    expect(logQuery(NO_FILTER)).toEqual({});
    expect(logQuery({ platform: 'meta', state: 'refused', reason: 'platform_refused' })).toEqual({
      platform: 'meta',
      state: 'refused',
      reason: 'platform_refused',
    });
    expect(logQuery({ ...NO_FILTER, reason: 'typed by a person' })).toEqual({});
  });
});

describe('what the Allow header of the platforms answer says', () => {
  it('may change only with PATCH; a missing header is unknown, not a refusal', () => {
    expect(canChangeOf('GET, PATCH')).toBe(true);
    expect(canChangeOf('GET')).toBe(false);
    expect(canChangeOf('GET, HEAD')).toBe(false);
    expect(canChangeOf(null)).toBeNull();
  });
});

describe('the ways a mode sends over (the server rule for connection_not_working)', () => {
  const meta = (over: Partial<AdPlatformRow> = {}) =>
    ({ platform: 'meta', mode: 'live', connections: [], ...over }) as AdPlatformRow;
  const on = (channel: 'main' | 'whatsapp', inForce = true) =>
    ({ platform: 'meta', channel, in_force: inForce }) as AdRule;

  it('counts only a way that a rule in force uses', () => {
    expect(waysOf(meta(), [])).toEqual([]);
    expect(waysOf(meta({ mode: 'off' }), [on('main')])).toEqual([]);
    expect(waysOf(meta(), [on('whatsapp', false)])).toEqual([]);
    expect(waysOf(meta(), [on('whatsapp')]).map((w) => [w.purpose, w.state])).toEqual([
      ['whatsapp', 'not_connected'],
    ]);
  });

  it('sends main over the test dataset in Meta test mode, and over results otherwise', () => {
    expect(waysOf(meta({ mode: 'test' }), [on('main')]).map((w) => w.purpose)).toEqual(['test']);
    expect(waysOf(meta(), [on('main'), on('whatsapp')]).map((w) => w.purpose)).toEqual([
      'results',
      'whatsapp',
    ]);
  });
});

import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  checkPageId,
  checkPageName,
  checkToken,
  GIVE_UP_MS,
  type HealthKind,
  healthKind,
  isUuid,
  KNOWN_CODES,
  knownCode,
  MAX_PAGE_NAME,
  MAX_TOKEN,
  needsReconnect,
  type PageHealth,
  type PageStatus,
  POLL_MS,
  pageActions,
  pollDelay,
} from './lead-forms-meta-rules';
import {
  failureReasonWords,
  healthWords,
  removeUnconfirmedWords,
  requestDoneWords,
  requestFailedWords,
  requestPendingWords,
  requestStillWaitingWords,
} from './lead-forms-meta-words';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

const STATUSES: PageStatus[] = ['active', 'paused', 'removed', 'unsubscribe_unconfirmed'];
const HEALTHS: PageHealth[] = ['ok', 'token_rejected', 'no_lead_access'];
const KINDS = ['connect', 'reconnect', 'pause', 'resume', 'remove'] as const;

describe('the Page id', () => {
  it('takes 1 to 64 digits, trimmed', () => {
    expect(checkPageId('123456789012345')).toBe('ok');
    expect(checkPageId('  42  ')).toBe('ok');
    expect(checkPageId('9'.repeat(64))).toBe('ok');
  });
  it('refuses nothing, letters, signs, spaces inside and more than 64 digits', () => {
    expect(checkPageId('')).toBe('required');
    expect(checkPageId('   ')).toBe('required');
    for (const v of ['12a', '-1', '1 2', '1.5', '١٢٣', '9'.repeat(65)])
      expect(checkPageId(v), v).toBe('format');
  });
});

describe('the Page name and the token', () => {
  it('needs a name of at most 200 characters', () => {
    expect(checkPageName('Clinic')).toBe('ok');
    expect(checkPageName('x'.repeat(MAX_PAGE_NAME))).toBe('ok');
    expect(checkPageName('  ')).toBe('required');
    expect(checkPageName('x'.repeat(MAX_PAGE_NAME + 1))).toBe('tooLong');
  });
  it('needs a token of at most 1000 characters, and a trailing line break does not count', () => {
    expect(checkToken('abc\n')).toBe('ok');
    expect(checkToken('x'.repeat(MAX_TOKEN))).toBe('ok');
    expect(checkToken('\n')).toBe('required');
    expect(checkToken('x'.repeat(MAX_TOKEN + 1))).toBe('tooLong');
  });
});

describe('health', () => {
  it('a removed or unconfirmed Page says so whatever its health was', () => {
    for (const h of HEALTHS) {
      expect(healthKind('removed', h, '2030-03-11T06:00:00.000Z')).toBe('removed');
      expect(healthKind('unsubscribe_unconfirmed', h, '2030-03-11T06:00:00.000Z')).toBe(
        'unsubscribe_unconfirmed',
      );
    }
  });
  it('a problem that needs an action outranks "paused", for every combination', () => {
    expect(healthKind('active', 'token_rejected', '2030-03-11T06:00:00.000Z')).toBe('token_rejected');
    expect(healthKind('paused', 'token_rejected', '2030-03-11T06:00:00.000Z')).toBe('token_rejected');
    expect(healthKind('active', 'no_lead_access', '2030-03-11T06:00:00.000Z')).toBe('no_lead_access');
    expect(healthKind('paused', 'no_lead_access', '2030-03-11T06:00:00.000Z')).toBe('no_lead_access');
  });
  it('a sound Page is healthy when active and paused when paused', () => {
    expect(healthKind('active', 'ok', '2030-03-11T06:00:00.000Z')).toBe('healthy');
    expect(healthKind('paused', 'ok', '2030-03-11T06:00:00.000Z')).toBe('paused');
  });
  it('a Page no check has succeeded for yet is "not checked yet", not healthy (health still holds its default)', () => {
    expect(healthKind('active', 'ok', null)).toBe('not_checked');
    // a pause is a choice and a problem needs an action: both outrank it
    expect(healthKind('paused', 'ok', null)).toBe('paused');
    expect(healthKind('active', 'token_rejected', null)).toBe('token_rejected');
    expect(healthKind('active', 'no_lead_access', null)).toBe('no_lead_access');
  });
  it('every combination has a kind, and only the two access problems call for a new token', () => {
    const seen = new Set<HealthKind>();
    for (const s of STATUSES)
      for (const h of HEALTHS)
        for (const at of [null, '2030-03-11T06:00:00.000Z']) seen.add(healthKind(s, h, at));
    expect([...seen].sort()).toEqual(
      [
        'healthy',
        'no_lead_access',
        'not_checked',
        'paused',
        'removed',
        'token_rejected',
        'unsubscribe_unconfirmed',
      ].sort(),
    );
    expect([...seen].filter(needsReconnect).sort()).toEqual(['no_lead_access', 'token_rejected']);
  });
  it('every kind has a badge, and every kind with a problem has a title and what to do', () => {
    for (const k of [
      'healthy',
      'not_checked',
      'paused',
      'token_rejected',
      'no_lead_access',
      'unsubscribe_unconfirmed',
      'removed',
    ] as const) {
      const w = healthWords(k, 'enquiries');
      expect(w.badge, k).not.toBe('');
      if (k !== 'healthy' && k !== 'removed' && k !== 'not_checked') {
        expect(w.title, k).not.toBe('');
        expect(w.body, k).not.toBe('');
      }
    }
    expect(healthWords('token_rejected', 'enquiries').body).toMatch(/Reconnect/);
    expect(healthWords('no_lead_access', 'enquiries').body).toMatch(/Leads Access Manager/);
  });
});

describe('what can be done to a Page', () => {
  it('an active Page can be paused, not resumed', () => {
    expect(pageActions('active')).toEqual({
      pause: true,
      resume: false,
      reconnect: true,
      remove: true,
      location: true,
    });
  });
  it('a paused Page can be resumed, not paused', () => {
    expect(pageActions('paused')).toEqual({
      pause: false,
      resume: true,
      reconnect: true,
      remove: true,
      location: true,
    });
  });
  it('a removed or unconfirmed Page can be changed in no way', () => {
    for (const s of ['removed', 'unsubscribe_unconfirmed'] as const) {
      expect(Object.values(pageActions(s)).some(Boolean)).toBe(false);
    }
  });
});

describe('following a request', () => {
  it('asks again while it is pending, and stops once it has ended', () => {
    expect(pollDelay('pending', 0)).toBe(POLL_MS);
    expect(pollDelay(undefined, 0)).toBe(POLL_MS);
    expect(pollDelay('done', 0)).toBe(false);
    expect(pollDelay('failed', 0)).toBe(false);
  });
  it('stops asking after the wait is over', () => {
    expect(pollDelay('pending', GIVE_UP_MS - 1)).toBe(POLL_MS);
    expect(pollDelay('pending', GIVE_UP_MS)).toBe(false);
  });
  it('only an id is used in an address', () => {
    expect(isUuid('01900000-0000-7000-8000-0000000000aa')).toBe(true);
    for (const v of ['', '../x', '01900000-0000-7000-8000-0000000000aa/extra', 7, null, undefined]) {
      expect(isUuid(v)).toBe(false);
    }
  });
});

describe('the words of a failed request', () => {
  it('every code the API can send has its own line', () => {
    const lines = new Set(KNOWN_CODES.map((c) => failureReasonWords(c, 'enquiries')));
    expect(lines.size).toBe(KNOWN_CODES.length);
    for (const c of KNOWN_CODES) expect(knownCode(c)).toBe(c);
  });
  it('a code the screen does not know, a missing code and an empty one get the general line, never the code', () => {
    const general = failureReasonWords('unknown', 'enquiries');
    for (const c of ['brand_new_code', '', null, undefined, 'TOKEN_REFUSED']) {
      expect(knownCode(c)).toBe('unknown');
      expect(failureReasonWords(c, 'enquiries')).toBe(general);
    }
    expect(general).not.toMatch(/brand_new_code/);
  });
  it('no line shows a code, a status number or a Meta message', () => {
    for (const c of [...KNOWN_CODES, 'unknown']) {
      expect(failureReasonWords(c, 'enquiries'), c).not.toMatch(/[a-z]+_[a-z]+/);
    }
  });
  it('a Page this tenant cannot have never says whose it is', () => {
    expect(failureReasonWords('page_unavailable', 'enquiries')).not.toMatch(
      /another|other (clinic|tenant|account)|already/i,
    );
  });
  it('invalid_input says only what the request asked for', () => {
    const connect = failureReasonWords('invalid_input', 'enquiries', 'connect');
    expect(connect).toMatch(/Page ID.*Page name.*Location/);
    for (const k of ['reconnect', 'pause', 'resume', 'remove'] as const) {
      expect(failureReasonWords('invalid_input', 'enquiries', k), k).not.toMatch(
        /Page ID|Page name|Location/,
      );
    }
    expect(failureReasonWords('invalid_input', 'enquiries', 'reconnect')).toMatch(/access token/);
  });
  it('names the Page and the action in the lead of each', () => {
    for (const k of KINDS) {
      const w = requestFailedWords(k, 'Test Page', 'provider_failed', 'enquiries');
      expect(w.title).toContain('Test Page');
      expect(w.body).toBe(failureReasonWords('provider_failed', 'enquiries', k));
    }
  });
});

describe('the words of the other states of a request', () => {
  it('each kind has a pending line and a done line that name the Page', () => {
    for (const k of KINDS) {
      expect(requestPendingWords(k, 'Test Page')).toContain('Test Page');
      expect(requestDoneWords(k, 'Test Page')).toContain('Test Page');
    }
  });
  it('one name for the action: Reconnect in the pending, done and failed lines', () => {
    expect(requestPendingWords('reconnect', 'Test Page')).toMatch(/^Reconnecting/);
    expect(requestDoneWords('reconnect', 'Test Page')).toMatch(/is reconnected/);
    expect(requestFailedWords('reconnect', 'Test Page', null, 'enquiries').title).toMatch(
      /Could not reconnect/,
    );
  });
  it('the general line says to get in touch with support', () => {
    expect(failureReasonWords('unknown', 'enquiries')).toMatch(/get in touch with support/);
  });
  it('a reconnect does not claim the Page is healthy yet (only the next check writes health)', () => {
    expect(requestDoneWords('reconnect', 'Test Page')).toMatch(/next check/);
    expect(requestDoneWords('reconnect', 'Test Page')).not.toMatch(/healthy|fixed|working/i);
  });
  it('a remove that Meta did not confirm says what is left to do', () => {
    const w = removeUnconfirmedWords('Test Page');
    expect(w.title).toContain('Test Page');
    expect(w.body).toMatch(/Remove this app from the Page in Meta/);
  });
  it('a remove that Meta did not confirm says it will not be shown again, so it is written down', () => {
    expect(removeUnconfirmedWords('Test Page').body).toMatch(/Write this down.*not shown again/);
  });
  it('a request still open after the wait says where to look and what to do if nothing shows', () => {
    for (const k of KINDS) {
      const w = requestStillWaitingWords(k, 'Test Page');
      expect(w.title).toContain('Test Page');
      expect(w.body).toMatch(/Reload/);
    }
    expect(requestStillWaitingWords('connect', 'Test Page').body).toMatch(/not listed.*connect it again/);
    expect(requestStillWaitingWords('remove', 'Test Page').body).toMatch(/still listed.*remove it again/);
  });
});

// The rules of the Incoming webhooks page: what state a source is in, when a refusal is still shown, how the rows of the
// field step are made, and that a change of one path sends every other path again (the API replaces the whole map).
import { describe, expect, it } from 'vitest';
import { ApiError, problemMessage } from '@/api/errors';
import { checkUrlValueName } from '../settings/lead-forms-rules';
import {
  addressOf,
  checkPath,
  daysKept,
  entryStatus,
  fieldRows,
  isSourceId,
  isTruncated,
  keysOfMap,
  lastRefusal,
  mappingKey,
  mappingsAfter,
  mergeReloadedSource,
  ofSource,
  patchOfSource,
  pathChangedMeanwhile,
  pathOfRefusal,
  pollDelay,
  type SourceValues,
  secretsOf,
  sourceState,
  testStamp,
  valuesOfSource,
  warningKind,
} from './incoming-rules';
import { sourceRefusal } from './incoming-words';

const base = {
  status: 'testing' as const,
  secrets: [{ expires_at: null }],
  tests_received: 0,
  last_received_at: null,
  last_refused_at: null,
  last_refused_code: null,
};

describe('the state of a source', () => {
  it('waits for a test, then needs its fields matched, then is active', () => {
    expect(sourceState(base)).toBe('waiting_for_test');
    expect(sourceState({ ...base, tests_received: 2, warnings: ['no_contact_field'] })).toBe('needs_mapping');
    expect(sourceState({ ...base, tests_received: 2, warnings: [] })).toBe('ready');
    expect(sourceState({ ...base, status: 'active', tests_received: 2 })).toBe('active');
  });
  it('a paused source with no secret came back from a restore and needs a new secret first', () => {
    expect(sourceState({ ...base, status: 'paused' })).toBe('paused');
    expect(sourceState({ ...base, status: 'paused', secrets: [] })).toBe('paused_no_secret');
  });
  it('tells the current secret from a replaced one', () => {
    const r = { expires_at: '2030-01-02T00:00:00Z' };
    const c = { expires_at: null };
    expect(secretsOf([c, r])).toEqual({ current: c, replaced: r });
    expect(secretsOf([])).toEqual({ current: null, replaced: null });
  });
});

describe('the last refusal', () => {
  const refused = { ...base, last_refused_at: '2030-03-01T10:00:00Z', last_refused_code: 'wrong_secret' };
  it('is shown while it is newer than the last good delivery', () => {
    expect(lastRefusal(refused)).toEqual({ code: 'wrong_secret', at: '2030-03-01T10:00:00Z' });
    expect(lastRefusal({ ...refused, last_received_at: '2030-03-01T09:00:00Z' })?.code).toBe('wrong_secret');
  });
  it('is gone once a good delivery came after it', () => {
    expect(lastRefusal({ ...refused, last_received_at: '2030-03-01T11:00:00Z' })).toBeNull();
    expect(lastRefusal(base)).toBeNull();
  });
  it('a code this version does not know is still a refusal, worded in general', () => {
    expect(lastRefusal({ ...refused, last_refused_code: 'brand_new' })?.code).toBe('other');
    expect(warningKind('brand_new')).toBe('other');
    expect(warningKind('no_contact_field')).toBe('no_contact_field');
  });
});

describe('the fields of a test and the saved map', () => {
  const test = [
    { path: 'contact.phone', type: 'text', values: null, mapping: null, automatic: 'contact' },
    { path: 'answers[name=city].value', type: 'text', values: ['x'], mapping: null, automatic: null },
  ];
  const map = [
    { path: 'answers[name=city].value', kind: 'location' as const, target: { values: { x: 'l1' } } },
    { path: '5551234567', kind: 'contact' as const, target: { field: 'phone' } },
  ];
  it('lists every path of the test, then the paths only the map names (one typed by hand is one)', () => {
    const rows = fieldRows(test, map);
    expect(rows.map((r) => r.path)).toEqual(['contact.phone', 'answers[name=city].value', '5551234567']);
    expect(rows[1]?.mapping?.kind).toBe('location');
    expect(rows[2]).toMatchObject({ type: null, values: null });
    expect(rows[0]?.automatic).toBe('contact');
  });
  it('setting one path sends every other path again; removing takes only that one out', () => {
    const next = mappingsAfter(map, 'contact.phone', { kind: 'contact', target: { field: 'phone' } });
    expect(next.map((m) => m.path)).toEqual(['answers[name=city].value', '5551234567', 'contact.phone']);
    const replaced = mappingsAfter(map, '5551234567', { kind: 'ignore', target: {} });
    expect(replaced.filter((m) => m.path === '5551234567')).toEqual([
      { path: '5551234567', kind: 'ignore', target: {} },
    ]);
    expect(mappingsAfter(map, '5551234567', null).map((m) => m.path)).toEqual(['answers[name=city].value']);
  });
  it('a typed path must have something in it and stay within 200 characters', () => {
    expect(checkPath('  ')).toBe('required');
    expect(checkPath('a'.repeat(201))).toBe('tooLong');
    expect(checkPath(' contact.phone ')).toBe('ok');
  });
});

describe('stuck leads', () => {
  it('counts the days a delivery is still kept, and says nothing is left once it is gone', () => {
    const now = Date.parse('2030-03-01T12:00:00Z');
    expect(daysKept(null, now)).toBeNull();
    expect(daysKept('2030-03-01T11:00:00Z', now)).toBe(0);
    expect(daysKept('2030-03-04T11:00:00Z', now)).toBe(3);
  });
  it('one incoming webhook sees only its own deliveries', () => {
    const rows = [
      { lead_source_id: 'a', n: 1 },
      { lead_source_id: 'b', n: 2 },
      { lead_source_id: null, n: 3 },
    ];
    expect(ofSource(rows, 'a')).toEqual([{ lead_source_id: 'a', n: 1 }]);
    expect(ofSource(rows, null)).toHaveLength(3);
  });
});

describe('addresses and ids', () => {
  it('the address is this app and the public id; the page asks only for an id in the address bar', () => {
    expect(addressOf('https://crm.example.test', 'abc')).toBe(
      'https://crm.example.test/v1/public/lead-sources/abc',
    );
    expect(isSourceId('11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isSourceId('not-an-id')).toBe(false);
    expect(isSourceId(null)).toBe(false);
  });
  it('a URL value is named in small letters and never as a click id', () => {
    expect(checkUrlValueName('utm_source')).toBe('ok');
    expect(checkUrlValueName('UTM')).toBe('format');
    expect(checkUrlValueName('gclid')).toBe('click_id');
    expect(checkUrlValueName(' ')).toBe('required');
  });
});

describe('what the page keeps, asks and names', () => {
  it('a repeat with other content needs a person, whatever the queue calls it', () => {
    expect(entryStatus('waiting', 'repeat_with_other_content')).toBe('needs_action');
    expect(entryStatus('waiting', 'lead_not_identified')).toBe('waiting');
  });
  it('has no address for an empty public id, and says when the list read is cut short', () => {
    expect(addressOf('https://crm.example.test', '')).toBe('');
    expect(isTruncated({ data: [1, 2], total: 3 })).toBe(true);
    expect(isTruncated({ data: [1, 2], total: 2 })).toBe(false);
    expect(isTruncated(undefined)).toBe(false);
  });
  it('a new test makes a new key for the fields and the map', () => {
    expect(testStamp({ tests_received: 0, last_test_at: null })).not.toBe(
      testStamp({ tests_received: 1, last_test_at: '2030-03-10T08:00:00.000Z' }),
    );
  });
  it('asks for a first test every 5 seconds for 30 minutes, then stops', () => {
    expect(pollDelay(true, 0)).toBe(5000);
    expect(pollDelay(true, 29 * 60_000)).toBe(5000);
    expect(pollDelay(true, 30 * 60_000)).toBe(false);
    expect(pollDelay(false, 0)).toBe(false);
  });
  it('names the mapping a refusal is about by its place in the list that was sent', () => {
    const sent = [{ path: 'a' }, { path: 'b' }, { path: 'c' }, { path: 'd' }];
    expect(pathOfRefusal('mappings/3/target/location_id', sent)).toBe('d');
    expect(pathOfRefusal('mappings/9', sent)).toBeNull();
    expect(pathOfRefusal('name', sent)).toBeNull();
  });
});

describe('the edit sheet and a colleague who changed the source meanwhile', () => {
  const opened: SourceValues = {
    name: 'Website builder',
    location: 'loc-1',
    category: 'website',
    idPath: '',
    rate: '600',
  };

  it('sends only what the person changed from what the sheet opened with, never a copy of the live record', () => {
    expect(patchOfSource({ ...opened, name: ' Renamed ' }, opened)).toEqual({ name: 'Renamed' });
    expect(patchOfSource(opened, opened)).toBeNull();
    expect(patchOfSource({ ...opened, idPath: 'data.id', rate: '700' }, opened)).toEqual({
      id_path: 'data.id',
      rate_limit_per_minute: 700,
    });
    expect(patchOfSource({ ...opened, idPath: '  ' }, { ...opened, idPath: 'data.id' })).toEqual({
      id_path: null,
    });
  });

  it('after Reload keeps what was typed and takes the newest value of what was not touched', () => {
    const typed = { ...opened, name: 'Mine' };
    const fresh = { ...opened, name: 'Theirs', location: 'loc-2', rate: '900' };
    expect(mergeReloadedSource(typed, opened, fresh)).toEqual({ ...fresh, name: 'Mine' });
    // the save after that holds only the name, from the new base
    expect(patchOfSource(mergeReloadedSource(typed, opened, fresh), fresh)).toEqual({ name: 'Mine' });
  });

  it('reads a source the same way the sheet shows it', () => {
    expect(
      valuesOfSource({
        name: 'A',
        location_id: 'l',
        source_category: 'meta_ads',
        id_path: null,
        rate_limit_per_minute: 5,
      }),
    ).toEqual({ name: 'A', location: 'l', category: 'meta_ads', idPath: '', rate: '5' });
  });

  it('knows a matching that changed since the sheet showed it, whatever the order of its keys', () => {
    const a = { kind: 'consent' as const, target: { channel: 'whatsapp', purpose: 'marketing' } };
    const same = { kind: 'consent' as const, target: { purpose: 'marketing', channel: 'whatsapp' } };
    expect(mappingKey(a)).toBe(mappingKey(same));
    const seen = { 'a.b': mappingKey(a), 'c.d': '' };
    expect(pathChangedMeanwhile([{ path: 'a.b', ...same }], 'a.b', seen)).toBe(false);
    expect(pathChangedMeanwhile([{ path: 'a.b', kind: 'ignore', target: {} }], 'a.b', seen)).toBe(true);
    // a path that was unmatched and still is: no change; matched by a colleague meanwhile: change
    expect(pathChangedMeanwhile([], 'c.d', seen)).toBe(false);
    expect(pathChangedMeanwhile([{ path: 'c.d', kind: 'ignore', target: {} }], 'c.d', seen)).toBe(true);
  });

  it("does not take a matching that was there before the sheet opened for a colleague's (a path typed by hand)", () => {
    const map = [{ path: 'a.b', kind: 'ignore' as const, target: {} }];
    const seen = keysOfMap(map);
    // typed by hand after the sheet showed it already matched: unchanged
    expect(pathChangedMeanwhile(map, 'a.b', seen)).toBe(false);
    // a colleague changed it, or matched another path, since
    expect(
      pathChangedMeanwhile([{ path: 'a.b', kind: 'contact', target: { field: 'full_name' } }], 'a.b', seen),
    ).toBe(true);
    expect(pathChangedMeanwhile([...map, { path: 'x.y', kind: 'ignore', target: {} }], 'x.y', seen)).toBe(
      true,
    );
    // after Reload what is there now is what was seen: a third change is told again
    const after = [{ path: 'a.b', kind: 'contact' as const, target: { field: 'full_name' } }];
    const seenAgain = keysOfMap(after);
    expect(pathChangedMeanwhile(after, 'a.b', seenAgain)).toBe(false);
    expect(pathChangedMeanwhile([{ path: 'a.b', kind: 'ignore', target: {} }], 'a.b', seenAgain)).toBe(true);
  });
});

describe('a write refused because the person lacks integrations.manage', () => {
  // useSourceWrite shows `messageFor(error) ?? problemMessage(error)` (records/write.ts): the page has no words of its own for a 403,
  // so the shared sentence about the permission is what the person reads, never a code or an empty message
  it('is said in words', () => {
    const refused = new ApiError({ status: 403, code: 'forbidden' });
    expect(sourceRefusal(refused)).toBeNull();
    expect(problemMessage(refused)).toBe('You do not have permission to do this.');
  });
});

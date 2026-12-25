import { describe, expect, it } from 'vitest';
import {
  checkUrlName,
  checkWebsite,
  formIsOnWebsite,
  guessWebsite,
  isWebsiteId,
  matching,
  mergeReloaded,
  needsSearch,
  patchOf,
  tidyOrigins,
  valuesOf,
  websiteState,
} from './rules';

const site = (over: Partial<Parameters<typeof valuesOf>[0]> = {}) => ({
  name: 'Main website',
  allowed_origins: ['https://www.example.test'],
  consent_mode: 'immediate',
  ...over,
});

describe('the state of a website', () => {
  it('paused wins, then never seen, then working', () => {
    expect(websiteState({ status: 'paused', last_seen_at: '2030-03-01T08:00:00.000Z' })).toBe('paused');
    expect(websiteState({ status: 'active', last_seen_at: null })).toBe('never_seen');
    expect(websiteState({ status: 'active', last_seen_at: '2030-03-01T08:00:00.000Z' })).toBe('working');
  });
});

describe('the website form', () => {
  it('drops a trailing slash, blanks and repeats from the addresses', () => {
    expect(
      tidyOrigins('https://a.example.test/\n\n https://b.example.test , https://a.example.test'),
    ).toEqual(['https://a.example.test', 'https://b.example.test']);
  });

  it('asks for a name and at least one address, and names the bad one', () => {
    expect(
      checkWebsite({ name: ' ', origins: '', mode: 'immediate' }).map(
        (p) => `${p.field}:${typeof p.kind === 'string' ? p.kind : p.kind.kind}`,
      ),
    ).toEqual(['name:required', 'allowed_origins:none']);
    const bad = checkWebsite({
      name: 'x',
      origins: 'https://ok.example.test\nwww.example.test',
      mode: 'wait',
    });
    expect(bad).toEqual([
      { field: 'allowed_origins', kind: { kind: 'bad', value: 'www.example.test', why: 'format' } },
    ]);
    expect(checkWebsite({ name: 'x', origins: 'https://ok.example.test/', mode: 'wait' })).toEqual([]);
  });

  it('sends only what the person changed, and nothing when nothing changed', () => {
    const base = valuesOf(site());
    expect(patchOf(base, base)).toBeNull();
    expect(patchOf({ ...base, mode: 'wait' }, base)).toEqual({ consent_mode: 'wait' });
    expect(
      patchOf(
        { ...base, name: ' New name ', origins: 'https://a.example.test\nhttps://b.example.test' },
        base,
      ),
    ).toEqual({
      name: 'New name',
      allowed_origins: ['https://a.example.test', 'https://b.example.test'],
    });
  });

  it('after a 412 the typed text stays and an untouched field takes the newest value', () => {
    const base = valuesOf(site());
    const latest = valuesOf(site({ name: 'Renamed by someone else', consent_mode: 'wait' }));
    const typed = { ...base, origins: 'https://typed.example.test' };
    expect(mergeReloaded(typed, base, latest)).toEqual({
      name: 'Renamed by someone else',
      origins: 'https://typed.example.test',
      mode: 'wait',
    });
    // a field the person changed is theirs even when someone else changed it too
    expect(mergeReloaded({ ...base, name: 'Mine' }, base, latest).name).toBe('Mine');
  });
});

describe('which website a form sits on', () => {
  const a = { id: 'a', allowed_origins: ['https://a.example.test'] };
  const b = { id: 'b', allowed_origins: ['https://b.example.test', 'https://c.example.test'] };
  it('the only website is chosen; with several, only a clear match is', () => {
    expect(guessWebsite([a], ['https://other.example.test'])).toBe(a);
    expect(guessWebsite([a, b], ['https://c.example.test'])).toBe(b);
    expect(guessWebsite([a, b], ['https://a.example.test', 'https://b.example.test'])).toBeNull();
    expect(guessWebsite([a, b], ['https://none.example.test'])).toBeNull();
    expect(guessWebsite([], ['https://a.example.test'])).toBeNull();
  });
});

describe('the form and the website', () => {
  const a = { allowed_origins: ['https://a.example.test', 'https://www.a.example.test'] };
  it('a form is on a website when they share an address, exactly; no address of its own says nothing', () => {
    expect(formIsOnWebsite(a, ['https://www.a.example.test'])).toBe(true);
    expect(formIsOnWebsite(a, ['https://other.example.test', 'https://a.example.test'])).toBe(true);
    expect(formIsOnWebsite(a, ['https://other.example.test'])).toBe(false);
    expect(formIsOnWebsite(a, ['http://a.example.test'])).toBe(false);
    expect(formIsOnWebsite(a, [])).toBe(true);
  });
});

describe('lists', () => {
  it('a search box shows above 20 rows and matches without regard to case', () => {
    expect(needsSearch(20)).toBe(false);
    expect(needsSearch(21)).toBe(true);
    expect(matching(['Main', 'Shop'], ' sh ', (x) => x)).toEqual(['Shop']);
    expect(matching(['Main', 'Shop'], '', (x) => x)).toEqual(['Main', 'Shop']);
  });

  it('an address parameter is an id and nothing else', () => {
    expect(isWebsiteId('01900000-0000-7000-8000-00000000a001')).toBe(true);
    expect(isWebsiteId('Main website')).toBe(false);
    expect(isWebsiteId(null)).toBe(false);
  });
});

describe('a new URL name', () => {
  it('follows the API pattern and leaves out the three reserved click ids', () => {
    expect(checkUrlName('utm_audience')).toBe('ok');
    expect(checkUrlName('')).toBe('required');
    for (const bad of ['UTM_x', '1abc', 'a-b', 'a'.repeat(65)]) expect(checkUrlName(bad), bad).toBe('format');
    for (const name of ['fbc', 'fbp', 'ctwa_clid']) expect(checkUrlName(name), name).toBe('reserved');
  });
});

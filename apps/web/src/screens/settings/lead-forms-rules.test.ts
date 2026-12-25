import { describe, expect, it } from 'vitest';
import {
  checkFieldKey,
  checkLimit,
  checkOrigin,
  checkOrigins,
  embedSnippet,
  fixableByMapping,
  originLines,
  parsePairs,
  pickOf,
  sharingBody,
} from './lead-forms-rules';

describe('origins', () => {
  it('accepts https hosts and localhost over http', () => {
    expect(checkOrigin('https://clinic.example')).toBe('ok');
    expect(checkOrigin('https://clinic.example:8443')).toBe('ok');
    expect(checkOrigin('http://localhost:5173')).toBe('ok');
  });
  it('refuses a path, a trailing slash, plain http and a bare host', () => {
    for (const v of [
      'https://clinic.example/',
      'https://clinic.example/a',
      'http://clinic.example',
      'clinic.example',
      '',
    ])
      expect(checkOrigin(v)).toBe('format');
    expect(checkOrigin(`https://${'a'.repeat(200)}.example`)).toBe('tooLong');
  });
  it('splits lines, spaces and commas and drops repeats', () => {
    expect(originLines('https://a.example\n https://b.example,https://a.example  ')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });
  it('names the first bad origin and the limits of the list', () => {
    expect(checkOrigins([])).toEqual({ kind: 'none' });
    expect(checkOrigins(['https://a.example', 'nope'])).toEqual({
      kind: 'bad',
      value: 'nope',
      why: 'format',
    });
    expect(checkOrigins(Array.from({ length: 21 }, (_, i) => `https://a${i}.example`))).toEqual({
      kind: 'tooMany',
    });
    expect(checkOrigins(['https://a.example'])).toEqual({ kind: 'ok' });
  });
});

describe('limits and keys', () => {
  it('holds a limit to 1..max', () => {
    expect(checkLimit('', 10)).toBe('required');
    expect(checkLimit('0', 10)).toBe('range');
    expect(checkLimit('1.5', 10)).toBe('range');
    expect(checkLimit('11', 10)).toBe('range');
    expect(checkLimit(' 10 ', 10)).toBe('ok');
  });
  it('holds a field key to the submission pattern and keeps the honeypot name', () => {
    expect(checkFieldKey('')).toBe('required');
    expect(checkFieldKey('website')).toBe('reserved');
    expect(checkFieldKey('Full Name')).toBe('format');
    expect(checkFieldKey('treatment_2')).toBe('ok');
  });
  it('offers mapping only for reasons a map can fix', () => {
    expect(fixableByMapping('no_mapping')).toBe(true);
    expect(fixableByMapping('duplicate_key')).toBe(false);
    expect(fixableByMapping('consent_without_contact_point')).toBe(false);
  });
});

describe('answer pairs', () => {
  it('reads one pair a line and names the first bad line', () => {
    expect(parsePairs('Implants = a\n\nBraces=b').pairs).toEqual({ Implants: 'a', Braces: 'b' });
    expect(parsePairs('Implants = a\nbroken').badLine).toBe(2);
    expect(parsePairs('= a').badLine).toBe(1);
  });
});

// A web-side mirror of what hosted-submission.ts accepts (the server code is not imported): `fields` is a non-empty
// object of lower-case keys with string-array values, `consents` an object of booleans, `submission_id` 8-100 of
// [A-Za-z0-9_-], `elapsed_ms` a finite number, and `website` empty.
const KEY = /^[a-z][a-z0-9_]{0,99}$/;
function acceptsHostedBody(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  if (b.website !== undefined && b.website !== '') return false;
  if (typeof b.elapsed_ms !== 'number' || !Number.isFinite(b.elapsed_ms)) return false;
  if (typeof b.submission_id !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(b.submission_id)) return false;
  const fields = b.fields;
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return false;
  const entries = Object.entries(fields);
  if (entries.length === 0 || entries.length > 50) return false;
  for (const [key, raw] of entries) {
    if (!KEY.test(key) || key === 'website') return false;
    if (
      !Array.isArray(raw) ||
      raw.length > 20 ||
      !raw.every((v) => typeof v === 'string' && v.length <= 2000)
    )
      return false;
  }
  if (b.consents !== undefined) {
    if (typeof b.consents !== 'object' || b.consents === null || Array.isArray(b.consents)) return false;
    for (const [key, checked] of Object.entries(b.consents)) {
      if (!KEY.test(key) || typeof checked !== 'boolean') return false;
    }
  }
  return true;
}

interface Sent {
  url: string;
  init: { method: string; headers: Record<string, string>; body: string };
}

/** Runs the snippet's script against a small fake page and returns what it posted (and what it did with the answer). */
async function run(
  entries: [string, string][],
  boxes: { name: string; checked: boolean; consent?: boolean }[],
  opts: { ok?: boolean; honeypot?: string; valid?: boolean; win?: unknown; key?: string } = {},
) {
  const code =
    /<script>([\s\S]*)<\/script>/.exec(embedSnippet('KEY_1', 'https://crm.example', opts.key))?.[1] ?? '';
  let handler: ((e: { preventDefault: () => void }) => void) | undefined;
  const sent: Sent[] = [];
  const form = {
    addEventListener: (_: string, fn: typeof handler) => {
      handler = fn;
    },
    reportValidity: () => opts.valid ?? true,
    // as a browser: the consent selector finds only boxes marked data-consent
    querySelectorAll: (sel: string) =>
      sel.includes('data-consent') ? boxes.filter((b) => b.consent) : boxes,
    elements: { website: { value: opts.honeypot ?? '' } },
  };
  class FakeFormData {
    forEach(fn: (value: string, key: string) => void) {
      for (const [k, v] of entries) fn(v, k);
      for (const b of boxes) if (b.checked) fn('on', b.name);
    }
  }
  let now = 1_000;
  const fakeDate = { now: () => (now += 7_000) };
  const fakeFetch = (url: string, init: Sent['init']) => {
    sent.push({ url, init });
    return Promise.resolve({ ok: opts.ok ?? true });
  };
  new Function('document', 'FormData', 'fetch', 'crypto', 'Date', 'window', code)(
    { getElementById: () => form },
    FakeFormData,
    fakeFetch,
    { randomUUID: () => '0b9d8c9e-1111-4222-8333-444455556666' },
    fakeDate,
    opts.win,
  );
  handler?.({ preventDefault: () => {} });
  await Promise.resolve();
  await Promise.resolve();
  return sent;
}

describe('the visit in the copied code (M16-04)', () => {
  const visit = {
    visitor_id: 'abc123',
    first: { at: '2026-12-01T10:00:00.000Z', values: { utm_source: 'google' } },
  };
  const answers: [string, string][] = [
    ['full_name', 'Test Person'],
    ['phone', '+971500000000'],
  ];
  it('sends the visit beside the answers when the script has one', async () => {
    const [post] = await run(answers, [], { win: { crmTracking: { getVisit: () => visit } } });
    const body = JSON.parse(post?.init.body ?? 'null');
    expect(body.visit).toEqual(visit);
    expect(acceptsHostedBody(body)).toBe(true);
  });
  it('sends the form as before when the script is missing, has no visit, or breaks', async () => {
    const throwing = {
      crmTracking: {
        getVisit: () => {
          throw new Error('broken');
        },
      },
    };
    for (const win of [undefined, {}, { crmTracking: { getVisit: () => null } }, throwing]) {
      const [post] = await run(answers, [], { win });
      const body = JSON.parse(post?.init.body ?? 'null');
      expect(post?.url).toContain('/v1/public/forms/KEY_1/submissions');
      expect(acceptsHostedBody(body)).toBe(true);
      expect(body).not.toHaveProperty('visit');
    }
  });
  it('an apostrophe or quote in a key cannot break out of the code', () => {
    const s = embedSnippet("KEY'1", 'https://crm.example', 'SITE\'"1');
    expect(s).toContain('/v1/public/forms/KEY%271/submissions');
    expect(s).toContain('data-website="SITE&#39;&quot;1"');
    expect(s).not.toContain("KEY'1");
  });
  it('has the script line for every page only when a website key is given', () => {
    const none = embedSnippet('KEY_1', 'https://crm.example');
    expect(none).not.toContain('/t/v1.js');
    const withKey = embedSnippet('KEY_1', 'https://crm.example', 'SITE"<KEY');
    expect(withKey).toContain(
      '<script async src="https://crm.example/t/v1.js" data-website="SITE&quot;&lt;KEY"',
    );
    expect(withKey).toContain('referrerpolicy="no-referrer"');
    expect(withKey.indexOf('/t/v1.js')).toBeLessThan(withKey.indexOf('<form'));
  });
});

describe('the embed snippet', () => {
  const s = embedSnippet('KEY_1', 'https://crm.example');
  it('posts to the public address and has the honeypot with its three attributes', () => {
    expect(s).toContain('https://crm.example/v1/public/forms/KEY_1/submissions');
    expect(s).toMatch(/name="website"[^>]*autocomplete="off"[^>]*tabindex="-1"[^>]*aria-hidden="true"/);
  });
  it('lets the browser check required fields and has no novalidate', () => {
    expect(s).not.toContain('novalidate');
    expect(s).toContain('reportValidity()');
  });
  it('shows one commented example consent box', () => {
    expect(s).toMatch(/<!--[^>]*\n\s*<label><input type="checkbox" name="offers_ok" data-consent>/);
  });
  it('sends a body our contract accepts: answers as arrays, consents as booleans, id and fill time', async () => {
    const [post] = await run(
      [
        ['full_name', 'Test Person'],
        ['phone', '+971500000000'],
      ],
      [{ name: 'offers_ok', checked: true, consent: true }],
    );
    const body = JSON.parse(post?.init.body ?? 'null');
    expect(acceptsHostedBody(body)).toBe(true);
    expect(body.fields).toEqual({ full_name: ['Test Person'], phone: ['+971500000000'] });
    expect(body.consents).toEqual({ offers_ok: true });
    expect(body.submission_id).toBe('0b9d8c9e-1111-4222-8333-444455556666');
    expect(body.elapsed_ms).toBe(7_000);
    expect(body.website).toBe('');
  });
  it('a group of answer boxes with one name keeps every ticked value as an answer, never as consent', async () => {
    const [post] = await run(
      [['full_name', 'T']],
      [
        { name: 'treatment', checked: true },
        { name: 'treatment', checked: true },
        { name: 'treatment', checked: false },
        { name: 'offers_ok', checked: true, consent: true },
      ],
    );
    const body = JSON.parse(post?.init.body ?? '{}');
    expect(body.fields.treatment).toEqual(['on', 'on']);
    expect(body.consents).toEqual({ offers_ok: true });
    expect(acceptsHostedBody(body)).toBe(true);
  });

  it('keeps every answer of a repeated name', async () => {
    const [post] = await run(
      [
        ['full_name', 'T'],
        ['treatment', 'Implants'],
        ['treatment', 'Braces'],
      ],
      [],
    );
    expect(JSON.parse(post?.init.body ?? '{}').fields.treatment).toEqual(['Implants', 'Braces']);
  });
  it('sends an unticked box as false and never as an answer', async () => {
    const [post] = await run([['full_name', 'T']], [{ name: 'offers_ok', checked: false, consent: true }]);
    const body = JSON.parse(post?.init.body ?? '{}');
    expect(body.consents).toEqual({ offers_ok: false });
    expect(body.fields).toEqual({ full_name: ['T'] });
    expect(acceptsHostedBody(body)).toBe(true);
  });
  it('never sends the honeypot as an answer, and sends nothing while the form is invalid', async () => {
    const [post] = await run(
      [
        ['full_name', 'T'],
        ['website', 'x'],
      ],
      [],
      { honeypot: 'x' },
    );
    expect(JSON.parse(post?.init.body ?? '{}').fields).toEqual({ full_name: ['T'] });
    expect(await run([['full_name', 'T']], [], { valid: false })).toHaveLength(0);
  });
  it('says no thank-you without checking the answer: the snippet branches on response.ok', () => {
    expect(s).toContain('if (response.ok)');
  });
  it('the contract mirror itself refuses a body with a string answer or a box in fields', () => {
    expect(
      acceptsHostedBody({ submission_id: 'abcdefgh', elapsed_ms: 5000, website: '', fields: { a: 'x' } }),
    ).toBe(false);
    expect(
      acceptsHostedBody({
        submission_id: 'abcdefgh',
        elapsed_ms: 5000,
        website: '',
        fields: { a: ['x'] },
        consents: { b: 'on' },
      }),
    ).toBe(false);
  });
});

describe('sharing with ad platforms in a mapping (M16-11a)', () => {
  it('is sent as a consent with the purpose ad_sharing, the only form the server takes', () => {
    expect(sharingBody('no')).toEqual({ kind: 'consent', target: { purpose: 'ad_sharing', choice: 'no' } });
    expect(sharingBody('yes').target).toEqual({ purpose: 'ad_sharing', choice: 'yes' });
  });
  it('is its own pick when it comes back, and a message consent stays a consent', () => {
    expect(pickOf({ kind: 'consent', target: { purpose: 'ad_sharing', choice: 'yes' } })).toBe('ad_sharing');
    expect(pickOf({ kind: 'consent', target: { channel: 'sms', purpose: 'marketing' } })).toBe('consent');
    expect(pickOf({ kind: 'visit', target: { part: 'page' } })).toBe('visit');
    expect(pickOf({ kind: 'something_new' })).toBe('contact');
  });
});

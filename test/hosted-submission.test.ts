// M5-07 (pure part): reading a public hosted-form submission, the bot checks, and the per-form and per-source limits.
// Synthetic data only.
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { MIN_FILL_MS, readHostedSubmission } from '../src/platform/inbound/hosted-submission.ts';

const good = (over: Record<string, unknown> = {}) => ({
  submission_id: 'sub_0001-abcdef',
  elapsed_ms: 8_200,
  website: '',
  fields: { full_name: 'Synthetic Person', phone: '+971500000001', treatment: ['Implants', 'Whitening'] },
  consents: { marketing_optin: true },
  ...over,
});

describe('reading a submission', () => {
  it('accepts our contract: answers, checkboxes and the submission id', () => {
    expect(readHostedSubmission(good())).toEqual({
      kind: 'accept',
      submissionId: 'sub_0001-abcdef',
      answers: [
        { key: 'full_name', values: ['Synthetic Person'] },
        { key: 'phone', values: ['+971500000001'] },
        { key: 'treatment', values: ['Implants', 'Whitening'] },
      ],
      checkboxes: [{ key: 'marketing_optin', checked: true }],
      // M16-04: no visit came with it
      visit: undefined,
      visitRead: { visit: undefined, dropped: 0 },
    });
  });

  it('the consents are optional; the submission id and the fill time are not (a broken page is a visible 400)', () => {
    expect(readHostedSubmission(good({ consents: undefined }))).toMatchObject({
      kind: 'accept',
      checkboxes: [],
    });
    expect(readHostedSubmission(good({ submission_id: undefined }))).toEqual({ kind: 'invalid' });
    expect(readHostedSubmission(good({ elapsed_ms: undefined }))).toEqual({ kind: 'invalid' });
    expect(readHostedSubmission(good({ elapsed_ms: '9000' }))).toEqual({ kind: 'invalid' });
  });

  it('a filled honeypot or a too-fast fill time is dropped (the route answers as if accepted)', () => {
    expect(readHostedSubmission(good({ website: 'http://spam.example.invalid' }))).toEqual({
      kind: 'drop',
      reason: 'honeypot',
    });
    expect(readHostedSubmission(good({ elapsed_ms: MIN_FILL_MS - 1 }))).toEqual({
      kind: 'drop',
      reason: 'too_fast',
    });
  });

  it('the bot checks come before the shape checks', () => {
    expect(readHostedSubmission(good({ website: 'x', fields: { 'Bad Key': 1 } }))).toMatchObject({
      kind: 'drop',
    });
  });

  it('anything outside the contract is invalid', () => {
    const bad: unknown[] = [
      null,
      [],
      'text',
      good({ fields: [] }),
      good({ fields: {} }),
      good({ fields: { 'Not A Key': 'x' } }),
      good({ fields: { website: 'x' } }),
      good({ fields: { a: 1 } }),
      good({ fields: { a: 'x'.repeat(2_001) } }),
      good({ fields: { a: Array.from({ length: 21 }, () => 'x') } }),
      good({ fields: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}`, 'x'])) }),
      good({ submission_id: 'short' }),
      good({ submission_id: 'has spaces in it' }),
      good({ consents: { marketing_optin: 'yes' } }),
      good({ consents: [] }),
    ];
    for (const b of bad) expect(readHostedSubmission(b)).toEqual({ kind: 'invalid' });
  });
});

describe('per-form and per-source limits', () => {
  const limiter = (clock: TestClock) =>
    new RateLimiter(clock, {
      copies: 1,
      partnerPerMinute: 60,
      clientShare: 0.5,
      uiPerMinute: 600,
      preAuthPerMinute: 600,
    });
  const tripped = (f: () => void) => {
    try {
      f();
      return false;
    } catch (e) {
      expect(e).toBeInstanceOf(ProblemError);
      return true;
    }
  };

  it('one source is stopped at its own limit; another source still gets through', () => {
    const clock = new TestClock();
    const l = limiter(clock);
    for (let i = 0; i < 3; i += 1) l.hostedForm('form-1', 60, '198.51.100.7', 3);
    expect(tripped(() => l.hostedForm('form-1', 60, '198.51.100.7', 3))).toBe(true);
    expect(tripped(() => l.hostedForm('form-1', 60, '198.51.100.8', 3))).toBe(false);
  });

  it("the form's own limit stops many sources together, and never another form", () => {
    const clock = new TestClock();
    const l = limiter(clock);
    for (let i = 0; i < 5; i += 1) l.hostedForm('form-2', 5, `203.0.113.${i}`, 10);
    expect(tripped(() => l.hostedForm('form-2', 5, '203.0.113.99', 10))).toBe(true);
    expect(tripped(() => l.hostedForm('form-3', 5, '203.0.113.99', 10))).toBe(false);
  });

  it('a limit that is missing or not a positive number fails closed, never open', () => {
    const l = limiter(new TestClock());
    for (const bad of [undefined, Number.NaN, 0, -1, Number.POSITIVE_INFINITY])
      expect(() => l.hostedForm('form-9', bad as number, 'a', 5)).toThrow(/rate limit/);
    expect(() => l.hostedForm('form-9', 5, 'a', undefined as unknown as number)).toThrow(/rate limit/);
  });

  it('with several API copies each copy enforces its share (a per-source limit of 4 over 2 copies is 2 here)', () => {
    const l = new RateLimiter(new TestClock(), {
      copies: 2,
      partnerPerMinute: 60,
      clientShare: 0.5,
      uiPerMinute: 600,
      preAuthPerMinute: 600,
    });
    for (let i = 0; i < 2; i += 1) l.hostedForm('form-10', 60, 'a', 4);
    expect(tripped(() => l.hostedForm('form-10', 60, 'a', 4))).toBe(true);
  });

  it('a refused submission spends nothing, and the buckets refill with time', () => {
    const clock = new TestClock();
    const l = limiter(clock);
    for (let i = 0; i < 2; i += 1) l.hostedForm('form-4', 2, 'a', 2);
    expect(tripped(() => l.hostedForm('form-4', 2, 'a', 2))).toBe(true);
    clock.advance(60_000);
    expect(tripped(() => l.hostedForm('form-4', 2, 'a', 2))).toBe(false);
  });
});

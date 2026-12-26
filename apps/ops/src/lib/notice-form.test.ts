// The notice form's checks (M17-22): the same codes as the server, so the words on screen match either way.
import { describe, expect, it } from 'vitest';
import { checkNotice, emptyDraft, fromLocalInput, noticeBody, toLocalInput } from './notice-form.ts';

const now = new Date('2026-12-26T09:00:00Z');
const good = () => ({
  ...emptyDraft(now),
  title: 'Planned work',
  text: 'Read-only from 02:00.\r\nNothing is lost.',
  audience: 'all' as const,
  reason: 'planned_work',
});

describe('notice form', () => {
  it('a new draft picks no audience and no reason, and is refused until both are chosen', () => {
    const d = emptyDraft(now);
    expect([d.audience, d.reason]).toEqual(['', '']);
    expect(checkNotice(d, now)).toMatchObject({
      title: 'required',
      text: 'required',
      audience: 'required',
      reason: 'required',
    });
    expect(checkNotice(good(), now)).toEqual({});
  });

  it('refuses HTML and control characters, a window that ends first or has ended, and an empty list', () => {
    expect(checkNotice({ ...good(), text: 'See <b>this</b>' }, now)).toEqual({ text: 'html_not_allowed' });
    expect(checkNotice({ ...good(), text: '3 < 5 seats' }, now)).toEqual({});
    expect(checkNotice({ ...good(), title: 'a\tb' }, now)).toEqual({ title: 'control_characters' });
    expect(checkNotice({ ...good(), endsAt: good().startsAt }, now)).toEqual({ endsAt: 'before_start' });
    const past = toLocalInput(new Date(now.getTime() - 3_600_000));
    expect(
      checkNotice(
        { ...good(), startsAt: toLocalInput(new Date(now.getTime() - 7_200_000)), endsAt: past },
        now,
      ),
    ).toEqual({
      endsAt: 'in_past',
    });
    expect(checkNotice({ ...good(), audience: 'country' }, now)).toEqual({ countryCodes: 'required' });
  });

  it('the body carries only the list the audience names, the text with one kind of line end, and ISO moments', () => {
    const body = noticeBody({ ...good(), audience: 'plan', planCodes: ['plan2'], countryCodes: ['AE'] });
    expect(body).toMatchObject({
      audience: 'plan',
      planCodes: ['plan2'],
      text: 'Read-only from 02:00.\nNothing is lost.',
    });
    expect('countryCodes' in body).toBe(false);
    expect(body.startsAt).toBe(fromLocalInput(good().startsAt));
    expect(fromLocalInput(toLocalInput('2026-12-26T09:30:00.000Z'))).toBe('2026-12-26T09:30:00.000Z');
    expect(fromLocalInput('not a date')).toBeNull();
  });
});

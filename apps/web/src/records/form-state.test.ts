// M1-18c1 fix round: after "Reload" (412) every field the person did NOT touch shows the latest server value, the
// baseline moves to the new version, and a field they typed in keeps their typing. Plain node.
import { describe, expect, it } from 'vitest';
import { adoptLatest } from './form-state';

const base = { name: 'Test Contact One', lang: 'en', dob: '1990-03-10' };

describe('adoptLatest', () => {
  it('a field the person did not touch takes the latest server value', () => {
    const latest = { ...base, lang: 'ar' };
    expect(adoptLatest({ ...base }, base, latest)).toEqual(latest);
  });

  it('a field the person typed in keeps the typing, even when the server changed it too', () => {
    const latest = { name: 'Test Contact Theirs', lang: 'ar', dob: '1999-01-01' };
    const mine = { ...base, name: 'Test Contact Mine' };
    expect(adoptLatest(mine, base, latest)).toEqual({
      name: 'Test Contact Mine',
      lang: 'ar',
      dob: '1999-01-01',
    });
  });

  it('what is saved equals what is on screen: untouched fields now equal the new baseline, so they are not sent', () => {
    const latest = { name: 'Test Contact Theirs', lang: 'ar', dob: '1999-01-01' };
    const mine = { ...base, name: 'Test Contact Mine' };
    const shown = adoptLatest(mine, base, latest);
    const sent = Object.keys(shown).filter(
      (k) => shown[k as keyof typeof shown] !== latest[k as keyof typeof latest],
    );
    expect(sent).toEqual(['name']);
  });

  it('a field typed back to what it was counts as untouched', () => {
    const latest = { ...base, name: 'Test Contact Theirs' };
    expect(adoptLatest({ ...base, name: 'x' }, base, latest).name).toBe('x');
    expect(adoptLatest({ ...base }, base, latest).name).toBe('Test Contact Theirs');
  });
});

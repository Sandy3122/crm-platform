// Which Setup a run belongs to, and the words of the new step outcome (M16-08d B4).
import { describe, expect, it } from 'vitest';
import { outcomeWord, runSetupOf, runSetupWords } from './run-words';

const TWO = {
  setups: [
    { id: 'setup_1', title: '' },
    { id: 'setup_b', title: 'Facebook' },
  ],
};

describe('which Setup a run belongs to', () => {
  it('says nothing when the version that ran has one Setup, or the old form', () => {
    expect(runSetupOf({ steps: [] }, null)).toEqual({ kind: 'none' });
    expect(runSetupOf({ setups: [{ id: 'setup_1', title: '' }] }, 'setup_1')).toEqual({ kind: 'none' });
    expect(runSetupOf(undefined, 'setup_1')).toEqual({ kind: 'none' });
  });
  it('numbers the Setup as in that version, and a run with no Setup id is the first one', () => {
    expect(runSetupOf(TWO, 'setup_b')).toEqual({ kind: 'number', n: 2, title: 'Facebook' });
    expect(runSetupOf(TWO, null)).toEqual({ kind: 'number', n: 1, title: '' });
    expect(runSetupWords(runSetupOf(TWO, 'setup_b'))).toBe('Setup 2: Facebook');
    expect(runSetupWords(runSetupOf(TWO, 'setup_1'))).toBe('Setup 1');
  });
  it('never gives a wrong number for a Setup the version does not have', () => {
    const gone = runSetupOf(TWO, 'setup_gone');
    expect(gone).toEqual({ kind: 'unknown' });
    expect(runSetupWords(gone)).toBe('One of its Setups');
    // no id and no setup_1 in that version: not the first one by guess
    expect(
      runSetupOf(
        {
          setups: [
            { id: 'a', title: '' },
            { id: 'b', title: '' },
          ],
        },
        null,
      ),
    ).toEqual({
      kind: 'unknown',
    });
  });
});

describe('a condition of a Setup that was not true', () => {
  it('does not say the run stopped; the old condition_false keeps its words', () => {
    expect(outcomeWord('setup_condition_false')).toBe('This condition was not true');
    expect(outcomeWord('condition_false')).toContain('so it stopped');
  });
});

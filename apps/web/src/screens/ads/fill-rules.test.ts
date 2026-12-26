import { describe, expect, it } from 'vitest';
import {
  chosenName,
  earlierStop,
  fieldCounts,
  fillEnd,
  isRefusal,
  pollEvery,
  previewOutcome,
  waitingNames,
} from './fill-rules';

const preview = (fields: { field_id: string; would_fill: number }[], would_fill = 5) => ({
  leads_scanned: 20,
  would_fill,
  fields,
  complete: true,
  settings_tag: 'tag',
});

describe('fieldCounts', () => {
  const labels = new Map([
    ['a', 'Product'],
    ['b', 'Branch'],
    ['c', 'Campaign'],
  ]);
  it('lists the most first, then by name, and keeps a field with no name last', () => {
    const rows = fieldCounts(
      preview([
        { field_id: 'x', would_fill: 9 },
        { field_id: 'c', would_fill: 2 },
        { field_id: 'a', would_fill: 2 },
        { field_id: 'b', would_fill: 7 },
        { field_id: 'zero', would_fill: 0 },
      ]),
      labels,
    );
    expect(rows.map((r) => [r.id, r.label])).toEqual([
      ['x', null],
      ['b', 'Branch'],
      ['c', 'Campaign'],
      ['a', 'Product'],
    ]);
  });
});

describe('previewOutcome', () => {
  it('says nothing to fill at zero and ready above', () => {
    expect(previewOutcome(preview([], 0))).toBe('nothing');
    expect(previewOutcome(preview([], 1))).toBe('ready');
  });
});

describe('fillEnd', () => {
  it('is running while it runs, and the end of a run only once this screen has seen it run', () => {
    expect(fillEnd({ state: 'running', reason: null }, false)).toBe('running');
    expect(fillEnd({ state: 'idle', reason: null }, true)).toBe('done');
    expect(fillEnd({ state: 'idle', reason: null }, false)).toBe('none');
  });
  it('tells a stop because a meaning changed from any other stop', () => {
    expect(fillEnd({ state: 'stopped', reason: 'settings_changed' }, true)).toBe('changed');
    expect(fillEnd({ state: 'stopped', reason: 'failed' }, true)).toBe('failed');
    // a stop from an earlier run is not this one
    expect(fillEnd({ state: 'stopped', reason: 'failed' }, false)).toBe('none');
  });
});

describe('polling and refusals', () => {
  it('reads again only while running', () => {
    expect(pollEvery('running')).toBe(3000);
    expect(pollEvery('idle')).toBe(false);
    expect(pollEvery(undefined)).toBe(false);
  });
  it('knows a 403', () => {
    expect(isRefusal({ status: 403 })).toBe(true);
    expect(isRefusal({ status: 500 })).toBe(false);
    expect(isRefusal(new Error('x'))).toBe(false);
  });
});

describe('waiting values', () => {
  it('offers kept names without a click id, and keeps the chosen name only while it is there', () => {
    const names = waitingNames([
      { name: 'utm_campaign', state: 'kept', click_id: false },
      { name: 'gclid', state: 'kept', click_id: true },
      { name: 'ref', state: 'ignored', click_id: false },
      { name: 'utm_term', state: 'kept', click_id: false },
    ]);
    expect(names).toEqual(['utm_campaign', 'utm_term']);
    expect(chosenName(names, 'utm_term')).toBe('utm_term');
    expect(chosenName(names, 'ref')).toBe('utm_campaign');
    expect(chosenName([], 'x')).toBe('');
  });
});

describe('earlierStop', () => {
  it('tells a stop from before the screen opened, and nothing for idle or a run seen here', () => {
    expect(earlierStop({ state: 'stopped', reason: 'settings_changed' }, false)).toBe('changed');
    expect(earlierStop({ state: 'stopped', reason: 'failed' }, false)).toBe('failed');
    expect(earlierStop({ state: 'idle', reason: null }, false)).toBeNull();
    expect(earlierStop({ state: 'stopped', reason: 'failed' }, true)).toBeNull();
  });
});

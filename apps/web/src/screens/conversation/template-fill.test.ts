import { describe, expect, it } from 'vitest';
import { fillBody, missingValues, prefill } from './template-fill';

// the owner's template of 2027-01-01 (UTILITY, EN), with a synthetic name
const BODY =
  'Hi {{variable_1}}, Following your previous visit, this is a reminder for your recommended dental review.';

describe('filling a template from the inbox', () => {
  it('fills the named variables, leaves an empty one showing, and names what is still missing', () => {
    expect(fillBody(BODY, { variable_1: 'Asha' })).toMatch(/^Hi Asha, Following/);
    expect(fillBody(BODY, { variable_1: '  ' })).toMatch(/^Hi \{\{variable_1\}\}, /);
    expect(fillBody('{{ Team }} and {{Team}}', { Team: 'Front desk' })).toBe('Front desk and Front desk');
    expect(missingValues(['variable_1', 'time'], { variable_1: 'Asha', time: ' ' })).toEqual(['time']);
    expect(missingValues(['variable_1'], {})).toEqual(['variable_1']);
    // a name from Object's prototype is not a value
    expect(missingValues(['toString'], {})).toEqual(['toString']);
  });

  it('pre-fills only where the meaning is plain: a greeting or a name variable; nothing without a name', () => {
    expect(prefill(['variable_1'], BODY, { name: 'Asha Rao' })).toEqual({ variable_1: 'Asha' });
    expect(
      prefill(['CustomerName', 'first_name', 'CompanyName', 'InvoiceNumber'], 'Dear {{CustomerName}}', {
        name: 'Asha Rao',
      }),
    ).toEqual({ CustomerName: 'Asha Rao', first_name: 'Asha' });
    expect(prefill(['variable_1'], 'Your visit is on {{variable_1}}.', { name: 'Asha Rao' })).toEqual({});
    expect(prefill(['variable_1'], BODY, { name: '' })).toEqual({});
  });
});

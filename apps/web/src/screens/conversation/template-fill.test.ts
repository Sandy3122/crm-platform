import { describe, expect, it } from 'vitest';
import {
  fillBody,
  fillLink,
  headerFileProblem,
  headerFileWarns,
  headerKindOf,
  missingValues,
  prefill,
} from './template-fill';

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

describe('the header file and the link buttons of a template', () => {
  it('asks for a file only for an image, video or document header, and takes only what WhatsApp takes there', () => {
    expect(headerKindOf({ header: 'image' })).toBe('image');
    expect(headerKindOf({ header: 'text' })).toBeNull();
    expect(headerKindOf({ header: 'image', unsupported: 'media_header' })).toBeNull();
    const mb = 1024 * 1024;
    expect(headerFileProblem('image', { type: 'image/png', size: mb })).toBeNull();
    expect(headerFileProblem('image', { type: 'application/pdf', size: mb })).toBe('wrong_type');
    expect(headerFileProblem('image', { type: 'image/png', size: 6 * mb })).toBe('too_big');
    expect(headerFileProblem('video', { type: 'video/mp4', size: 15 * mb })).toBeNull();
    expect(headerFileProblem('document', { type: 'image/png', size: mb })).toBe('wrong_type');
    expect(headerFileProblem('document', { type: 'application/msword', size: mb })).toBeNull();
    expect(headerFileWarns('document', { type: 'application/msword' })).toBe(true); // allowed, but warned about
    expect(headerFileWarns('document', { type: 'application/pdf' })).toBe(false);
    expect(headerFileProblem('document', { type: 'application/pdf', size: 0 })).toBe('empty');
  });

  it('shows the link as it will be, and names the buttons still without text', () => {
    const url = 'https://example.invalid/visit/{{1}}';
    expect(fillLink(url, ' abc ')).toBe('https://example.invalid/visit/abc');
    // special characters are percent-encoded, as Meta asks for a link button's value
    expect(fillLink(url, 'a b/c?d#e')).toBe('https://example.invalid/visit/a%20b%2Fc%3Fd%23e');
    expect(fillLink(url, '  ')).toBe(url);
  });
});

import { describe, expect, it } from 'vitest';
import { codeLabel } from './code-label';

describe('codeLabel', () => {
  it('turns separators into spaces and capitalises the first letter', () => {
    expect(codeLabel('call_back')).toBe('Call back');
    expect(codeLabel('billing-contact')).toBe('Billing contact');
    expect(codeLabel('intake.form:v2')).toBe('Intake form v2');
  });
  it('keeps a code that has no words as it is', () => {
    expect(codeLabel('___')).toBe('___');
    expect(codeLabel('')).toBe('');
  });
});

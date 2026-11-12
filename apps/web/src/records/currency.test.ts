// M1-18c2: the currency a new Deal starts with. A Location has a country but no currency, so the default is a small
// built-in map for the markets served; any other country gives none and the person types the code. Plain node.
import { describe, expect, it } from 'vitest';
import { currencyForCountry, normaliseCurrency } from './currency';

describe('currencyForCountry', () => {
  it('knows the launch markets', () => {
    expect(currencyForCountry('AE')).toBe('AED');
    expect(currencyForCountry('IN')).toBe('INR');
    expect(currencyForCountry('ae')).toBe('AED');
  });
  it('gives nothing for a country it does not know, or no country', () => {
    expect(currencyForCountry('ZZ')).toBe('');
    expect(currencyForCountry(undefined)).toBe('');
    expect(currencyForCountry(null)).toBe('');
  });
});

describe('normaliseCurrency: what is typed becomes the three capital letters the API takes', () => {
  it('upper-cases and trims', () => {
    expect(normaliseCurrency(' aed ')).toBe('AED');
  });
  it('leaves what is not three letters for the form to refuse', () => {
    expect(normaliseCurrency('AE')).toBe('AE');
    expect(normaliseCurrency('12D')).toBe('12D');
  });
});

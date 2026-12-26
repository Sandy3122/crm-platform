import { describe, expect, it } from 'vitest';
import { byField, checkNewBusiness, checkNewTestBusiness, newBusinessBody } from './business-form';

const good = {
  name: 'Harbour Dental',
  countryCode: 'AE',
  timeZone: 'Asia/Dubai',
  currency: 'aed',
  planCode: 'plan1',
  locationName: '',
  adminEmail: 'owner@harbour.example',
  reason: 'new_customer',
  ticket: 'OPS-12',
};

describe('New business form checks', () => {
  it('a complete draft passes; the body leaves out the starting plan and an empty location, upper-cases the currency', () => {
    expect(checkNewBusiness(good, ['AE', 'IN'])).toEqual([]);
    expect(newBusinessBody(good, 'plan1')).toEqual({
      name: 'Harbour Dental',
      countryCode: 'AE',
      timeZone: 'Asia/Dubai',
      currency: 'AED',
      adminEmail: 'owner@harbour.example',
      reason: 'new_customer',
      ticket: 'OPS-12',
    });
    expect(newBusinessBody({ ...good, planCode: 'plan2', locationName: ' Marina ' }, 'plan1')).toMatchObject({
      planCode: 'plan2',
      locationName: 'Marina',
    });
  });

  it('names every wrong field once', () => {
    const problems = checkNewBusiness(
      {
        ...good,
        name: ' ',
        countryCode: 'ZZ',
        timeZone: 'Mars/Base',
        currency: 'ZZZZ',
        adminEmail: 'x',
        ticket: 'ops 1',
      },
      ['AE', 'IN'],
    );
    expect(byField(problems)).toEqual({
      name: 'required',
      countryCode: 'required',
      timeZone: 'invalid',
      currency: 'invalid',
      adminEmail: 'format',
      ticket: 'format',
    });
  });
});

describe('New test business form checks', () => {
  it('partner code, number and country are checked', () => {
    const d = {
      partner: 'acme-tools',
      number: '1',
      countryCode: 'IN',
      adminEmail: 'dev@acme.example',
      reason: 'partner_sandbox',
      ticket: 'OPS-3',
    };
    expect(checkNewTestBusiness(d)).toEqual([]);
    expect(
      byField(checkNewTestBusiness({ ...d, partner: 'Acme Tools', number: '0', countryCode: 'US' })),
    ).toEqual({
      partner: 'format',
      number: 'invalid',
      countryCode: 'required',
    });
  });
});

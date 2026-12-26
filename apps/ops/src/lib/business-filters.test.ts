import { describe, expect, it } from 'vitest';
import {
  businessActionsFor,
  filtersToParams,
  hasFilters,
  NO_FILTERS,
  parseFilters,
  withFilter,
} from './business-filters';

describe('business list filters in the address', () => {
  it('reads what it can and drops anything malformed', () => {
    const f = parseFilters(
      new URLSearchParams('state=suspended&plan=plan2&country=AE&decisionDue=true&q=dental&page=3'),
    );
    // search text is never read from the address
    expect(f).toEqual({ state: 'suspended', plan: 'plan2', country: 'AE', decisionDue: true, page: 3 });
    expect(
      parseFilters(new URLSearchParams('state=gone&plan=Plan Two&country=ae&decisionDue=maybe&page=-1')),
    ).toEqual(NO_FILTERS);
  });

  it('writes only what is set; page 1 is left out; round trip keeps the filters', () => {
    expect(filtersToParams(NO_FILTERS).toString()).toBe('');
    const f = { ...NO_FILTERS, state: 'active' as const, decisionDue: false, page: 2 };
    expect(filtersToParams(f).toString()).toBe('state=active&decisionDue=false&page=2');
    expect(parseFilters(filtersToParams(f))).toEqual(f);
  });

  it('a filter change goes back to page 1; and hasFilters', () => {
    const f = { ...NO_FILTERS, page: 4 };
    expect(withFilter(f, { plan: 'plan1' })).toMatchObject({ plan: 'plan1', page: 1 });
    expect(hasFilters(NO_FILTERS)).toBe(false);
    expect(hasFilters(NO_FILTERS, 'x')).toBe(true);
  });
});

describe('what each role may start from the business screens', () => {
  it('owner and support make businesses and resend invites; only the owner chooses a plan; billing reads only', () => {
    expect(businessActionsFor('owner')).toEqual({
      create: true,
      createTest: true,
      resendInvite: true,
      choosePlan: true,
    });
    expect(businessActionsFor('support')).toEqual({
      create: true,
      createTest: true,
      resendInvite: true,
      choosePlan: false,
    });
    expect(businessActionsFor('billing')).toEqual({
      create: false,
      createTest: false,
      resendInvite: false,
      choosePlan: false,
    });
    expect(businessActionsFor(undefined).create).toBe(false);
  });
});

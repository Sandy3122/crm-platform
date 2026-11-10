// M1-18a: the tenant-label seam. Defaults win until something is set; a set label replaces only its own id;
// resetting (logout, tenant switch) brings the defaults back; blank or over-long values are ignored.
import { afterEach, describe, expect, it } from 'vitest';
import { ENTITY_DEFAULTS } from './entities';
import { overrideFor, resetLabelOverrides, setLabelOverrides } from './label-overrides';

afterEach(() => resetLabelOverrides());

describe('label overrides', () => {
  const lead = ENTITY_DEFAULTS.inquiry.many;
  const deal = ENTITY_DEFAULTS.deal.many;

  it('has no override by default', () => {
    expect(overrideFor(lead)).toBeUndefined();
  });

  it('replaces only the ids it is given', () => {
    setLabelOverrides({ [lead.id]: 'Enquiries' });
    expect(overrideFor(lead)).toBe('Enquiries');
    expect(overrideFor(deal)).toBeUndefined();
  });

  it('is cleared by a reset, so one tenant never sees another tenant words', () => {
    setLabelOverrides({ [lead.id]: 'Enquiries' });
    resetLabelOverrides();
    expect(overrideFor(lead)).toBeUndefined();
  });

  it('ignores blank and over-long values and trims the rest', () => {
    setLabelOverrides({ [lead.id]: '   ', [deal.id]: 'x'.repeat(61) });
    expect(overrideFor(lead)).toBeUndefined();
    expect(overrideFor(deal)).toBeUndefined();
    setLabelOverrides({ [lead.id]: '  Enquiries ' });
    expect(overrideFor(lead)).toBe('Enquiries');
  });

  it('a second set replaces the first (no leftovers from the earlier tenant)', () => {
    setLabelOverrides({ [lead.id]: 'Enquiries' });
    setLabelOverrides({ [deal.id]: 'Cases' });
    expect(overrideFor(lead)).toBeUndefined();
    expect(overrideFor(deal)).toBe('Cases');
  });
});

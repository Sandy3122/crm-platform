import { describe, expect, it } from 'vitest';
import { NAV, navRoutes } from './config';
import { listPath, recordPath } from './paths';

const ID = '01900000-0000-7000-8000-00000000c001';

describe('record paths come from the navigation config', () => {
  it('maps every record type to its own module path (Inquiry is Leads, Task is Activities)', () => {
    expect(listPath('contact')).toBe('/contacts');
    expect(listPath('company')).toBe('/companies');
    expect(listPath('inquiry')).toBe('/leads');
    expect(listPath('deal')).toBe('/deals');
    expect(listPath('task')).toBe('/activities');
  });

  it('builds detail and tab paths from ids only', () => {
    expect(recordPath('inquiry', ID)).toBe(`/leads/${ID}`);
    expect(recordPath('contact', ID, 'deals')).toBe(`/contacts/${ID}/deals`);
  });

  it('every path it builds is a route the config really defines', () => {
    const patterns = new Set(navRoutes(NAV).map((r) => r.path));
    expect(patterns.has('/leads/:id')).toBe(true);
    expect(patterns.has('/contacts/:id/deals')).toBe(true);
  });

  it('each record module has exactly one entity and no two modules share one', () => {
    const entities = NAV.filter((i) => i.recordLabel).map((i) => i.entity);
    expect(entities.every(Boolean)).toBe(true);
    expect(new Set(entities).size).toBe(entities.length);
  });
});

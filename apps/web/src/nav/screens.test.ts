// M1-18b: every route the navigation config defines for the five record types has a built screen, and every screen
// is registered under a pattern the config defines, so a new route cannot ship without its screen. Plain node: it
// reads the five `screens/<type>/routes.ts` files (type-only imports) and checks that routes.tsx spreads all of
// them into SCREENS.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { routes as activity } from '../screens/activity/routes';
import { routes as company } from '../screens/company/routes';
import { routes as contact } from '../screens/contact/routes';
import { routes as deal } from '../screens/deal/routes';
import { routes as lead } from '../screens/lead/routes';
import { NAV, navRoutes } from './config';

const RECORD_MODULES = ['contacts', 'companies', 'leads', 'deals', 'activities'];

const SCREENS = { ...contact, ...company, ...lead, ...deal, ...activity };
const patterns = navRoutes(NAV)
  .filter((r) => RECORD_MODULES.includes(r.itemId))
  .map((r) => r.path);

describe('record screens are registered', () => {
  it('finds the list, detail and tab routes of the five record modules', () => {
    expect(patterns).toEqual(expect.arrayContaining(['/contacts', '/contacts/:id', '/contacts/:id/deals']));
    expect(patterns.length).toBeGreaterThanOrEqual(15);
  });

  it('every route of a record module has a screen', () => {
    const missing = patterns.filter((p) => !(p in SCREENS));
    expect(missing).toEqual([]);
  });

  it('the Contact routes (list, detail and its four tabs) are built', () => {
    for (const p of [
      '/contacts',
      '/contacts/:id',
      '/contacts/:id/leads',
      '/contacts/:id/deals',
      '/contacts/:id/activities',
      '/contacts/:id/companies',
    ]) {
      expect(SCREENS, p).toHaveProperty([p]);
    }
  });

  it('every screen is registered under a pattern the config defines', () => {
    expect(Object.keys(SCREENS).filter((p) => !patterns.includes(p))).toEqual([]);
  });

  it('routes.tsx spreads the five per-type route files into SCREENS', () => {
    const source = readFileSync(new URL('./routes.tsx', import.meta.url), 'utf8');
    for (const type of ['contact', 'company', 'lead', 'deal', 'activity']) {
      expect(source, type).toContain(`screens/${type}/routes`);
      expect(source, type).toContain(`...${type}Routes`);
    }
  });
});

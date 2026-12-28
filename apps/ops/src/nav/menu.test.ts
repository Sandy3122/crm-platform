// Who sees which menu entry (PADR-102 point 6). The server still refuses every action a role may not do; this test
// keeps the menu from offering a role a place it could do nothing in.
import { describe, expect, it } from 'vitest';
import { canOpen, MENU, menuFor } from './menu.ts';

const keys = (role: unknown) => menuFor(role).map((e) => e.key);

describe('ops menu by role', () => {
  it('owner sees every entry, in menu order', () => {
    expect(keys('owner')).toEqual([
      'home',
      'businesses',
      'people',
      'money',
      'notices',
      'team',
      'platform',
      'health',
      'activity',
    ]);
  });

  it('support: businesses, people, notices and system health, no money, team, platform or activity log', () => {
    expect(keys('support')).toEqual(['home', 'businesses', 'people', 'notices', 'health']);
  });

  it('billing: businesses and money, no people, team, platform or activity log', () => {
    expect(keys('billing')).toEqual(['home', 'businesses', 'money']);
  });

  it('a role the app does not know sees Home only', () => {
    expect(keys('admin')).toEqual(['home']);
    expect(keys(undefined)).toEqual(['home']);
  });

  it('a typed address of a hidden entry is not openable', () => {
    expect(canOpen('support', 'money')).toBe(false);
    expect(canOpen('billing', 'people')).toBe(false);
    expect(canOpen('billing', 'team')).toBe(false);
    expect(canOpen('billing', 'notices')).toBe(false);
    expect(canOpen('billing', 'health')).toBe(false);
    expect(canOpen('support', 'activity')).toBe(false);
    expect(canOpen('owner', 'activity')).toBe(true);
  });

  it('every entry has its own address and at least the owner', () => {
    expect(new Set(MENU.map((e) => e.path)).size).toBe(MENU.length);
    for (const e of MENU) expect(e.roles).toContain('owner');
  });
});

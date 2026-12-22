// M1-18a / PADR-070 §7, 05f §7.1 #23, #24: the one navigation config drives routing, sidebar, bottom bar,
// breadcrumbs and document titles. These tests are the rules of that config (TASKS-UI0.md:164-202):
// at most four levels, unique ids and paths, IDs only in routes, fixed-message titles, generic labels, real
// permission keys. They import only config.ts (pure data, no i18n, no DOM) so they run in plain node.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { breadcrumbs, NAV, type NavItem, navDepth, navRoutes } from './config';

const ID = '01900000-0000-7000-8000-00000000c001';

/** Permission keys that really exist: read from the catalogue and every module's permissions.ts as text. */
function realPermissionKeys(): Set<string> {
  const root = new URL('../../../../src/', import.meta.url);
  const files = [new URL('platform/policy/catalogue.ts', root)];
  for (const d of readdirSync(new URL('modules/', root), { withFileTypes: true })) {
    if (d.isDirectory()) files.push(new URL(`modules/${d.name}/permissions.ts`, root));
  }
  const keys = new Set<string>();
  for (const f of files) {
    let text = '';
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue; // a module without a permissions file
    }
    // a key is declared as `key: '...'`, `p('...')` or, in a module's permissions file, `export const NAME = '...'`
    for (const m of text.matchAll(/(?:key:\s*|\bp\(\s*|export const [A-Z_]+\s*=\s*)'([a-z_]+\.[a-z_]+)'/g))
      keys.add(m[1] ?? '');
  }
  return keys;
}

const leaf = (id: string, path: string, children?: NavItem[]): NavItem => ({
  id,
  path,
  label: { id: `nav.${id}`, message: id },
  icon: (() => null) as unknown as NavItem['icon'],
  iconName: 'Circle',
  children,
});

describe('navigation config rules', () => {
  const routes = navRoutes(NAV);

  it('is not empty and has the record modules with generic default labels (05f §7.1 #24)', () => {
    const labels = NAV.map((i) => i.label.message);
    expect(labels).toEqual(
      expect.arrayContaining(['Today', 'Contacts', 'Companies', 'Leads', 'Deals', 'Activities']),
    );
  });

  it('uses no healthcare words: those are vertical configuration, not core labels', () => {
    const all = JSON.stringify(NAV.map((i) => [i.label, i.recordLabel, i.tabs, i.children]));
    expect(all).not.toMatch(/Patients?|Enquir/);
  });

  it('never nests deeper than four levels (module, group, page, tab)', () => {
    expect(navDepth(NAV)).toBeLessThanOrEqual(4);
  });

  it('the depth check can fail: it counts module, group, page and tab levels', () => {
    const tab = [{ id: 't', path: 't', label: { id: 'x', message: 'T' } }];
    expect(navDepth([leaf('a', 'a')])).toBe(1); // module only
    expect(navDepth([leaf('a', 'a', [leaf('b', 'b')])])).toBe(2); // module > page
    expect(navDepth([leaf('a', 'a', [leaf('b', 'b', [{ ...leaf('c', 'c'), tabs: tab }])])])).toBe(4); // module > group > page > tab
    expect(
      navDepth([leaf('a', 'a', [leaf('b', 'b', [leaf('c', 'c', [{ ...leaf('d', 'd'), tabs: tab }])])])]),
    ).toBe(5);
  });

  it('ids are unique and full route paths are unique', () => {
    const ids: string[] = [];
    const walk = (items: NavItem[]) => {
      for (const i of items) {
        ids.push(i.id);
        walk(i.children ?? []);
      }
    };
    walk(NAV);
    expect(new Set(ids).size).toBe(ids.length);
    const paths = routes.map((r) => r.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('every route path is absolute and every dynamic segment is exactly :id (IDs only in URLs)', () => {
    expect(routes.length).toBeGreaterThan(10);
    for (const r of routes) {
      expect(r.path, r.path).toMatch(/^\/(?!\/)/); // one leading slash: `//host` would be read as another site
      expect(r.path, r.path).not.toContain('//');
      if (r.redirectTo) expect(r.redirectTo, r.path).toMatch(/^\/(?!\/)(?!.*\/\/)/);
      for (const seg of r.path.split('/').filter(Boolean)) {
        if (seg.startsWith(':')) expect(seg, r.path).toBe(':id');
        expect(seg, r.path).not.toBe('*');
        expect(seg, r.path).not.toContain('?');
      }
    }
  });

  it('record modules have a list route, a detail route and one route per tab', () => {
    const paths = routes.map((r) => r.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        '/contacts',
        '/contacts/:id',
        '/contacts/:id/deals',
        '/companies/:id',
        '/deals/:id',
      ]),
    );
    for (const r of routes.filter((x) => x.kind === 'tab'))
      expect(r.path).toMatch(/^\/[a-z-]+\/:id\/[a-z-]+$/);
  });

  it('every route has fixed title messages with no placeholders (no data in document.title)', () => {
    for (const r of routes) {
      expect(r.title.length, r.path).toBeGreaterThan(0);
      for (const m of r.title) {
        expect(m.id, r.path).toMatch(/^[a-z][A-Za-z0-9.]*$/);
        expect(m.message.length, r.path).toBeGreaterThan(0);
        expect(m.message, r.path).not.toMatch(/[{}<>·]/); // parts are joined later, through the labels seam
      }
    }
    const by = (p: string) => routes.find((r) => r.path === p)?.title.map((m) => m.message);
    expect(by('/contacts/:id/deals')).toEqual(['Contact', 'Deals']); // two parts, so an override of either applies
  });

  it('only top-level modules are record modules (the tab strip and sidebar build `/{module}/:id`)', () => {
    const nested = (items: NavItem[]): string[] =>
      items.flatMap((i) => [...(i.recordLabel ? [i.id] : []), ...nested(i.children ?? [])]);
    for (const m of NAV) expect(nested(m.children ?? []), m.id).toEqual([]);
  });

  it('permission keys are real keys from the policy catalogue and the module permission files', () => {
    const real = realPermissionKeys();
    expect(real.has('contacts.view')).toBe(true); // the scan is not empty
    const used = routes.flatMap((r) => (r.permission ? [r.permission] : []));
    expect(used.length).toBeGreaterThan(0);
    for (const key of used) expect(real.has(key), key).toBe(true);
  });

  it('the list and detail routes of a record module carry that module view permission', () => {
    const by = (p: string) => routes.find((r) => r.path === p)?.permission;
    expect(by('/contacts')).toBe('contacts.view');
    expect(by('/contacts/:id')).toBe('contacts.view');
    expect(by('/companies')).toBe('companies.view');
    expect(by('/leads')).toBe('inquiries.view');
    expect(by('/deals')).toBe('deals.view');
    expect(by('/activities')).toBe('tasks.view');
  });

  it('breadcrumbs follow the config: module, then record, then tab; ids never become labels', () => {
    const crumbs = breadcrumbs(`/contacts/${ID}/deals`, NAV);
    expect(crumbs.map((c) => c.label.message)).toEqual(['Contacts', 'Contact', 'Deals']);
    expect(crumbs.map((c) => c.to)).toEqual(['/contacts', `/contacts/${ID}`, undefined]);
    expect(JSON.stringify(crumbs.map((c) => c.label))).not.toContain(ID.slice(0, 8)); // a label is never an id or data
    expect(breadcrumbs('/contacts', NAV).map((c) => c.label.message)).toEqual(['Contacts']);
    expect(breadcrumbs('/nowhere', NAV)).toEqual([]);
  });

  it('a module or group with children redirects to its first page; a page redirects nowhere', () => {
    const by = (p: string) => routes.find((r) => r.path === p);
    expect(routes.map((r) => r.path)).toEqual(
      expect.arrayContaining([
        '/settings',
        '/settings/workspace',
        '/settings/workspace/locations',
        '/settings/workspace/team',
      ]),
    );
    expect(by('/settings')?.redirectTo).toBe('/settings/workspace/locations');
    expect(by('/settings/workspace')?.redirectTo).toBe('/settings/workspace/locations');
    expect(by('/settings/workspace/locations')?.redirectTo).toBeUndefined();
    expect(by('/contacts')?.redirectTo).toBeUndefined();
  });

  it('a group page has module, group and page in its breadcrumbs', () => {
    const crumbs = breadcrumbs('/settings/workspace/locations', NAV);
    expect(crumbs.map((c) => c.label.message)).toEqual(['Settings', 'Workspace', 'Locations']);
    expect(crumbs.map((c) => c.to)).toEqual([undefined, undefined, undefined]); // groups only redirect: no link
  });
});

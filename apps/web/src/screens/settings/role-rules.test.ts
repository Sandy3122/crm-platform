import { describe, expect, it } from 'vitest';
import { heldForWorkspace, permissionGroups } from './role-rules';

describe('role editor: the permission checklist (M15-DEL-UI3)', () => {
  it('offers only what the caller holds for the whole workspace, keeps the role’s others locked, groups by area', () => {
    const catalogue = [
      { key: 'contacts.view', module: 'contacts', description: 'See customers' },
      { key: 'contacts.manage', module: 'contacts', description: 'Change customers' },
      { key: 'billing.view', module: 'billing', description: 'See billing' },
      { key: 'roles.manage', module: 'iam', description: 'Manage roles' },
    ];
    const roles = [
      { id: 'wide', permissions: [{ key: 'contacts.view' }, { key: 'roles.manage' }] },
      { id: 'one-place', permissions: [{ key: 'contacts.manage' }] },
    ];
    // a role held at one Location only does not count: the API checks the whole workspace
    const held = heldForWorkspace(
      [
        { role_id: 'wide', scope_type: 'tenant' },
        { role_id: 'one-place', scope_type: 'location' },
      ],
      roles,
    );
    expect([...held].sort()).toEqual(['contacts.view', 'roles.manage']);

    // the role being edited has billing.view, which the caller does not hold: shown, locked; contacts.manage is left out
    expect(permissionGroups(catalogue, held, new Set(['billing.view']))).toEqual([
      { module: 'contacts', items: [{ key: 'contacts.view', description: 'See customers', locked: false }] },
      { module: 'billing', items: [{ key: 'billing.view', description: 'See billing', locked: true }] },
      { module: 'iam', items: [{ key: 'roles.manage', description: 'Manage roles', locked: false }] },
    ]);

    // the caller's access could not be read: everything is offered, nothing locked (the server decides)
    const all = permissionGroups(catalogue, null, new Set());
    expect(all.flatMap((g) => g.items).filter((i) => i.locked)).toEqual([]);
    expect(all.flatMap((g) => g.items)).toHaveLength(4);
  });
});

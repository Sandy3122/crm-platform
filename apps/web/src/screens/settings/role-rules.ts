// The role editor's rules (M15-DEL-UI3), without React (role-rules.test.ts). Relative imports only.
//
// The API's escalation rule: the caller must hold, for the whole workspace, every permission it gives or takes away, and
// may not change what a role it holds itself can do. So the checklist offers only the permissions the caller holds for the
// whole workspace; a permission the role has that the caller does not hold is shown ticked and locked, and is sent back
// unchanged (PATCH takes the whole set). When the caller's own access cannot be read, every permission is offered and the
// server decides.

export interface CataloguePermission {
  key: string;
  module: string;
  description: string;
}

export interface PermissionItem {
  key: string;
  description: string;
  /** the caller does not hold it for the whole workspace: shown, never changed */
  locked: boolean;
}

export interface PermissionGroup {
  module: string;
  items: PermissionItem[];
}

/** What the caller holds for the whole workspace: the permissions of the roles it holds there (not one Location). */
export function heldForWorkspace(
  assignments: readonly { role_id: string; scope_type: string }[],
  roles: readonly { id: string; permissions: readonly { key: string }[] }[],
): Set<string> {
  const wide = new Set(assignments.filter((a) => a.scope_type === 'tenant').map((a) => a.role_id));
  return new Set(roles.filter((r) => wide.has(r.id)).flatMap((r) => r.permissions.map((p) => p.key)));
}

/**
 * The checklist, grouped by area in the catalogue's order. `held` null: the caller's access is unknown, so everything is
 * offered. A permission neither held nor on the role is left out; an area left empty is dropped.
 */
export function permissionGroups(
  catalogue: readonly CataloguePermission[],
  held: ReadonlySet<string> | null,
  roleHas: ReadonlySet<string>,
): PermissionGroup[] {
  const groups = new Map<string, PermissionItem[]>();
  for (const p of catalogue) {
    const mine = held === null || held.has(p.key);
    if (!mine && !roleHas.has(p.key)) continue;
    groups.set(p.module, [
      ...(groups.get(p.module) ?? []),
      { key: p.key, description: p.description, locked: !mine },
    ]);
  }
  return [...groups.entries()].map(([module, items]) => ({ module, items }));
}

/** What a save sends: a create sends both; an edit only what changed (PATCH takes the whole permission set). */
export function roleChange(
  original: { name: string; permissions: ReadonlySet<string> } | null,
  name: string,
  chosen: ReadonlySet<string>,
): { name?: string; permissions?: string[] } {
  const sorted = [...chosen].sort();
  if (!original) return { name, permissions: sorted };
  const same = chosen.size === original.permissions.size && sorted.every((k) => original.permissions.has(k));
  return {
    ...(name !== original.name ? { name } : {}),
    ...(same ? {} : { permissions: sorted }),
  };
}

// The roles of the workspace and the whole permission catalogue (UI1-13), the API's `GET /v1/roles` (needs
// `roles.manage`). One query key `['roles']`, so the Roles matrix and the Team role editor share one request.
// `useSetFieldVisibility` (M10-07) switches one of the three field-visibility permissions on or off for one role,
// `POST /v1/roles/{id}/field-visibility`. The cached list changes at once (the box flips); a refusal puts that one
// box back and the caller shows why. Only the one box is put back, so two quick changes never undo each other.
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

type RoleList = components['schemas']['RoleList'];
export type FieldVisibilityPermission = components['schemas']['RoleFieldVisibilityChange']['permission'];

export const ROLES_KEY = ['roles'] as const;

export function useRoles(enabled = true) {
  return useQuery({
    queryKey: ROLES_KEY,
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/roles')),
  });
}

/** Sets one permission on one role in the cached list; the list is left alone when it is not loaded. */
function setHeld(
  queryClient: QueryClient,
  roleId: string,
  permission: FieldVisibilityPermission,
  granted: boolean,
): void {
  queryClient.setQueryData<RoleList>(ROLES_KEY, (list) => {
    if (!list) return list;
    const entry = list.catalogue.find((p) => p.key === permission) ?? {
      key: permission,
      module: 'platform',
      description: permission,
    };
    return {
      ...list,
      data: list.data.map((r) =>
        r.id !== roleId
          ? r
          : {
              ...r,
              permissions: granted
                ? r.permissions.some((p) => p.key === permission)
                  ? r.permissions
                  : [...r.permissions, entry]
                : r.permissions.filter((p) => p.key !== permission),
            },
      ),
    };
  });
}

export interface FieldVisibilityChange {
  roleId: string;
  permission: FieldVisibilityPermission;
  granted: boolean;
}

export function useSetFieldVisibility() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ roleId, permission, granted }: FieldVisibilityChange) =>
      unwrap(
        await api().POST('/v1/roles/{id}/field-visibility', {
          params: { path: { id: roleId }, header: { 'Idempotency-Key': crypto.randomUUID() } },
          body: { permission, granted },
        }),
      ),
    onMutate: ({ roleId, permission, granted }) => {
      setHeld(queryClient, roleId, permission, granted);
    },
    onError: (_error, { roleId, permission, granted }) => {
      setHeld(queryClient, roleId, permission, !granted);
      // read the list again so the screen agrees with the server (another admin may have changed it meanwhile)
      void queryClient.invalidateQueries({ queryKey: ROLES_KEY });
    },
    onSuccess: (role) => {
      queryClient.setQueryData<RoleList>(ROLES_KEY, (list) =>
        list ? { ...list, data: list.data.map((r) => (r.id === role.id ? role : r)) } : list,
      );
    },
  });
}

/** At most this many pages of `GET /v1/members` are walked to find the caller's own row. */
const MEMBER_PAGES = 20;

/**
 * The caller's own role assignments (M15-DEL-UI3), for the role editor: which permissions it holds for the whole workspace
 * and which roles it holds itself. Ids only. Null when they cannot be read (no `members.manage`, or the row was not found):
 * the editor then offers everything and the server decides. Under the `roles` root, so a role change reads it again.
 */
export function useMyAssignments(enabled = true) {
  return useQuery({
    queryKey: [...ROLES_KEY, 'mine'],
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      try {
        const me = (await unwrap(await api().GET('/v1/auth/session'))).membership_id;
        if (!me) return null;
        let cursor: string | null = null;
        for (let page = 0; page < MEMBER_PAGES; page++) {
          const list: { data: components['schemas']['Member'][]; next_cursor?: string | null } = await api()
            .GET('/v1/members', { params: { query: cursor ? { cursor } : {} } })
            .then(unwrap);
          const found = list.data.find((m) => m.id === me);
          if (found) return found.role_assignments;
          cursor = list.next_cursor ?? null;
          if (!cursor) return null;
        }
        return null;
      } catch {
        return null;
      }
    },
  });
}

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

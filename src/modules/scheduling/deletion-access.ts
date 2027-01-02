// Who may delete a booking resource (M15-DEL3; PADR-107 point 11): the same rule as changing it (routes.ts). A resource the
// caller may not even see is the same 404 as an unknown one; one it sees but may not manage is 403. A resource fixed to one
// Location needs `scheduling.manage` at that Location; a person with no fixed Location needs it for the whole tenant. A
// delete or a move is a write of the configuration: a Location whose bookings are an outside system's (Unite) refuses it
// with 422 `field_owned_by_external_system`, as every other write of its configuration does.
import { assertSchedulingOwns } from '../../platform/booking/index.ts';
import type { PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { getResource, resourceVisible, worksOnlyAtExternalLocations } from './config.ts';
import { SCHEDULING_MANAGE, SCHEDULING_VIEW } from './permissions.ts';

export async function authorizeResourceDeletion(
  p: PipelineContext,
  id: string,
  write: boolean,
): Promise<void> {
  const r = await getResource(p.tx, id);
  if (!r) throw new ProblemError('not_found');
  if (!(await p.access.can(SCHEDULING_MANAGE, r.locationId ?? undefined))) {
    const scope = (await p.access.grants()).locations(SCHEDULING_VIEW);
    if (scope === 'none' || !(await resourceVisible(p.tx, r, scope))) throw new ProblemError('not_found');
    throw new ProblemError('forbidden');
  }
  if (!write) return;
  if (r.locationId) await assertSchedulingOwns(p.tx, r.locationId);
  else if (await worksOnlyAtExternalLocations(p.tx, r.id))
    throw new ProblemError('field_owned_by_external_system');
}

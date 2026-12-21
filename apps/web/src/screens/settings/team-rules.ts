// The Team role editor's pure rules (UI1-13, M10-11), apart from React so they can be tested on their own: where a role
// assignment applies, reading a member's assignments into editor rows, and turning the rows back into the
// PATCH /v1/members/{id} body. Every scope the API holds is kept exactly; one this screen cannot read safely is never
// guessed as the whole workspace (M10-11: a treating-doctor scope used to be saved back tenant-wide).
import type { components } from '@/api/schema.gen';

type Member = components['schemas']['Member'];
type Assignment = Member['role_assignments'][number];
/** One assignment as this screen sends it: the generated MemberPatch item minus its optional `location_id: null`, which
 * the openapi-fetch client's exact body type does not accept. The PATCH call in team.tsx is still type-checked against
 * the OpenAPI contract, so a drift from MemberPatch fails the build. */
export type SentAssignment =
  | { role_id: string; scope_type: 'tenant' }
  | { role_id: string; scope_type: 'location'; location_id: string }
  | { role_id: string; scope_type: 'treating_doctor' };
/** The body of PATCH /v1/members/{id}: one change per request. */
export interface MemberChange {
  status?: components['schemas']['MemberPatch']['status'];
  role_assignments?: SentAssignment[];
}

/** Editor place values: the whole workspace, the patients the person treats, or a Location id. */
export const TENANT = 'tenant';
export const TREATING = 'treating_doctor';

/** Where one assignment applies, for the list and the editor alike. `other` is a scope this screen cannot read. */
export type Place =
  | { kind: 'tenant' }
  | { kind: 'location'; id: string }
  | { kind: 'treating' }
  | { kind: 'other' };

export function placeOf(a: Pick<Assignment, 'scope_type' | 'location_id'>): Place {
  // a string switch, not the generated union: an unknown value from a newer API must land in `other`
  switch (a.scope_type as string) {
    case 'tenant':
      return { kind: 'tenant' };
    case 'location':
      return a.location_id ? { kind: 'location', id: a.location_id } : { kind: 'other' };
    case 'treating_doctor':
      return { kind: 'treating' };
    default:
      return { kind: 'other' };
  }
}

/** One row of the role editor: a role and where it applies (TENANT, TREATING or a Location id). */
export interface AssignmentRow {
  /** only to key the row in the editor; never sent */
  uid: string;
  role: string;
  where: string;
}

/** The editor rows for a member, or null when any assignment has a scope this screen cannot read (fail closed). */
export function rowsOf(member: Pick<Member, 'role_assignments'>): AssignmentRow[] | null {
  const rows: AssignmentRow[] = [];
  for (const [i, a] of member.role_assignments.entries()) {
    const place = placeOf(a);
    if (place.kind === 'other') return null;
    const where = place.kind === 'location' ? place.id : place.kind === 'treating' ? TREATING : TENANT;
    rows.push({ uid: `saved-${i}`, role: a.role_id, where });
  }
  return rows;
}

/** The API body for the rows, or the first problem in words. A role cannot be listed twice for the same place. */
export function toAssignments(
  rows: AssignmentRow[],
): { body: SentAssignment[] } | { problem: 'pick' | 'twice' } {
  const seen = new Set<string>();
  const out: SentAssignment[] = [];
  for (const r of rows) {
    if (!r.role) return { problem: 'pick' };
    const key = `${r.role}|${r.where}`;
    if (seen.has(key)) return { problem: 'twice' };
    seen.add(key);
    out.push(
      r.where === TENANT
        ? { role_id: r.role, scope_type: 'tenant' }
        : r.where === TREATING
          ? { role_id: r.role, scope_type: 'treating_doctor' }
          : { role_id: r.role, scope_type: 'location', location_id: r.where },
    );
  }
  return { body: out };
}

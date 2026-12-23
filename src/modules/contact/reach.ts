// Who may read a Contact (M2-08, M2-09, M1-08): the one read gate every Contact read and the referral report's names
// go through, so they agree on what "may open this Contact" means.
//  * ordinaryReach: a Location (or tenant-wide) grant of `contacts.view`, or the treating scope (a valid relationship
//    with a Resource linked to the caller's Membership). Break-glass uses it to ask "could already see it".
//  * contactReadable: ordinaryReach, then break-glass as a third door when the caller asks for it (a read of the one
//    Contact), then the retention-hold rule the caller names (see HeldRule in retention.ts).
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import {
  activeBreakGlassGrant,
  breakGlassGrants,
  type Grants,
  holdsBreakGlass,
} from '../../platform/policy/index.ts';
import { treatedAmong, treatingScopeOf, treats } from '../../platform/relationship/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { type ContactReach, type ContactRecord, pointsUsedByOthersInReach } from './commands.ts';
import { type HeldRule, passesHold } from './retention.ts';

type Principal = { kind: 'membership' | 'service_client'; id: string };

export async function ordinaryReach(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: Principal,
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
): Promise<{ byScope: boolean; treated: boolean }> {
  const byScope = grants.has('contacts.view', rec.locationId ?? undefined);
  const scope = treatingScopeOf(grants, principal, 'contacts.view');
  const treated = scope ? await treats(tx, scope.membershipId, rec.id, clock.now()) : false;
  return { byScope, treated };
}

/** How a caller may read one Contact, when they may. */
export interface ContactReadAccess {
  /** the treating relationship holds (also when a Location grant already covers the Contact: the union) */
  treated: boolean;
  /** set only when a break-glass grant is the ONLY reason the caller may read this Contact */
  breakGlassGrantId?: string;
  /** the grants this record's FIELDS are read with */
  grants: Grants;
  /** the grants the retention-hold check used (a break-glass read never lifts treating-scope rights there) */
  heldGrants: Grants;
}

/**
 * May this caller read this Contact? `undefined` means no: the caller treats it like an unknown Contact. A caller whose
 * Membership has no linked Resource treats nobody (fail closed). `breakGlass` opens the third door (M2-09) for a read
 * of the one Contact; a write, a survivor and a report never pass it. `held` is the retention-hold rule to apply.
 */
export async function contactReadable(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: Principal,
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
  opts: { breakGlass: boolean; held: HeldRule },
): Promise<ContactReadAccess | undefined> {
  const access = await doorFor(tx, clock, grants, principal, rec, opts.breakGlass);
  if (!access) return undefined;
  return (await passesHold(tx, access.heldGrants, rec, opts.held)) ? access : undefined;
}

async function doorFor(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: Principal,
  rec: Pick<ContactRecord, 'id' | 'locationId'>,
  breakGlass: boolean,
): Promise<ContactReadAccess | undefined> {
  const { byScope, treated } = await ordinaryReach(tx, clock, grants, principal, rec);
  if (byScope || treated) {
    const view = treated ? grants.asTreating() : grants;
    return { treated, grants: view, heldGrants: view };
  }
  // an unexpired, unrevoked break-glass grant for exactly this Contact. Its fields are read with `breakGlassGrants` (the
  // caller's treating grants lifted, as for a patient they treat, and their field-visibility tiers counted in any scope,
  // M10-21); the retention-hold check uses the plain grants. The permission itself is checked at access time too
  // (`holdsBreakGlass`, any scope): taking `break_glass.use` away closes every open grant.
  if (!breakGlass || principal.kind !== 'membership' || !holdsBreakGlass(grants)) return undefined;
  const grant = await activeBreakGlassGrant(tx, principal.id, rec.id, clock.now());
  if (!grant) return undefined;
  return {
    treated: false,
    breakGlassGrantId: grant.id,
    grants: breakGlassGrants(grants),
    heldGrants: grants,
  };
}

/**
 * `contactReadable` for many Contacts at once, in a fixed number of statements: break-glass off, and a held Contact left out
 * for every caller, holders included (the `hidden` rule), because nothing here is audited. `treating: false` leaves the
 * treating scope out, as routes that do not know it do.
 */
export async function readableAmong(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: Principal,
  recs: readonly Pick<ContactRecord, 'id' | 'locationId'>[],
  opts: { treating?: boolean } = {},
): Promise<Set<string>> {
  const ids = recs.map((r) => r.id);
  const scope = opts.treating === false ? null : treatingScopeOf(grants, principal, 'contacts.view');
  const treated = new Set(scope ? await treatedAmong(tx, scope.membershipId, ids, clock.now()) : []);
  const held = await heldAmong(tx, 'contact', ids);
  return new Set(
    recs
      .filter(
        (r) =>
          !held.has(r.id) && (treated.has(r.id) || grants.has('contacts.view', r.locationId ?? undefined)),
      )
      .map((r) => r.id),
  );
}

/** The caller's reach over Contacts, as the list reads it: the Locations of `contacts.view` and the Contacts it treats now. */
export function callerReach(grants: Grants, principal: Principal, clock: Clock): ContactReach {
  const scope = grants.locations('contacts.view');
  const own = treatingScopeOf(grants, principal, 'contacts.view');
  return {
    locations: scope === 'all' ? 'all' : scope === 'none' ? [] : scope.locationIds,
    treating: own ? { membershipId: own.membershipId, now: clock.now() } : null,
  };
}

/**
 * Of these Contacts' phones and e-mails, which does ANOTHER active Contact use that this caller may see, in a Location
 * of `contacts.view` or as the treating doctor, and not on hold (also not for a caller who may see held Contacts: this read
 * is not audited)? One statement with an EXISTS per (Contact, point), built from the same parts as the list (M12-27).
 */
export async function pointsSharedInSight(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: Principal,
  contactIds: readonly string[],
): Promise<(contactId: string, pointId: string) => boolean> {
  const shared = await pointsUsedByOthersInReach(tx, callerReach(grants, principal, clock), contactIds);
  return (contactId, pointId) => shared.has(`${contactId}:${pointId}`);
}

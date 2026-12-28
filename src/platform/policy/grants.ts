// What a caller may do, read from role assignments inside the request's tenant transaction (RLS). The one
// place that turns roles and scopes into answers; everything else asks Grants or Access.
import type { TenantTx } from '../db/index.ts';
import type { PermissionCatalogue, ScopeType } from './catalogue.ts';

export interface Actor {
  kind: 'membership' | 'service_client';
  id: string;
  /**
   * M17-17 (05f section 49, amended by section 53): a founder look's view session. It has no Membership in the business
   * (`id` is the look's id); it gets the fixed read-only look template below (FOUNDER_LOOK_PERMISSIONS) and nothing else.
   * Set only by the /v1 pipeline, for a view session it has authorised from the look row.
   */
  operatorLook?: true;
}

/**
 * `treating_doctor` (PADR-033, 040): "the Contacts that the Resources linked to my Membership treat". It names no
 * Location and is NOT a place: `has()` and `locations()` ignore it (so a consumer that does not know the scope
 * denies by default). Only a consumer that asks `hasTreating()` and applies the relationship filter inside its
 * query lets it through.
 */
export type GrantScope =
  | { type: 'tenant' }
  | { type: 'location'; locationId: string }
  | { type: 'treating_doctor' };

export interface Grant {
  permission: string;
  scope: GrantScope;
}

/** Which Locations a list may cover for a permission: everything, a fixed set, or nothing. */
export type LocationFilter = 'all' | { locationIds: string[] } | 'none';

export class Grants {
  readonly #grants: Grant[];
  readonly #owner: string | undefined;

  /** `owner`: the Membership these grants belong to; a treating grant's reach depends on it (see `fingerprint`). */
  constructor(grants: Grant[], owner?: string) {
    this.#grants = grants;
    this.#owner = owner;
  }

  /**
   * With a Location: a tenant-wide grant or a grant for that Location. Without: tenant-wide only. A treating-doctor
   * grant never counts here (see `hasTreating`).
   */
  has(permission: string, locationId?: string): boolean {
    return this.#grants.some(
      (g) =>
        g.permission === permission &&
        (g.scope.type === 'tenant' ||
          (g.scope.type === 'location' && locationId !== undefined && g.scope.locationId === locationId)),
    );
  }

  /** The permission through the treating-doctor scope (the caller applies the relationship filter). */
  hasTreating(permission: string): boolean {
    return this.#grants.some((g) => g.permission === permission && g.scope.type === 'treating_doctor');
  }

  /**
   * The same grants with every treating-doctor grant turned into a tenant-wide one. For reading ONE record that the
   * caller has already been shown to treat (field visibility of that record): never for a list, a search or a
   * decision about which records may be seen.
   */
  asTreating(): Grants {
    return new Grants(
      this.#grants.map((g) =>
        g.scope.type === 'treating_doctor' ? { permission: g.permission, scope: { type: 'tenant' } } : g,
      ),
      this.#owner,
    );
  }

  /**
   * The permission in a Location or tenant-wide scope (for "may this person see the menu at all"). A treating-doctor
   * grant does NOT count: a route gated only by this answer must not open to a scope it does not know. A consumer that
   * understands the treating scope asks `hasTreating()` as well.
   */
  hasAny(permission: string): boolean {
    return this.#grants.some((g) => g.permission === permission && g.scope.type !== 'treating_doctor');
  }

  /**
   * The same grants with every grant of these permissions, in any scope, made tenant-wide. For reading the fields of ONE
   * record that break-glass opened (`breakGlassGrants`); never for a list, a search, a write or a decision about which
   * records may be seen.
   */
  liftedForOneRecord(permissions: readonly string[]): Grants {
    const lift = new Set(permissions);
    return new Grants(
      this.#grants.map((g) =>
        lift.has(g.permission) ? { permission: g.permission, scope: { type: 'tenant' } } : g,
      ),
      this.#owner,
    );
  }

  /**
   * The permission in ANY scope, treating-doctor included. Only for a permission whose meaning does not depend on the
   * scope it was given in (break_glass.use: it opens one named record, see `holdsBreakGlass`); never for a decision
   * about which records may be seen.
   */
  hasInAnyScope(permission: string): boolean {
    return this.#grants.some((g) => g.permission === permission);
  }

  /** Applied inside list queries and search predicates, never after the fact. */
  locations(permission: string): LocationFilter {
    const mine = this.#grants.filter((g) => g.permission === permission);
    if (mine.some((g) => g.scope.type === 'tenant')) return 'all';
    const ids = [...new Set(mine.flatMap((g) => (g.scope.type === 'location' ? [g.scope.locationId] : [])))];
    return ids.length > 0 ? { locationIds: ids } : 'none';
  }

  /**
   * Sorted, stable description of the scope, for cache keys (the cache-key helper hashes this). A treating grant names
   * its Membership: two doctors with the same role reach different Contacts, so they never share a key.
   */
  fingerprint(): string {
    return this.#grants
      .map(
        (g) =>
          `${g.permission}@${g.scope.type === 'tenant' ? '*' : g.scope.type === 'treating_doctor' ? `treating:${this.#owner ?? 'unknown'}` : g.scope.locationId}`,
      )
      .sort()
      .join(',');
  }
}

/**
 * The fixed "Support (read-only)" template of a platform operator (M10-02, PADR-023), tenant-wide. A literal list, not a
 * rule: the view-tier codes of the platform catalogue (catalogue.ts) minus `retention_hold.view`, `revenue.view`
 * (hidden under Q-018), `sensitive_data.view`, `health_data.view` and `clinical_record.view` (owner decision b: an
 * operator never reads health data or clinical records). A new `.view` code reaches operators only by being added
 * here, on review. Module codes (contacts.view and the like) are deliberately not in it.
 */
export const OPERATOR_SUPPORT_PERMISSIONS: readonly string[] = Object.freeze([
  'changes.view',
  'locations.view',
  'referral_report.view',
  'reports.view',
  'workflows.view',
]);

/**
 * The fixed read-only template of a founder look (05f section 53, amendment 2 to PADR-023, owner 2026-12-27: "let it also
 * show customers, leads, messages and appointments, read-only"), tenant-wide: the support template above plus the view
 * codes of those screens and of what the customer page shows with them (companies, tasks, the calendar's set-up). A
 * literal list, on review like the one above. Still without every tier permission (`sensitive_data.view`,
 * `health_data.view`, `clinical_record.view`: fields the business keeps from a role without them stay hidden, and message
 * bodies are health data), `retention_hold.view`, `revenue.view`, deals and every `.manage` code. Only `view` codes: the
 * one enforcement point refuses every write, export and download of a view session whatever a template holds (auth.ts
 * `operatorMayCall`). Support access keeps the template above (the business approves it for set-up questions).
 */
export const FOUNDER_LOOK_PERMISSIONS: readonly string[] = Object.freeze([
  ...OPERATOR_SUPPORT_PERMISSIONS,
  'bookings.view',
  'companies.view',
  'contacts.view',
  'conversations.view',
  'inquiries.view',
  'scheduling.view',
  'tasks.view',
]);

/**
 * Loads the caller's live grants. A permission that is no longer in the catalogue grants nothing. A founder look gets the
 * fixed look template. An operator Membership (support access) gets the fixed Support template and nothing else: role
 * assignments never widen it (no write, no health data, whatever role it is given).
 */
export async function loadGrants(
  tx: TenantTx,
  catalogue: PermissionCatalogue,
  actor: Actor,
  now: Date,
): Promise<Grants> {
  const template = (permissions: readonly string[]) =>
    new Grants(
      permissions
        .filter((p) => catalogue.has(p))
        .map((permission) => ({
          permission,
          scope: { type: 'tenant' },
        })),
      actor.id,
    );
  const operatorTemplate = () => template(OPERATOR_SUPPORT_PERMISSIONS);
  if (actor.kind === 'membership' && actor.operatorLook) return template(FOUNDER_LOOK_PERMISSIONS);
  if (actor.kind === 'membership') {
    const m = await tx.db
      .selectFrom('iam.membership')
      .select(['kind', 'status', 'removed_at', 'expires_at'])
      .where('id', '=', actor.id)
      .executeTakeFirst();
    if (m?.kind === 'operator') {
      // an operator has no role rows for a removal to delete, so it fails closed here instead: a Membership that is
      // removed, revoked or past its end grants nothing, whoever asks (a live session, a job, a re-check at delivery)
      const live =
        m.status === 'active' &&
        m.removed_at === null &&
        m.expires_at !== null &&
        new Date(m.expires_at).getTime() > now.getTime();
      if (!live) return new Grants([], actor.id);
      return operatorTemplate();
    }
  }
  const col = actor.kind === 'membership' ? 'a.membership_id' : 'a.service_client_id';
  const rows = await tx.db
    .selectFrom('iam.role_assignment as a')
    .innerJoin('iam.role_permission as rp', (j) =>
      j.onRef('rp.role_id', '=', 'a.role_id').onRef('rp.tenant_id', '=', 'a.tenant_id'),
    )
    .select(['rp.permission', 'a.scope_type', 'a.location_id'])
    .where(col, '=', actor.id)
    .where((eb) => eb.or([eb('a.expires_at', 'is', null), eb('a.expires_at', '>', now)]))
    .execute();
  const grants: Grant[] = [];
  for (const r of rows) {
    if (!catalogue.has(r.permission)) continue;
    const type = r.scope_type as ScopeType;
    if (type === 'tenant') grants.push({ permission: r.permission, scope: { type: 'tenant' } });
    else if (type === 'location' && r.location_id)
      grants.push({ permission: r.permission, scope: { type: 'location', locationId: r.location_id } });
    else if (type === 'treating_doctor')
      grants.push({ permission: r.permission, scope: { type: 'treating_doctor' } });
    // any other scope type is not enforced yet: it grants nothing (fails closed)
  }
  return new Grants(grants, actor.kind === 'membership' ? actor.id : undefined);
}

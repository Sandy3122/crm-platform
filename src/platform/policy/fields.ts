// Field catalogue and field visibility (PADR-036). Every field reference has a stable ID, an owning module,
// an entity type, a type, a label, ONE visibility permission and a data classification. Unreadable fields are
// omitted from output (never null or masked); a write to one is 403 field_not_permitted; a filter or sort on
// one is 403 filter_not_permitted (never silently dropped). An unknown or archived field fails closed.
import { ProblemError } from '../http/problems.ts';
import type { PermissionCatalogue } from './catalogue.ts';
import type { Grants } from './grants.ts';

export type Classification = 'normal' | 'sensitive' | 'health';

export interface FieldDef {
  /** stable id, e.g. `contact.email` or `contact.cf_7f3a` for a custom field */
  id: string;
  module: string;
  entity: string;
  type: 'text' | 'number' | 'boolean' | 'date' | 'datetime' | 'choice' | 'reference';
  label: string;
  /**
   * the one permission that makes the field visible; `null` only for a normal field: no field permission of its own,
   * so whoever may read or write the record (the record's permission and Location scope) reads and writes the field
   */
  permission: string | null;
  classification: Classification;
  archived?: boolean;
}

/** The small set of visibility permissions a classified field may use (05c: platform sensitivity tiers). */
const TIER_PERMISSIONS: Record<Exclude<Classification, 'normal'>, string[]> = {
  sensitive: ['sensitive_data.view'],
  health: ['health_data.view', 'clinical_record.view'],
};

/**
 * The health tier's permissions, which also show a chat's message bodies (the one list: the conversation module's
 * `bodiesVisibleTo` and the AI set-up's business-wide check both read it).
 */
export const MESSAGE_BODY_PERMISSIONS: readonly string[] = TIER_PERMISSIONS.health;

/** Whether the grants show message bodies at every Location of the business (a grant for the whole business). */
export const messageBodiesEverywhere = (grants: Grants): boolean =>
  MESSAGE_BODY_PERMISSIONS.some((p) => grants.has(p));

/** Every tier there is, so a caller can ask whether a viewer's reach is narrower than the whole of it. */
export const ALL_TIERS: readonly Classification[] = ['normal', 'sensitive', 'health'];

/** The tiers a viewer may see (one search row per record and tier). */
export function visibleTiers(grants: Grants): Classification[] {
  const tiers: Classification[] = ['normal'];
  if (grants.has('sensitive_data.view')) tiers.push('sensitive');
  if (grants.has('health_data.view') || grants.has('clinical_record.view')) tiers.push('health');
  return tiers;
}

export class FieldCatalogue {
  readonly #fields = new Map<string, FieldDef>();
  readonly #permissions: PermissionCatalogue;

  constructor(permissions: PermissionCatalogue) {
    this.#permissions = permissions;
  }

  register(def: FieldDef): this {
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(def.id))
      throw new Error(`field id "${def.id}" is not valid`);
    if (!def.id.startsWith(`${def.entity}.`))
      throw new Error(`field "${def.id}" must start with its entity "${def.entity}."`);
    if (this.#fields.has(def.id)) throw new Error(`field "${def.id}" is already registered`);
    if (def.permission === null) {
      if (def.classification !== 'normal')
        throw new Error(`field "${def.id}" is ${def.classification}: it needs its tier permission`);
    } else if (!this.#permissions.has(def.permission)) {
      throw new Error(`field "${def.id}" uses unknown permission "${def.permission}"`);
    }
    if (
      def.classification !== 'normal' &&
      (def.permission === null || !TIER_PERMISSIONS[def.classification].includes(def.permission))
    ) {
      throw new Error(
        `field "${def.id}" is ${def.classification}: its permission must be one of ${TIER_PERMISSIONS[def.classification].join(', ')}`,
      );
    }
    this.#fields.set(def.id, def);
    return this;
  }

  get(id: string): FieldDef | undefined {
    return this.#fields.get(id);
  }

  forEntity(entity: string): FieldDef[] {
    return [...this.#fields.values()].filter((f) => f.entity === entity);
  }

  visibleTiers(grants: Grants): Classification[] {
    return visibleTiers(grants);
  }

  canRead(grants: Grants, fieldId: string, locationId?: string): boolean {
    const f = this.#fields.get(fieldId);
    return !!f && !f.archived && this.permits(grants, fieldId, locationId);
  }

  /**
   * Whether the caller holds the field's own permission, archived or not (unknown: no). For settings that point at a field
   * (M16-03b mappings): an archived field stays listed so it can be cleaned up, but never for someone its right shuts out.
   * Never for reading a value: values go through `canRead`.
   */
  permits(grants: Grants, fieldId: string, locationId?: string): boolean {
    const f = this.#fields.get(fieldId);
    return !!f && (f.permission === null || grants.has(f.permission, locationId));
  }

  /** Copies only readable fields. `record` keys are field ids; keys that are not catalogued are dropped. */
  project<T extends Record<string, unknown>>(grants: Grants, record: T, locationId?: string): Partial<T> {
    const out: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(record)) {
      if (this.canRead(grants, id, locationId)) out[id] = value;
    }
    return out as Partial<T>;
  }

  assertWritable(grants: Grants, fieldIds: string[], locationId?: string): void {
    const bad = fieldIds.filter((id) => !this.canRead(grants, id, locationId));
    if (bad.length > 0) {
      throw new ProblemError('field_not_permitted', {
        errors: bad.map((field) => ({ field, code: 'not_permitted' })),
      });
    }
  }

  assertFilterable(grants: Grants, fieldIds: string[], locationId?: string): void {
    const bad = fieldIds.filter((id) => !this.canRead(grants, id, locationId));
    if (bad.length > 0) {
      throw new ProblemError('filter_not_permitted', {
        errors: bad.map((field) => ({ field, code: 'not_permitted' })),
      });
    }
  }

  /** A sort on an unreadable field is refused like a filter on it (PADR-036). */
  assertSortable(grants: Grants, fieldIds: string[], locationId?: string): void {
    this.assertFilterable(grants, fieldIds, locationId);
  }
}

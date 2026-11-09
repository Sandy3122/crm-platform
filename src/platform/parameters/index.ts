// Tenant parameters (M1-11b; PADR-052 parameter change). A parameter is a whole number a tenant may set inside a range:
// the platform's bounds (registered once per key, code), narrowed by the tenant's template (vertical configuration,
// injected at the composition root). Every change is a new version (append-only table: select and insert only), and
// each version keeps the bounds it was checked against so the database refuses a value outside them.
//
// Time comes from the platform clock; nothing here emits a business event (a parameter change never does).
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { ParameterMode } from '../db/schema.ts';
import { ProblemError } from '../http/problems.ts';

const KEY = /^[a-z][a-z0-9_.]{0,63}$/;

export interface ParameterDefinition {
  key: string;
  /** the platform's hard bounds; a template may only narrow them */
  platformMin: number;
  platformMax: number;
  unit: 'days' | 'hours' | 'count';
}

/** A template's choice for one parameter: the starting value and the range the tenant may move it in. */
export interface ParameterTemplate {
  default: number;
  min: number;
  max: number;
}

export class ParameterCatalogue {
  readonly #defs = new Map<string, ParameterDefinition>();

  register(def: ParameterDefinition): ParameterCatalogue {
    if (!KEY.test(def.key)) throw new Error(`parameter key "${def.key}" must be a lower-case code`);
    if (
      !Number.isInteger(def.platformMin) ||
      !Number.isInteger(def.platformMax) ||
      def.platformMin > def.platformMax
    )
      throw new Error(`parameter "${def.key}": platform bounds must be whole numbers, min <= max`);
    const had = this.#defs.get(def.key);
    if (had && (had.platformMin !== def.platformMin || had.platformMax !== def.platformMax))
      throw new Error(`parameter "${def.key}" registered twice with different bounds`);
    this.#defs.set(def.key, def);
    return this;
  }

  get(key: string): ParameterDefinition {
    const d = this.#defs.get(key);
    if (!d) throw new Error(`unknown parameter "${key}"`);
    return d;
  }

  /** A template range outside the platform bounds (or a default outside its own range) is a startup error. */
  checkTemplate(key: string, t: ParameterTemplate): ParameterTemplate {
    const d = this.get(key);
    const ints = [t.default, t.min, t.max].every((n) => Number.isInteger(n));
    if (!ints || t.min > t.max || t.min < d.platformMin || t.max > d.platformMax)
      throw new Error(
        `parameter "${key}": template range ${t.min}-${t.max} is outside the platform bounds ${d.platformMin}-${d.platformMax}`,
      );
    if (t.default < t.min || t.default > t.max)
      throw new Error(
        `parameter "${key}": template default ${t.default} is outside its range ${t.min}-${t.max}`,
      );
    return t;
  }

  /** The range a tenant may use: the template's, which is inside the platform's. */
  range(key: string, t: ParameterTemplate): { min: number; max: number } {
    this.checkTemplate(key, t);
    return { min: t.min, max: t.max };
  }
}

export interface ParameterVersion {
  key: string;
  version: number;
  value: number;
  minValue: number;
  maxValue: number;
  effectiveFrom: Date;
  mode: ParameterMode;
  setByMembership: string | null;
  setAt: Date;
}

const toVersion = (r: {
  key: string;
  version: number;
  value: number;
  min_value: number;
  max_value: number;
  effective_from: Date;
  mode: ParameterMode;
  set_by_membership: string | null;
  set_at: Date;
}): ParameterVersion => ({
  key: r.key,
  version: r.version,
  value: r.value,
  minValue: r.min_value,
  maxValue: r.max_value,
  effectiveFrom: r.effective_from,
  mode: r.mode,
  setByMembership: r.set_by_membership,
  setAt: r.set_at,
});

/** The tenant's current version of a parameter (the highest), or undefined when it was never set. */
export async function currentParameter(tx: TenantTx, key: string): Promise<ParameterVersion | undefined> {
  const r = await tx.db
    .selectFrom('platform.parameter_version')
    .selectAll()
    .where('key', '=', key)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst();
  return r ? toVersion(r) : undefined;
}

/** Every version of a parameter, oldest first. */
export async function parameterHistory(tx: TenantTx, key: string): Promise<ParameterVersion[]> {
  const rows = await tx.db
    .selectFrom('platform.parameter_version')
    .selectAll()
    .where('key', '=', key)
    .orderBy('version')
    .execute();
  return rows.map(toVersion);
}

/** 422 parameter_out_of_bounds unless the value is a whole number inside the platform bounds and the template range. */
export function assertInBounds(
  catalogue: ParameterCatalogue,
  key: string,
  template: ParameterTemplate,
  value: number,
): { min: number; max: number } {
  const { min, max } = catalogue.range(key, template);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new ProblemError('parameter_out_of_bounds', { errors: [{ field: 'days', code: 'out_of_bounds' }] });
  return { min, max };
}

export interface SetParameterInput {
  key: string;
  value: number;
  mode: ParameterMode;
  template: ParameterTemplate;
  setByMembership: string | null;
  /** defaults to now */
  effectiveFrom?: Date;
}

/**
 * Write the next version (current + 1, or 1). Refuses a value outside the bounds with 422 parameter_out_of_bounds.
 * The caller serialises changes of one key (an advisory lock); the primary key refuses a lost race anyway.
 */
export async function setParameter(
  tx: TenantTx,
  clock: Clock,
  catalogue: ParameterCatalogue,
  input: SetParameterInput,
): Promise<ParameterVersion> {
  const { min, max } = assertInBounds(catalogue, input.key, input.template, input.value);
  const cur = await currentParameter(tx, input.key);
  const now = clock.now();
  const r = await tx.db
    .insertInto('platform.parameter_version')
    .values({
      key: input.key,
      version: (cur?.version ?? 0) + 1,
      value: input.value,
      min_value: min,
      max_value: max,
      effective_from: input.effectiveFrom ?? now,
      mode: input.mode,
      set_by_membership: input.setByMembership,
      set_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return toVersion(r);
}

/** Seed version 1 from the template (mode forward, effective now) when the tenant has none. */
export async function ensureParameter(
  tx: TenantTx,
  clock: Clock,
  catalogue: ParameterCatalogue,
  key: string,
  template: ParameterTemplate,
): Promise<ParameterVersion> {
  const cur = await currentParameter(tx, key);
  if (cur) return cur;
  return setParameter(tx, clock, catalogue, {
    key,
    value: template.default,
    mode: 'forward',
    template,
    setByMembership: null,
  });
}

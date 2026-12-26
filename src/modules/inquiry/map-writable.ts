// THE check whether a mapping of a URL value can be written now (M16-03b), shared by the intake (src/app/lead-intake.ts), the
// fill of older leads (tracking-fill.ts) and its write (`fillEmptyFields`, commands.ts). Its own file so commands.ts and
// tracking.ts can both use it without importing each other.
import type { FieldDefinition } from '../../platform/fields/index.ts';

/**
 * An active choice field with no right of its own, not unique, not owned by an outside system, and an option that is there and
 * not retired.
 */
export function mapWritable(def: FieldDefinition | undefined, optionId: string): boolean {
  return (
    def !== undefined &&
    def.status === 'active' &&
    def.type === 'choice' &&
    def.permission === null &&
    !def.unique &&
    def.externalOwner === null &&
    def.options.some((o) => !o.retired && o.id === optionId)
  );
}

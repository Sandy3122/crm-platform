// M7-12b: the field-index backfill with each owning module's stored values. The platform kind never reads a module's
// table; the composition root hands it one source per record type. The API registers it (switching `filterable` on
// enqueues it), the worker registers the same kind to run it.
import { companyFieldValues } from '../modules/company/index.ts';
import { contactFieldValues } from '../modules/contact/index.ts';
import { dealFieldValues } from '../modules/deal/index.ts';
import { inquiryFieldValues } from '../modules/inquiry/index.ts';
import {
  type BackfillDeadAlert,
  type FieldValueSource,
  fieldIndexBackfillKind,
} from '../platform/fields/backfill.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

/** every record type a custom field may belong to (the custom-field routes accept these four) */
export const FIELD_VALUE_SOURCES: Record<string, FieldValueSource> = {
  contact: contactFieldValues,
  company: companyFieldValues,
  inquiry: inquiryFieldValues,
  deal: dealFieldValues,
};

export function registerFieldIndexBackfill(
  registry: WorkRegistry,
  opts: { batchSize?: number; alert?: BackfillDeadAlert } = {},
): void {
  registry.register(fieldIndexBackfillKind({ sources: FIELD_VALUE_SOURCES, ...opts }));
}

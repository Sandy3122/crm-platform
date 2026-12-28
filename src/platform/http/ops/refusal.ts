// M17-08 to M17-10: a refusal of a shared function (setTenantPlan, the lifecycle matrix, an offboarding step) as the ops answer:
// 409 conflict (or 422 for a value) with the function's own code in `errors`, and the ids it is about. The activity log keeps
// that code (illegal_transition, out_of_order, ...), not only the problem code.
import { OpsProblem } from './router.ts';

export class OpsRefused extends OpsProblem {
  readonly why: string;
  constructor(
    why: string,
    opts: {
      ids?: readonly string[];
      count?: number;
      field?: string;
      status?: 'conflict' | 'validation_failed';
    } = {},
  ) {
    super(opts.status ?? 'conflict', {
      errors: [{ field: opts.field ?? 'request', code: why }],
      ...(opts.ids && opts.ids.length > 0 ? { ids: [...opts.ids] } : {}),
      ...(opts.count !== undefined ? { count: opts.count } : {}),
    });
    this.why = why;
  }
  override get refusalCode(): string {
    return this.why;
  }
}

/** The business id of the address, lower case; 404 when it is not a uuid (the same answer as an unknown business). */
export function businessIdOf(params: unknown, isUuid: (s: string) => boolean): string {
  const id = String((params as { businessId?: unknown }).businessId ?? '').toLowerCase();
  if (!isUuid(id)) throw new OpsProblem('not_found');
  return id;
}

// API errors (PADR-013): every refusal is RFC 9457 problem details with a stable code. The client keeps the
// code, the status, the field errors (field name and code only, never values) and the correlation id a person
// can quote. Unknown codes are kept as they are: clients must accept codes added later.

import { i18n } from '@lingui/core';
import type { ProblemDetails } from '../components/patterns/form-pattern';

export interface FieldProblem {
  field: string;
  code: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly fieldErrors: FieldProblem[];
  readonly correlationId: string | null;
  /** seconds, from Retry-After (429 and 409 request_in_progress) */
  readonly retryAfter: number | null;

  constructor(init: {
    status: number;
    code: string;
    title?: string;
    fieldErrors?: FieldProblem[];
    correlationId?: string | null;
    retryAfter?: number | null;
  }) {
    super(init.code);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.title = init.title ?? '';
    this.fieldErrors = init.fieldErrors ?? [];
    this.correlationId = init.correlationId ?? null;
    this.retryAfter = init.retryAfter ?? null;
  }

  /** 412: someone else saved the record first (If-Match was stale). */
  get isStale(): boolean {
    return this.status === 412;
  }

  /** For useFormErrors().applyProblem: field codes become messages a person can act on. */
  toProblemDetails(): ProblemDetails {
    const errors: Record<string, string[]> = {};
    for (const f of this.fieldErrors) errors[f.field] = [...(errors[f.field] ?? []), fieldMessage(f.code)];
    return { status: this.status, title: problemMessage(this), errors };
  }
}

type ProblemBody = { code?: unknown; title?: unknown; errors?: unknown };

/**
 * Builds an ApiError from a refused response. Pass the body when it was already parsed (openapi-fetch reads
 * it); otherwise it is read from a clone, so the caller can still read the response.
 */
export async function apiErrorFrom(res: Response, parsed?: unknown): Promise<ApiError> {
  let body: ProblemBody = {};
  if (parsed && typeof parsed === 'object') body = parsed as ProblemBody;
  else if (!res.bodyUsed) {
    try {
      body = (await res.clone().json()) as ProblemBody;
    } catch {
      // not problem+json (a proxy page, an empty body): keep the status only
    }
  }
  const retry = Number(res.headers.get('retry-after'));
  return new ApiError({
    status: res.status,
    code: typeof body.code === 'string' ? body.code : `http_${res.status}`,
    title: typeof body.title === 'string' ? body.title : '',
    fieldErrors: Array.isArray(body.errors)
      ? body.errors.filter(
          (e): e is FieldProblem => typeof e?.field === 'string' && typeof e?.code === 'string',
        )
      : [],
    correlationId: res.headers.get('x-correlation-id'),
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
  });
}

const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

function fieldMessage(code: string): string {
  switch (code) {
    case 'format':
      return t('api.field.format', 'Check the format of this field.');
    case 'required':
      return t('api.field.required', 'This field is required.');
    default:
      return t('api.field.invalid', 'Check this field.');
  }
}

/** A message for the whole request; the server's title is English-only, so known codes are translated here. */
export function problemMessage(e: ApiError): string {
  switch (e.code) {
    case 'rate_limited':
      return e.retryAfter
        ? t('api.problem.rateLimitedFor', 'Too many requests. Try again in {seconds} seconds.', {
            seconds: e.retryAfter,
          })
        : t('api.problem.rateLimited', 'Too many requests. Try again in a moment.');
    case 'forbidden':
      return t('api.problem.forbidden', 'You do not have permission to do this.');
    case 'tenant_suspended':
      return t('api.problem.suspended', 'This organisation’s account is suspended.');
    case 'not_found':
      return t('api.problem.notFound', 'This record does not exist or you cannot see it.');
    case 'csrf_token_invalid':
      return t('api.problem.csrf', 'Your session needs refreshing. Reload the page and try again.');
    default:
      if (e.status >= 500)
        return t('api.problem.server', 'Something went wrong on our side. Try again in a moment.');
      return t('form.genericError', 'Something went wrong. Try again.');
  }
}

// RFC 9457 problem details with stable codes (PADR-013). The registry is the one list of codes the API may
// emit: codes are never renamed or reused, new ones are additive, and api/openapi.yaml's Problem.code enum
// must match (a test pins it). Bodies carry no internals, ids from the request or personal data; the
// correlation id travels in the X-Correlation-Id header so a cross-tenant 404 stays byte-identical to an
// unknown-id 404.

export const PROBLEMS = {
  bad_request: { status: 400, title: 'Bad request' },
  credentials_in_query: { status: 400, title: 'Credentials must be sent in the Authorization header' },
  tenant_mismatch: { status: 400, title: 'Tenant header does not match the credential' },
  unauthenticated: { status: 401, title: 'Authentication required' },
  forbidden: { status: 403, title: 'Forbidden' },
  tenant_suspended: { status: 403, title: 'Tenant suspended' },
  not_found: { status: 404, title: 'Not found' },
  cursor_expired: { status: 410, title: 'Cursor expired' },
  internal_error: { status: 500, title: 'Internal error' },
  database_unavailable: { status: 503, title: 'Service not ready' },
  schema_out_of_range: { status: 503, title: 'Service not ready' },
  shutting_down: { status: 503, title: 'Service not ready' },
} as const;

export type ProblemCode = keyof typeof PROBLEMS;

export interface ProblemBody {
  type: 'about:blank';
  title: string;
  status: number;
  code: ProblemCode;
  detail?: string;
  errors?: { field: string; code: string }[];
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export function problemBody(code: ProblemCode, extra?: Pick<ProblemBody, 'detail' | 'errors'>): ProblemBody {
  const { status, title } = PROBLEMS[code];
  return { type: 'about:blank', title, status, code, ...extra };
}

/** Thrown inside a handler or the pipeline; the one error handler turns it into a response. */
export class ProblemError extends Error {
  readonly code: ProblemCode;
  readonly extra: Pick<ProblemBody, 'detail' | 'errors'> | undefined;
  constructor(code: ProblemCode, extra?: Pick<ProblemBody, 'detail' | 'errors'>) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}

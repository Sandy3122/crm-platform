// Helpers for the operator console tests (M17-03/04): an operator made straight in the platform tables, and a small
// "browser" that talks to /ops/v1 through Fastify's inject (so the Host header and the client address can be chosen) and
// keeps the ops cookies like a browser does. Synthetic addresses only.
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../src/platform/db/index.ts';
import { type IdentityKeys, normalizeEmail } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  OPERATOR_ISSUER,
  type OperatorRole,
  operatorEmailHash,
  sealOperatorEmail,
} from '../../src/platform/ops/index.ts';
import { codeAt, secretOf } from './second-factor.ts';

export const OPS_HOST = 'ops.console.test:8443';

/** An operator row and its crm-ops identity, as the panel's invite (M17-18) or the bootstrap would make them. */
export async function makeOperator(
  db: Database,
  keys: IdentityKeys,
  input: { email: string; role: OperatorRole; state?: 'invited' | 'active'; at: Date },
): Promise<{ operatorId: string; identityId: string }> {
  const email = normalizeEmail(input.email);
  const operatorId = uuidv7();
  const identityId = uuidv7();
  await db.withPlatform(async ({ db: tx }) => {
    await tx
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: OPERATOR_ISSUER, subject: operatorId })
      .execute();
    await tx
      .insertInto('platform.operator')
      .values({
        id: operatorId,
        identity_id: identityId,
        issuer: OPERATOR_ISSUER,
        email_hash: operatorEmailHash(keys, email),
        email_ciphertext: sealOperatorEmail(keys, operatorId, email),
        role: input.role,
        state: input.state ?? 'active',
        created_at: input.at,
      })
      .execute();
  });
  return { operatorId, identityId };
}

export interface OpsResponse {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON
  body: any;
  setCookies: string[];
  headers: Record<string, string | string[] | number | undefined>;
}

/** A browser of the operator console: one cookie jar, the last CSRF token, a client address and a host. */
export class OpsBrowser {
  readonly jar = new Map<string, string>();
  csrf: string | undefined;
  readonly app: FastifyInstance;
  readonly opts: { host?: string; ip?: string };
  constructor(app: FastifyInstance, opts: { host?: string; ip?: string } = {}) {
    this.app = app;
    this.opts = opts;
  }

  cookieHeader(): string | undefined {
    if (this.jar.size === 0) return undefined;
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async call(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    extra: { csrf?: string | null; headers?: Record<string, string> } = {},
  ): Promise<OpsResponse> {
    const csrf = extra.csrf === undefined ? this.csrf : extra.csrf;
    const cookie = this.cookieHeader();
    const res = await this.app.inject({
      method,
      url: `/ops/v1${path}`,
      remoteAddress: this.opts.ip ?? '198.51.100.7',
      headers: {
        host: this.opts.host ?? OPS_HOST,
        ...(cookie ? { cookie } : {}),
        ...(method !== 'GET' && csrf ? { 'x-ops-csrf': csrf } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extra.headers,
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    const raw = res.headers['set-cookie'];
    const setCookies = raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)];
    for (const c of setCookies) {
      const [pair] = c.split(';');
      const eq = (pair ?? '').indexOf('=');
      const name = (pair ?? '').slice(0, eq);
      const value = (pair ?? '').slice(eq + 1);
      if (/Max-Age=0/.test(c) || value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
    let parsed: unknown;
    try {
      parsed = res.body ? JSON.parse(res.body) : undefined;
    } catch {
      parsed = res.body;
    }
    const b = parsed as { csrfToken?: unknown } | undefined;
    if (res.statusCode < 300 && typeof b?.csrfToken === 'string') this.csrf = b.csrfToken;
    return { status: res.statusCode, body: parsed, setCookies, headers: res.headers };
  }

  start = () => this.call('GET', '/auth/start');
  codeRequest = (email: string) => this.call('POST', '/auth/code-request', { email });
  codeVerify = (email: string, code: string) => this.call('POST', '/auth/code-verify', { email, code });
  me = () => this.call('GET', '/me');
}

/**
 * The whole first sign-in of an operator with no authenticator: code, enrolment, confirm. Returns the authenticator secret
 * (to compute later codes) and the confirm answer.
 */
export async function firstSignIn(
  b: OpsBrowser,
  email: string,
  codeOf: (email: string) => string,
  now: () => Date,
): Promise<{ secret: Buffer; res: OpsResponse }> {
  await b.start();
  const req = await b.codeRequest(email);
  if (req.status !== 202) throw new Error(`code request ${req.status}`);
  const v = await b.codeVerify(email, codeOf(email));
  if (v.status !== 200 || v.body.next !== 'totp_enrol')
    throw new Error(`code verify ${v.status} ${v.body?.next}`);
  const e = await b.call('POST', '/auth/totp/enrol/start');
  if (e.status !== 200) throw new Error(`enrol start ${e.status}`);
  const secret = secretOf(e.body);
  const res = await b.call('POST', '/auth/totp/enrol/confirm', { code: codeAt(secret, now()) });
  return { secret, res };
}

/** A later sign-in: code, then the authenticator code. */
export async function signIn(
  b: OpsBrowser,
  email: string,
  codeOf: (email: string) => string,
  totp: () => string,
): Promise<OpsResponse> {
  await b.start();
  await b.codeRequest(email);
  const v = await b.codeVerify(email, codeOf(email));
  if (v.status !== 200 || v.body.next !== 'totp') throw new Error(`code verify ${v.status} ${v.body?.next}`);
  return b.call('POST', '/auth/totp/verify', { code: totp() });
}

// Helpers for the M10-04 second-factor tests (PADR-091). The TOTP and Base32 code here is the tests' OWN reference
// implementation (node:crypto only, written from RFC 4226 / 6238 / 4648), so a test that computes a code does not
// depend on the module under test being right: the HTTP tests read the secret out of the enrolment answer, decode it
// with this file, and compute the six digits from it. Synthetic data only.
import { createHmac } from 'node:crypto';
import { hashSecret } from '../../src/platform/http/auth.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { csrfOf } from './api.ts';
import type { TestDb } from './db.ts';

/**
 * One owner-role client per TestDb for every helper in this file. `t.raw()` opens a new connection that stays open
 * until the file ends; the helpers run before many calls (for example every `approve` in the operator-access suite),
 * so opening one each time exhausts the server's connection limit when files run in parallel. Statements on one
 * client queue, and the helpers only run single statements. `t.dispose()` closes it with the other raw clients.
 */
const rootClients = new WeakMap<TestDb, ReturnType<TestDb['raw']>>();
function rootOf(t: TestDb): ReturnType<TestDb['raw']> {
  let c = rootClients.get(t);
  if (!c) {
    c = t.raw('postgres');
    rootClients.set(t, c);
  }
  return c;
}

export const STEP_SECONDS = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 section 6 (no padding in the output; the otpauth URI form) */
export function b32encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function b32decode(text: string): Buffer {
  const clean = text.replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`not Base32: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP with dynamic truncation, SHA-1; `digits` 6 for real credentials, 8 for the RFC 6238 vectors */
export function hotp(secret: Uint8Array, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const off = (h[h.length - 1] as number) & 0x0f;
  const bin =
    (((h[off] as number) & 0x7f) << 24) |
    (((h[off + 1] as number) & 0xff) << 16) |
    (((h[off + 2] as number) & 0xff) << 8) |
    ((h[off + 3] as number) & 0xff);
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const stepOf = (at: Date): number => Math.floor(at.getTime() / 1000 / STEP_SECONDS);
/** the six digits an authenticator app shows at `at` (plus `offsetSteps` whole steps) */
export const codeAt = (secret: Uint8Array, at: Date, offsetSteps = 0): string =>
  hotp(secret, stepOf(at) + offsetSteps);
/** a six-digit code that is wrong for the secret in every step of the +-2 window */
export function wrongCode(secret: Uint8Array, at: Date): string {
  const valid = new Set([-3, -2, -1, 0, 1, 2, 3].map((o) => codeAt(secret, at, o)));
  for (let n = 0; n < 1_000_000; n++) {
    const c = String(n).padStart(6, '0');
    if (!valid.has(c)) return c;
  }
  throw new Error('unreachable');
}

// ---------- HTTP ----------

export interface Api {
  base: string;
  clock: { now(): Date; advance(ms: number): void };
}
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

export const SF = '/v1/me/second-factor';
export const ROUTES = {
  enroll: `${SF}/totp/enroll`,
  confirm: `${SF}/totp/confirm`,
  remove: (id: string) => `${SF}/totp/${id}`,
  verify: `${SF}/verify`,
} as const;

export const sfCall = (
  api: Api,
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': csrfOf(cookie),
      ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** the otpauth:// URI in an enrolment answer, wherever the builder put it */
export function otpauthOf(body: Json): string | undefined {
  const hit = Object.values(body ?? {}).find((v) => typeof v === 'string' && v.startsWith('otpauth://'));
  return hit as string | undefined;
}
/** the secret bytes from an enrolment answer: the `secret` parameter of the otpauth URI (Base32) */
export function secretOf(body: Json): Buffer {
  const uri = otpauthOf(body);
  if (!uri) throw new Error('the enrolment answer holds no otpauth:// URI');
  const s = new URL(uri).searchParams.get('secret');
  if (!s) throw new Error('the otpauth URI has no secret parameter');
  return b32decode(s);
}

export const enrollBegin = (api: Api, cookie: string) => sfCall(api, cookie, 'POST', ROUTES.enroll, {});
export const enrollConfirm = (api: Api, cookie: string, id: string, code: string) =>
  sfCall(api, cookie, 'POST', ROUTES.confirm, { id, code });
export const verifyFactor = (api: Api, cookie: string, code: string) =>
  sfCall(api, cookie, 'POST', ROUTES.verify, { code });
export const removeCredential = (api: Api, cookie: string, id: string) =>
  sfCall(api, cookie, 'DELETE', ROUTES.remove(id));

export interface Enrolled {
  id: string;
  secret: Buffer;
}
/** begin + confirm with the right code at the platform clock; both must succeed */
export async function enrol(api: Api, cookie: string): Promise<Enrolled> {
  const begun = await enrollBegin(api, cookie);
  if (!begun.ok) throw new Error(`enrol: begin answered ${begun.status}: ${await begun.text()}`);
  const body = (await begun.json()) as Json;
  const secret = secretOf(body);
  const confirmed = await enrollConfirm(api, cookie, body.id, codeAt(secret, api.clock.now()));
  if (!confirmed.ok)
    throw new Error(`enrol: confirm answered ${confirmed.status}: ${await confirmed.text()}`);
  return { id: body.id, secret };
}

/**
 * Moves the platform clock one step on (so a code the enrolment used cannot be the one verified), then verifies.
 * Returns the response of the verify call.
 */
export async function freshFactor(api: Api, cookie: string, secret: Uint8Array): Promise<Response> {
  api.clock.advance(STEP_SECONDS * 1000);
  return verifyFactor(api, cookie, codeAt(secret, api.clock.now()));
}

// ---------- database ----------

/** the session row behind a "s1.<tenant>.<secret>" cookie (platform-level read, for assertions only) */
export async function sessionStamp(t: TestDb, cookie: string) {
  const [, tenantId, secret] = /^s1\.([0-9a-f-]{36})\.(.+)$/.exec(cookie) ?? [];
  if (!tenantId || !secret) throw new Error('not a session cookie');
  const root = await rootOf(t);
  const r = await root.query(
    `select second_factor_verified_at, second_factor_kind, ended_at, end_reason
       from iam.session where token_hash = $1`,
    [hashSecret(secret)],
  );
  return r.rows[0] as
    | {
        second_factor_verified_at: Date | null;
        second_factor_kind: string | null;
        ended_at: Date | null;
        end_reason: string | null;
      }
    | undefined;
}

/** sets (or clears with null) the second-factor stamp of one session directly, to build a stale or fresh case */
export async function setStamp(t: TestDb, cookie: string, at: Date | null): Promise<void> {
  const [, , secret] = /^s1\.([0-9a-f-]{36})\.(.+)$/.exec(cookie) ?? [];
  const root = await rootOf(t);
  const r = await root.query(
    `update iam.session set second_factor_verified_at = $2, second_factor_kind = $3 where token_hash = $1`,
    [hashSecret(secret as string), at, at === null ? null : 'totp'],
  );
  if (r.rowCount !== 1) throw new Error('setStamp: no such session');
}

export interface CredentialRow {
  id: string;
  identity_id: string;
  kind: string;
  status: 'pending' | 'active' | 'revoked';
  secret_ciphertext: Buffer;
  last_accepted_step: string | null;
  confirmed_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
}
export async function credentialsOf(t: TestDb, identityId: string): Promise<CredentialRow[]> {
  const root = await rootOf(t);
  const r = await root.query(`select * from iam.identity_credential where identity_id = $1 order by id`, [
    identityId,
  ]);
  return r.rows as CredentialRow[];
}

/** the identity behind a Membership of a tenant */
export async function identityOfMembership(t: TestDb, tenantId: string, membershipId: string) {
  const row = await t.db.withTenant(tenantId, ({ db }) =>
    db.selectFrom('iam.membership').select('identity_id').where('id', '=', membershipId).executeTakeFirst(),
  );
  if (!row) throw new Error('no such membership');
  return row.identity_id as string;
}

/**
 * Test setup for OTHER suites that approve operator access: the caller of `approve` now needs an active second factor
 * and a fresh stamp (PADR-091). This gives the identity an active credential with a placeholder secret (the gate checks
 * the credential and the stamp, never the secret; an identity that already has an active one gets no second) and stamps
 * that one session as verified at `at`.
 */
export async function makeSecondFactorFresh(
  t: TestDb,
  cookie: string,
  identityId: string,
  at: Date,
): Promise<void> {
  const root = await rootOf(t);
  await root.query(
    `insert into iam.identity_credential
       (id, identity_id, kind, status, secret_ciphertext, algorithm, digits, period_seconds, created_at, confirmed_at)
     select $1, $2, 'totp', 'active', $3, 'sha1', 6, 30, $4, $4
      where not exists (select 1 from iam.identity_credential where identity_id = $2 and status = 'active')`,
    [uuidv7(), identityId, Buffer.from('placeholder-not-a-real-secret'), at],
  );
  await setStamp(t, cookie, at);
}

/** makeSecondFactorFresh for the person behind a session cookie (the identity is read from the session's Membership) */
export async function makeCookieSecondFactorFresh(t: TestDb, cookie: string, at: Date): Promise<void> {
  const [, , secret] = /^s1\.([0-9a-f-]{36})\.(.+)$/.exec(cookie) ?? [];
  const root = await rootOf(t);
  const r = await root.query(
    `select m.identity_id from iam.session s join iam.membership m on m.id = s.membership_id where s.token_hash = $1`,
    [hashSecret(secret as string)],
  );
  if (r.rows.length !== 1) throw new Error('no such session');
  await makeSecondFactorFresh(t, cookie, r.rows[0].identity_id as string, at);
}

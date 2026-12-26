// Who may deliver to an incoming webhook (M16-05 part 05b; PADR-041, 043, 045, 101 point 3). The random id in the address only
// SELECTS a lead source; the sender PROVES itself with the source's secret, in one of two ways, whichever the tool can do:
//   * the secret itself in a header: `X-Webhook-Secret: <secret>` or `Authorization: Bearer <secret>`;
//   * a Standard Webhooks v1 signature over the exact bytes (`webhook-id`, `webhook-timestamp`, `webhook-signature`), the format
//     we send ourselves (src/platform/egress/signature.ts). Its time may be at most 5 minutes away, in either direction.
// When a signature header is there it must be valid: there is no fallback to a header secret. The secret is never read from the
// address (`rejectQueryCredentials` refuses a credential there).
//
// Rules:
//   * The source is found by its public id through the router role (four columns). When a move left copies in two businesses,
//     the copy that takes entries is picked (`judgeCopies`, the rule of `theOneThatTakesEntries`), never the first row. Copies
//     of one move of which none takes entries, and a single copy in a business that is being moved, answer "moving" (503),
//     never "wrong secret"; only a copy held by a business outside the move is unknown.
//   * Every key that still works is tried (validity is read from the database on every request, so "stop the old one now"
//     works at once); every comparison takes the same time (SHA-256 digests, timingSafeEqual) and never stops at the first match.
//   * A store that does not answer is "store_down" (503), never "wrong": a tool told "wrong secret" may stop sending.
//   * Secrets are checked by the 5-minute check cache of the secret store (src/platform/secrets/cache.ts), which answers
//     match or no match and never hands a value out (Q7).
// Nothing here logs: the public id, a header and a secret are credentials.
import type { Database, TenantTx } from '../db/index.ts';
import { type ReceivedWebhookHeaders, webhookHeadersUsable } from '../egress/index.ts';
import type { SecretCheckCache, SecretRef } from '../secrets/index.ts';
import { judgeCopies, MAX_COPIES, standingOf } from './public-key.ts';

/** 32 random base64url characters (lead-sources.ts makes them); anything else cannot be one of ours. */
const PUBLIC_ID = /^[A-Za-z0-9_-]{32}$/;
/** a secret longer than this cannot be ours (`whsec_` and 44 base64 characters) */
const MAX_SECRET = 200;
const BEARER = /^Bearer ([\x21-\x7e]{1,200})$/;

export type LeadSourceLookup =
  | { readonly kind: 'found'; readonly tenantId: string; readonly sourceId: string }
  /** unknown, removed, ambiguous, or a stranger's copy: one answer for all; `lasting` when no row has the id or its
   * source was removed for good: only these may be remembered */
  | { readonly kind: 'unknown'; readonly lasting?: true }
  /** the one business that has it is being moved: nothing it takes now could be processed */
  | { readonly kind: 'moving' };

/** Whether the text can be a public id at all (checked before any database read). */
export const isLeadSourcePublicId = (v: unknown): v is string => typeof v === 'string' && PUBLIC_ID.test(v);

/**
 * The source a public id names, read through the router role. A single copy is `found` whatever its business's standing: the
 * caller reads the standing with the source (`leadSourceGate`) and answers "moving" from there.
 */
export async function findLeadSource(db: Database, publicId: unknown): Promise<LeadSourceLookup> {
  if (!isLeadSourcePublicId(publicId)) return { kind: 'unknown' };
  const rows = await db.withRouter((tx) =>
    tx.db
      .selectFrom('inbound.lead_source')
      .select(['id', 'tenant_id', 'public_id', 'status'])
      .where('public_id', '=', publicId)
      // more than a business moved a few times can have: ambiguous
      .limit(MAX_COPIES + 1)
      .execute(),
  );
  if (rows.length === 0) return { kind: 'unknown', lasting: true };
  if (rows.length === 1) {
    const row = rows[0];
    if (!row || row.public_id !== publicId) return { kind: 'unknown' };
    if (row.status === 'removed') return { kind: 'unknown', lasting: true };
    // whether its business takes entries is read with the source's status and keys (`leadSourceGate`), in one tenant call
    return { kind: 'found', tenantId: row.tenant_id, sourceId: row.id };
  }
  // copies of one move of which none takes entries are a move in progress (503); only a stranger's copy is unknown (N2)
  const judged = await judgeCopies(db, rows);
  if (judged.kind === 'moving') return { kind: 'moving' };
  const one = judged.kind === 'one' ? judged.row : undefined;
  if (!one || one.public_id !== publicId) return { kind: 'unknown' };
  if (one.status === 'removed') return { kind: 'unknown', lasting: true };
  return { kind: 'found', tenantId: one.tenant_id, sourceId: one.id };
}

/** What the sender claims, from the headers alone. */
export type ProofClaim =
  | { readonly kind: 'secret'; readonly value: string }
  | { readonly kind: 'signature'; readonly headers: ReceivedWebhookHeaders }
  | { readonly kind: 'none' };

const single = (v: string | string[] | undefined): string | undefined =>
  typeof v === 'string' ? v : undefined;

/** The request's headers, lower-case names (Node's shape; no import of `node:http` outside egress). */
export type RequestHeaders = Readonly<Record<string, string | string[] | undefined>>;

export function proofClaimOf(headers: RequestHeaders): ProofClaim {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  // any signature header present: the signature decides, never a header secret beside it
  if (id !== undefined || timestamp !== undefined || signature !== undefined)
    return {
      kind: 'signature',
      headers: { id: single(id), timestamp: single(timestamp), signature: single(signature) },
    };
  // an empty or over-long X-Webhook-Secret never hides a valid Bearer token
  const secret = single(headers['x-webhook-secret'])?.trim();
  if (secret !== undefined && secret.length > 0 && secret.length <= MAX_SECRET)
    return { kind: 'secret', value: secret };
  const bearer = BEARER.exec(single(headers.authorization) ?? '');
  if (bearer?.[1]) return { kind: 'secret', value: bearer[1] };
  return { kind: 'none' };
}

/** Whether a claim is worth going on for before the body is read: a header secret, or a signature of the right shape and time. */
export const claimUsableBeforeBody = (claim: ProofClaim, now: Date): boolean =>
  claim.kind === 'secret' ||
  (claim.kind === 'signature' && webhookHeadersUsable(claim.headers, now) === true);

export interface LeadSourceGate {
  readonly sourceId: string;
  readonly status: 'testing' | 'active' | 'paused' | 'removed';
  /** whether the business takes entries now (false: it is being moved or was moved away) */
  readonly takesEntries: boolean;
  readonly ratePerMinute: number;
  /** the keys that work now: the current one and a replaced one in its 24 hours */
  readonly keys: readonly { readonly id: string; readonly ref: string }[];
}

/** The source and its working keys, in its tenant (RLS); undefined when it is not there. */
export async function leadSourceGate(
  tx: TenantTx,
  sourceId: string,
  now: Date,
): Promise<LeadSourceGate | undefined> {
  const s = await tx.db
    .selectFrom('inbound.lead_source')
    .select(['id', 'status', 'rate_limit_per_minute'])
    .where('id', '=', sourceId)
    .executeTakeFirst();
  if (!s) return undefined;
  const keys = await tx.db
    .selectFrom('platform.webhook_key')
    .select(['id', 'secret_ref'])
    .where('lead_source_id', '=', sourceId)
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .orderBy('id')
    .execute();
  const standing = await standingOf(tx);
  return {
    sourceId: s.id,
    status: s.status,
    takesEntries: standing.takesEntries,
    ratePerMinute: s.rate_limit_per_minute,
    keys: keys.map((k) => ({ id: k.id, ref: k.secret_ref })),
  };
}

export type ProofResult = 'proven' | 'wrong' | 'store_down';

/**
 * Checks the claim against every working key. A header secret is checked before the body is read (`body` undefined); a
 * signature needs the exact bytes. A key whose secret is gone matches nothing; a store that did not answer, when no other key
 * matched, is `store_down`.
 */
export async function checkProof(
  cache: SecretCheckCache<SecretRef>,
  keys: readonly { readonly ref: string }[],
  claim: ProofClaim,
  body: Uint8Array | undefined,
  now: Date,
  tenantId: string,
): Promise<ProofResult> {
  if (claim.kind === 'none' || keys.length === 0) return 'wrong';
  if (claim.kind === 'signature' && body === undefined) return 'wrong';
  const refs = keys.map((k) => k.ref as SecretRef);
  const result =
    claim.kind === 'secret'
      ? await cache.secretMatches(refs, claim.value, tenantId)
      : await cache.signatureFits(refs, claim.headers, body ?? new Uint8Array(), now, tenantId);
  return result === 'match' ? 'proven' : result === 'store_down' ? 'store_down' : 'wrong';
}

/**
 * The fixed codes of a refusal kept on the source for staff (a time and a code, never content). Anyone who knows the address
 * can cause `wrong_secret`, so staff are told what happened, not that the source fails: "a delivery with a wrong secret came"
 * (the wording of M16-07).
 */
export type LeadSourceRefusalCode = 'wrong_secret' | 'paused' | 'too_large';

/**
 * Keeps the time and code of a refused delivery on the source, at most one write a minute (a flood of wrong secrets costs one
 * write a minute), never raising `version`. In its own transaction of the source's tenant.
 */
export async function markLeadSourceRefused(
  db: Database,
  tenantId: string,
  sourceId: string,
  code: LeadSourceRefusalCode,
  now: Date,
): Promise<void> {
  const since = new Date(now.getTime() - 60_000);
  await db.withTenant(tenantId, (tx) =>
    tx.db
      .updateTable('inbound.lead_source')
      .set({ last_refused_at: now, last_refused_code: code })
      .where('id', '=', sourceId)
      .where('status', '<>', 'removed')
      .where((eb) =>
        eb.or([
          eb('last_refused_at', 'is', null),
          eb('last_refused_at', '<=', since),
          eb('last_refused_code', '<>', code),
        ]),
      )
      .execute(),
  );
}

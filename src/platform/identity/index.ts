// Identity (PADR-010, 039, 071). Sign-in sits behind an IdentityProvider; at launch the provider is the
// platform's own e-mail one-time code. Everything downstream sees a VerifiedIdentity (who, never roles or
// permissions): sessions, Membership checks and the audit log use iam.identity (issuer, subject).
//
// Code rules: 6 digits from a CSPRNG, stored only as an HMAC with a server key, single use, 10 minutes,
// 5 wrong tries per code, a new request voids earlier codes, constant-time compare. Limits and counters
// live in PostgreSQL (every API copy sees them). "Request a code" answers the same, with the same work,
// whether or not the address is known. The address is encrypted at rest and found by HMAC; it never
// appears in logs, URLs, audit rows or the change feed.
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { operatorIssuers } from '../config/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { isPlainAddress, type Mailer } from '../mail/index.ts';
import { isLocationLabel, listOperatorAccessLocations, locationAllowedBy } from '../security/index.ts';
import { open, seal } from '../security/seal.ts';

export const LOCAL_ISSUER = 'crm-local';
export const CODE_TTL_MS = 10 * 60_000;
export const MAX_WRONG_ATTEMPTS = 5;
export const LIMIT_WINDOW_MS = 15 * 60_000;
/** how long attempts and challenges are kept; longer than any window or code lifetime */
export const RETENTION_MS = 24 * 3_600_000;
export const LIMITS = {
  requestPerAccount: 5,
  requestPerSource: 20,
  verifyFailedPerAccount: 10,
  verifyFailedPerSource: 30,
} as const;

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  authenticatedAt: Date;
  methods: ('email_otp' | 'passkey' | 'totp')[];
}

export type SignInResult =
  | { status: 'verified'; identity: VerifiedIdentity; identityId: string; tenantId: string }
  | { status: 'choose_tenant'; tenantIds: string[] }
  | { status: 'refused' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

export interface IdentityProvider {
  readonly issuer: string;
  /** Always resolves the same way; a code is sent only when the address is known and not rate limited. */
  beginSignIn(input: { email: string; source: string }): Promise<void>;
  completeSignIn(input: {
    email: string;
    code: string;
    source: string;
    tenantId?: string;
  }): Promise<SignInResult>;
}

export interface IdentityKeys {
  /** HMAC key for lookups and code hashes; PADR-041 keeps the real one in the key service */
  hmacKey: Buffer;
  /** 32-byte AES-256-GCM key for the stored address */
  encryptionKey: Buffer;
}

export class InvalidEmail extends Error {
  constructor() {
    super('not an e-mail address');
  }
}

export function normalizeEmail(raw: string): string {
  const email = raw.normalize('NFKC').trim().toLowerCase();
  // the one plain-address rule (PADR-094): this address becomes a mail recipient, so no , ; < > : quotes or brackets
  if (!isPlainAddress(email)) throw new InvalidEmail();
  return email;
}

const mac = (keys: IdentityKeys, label: string, value: string): Buffer =>
  createHmac('sha256', keys.hmacKey).update(`${label}:${value}`).digest();

const emailHash = (keys: IdentityKeys, email: string) => mac(keys, 'email', email);
/**
 * M10-04 (PADR-091 point 3): the iam.login_attempt key of a person's wrong second-factor codes. The same table and window
 * as the e-mail code's counter, in its own HMAC domain, so the two counts never mix.
 */
export const secondFactorAttemptKey = (hmacKey: Buffer, identityId: string): Buffer =>
  mac({ hmacKey, encryptionKey: Buffer.alloc(0) }, 'second_factor', identityId);
const sourceHash = (keys: IdentityKeys, source: string) => mac(keys, 'source', source);
const codeHash = (keys: IdentityKeys, emailH: Buffer, code: string) =>
  mac(keys, 'code', `${emailH.toString('hex')}:${code}`);

// the stored address: the one seal helper (src/platform/security/seal.ts) under the identity's own key, no AAD (the
// layout is unchanged from before the helper existed, so addresses already stored still open)
const encryptAddress = (keys: IdentityKeys, email: string): Buffer => seal(keys.encryptionKey, email);
const decryptAddress = (keys: IdentityKeys, stored: Buffer): string =>
  open(keys.encryptionKey, stored).toString('utf8');

/**
 * The one reviewed reader of sign-in addresses (UI1-13): the address of each given STAFF Membership of the tenant,
 * or null when it has none on file. The Memberships are read under the tenant's row level security first, so only
 * the tenant's own staff resolve; then the addresses are read and decrypted in a platform transaction. Opens its
 * own transactions: call it outside any other. The answer goes into a response body only (Cache-Control:
 * no-store), never into logs, URLs, audit data, errors or the idempotency store.
 */
export async function staffSignInEmails(
  db: Database,
  keys: IdentityKeys,
  tenantId: string,
  membershipIds: readonly string[],
): Promise<Map<string, string | null>> {
  if (membershipIds.length === 0) return new Map();
  const members = await db.withTenant(tenantId, ({ db: tx }) => staffIdentities(tx, membershipIds));
  if (members.length === 0) return new Map();
  const stored = await db.withPlatform(({ db: tx }) => storedAddresses(tx, members));
  return openAddresses(keys, members, stored);
}

/**
 * The same reader inside a tenant transaction the caller already holds (M11-04: a work item that mails the tenant's
 * administrators runs in its own tenant transaction and may not open another). The Memberships are read under the
 * tenant's row level security exactly as above; `iam.identity_email` is platform-scoped (no tenant_id, readable by the
 * application role), so reading it here sees the same rows. The addresses go to the mailer only: never into logs,
 * work items, audit data or errors.
 */
export async function staffSignInEmailsIn(
  tx: TenantTx,
  keys: IdentityKeys,
  membershipIds: readonly string[],
): Promise<Map<string, string | null>> {
  if (membershipIds.length === 0) return new Map();
  const members = await staffIdentities(tx.db, membershipIds);
  if (members.length === 0) return new Map();
  return openAddresses(keys, members, await storedAddresses(tx.db, members));
}

type Members = { id: string; identity_id: string }[];

const staffIdentities = (tx: TenantTx['db'], membershipIds: readonly string[]): Promise<Members> =>
  tx
    .selectFrom('iam.membership')
    .select(['id', 'identity_id'])
    .where('id', 'in', [...membershipIds])
    .where('kind', '=', 'staff')
    .execute();

const storedAddresses = (tx: TenantTx['db'], members: Members) =>
  tx
    .selectFrom('iam.identity_email')
    .select(['identity_id', 'email_ciphertext'])
    .where(
      'identity_id',
      'in',
      members.map((m) => m.identity_id),
    )
    .execute();

function openAddresses(
  keys: IdentityKeys,
  members: Members,
  stored: { identity_id: string; email_ciphertext: Uint8Array }[],
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const byIdentity = new Map(stored.map((r) => [r.identity_id, Buffer.from(r.email_ciphertext)]));
  for (const m of members) {
    const cipher = byIdentity.get(m.identity_id);
    let email: string | null = null;
    // one stored address the key cannot open (corrupt bytes, an old key) makes that member's address null and
    // the rest of the list still answers; nothing about it is logged (neither the bytes nor any address)
    if (cipher) {
      try {
        email = decryptAddress(keys, cipher);
      } catch {
        email = null;
      }
    }
    out.set(m.id, email);
  }
  return out;
}

export interface EmailCodeProviderDeps {
  db: Database;
  clock: Clock;
  mailer: Mailer;
  keys: IdentityKeys;
  /** called with no detail when a mail could not be sent (log an event code; never the address) */
  onMailFailure?: () => void;
}

export function createEmailCodeProvider(deps: EmailCodeProviderDeps): IdentityProvider {
  const { db, clock, mailer, keys } = deps;
  const ZERO = Buffer.alloc(32);

  return {
    issuer: LOCAL_ISSUER,

    async beginSignIn({ email: raw, source }) {
      const email = normalizeEmail(raw);
      const emailH = emailHash(keys, email);
      const sourceH = sourceHash(keys, source);
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const now = clock.now();
      const since = new Date(now.getTime() - LIMIT_WINDOW_MS);

      const send = await db.withPlatform(async ({ db: tx }) => {
        const count = async (scope: 'account' | 'source', key: Buffer) => {
          const r = await tx
            .selectFrom('iam.login_attempt')
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .where('kind', '=', 'request')
            .where('scope', '=', scope)
            .where('key_hash', '=', key)
            .where('at', '>', since)
            .executeTakeFirstOrThrow();
          return Number(r.n);
        };
        const limited =
          (await count('account', emailH)) >= LIMITS.requestPerAccount ||
          (await count('source', sourceH)) >= LIMITS.requestPerSource;
        await tx
          .insertInto('iam.login_attempt')
          .values([
            { kind: 'request', scope: 'account', key_hash: emailH, at: now },
            { kind: 'request', scope: 'source', key_hash: sourceH, at: now },
          ])
          .execute();
        // Bounded housekeeping on the way through: rows older than a day are of no use to any rule above.
        const stale = new Date(now.getTime() - RETENTION_MS);
        await tx
          .deleteFrom('iam.login_attempt')
          .where(
            'id',
            'in',
            tx.selectFrom('iam.login_attempt').select('id').where('at', '<', stale).limit(200),
          )
          .execute();
        await tx
          .deleteFrom('iam.login_challenge')
          .where(
            'id',
            'in',
            tx.selectFrom('iam.login_challenge').select('id').where('created_at', '<', stale).limit(200),
          )
          .execute();
        const known = await tx
          .selectFrom('iam.identity_email')
          .select('identity_id')
          .where('email_hash', '=', emailH)
          .executeTakeFirst();
        if (limited) return false;
        await tx
          .insertInto('iam.login_challenge')
          .values({
            email_hash: emailH,
            identity_id: known?.identity_id ?? null,
            code_hash: codeHash(keys, emailH, code),
            created_at: now,
            expires_at: new Date(now.getTime() + CODE_TTL_MS),
          })
          .execute();
        return known !== undefined;
      });

      // After the response path is decided: mail latency must not tell known from unknown addresses.
      if (send) {
        void mailer.sendLoginCode({ to: email, code }).catch(() => deps.onMailFailure?.());
      }
    },

    async completeSignIn({ email: raw, code, source, tenantId }) {
      let email: string;
      try {
        email = normalizeEmail(raw);
      } catch {
        return { status: 'refused' };
      }
      const emailH = emailHash(keys, email);
      const sourceH = sourceHash(keys, source);
      const supplied = codeHash(keys, emailH, code);
      const now = clock.now();
      const since = new Date(now.getTime() - LIMIT_WINDOW_MS);

      return db.withPlatform(async ({ db: tx }): Promise<SignInResult> => {
        const failures = async (scope: 'account' | 'source', key: Buffer) =>
          tx
            .selectFrom('iam.login_attempt')
            .select((eb) => [eb.fn.countAll<string>().as('n'), eb.fn.min('at').as('oldest')])
            .where('kind', '=', 'verify_failed')
            .where('scope', '=', scope)
            .where('key_hash', '=', key)
            .where('at', '>', since)
            .executeTakeFirstOrThrow();
        const [acct, src] = [await failures('account', emailH), await failures('source', sourceH)];
        const blocked =
          (Number(acct.n) >= LIMITS.verifyFailedPerAccount ? acct.oldest : null) ??
          (Number(src.n) >= LIMITS.verifyFailedPerSource ? src.oldest : null);
        if (blocked) {
          const free = new Date(blocked).getTime() + LIMIT_WINDOW_MS;
          return {
            status: 'rate_limited',
            retryAfterSeconds: Math.max(1, Math.ceil((free - now.getTime()) / 1000)),
          };
        }

        const challenge = await tx
          .selectFrom('iam.login_challenge')
          .selectAll()
          .where('email_hash', '=', emailH)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .forUpdate()
          .executeTakeFirst();
        const live =
          challenge !== undefined &&
          challenge.consumed_at === null &&
          challenge.identity_id !== null &&
          new Date(challenge.expires_at).getTime() > now.getTime() &&
          challenge.wrong_attempts < MAX_WRONG_ATTEMPTS;
        const equal = timingSafeEqual(supplied, challenge?.code_hash ?? ZERO);

        const refuse = async (): Promise<SignInResult> => {
          if (challenge && challenge.consumed_at === null && !equal) {
            await tx
              .updateTable('iam.login_challenge')
              .set((eb) => ({ wrong_attempts: eb('wrong_attempts', '+', 1) }))
              .where('id', '=', challenge.id)
              .execute();
          }
          await tx
            .insertInto('iam.login_attempt')
            .values([
              { kind: 'verify_failed', scope: 'account', key_hash: emailH, at: now },
              { kind: 'verify_failed', scope: 'source', key_hash: sourceH, at: now },
            ])
            .execute();
          return { status: 'refused' };
        };
        if (!live || !equal) return refuse();

        const identityId = challenge.identity_id as string;
        const links = await tx
          .selectFrom('iam.identity_tenant')
          .select('sign_in_tenant')
          .where('identity_id', '=', identityId)
          .execute();
        const tenantIds = links.map((l) => l.sign_in_tenant);
        let chosen = tenantId;
        if (chosen === undefined && tenantIds.length > 1) return { status: 'choose_tenant', tenantIds };
        chosen ??= tenantIds[0];
        if (chosen === undefined || !tenantIds.includes(chosen)) return { status: 'refused' };

        const used = await tx
          .updateTable('iam.login_challenge')
          .set({ consumed_at: now })
          .where('id', '=', challenge.id)
          .where('consumed_at', 'is', null)
          .executeTakeFirst();
        if (used.numUpdatedRows !== 1n) return { status: 'refused' };

        const identity = await tx
          .selectFrom('iam.identity')
          .select(['issuer', 'subject'])
          .where('id', '=', identityId)
          .executeTakeFirstOrThrow();
        return {
          status: 'verified',
          identity: { ...identity, authenticatedAt: now, methods: ['email_otp'] },
          identityId,
          tenantId: chosen,
        };
      });
    },
  };
}

/** A staff invite was asked for an address whose Membership here is not a staff one (platform support). */
export class NotStaffMembership extends Error {
  constructor() {
    super('the Membership is not a staff Membership');
  }
}

/**
 * The global half of adding a person: finds or creates the identity for the address and marks the tenant for
 * sign-in. A leftover identity from a request that failed later does no harm (it has no Membership).
 */
export async function ensureIdentity(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; email: string },
): Promise<string> {
  const email = normalizeEmail(input.email);
  const emailH = emailHash(keys, email);
  const once = () =>
    db.withPlatform(async ({ db: tx }) => {
      const found = await tx
        .selectFrom('iam.identity_email')
        .select('identity_id')
        .where('email_hash', '=', emailH)
        .executeTakeFirst();
      const id = found?.identity_id ?? uuidv7();
      if (!found) {
        await tx.insertInto('iam.identity').values({ id, issuer: LOCAL_ISSUER, subject: uuidv7() }).execute();
        await tx
          .insertInto('iam.identity_email')
          .values({ identity_id: id, email_hash: emailH, email_ciphertext: encryptAddress(keys, email) })
          .execute();
      }
      await tx
        .insertInto('iam.identity_tenant')
        .values({ identity_id: id, sign_in_tenant: input.tenantId })
        .onConflict((oc) => oc.doNothing())
        .execute();
      return id;
    });
  try {
    return await once();
  } catch (e) {
    // two first invites for one address at the same moment: the loser's transaction is gone, so read again
    if ((e as { code?: string }).code === '23505') return once();
    throw e;
  }
}

/**
 * The tenants an address can sign in to (empty when the address is unknown). Used by setup tooling that must stay
 * repeatable (the dev seed asks it before creating a tenant); the sign-in itself never answers this to a caller.
 * TOOLS AND TESTS ONLY: never call it from a route or a module (it would let anyone learn which tenants an address
 * belongs to, which sign-in is built to hide).
 */
export async function tenantsForEmail(db: Database, keys: IdentityKeys, rawEmail: string): Promise<string[]> {
  const emailH = emailHash(keys, normalizeEmail(rawEmail));
  return db.withPlatform(async ({ db: tx }) => {
    const rows = await tx
      .selectFrom('iam.identity_email')
      .innerJoin('iam.identity_tenant', 'iam.identity_tenant.identity_id', 'iam.identity_email.identity_id')
      .select('iam.identity_tenant.sign_in_tenant')
      .where('iam.identity_email.email_hash', '=', emailH)
      .execute();
    return rows.map((r) => r.sign_in_tenant);
  });
}

/**
 * M10-14 (runbook "second factor lost"): the identity of the person with this sign-in address WHEN they hold an active
 * staff Membership in the given tenant, else null (unknown address, malformed address, a member of another tenant only,
 * a removed or expired Membership). The address is looked up exactly as the sign-in does (normalised, keyed hash) in a
 * platform transaction; the Membership is checked under the tenant's row level security. Opens its own transactions:
 * call it outside any other. OPERATOR TOOLS ONLY (tools/ops/reset-second-factor.ts --tenant): never from a route. The
 * address is never logged, printed or stored by this function.
 */
export async function staffIdentityByEmail(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; email: string; now: Date },
): Promise<string | null> {
  if (!isUuid(input.tenantId)) return null;
  const identityId = await identityIdByEmail(db, keys, input.email);
  if (!identityId) return null;
  return db.withTenant(input.tenantId, async (tx) => {
    const m = await tx.db
      .selectFrom('iam.membership')
      .select('id')
      .where('identity_id', '=', identityId)
      .where('kind', '=', 'staff')
      .executeTakeFirst();
    if (!m || !(await isMembershipActive(tx, m.id, input.now))) return null;
    return identityId;
  });
}

/**
 * The identity that signs in with an address, or null; reads only (makes nothing). OPERATOR TOOLS ONLY, like
 * staffIdentityByEmail: never from a route. The address is never logged, printed or stored by this function.
 */
export async function identityIdByEmail(
  db: Database,
  keys: IdentityKeys,
  rawEmail: string,
): Promise<string | null> {
  let email: string;
  try {
    email = normalizeEmail(rawEmail);
  } catch {
    return null;
  }
  const emailH = emailHash(keys, email);
  const found = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('iam.identity_email')
      .select('identity_id')
      .where('email_hash', '=', emailH)
      .executeTakeFirst(),
  );
  return found?.identity_id ?? null;
}

export type JoinOutcome = 'created' | 'reactivated' | 'existing';

/**
 * The tenant half: gives the identity a staff Membership here, inside the caller's tenant transaction, and
 * holds its row lock until commit. A removed Membership comes back with no roles and no end date: removal
 * already dropped its role assignments, and they are dropped again here in case of older rows. A platform
 * support (operator) Membership is never touched.
 */
export async function joinTenant(
  tx: TenantTx,
  identityId: string,
): Promise<{ membershipId: string; outcome: JoinOutcome }> {
  const find = () =>
    tx.db
      .selectFrom('iam.membership')
      .select(['id', 'kind', 'status'])
      .where('identity_id', '=', identityId)
      .forUpdate()
      .executeTakeFirst();
  let m = await find();
  if (!m) {
    const made = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .onConflict((oc) => oc.columns(['tenant_id', 'identity_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (made) return { membershipId: made.id, outcome: 'created' };
    m = await find(); // made at the same moment by another request
    if (!m) throw new Error('membership vanished during insert');
  }
  if (m.kind !== 'staff') throw new NotStaffMembership();
  if (m.status === 'active') return { membershipId: m.id, outcome: 'existing' };
  await tx.db.deleteFrom('iam.role_assignment').where('membership_id', '=', m.id).execute();
  await tx.db
    .updateTable('iam.membership')
    .set({ status: 'active', removed_at: null, expires_at: null })
    .where('id', '=', m.id)
    .execute();
  return { membershipId: m.id, outcome: 'reactivated' };
}

/**
 * Adds a person to a tenant by e-mail address (the invite, minus the mail and the link): the identity once,
 * whichever tenant adds them, then the Membership under the tenant's row level security.
 */
export async function addStaffMember(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; email: string },
): Promise<{ identityId: string; membershipId: string }> {
  const identityId = await ensureIdentity(db, keys, input);
  const { membershipId } = await db.withTenant(input.tenantId, (tx) => joinTenant(tx, identityId));
  return { identityId, membershipId };
}

/**
 * Takes a Membership away, drops its role assignments, ends its sessions and voids its unused invites (so a later
 * reactivation cannot revive an old link). Takes effect at the very next request (PADR-039); a later invite
 * brings the person back with no roles.
 */
export async function removeMembership(tx: TenantTx, membershipId: string, now: Date): Promise<void> {
  await tx.db
    .updateTable('iam.membership')
    .set({ status: 'removed', removed_at: now })
    .where('id', '=', membershipId)
    .execute();
  await tx.db.deleteFrom('iam.role_assignment').where('membership_id', '=', membershipId).execute();
  await tx.db
    .updateTable('iam.session')
    .set({ ended_at: now, end_reason: 'revoked' })
    .where('membership_id', '=', membershipId)
    .where('ended_at', 'is', null)
    .execute();
  await tx.db
    .updateTable('iam.membership_invite')
    .set({ voided_at: now })
    .where('membership_id', '=', membershipId)
    .where('used_at', 'is', null)
    .where('voided_at', 'is', null)
    .execute();
}

/**
 * Ends every live session of the identity's Membership in this tenant (end_reason `revoked`), inside the caller's tenant
 * transaction; row level security keeps it to this tenant. Answers how many were ended. M10-04: the second-factor reset
 * tool calls it once per tenant the person belongs to.
 */
export async function endIdentitySessions(tx: TenantTx, identityId: string, now: Date): Promise<number> {
  const r = await tx.db
    .updateTable('iam.session')
    .set({ ended_at: now, end_reason: 'revoked' })
    .where('ended_at', 'is', null)
    .where(
      'membership_id',
      'in',
      tx.db.selectFrom('iam.membership').select('id').where('identity_id', '=', identityId),
    )
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/**
 * Revocation at use (PADR-039): the one check that background jobs and e-mailed links make, inside the
 * tenant transaction, before they deliver or commit anything on a person's behalf.
 *
 * `lock: true` (the completion and delivery fence, PADR-074) takes a `FOR SHARE` row lock on the
 * Membership so a concurrent `removeMembership` (an UPDATE on the same row) either already committed
 * and is seen here, or is serialized to wait until this transaction commits — closing the race where a
 * removal lands between this check and the delivery it guards.
 */
export async function isMembershipActive(
  tx: TenantTx,
  membershipId: string,
  now: Date,
  opts?: { lock?: boolean },
): Promise<boolean> {
  let q = tx.db
    .selectFrom('iam.membership')
    .select(['status', 'removed_at', 'expires_at'])
    .where('id', '=', membershipId);
  if (opts?.lock) q = q.forShare();
  const row = await q.executeTakeFirst();
  return (
    row !== undefined &&
    row.status === 'active' &&
    row.removed_at === null &&
    (row.expires_at === null || new Date(row.expires_at).getTime() > now.getTime())
  );
}

// ---------- operator access (M10-02, PADR-023) ----------

/** The default length of an operator's access when the request names none (2 hours). */
export const OPERATOR_ACCESS_DEFAULT_MINUTES = 120;
/** The hard cap (8 hours): a longer request is refused, never shortened. The table checks the same bounds. */
export const OPERATOR_ACCESS_MAX_MINUTES = 480;

const OPERATOR_REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** a support-ticket reference such as `OPS-1234`: never a bare number (a phone) or free text; the table checks the same */
const OPERATOR_TICKET = /^[A-Z]{2,10}-[0-9]{1,10}$/;

/** An operator access request with a value the rules refuse (nothing was stored). Codes only, never the value. */
export class OperatorAccessInputError extends Error {}

/**
 * The only way to ask for operator access (the ops tool calls it; there is no HTTP route): stores ONE pending request
 * in the named tenant and writes one audit row by the operator. The tenant's admin decides it later. `requestedMinutes`
 * defaults to 120; outside 1..480 the request is refused (thrown), not shortened. Reason and ticket are short codes
 * (they reach the tenant's list and its audit log): never a name, an e-mail address or free text. The identity must
 * come from a platform operator issuer (`operatorIssuers`, config CRM_OPERATOR_ISSUERS), so a staff identity of any
 * tenant is refused. Opens its own tenant transaction: call it outside any other.
 * M10-03: `requestedLocation` is the operator's SELF-DECLARED location label (unverified, a policy label, not a network
 * control). When the target tenant lists allowed locations, an absent or unlisted label is refused in the same
 * transaction, after the issuer check, so nothing is stored. An empty list (the default) changes nothing.
 */
export async function requestOperatorAccess(
  db: Database,
  input: {
    tenantId: string;
    identityId: string;
    reasonCode: string;
    ticketCode: string;
    requestedMinutes?: number;
    correlationId?: string;
    /** the operator issuers allowed; default: the configured list (`operatorIssuers()`) */
    operatorIssuers?: readonly string[];
    /** M10-03: a short lower-case code the operator declares (`ae`, `remote_apac`); self-declared, never verified */
    requestedLocation?: string;
  },
): Promise<{ id: string }> {
  const minutes = input.requestedMinutes ?? OPERATOR_ACCESS_DEFAULT_MINUTES;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > OPERATOR_ACCESS_MAX_MINUTES)
    throw new OperatorAccessInputError(`requested minutes must be 1 to ${OPERATOR_ACCESS_MAX_MINUTES}`);
  if (!isUuid(input.tenantId)) throw new OperatorAccessInputError('tenant must be a uuid');
  if (!isUuid(input.identityId)) throw new OperatorAccessInputError('identity must be a uuid');
  if (!OPERATOR_REASON.test(input.reasonCode))
    throw new OperatorAccessInputError('reason must be a short lower-case code');
  if (!OPERATOR_TICKET.test(input.ticketCode))
    throw new OperatorAccessInputError('ticket must look like OPS-1234');
  const location = input.requestedLocation;
  if (location !== undefined && !isLocationLabel(location))
    throw new OperatorAccessInputError('location must be a short lower-case code');
  const allowed = input.operatorIssuers ?? operatorIssuers();
  return db.withTenant(input.tenantId, async (tx) => {
    // iam.identity is global (no tenant column): read here so the check and the insert share one transaction
    const who = await tx.db
      .selectFrom('iam.identity')
      .select('issuer')
      .where('id', '=', input.identityId)
      .executeTakeFirst();
    if (!who || !allowed.includes(who.issuer))
      throw new OperatorAccessInputError('the identity is not a platform operator');
    // the TARGET tenant's own list (row level security): another tenant's list never counts. Empty = unrestricted.
    if (!locationAllowedBy(await listOperatorAccessLocations(tx.db), location))
      throw new OperatorAccessInputError('the location is not allowed by this tenant');
    const row = await tx.db
      .insertInto('iam.operator_access_request')
      .values({
        requested_by: input.identityId,
        reason_code: input.reasonCode,
        ticket_code: input.ticketCode,
        requested_minutes: minutes,
        requested_location: location ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(tx, {
      actorType: 'operator',
      actorId: input.identityId,
      action: 'operator_access.requested',
      entityType: 'operator_access_request',
      entityId: row.id,
      correlationId: input.correlationId ?? uuidv7(),
      data: {
        reason_code: input.reasonCode,
        ticket_code: input.ticketCode,
        requested_minutes: minutes,
        requested_location: location ?? null,
      },
    });
    return { id: row.id };
  });
}

/**
 * Operator access cannot be given: the identity is staff of this tenant (`staff`), or already has operator access
 * here that has not ended (`live`).
 */
export class OperatorJoinRefused extends Error {
  readonly reason: 'staff' | 'live';
  constructor(reason: 'staff' | 'live') {
    super(`operator access refused: ${reason}`);
    this.reason = reason;
  }
}

/**
 * Gives the identity a live operator Membership ending at `expiresAt`, inside the caller's tenant transaction (the
 * approval), holding the Membership's row lock until commit. One Membership per identity and tenant, so:
 *  - none yet: a new operator Membership;
 *  - a staff Membership (any status): refused (`staff`), a person is never both;
 *  - an operator Membership that has ended (expired or removed): the SAME row comes back with the new end date, with
 *    no roles, and any session it still had is ended (an old cookie must not wake up with the new access);
 *  - an operator Membership still live: refused (`live`).
 * An operator's permissions never come from roles (loadGrants gives the fixed Support list), but leftover role rows
 * are dropped anyway.
 */
export async function joinOperator(
  tx: TenantTx,
  identityId: string,
  expiresAt: Date,
  now: Date,
): Promise<string> {
  const find = () =>
    tx.db
      .selectFrom('iam.membership')
      .select(['id', 'kind', 'status', 'removed_at', 'expires_at'])
      .where('identity_id', '=', identityId)
      .forUpdate()
      .executeTakeFirst();
  let m = await find();
  if (!m) {
    const made = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId, kind: 'operator', status: 'active', expires_at: expiresAt })
      .onConflict((oc) => oc.columns(['tenant_id', 'identity_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (made) return made.id;
    m = await find(); // made at the same moment by another request
    if (!m) throw new Error('membership vanished during insert');
  }
  if (m.kind !== 'operator') throw new OperatorJoinRefused('staff');
  const live =
    m.status === 'active' &&
    m.removed_at === null &&
    m.expires_at !== null &&
    new Date(m.expires_at).getTime() > now.getTime();
  if (live) throw new OperatorJoinRefused('live');
  await tx.db.deleteFrom('iam.role_assignment').where('membership_id', '=', m.id).execute();
  await tx.db
    .updateTable('iam.session')
    .set({ ended_at: now, end_reason: 'revoked' })
    .where('membership_id', '=', m.id)
    .where('ended_at', 'is', null)
    .execute();
  await tx.db
    .updateTable('iam.membership')
    .set({ status: 'active', removed_at: null, expires_at: expiresAt })
    .where('id', '=', m.id)
    .execute();
  return m.id;
}

// ---------- operator identities (M10-14, PADR-023/091) ----------

/**
 * An operator handle: a lower-case code of 2 to 32 characters (`ops-01`) or a uuid (an identity-provider subject).
 * An e-mail address, a space or capitals are refused; a lower-case name would pass the pattern, so avoid it and use a
 * code like `ops-01`: iam.identity holds no personal data.
 */
const OPERATOR_HANDLE = /^[a-z][a-z0-9_-]{1,31}$/;

/** An operator identity was refused (nothing was stored). Names the rule, never the value. */
export class OperatorIdentityRefused extends Error {}

/**
 * The one path that creates a platform operator identity (tools/ops/create-operator-identity.ts, runbook "second factor
 * lost"): one iam.identity row for (issuer, handle), through withPlatform. Creates no Membership and touches no tenant:
 * an operator identity gives no tenant access by itself (access needs a tenant admin's approval, a reset is audited in
 * each tenant). Refuses (throws, no row): an empty issuer list (CRM_OPERATOR_ISSUERS not set), an issuer not on the list
 * (so the e-mail sign-in issuer can never be used), a bad handle, ticket or reason. Repeatable: a second run returns the
 * same row with `created: false` and never changes it. The lasting record is the row (id, issuer, subject, created_at)
 * plus the tool output pasted into the ticket.
 */
export async function createOperatorIdentity(
  db: Database,
  input: {
    issuer: string;
    handle: string;
    ticketCode: string;
    reasonCode: string;
    /** the operator issuers allowed; default: the configured list (`operatorIssuers()`) */
    issuers?: readonly string[];
  },
): Promise<{ id: string; issuer: string; handle: string; createdAt: Date; created: boolean }> {
  const allowed = input.issuers ?? operatorIssuers();
  if (allowed.length === 0)
    throw new OperatorIdentityRefused(
      'CRM_OPERATOR_ISSUERS is not set: no issuer may hold operator identities',
    );
  if (!allowed.includes(input.issuer))
    throw new OperatorIdentityRefused('the issuer is not listed in CRM_OPERATOR_ISSUERS');
  if (!OPERATOR_HANDLE.test(input.handle) && !isUuid(input.handle))
    throw new OperatorIdentityRefused(
      'the handle must be a lower-case code of 2 to 32 characters (letters, digits, - and _) or a uuid',
    );
  if (!OPERATOR_TICKET.test(input.ticketCode))
    throw new OperatorIdentityRefused('the ticket must look like OPS-1234');
  if (!OPERATOR_REASON.test(input.reasonCode))
    throw new OperatorIdentityRefused('the reason must be a short lower-case code');
  return db.withPlatform(async ({ db: tx }) => {
    const made = await tx
      .insertInto('iam.identity')
      .values({ id: uuidv7(), issuer: input.issuer, subject: input.handle })
      .onConflict((oc) => oc.columns(['issuer', 'subject']).doNothing())
      .returning(['id', 'created_at'])
      .executeTakeFirst();
    const row =
      made ??
      (await tx
        .selectFrom('iam.identity')
        .select(['id', 'created_at'])
        .where('issuer', '=', input.issuer)
        .where('subject', '=', input.handle)
        .executeTakeFirstOrThrow());
    return {
      id: row.id,
      issuer: input.issuer,
      handle: input.handle,
      createdAt: new Date(row.created_at),
      created: made !== undefined,
    };
  });
}

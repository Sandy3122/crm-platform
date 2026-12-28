// Our own operators (M17-02, PADR-102): the accounts of the operator console, kept in platform.operator, and the one way an
// entry reaches the add-only activity log platform.operator_action. Platform-scoped: every statement runs through
// `withPlatform` (crm_app without a tenant context); nothing here reads or writes a business's data.
//
// An operator is tied to a global identity (issuer crm-ops, subject = the operator id), so the authenticator code of M17-03
// reuses iam.identity_credential and the founder look reuses the Membership machinery (PADR-023). The address is never
// stored or logged in plain text: it is sealed under the identity encryption key with the operator id as additional data
// (bytes copied into another row do not open) and found by an HMAC in its own domain, so it never collides with the
// staff sign-in address of iam.identity_email (a founder may also be staff of a business).
import type { Clock } from '../clock/index.ts';
import { type Database, type PlatformTx, sql } from '../db/index.ts';
import { mac } from '../identity/codes.ts';
import { CONSOLE_OPERATOR_ISSUER, type IdentityKeys, normalizeEmail } from '../identity/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { open, seal } from '../security/seal.ts';
import { endViewsOfOperator } from './handoff.ts';

export const OPERATOR_ISSUER = CONSOLE_OPERATOR_ISSUER;
export const OPERATOR_ROLES = ['owner', 'support', 'billing'] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];
export const OPERATOR_ACTION_RESULTS = ['attempted', 'done', 'refused', 'failed', 'preview'] as const;
export type OperatorActionResult = (typeof OPERATOR_ACTION_RESULTS)[number];

// the shapes the table's CHECKs hold; checked here first so a bad value is refused with a clear message, not a 23514
const ACTION = /^[a-z][a-z0-9_]{1,40}(\.[a-z][a-z0-9_]{1,40}){0,3}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const TICKET = /^[A-Z]{2,10}-[0-9]{1,10}$/;

/** The lookup value of a normalised operator address (HMAC-SHA-256, label 'operator_email'). */
export const operatorEmailHash = (keys: Pick<IdentityKeys, 'hmacKey'>, email: string): Buffer =>
  mac(keys, 'operator_email', email);

/** The stored form of an operator's address: sealed, bound to the operator's id. */
export const sealOperatorEmail = (keys: IdentityKeys, operatorId: string, email: string): Buffer =>
  seal(keys.encryptionKey, email, operatorId);

/** Opens what `sealOperatorEmail` stored for this operator id; throws on any other id or key (never says why). */
export const openOperatorEmail = (keys: IdentityKeys, operatorId: string, sealed: Uint8Array): string =>
  open(keys.encryptionKey, sealed, operatorId).toString('utf8');

export interface Operator {
  id: string;
  identityId: string;
  role: OperatorRole;
  state: 'invited' | 'active' | 'disabled';
  createdAt: Date;
  disabledAt: Date | null;
}

/** The operator with this address, active or disabled; undefined when there is none. The address is never logged. */
export async function operatorByEmail(
  db: Database,
  keys: IdentityKeys,
  rawEmail: string,
): Promise<Operator | undefined> {
  const hash = operatorEmailHash(keys, normalizeEmail(rawEmail));
  const row = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('platform.operator')
      .select(['id', 'identity_id', 'role', 'state', 'created_at', 'disabled_at'])
      .where('email_hash', '=', hash)
      .executeTakeFirst(),
  );
  return row
    ? {
        id: row.id,
        identityId: row.identity_id,
        role: row.role,
        state: row.state,
        createdAt: new Date(row.created_at),
        disabledAt: row.disabled_at ? new Date(row.disabled_at) : null,
      }
    : undefined;
}

/** An activity-log entry with a value the rules refuse (nothing was stored). Names the field, never the value. */
export class OperatorActionInputError extends Error {}

export interface OperatorActionEntry {
  operatorId: string;
  /** the role the operator had when acting (kept even if the role changes later) */
  operatorRole: OperatorRole;
  /** a dotted lower-case code, e.g. `operator.first_owner_created` */
  action: string;
  businessId?: string | null;
  reasonCode?: string | null;
  ticket?: string | null;
  result: OperatorActionResult;
  resultCode?: string | null;
  correlationId?: string | null;
  /** the founder look's chosen length (60 to 480 minutes); only on that action */
  durationMinutes?: number | null;
}

/**
 * Adds one entry to the activity log inside the caller's platform transaction (so the entry and the change it records
 * commit together). Codes, ids and the platform clock's time only: there is no field for free text. M17-04 builds the
 * route-side helper on top of this.
 */
export async function recordOperatorAction(
  tx: PlatformTx,
  entry: OperatorActionEntry,
  clock: Clock,
): Promise<string> {
  if (!isUuid(entry.operatorId)) throw new OperatorActionInputError('operator must be a uuid');
  if (!(OPERATOR_ROLES as readonly string[]).includes(entry.operatorRole))
    throw new OperatorActionInputError('role must be owner, support or billing');
  if (!ACTION.test(entry.action))
    throw new OperatorActionInputError('action must be a dotted lower-case code');
  if (entry.businessId != null && !isUuid(entry.businessId))
    throw new OperatorActionInputError('business must be a uuid');
  if (entry.reasonCode != null && !CODE.test(entry.reasonCode))
    throw new OperatorActionInputError('reason must be a short lower-case code');
  if (entry.ticket != null && !TICKET.test(entry.ticket))
    throw new OperatorActionInputError('ticket must look like OPS-1234');
  if (!(OPERATOR_ACTION_RESULTS as readonly string[]).includes(entry.result))
    throw new OperatorActionInputError('result must be attempted, done, refused, failed or preview');
  if (entry.resultCode != null && !CODE.test(entry.resultCode))
    throw new OperatorActionInputError('result code must be a short lower-case code');
  if (entry.correlationId != null && !isUuid(entry.correlationId))
    throw new OperatorActionInputError('correlation id must be a uuid');
  if (entry.result === 'attempted' && entry.correlationId == null)
    throw new OperatorActionInputError('an attempted entry needs a correlation id');
  if (
    entry.durationMinutes != null &&
    !(Number.isInteger(entry.durationMinutes) && entry.durationMinutes >= 60 && entry.durationMinutes <= 480)
  )
    throw new OperatorActionInputError('duration must be a whole number of minutes from 60 to 480');
  // The id comes from PostgreSQL's uuidv7(), not ours: ours is random below the millisecond, so an 'attempted' entry and
  // its outcome written in the same millisecond (and under a fixed clock, the same `at`) could list in either order.
  // The database's is sub-millisecond and rises within a session, so (at, id) keeps the order the entries were written.
  const { id } = await tx.db
    .insertInto('platform.operator_action')
    .values({
      at: clock.now(),
      operator_id: entry.operatorId,
      operator_role: entry.operatorRole,
      action: entry.action,
      business_id: entry.businessId ?? null,
      reason_code: entry.reasonCode ?? null,
      ticket: entry.ticket ?? null,
      result: entry.result,
      result_code: entry.resultCode ?? null,
      correlation_id: entry.correlationId ?? null,
      duration_minutes: entry.durationMinutes ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

/** The first owner was not made (nothing was stored). `code` is safe to print; the message never holds the address. */
export class FirstOwnerRefused extends Error {
  readonly code: 'owner_exists' | 'address_in_use' | 'bad_ticket';
  constructor(code: 'owner_exists' | 'address_in_use' | 'bad_ticket') {
    super(
      {
        owner_exists:
          'an owner already exists: the first owner is made only once; later operators are invited from the panel',
        address_in_use: 'this address already belongs to an operator',
        bad_ticket: 'the ticket must look like OPS-1234',
      }[code],
    );
    this.code = code;
  }
}

export type FirstOwnerState = 'none' | 'owner_exists';

/** Whether an owner exists (active or disabled): the bootstrap runs only while there is none. */
export async function firstOwnerState(db: Database): Promise<FirstOwnerState> {
  const row = await db.withPlatform(({ db: tx }) =>
    tx.selectFrom('platform.operator').select('id').where('role', '=', 'owner').limit(1).executeTakeFirst(),
  );
  return row ? 'owner_exists' : 'none';
}

/**
 * Makes the first owner: a crm-ops identity, the operator row (address sealed) and one activity-log entry, in one
 * transaction. Refused, with nothing stored, once ANY owner exists (active or disabled): a disabled last owner is not a way
 * back in for whoever can run this command. Two runs at once make one owner (a transaction-level advisory lock serialises
 * them; the loser sees the winner's owner and is refused).
 */
export async function createFirstOwner(
  db: Database,
  keys: IdentityKeys,
  input: { email: string; ticket?: string; correlationId?: string },
  clock: Clock,
): Promise<{ operatorId: string; identityId: string }> {
  const email = normalizeEmail(input.email);
  if (input.ticket !== undefined && !TICKET.test(input.ticket)) throw new FirstOwnerRefused('bad_ticket');
  const hash = operatorEmailHash(keys, email);
  return db.withPlatform(async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended('ops:first-owner', 0))`.execute(tx.db);
    const owner = await tx.db
      .selectFrom('platform.operator')
      .select('id')
      .where('role', '=', 'owner')
      .limit(1)
      .executeTakeFirst();
    if (owner) throw new FirstOwnerRefused('owner_exists');
    const taken = await tx.db
      .selectFrom('platform.operator')
      .select('id')
      .where('email_hash', '=', hash)
      .executeTakeFirst();
    if (taken) throw new FirstOwnerRefused('address_in_use');
    const now = clock.now();
    const operatorId = uuidv7();
    const identityId = uuidv7();
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: OPERATOR_ISSUER, subject: operatorId })
      .execute();
    await tx.db
      .insertInto('platform.operator')
      .values({
        id: operatorId,
        identity_id: identityId,
        issuer: OPERATOR_ISSUER,
        email_hash: hash,
        email_ciphertext: sealOperatorEmail(keys, operatorId, email),
        role: 'owner',
        created_at: now,
      })
      .execute();
    await recordOperatorAction(
      tx,
      {
        operatorId,
        operatorRole: 'owner',
        action: 'operator.first_owner_created',
        reasonCode: 'bootstrap',
        ticket: input.ticket ?? null,
        result: 'done',
        correlationId: input.correlationId ?? null,
      },
      clock,
    );
    return { operatorId, identityId };
  });
}

/**
 * M17-03 (PADR-102 point 5): disables an operator and ends every live session of theirs, in the caller's platform
 * transaction, so a disabled operator is out at once (the session check also refuses any operator that is not active, so a
 * session missed here still ends at its next request). False when the operator was already disabled (nothing changed).
 * M17-18: refuses (LastOwnerRefused, nothing changed) to disable the last active owner; the route writes the activity-log
 * entry in the same transaction.
 */
export async function disableOperator(tx: PlatformTx, operatorId: string, now: Date): Promise<boolean> {
  if (!isUuid(operatorId)) return false;
  await refuseLastActiveOwner(tx, operatorId);
  const r = await lastOwnerGuarded(() =>
    tx.db
      .updateTable('platform.operator')
      .set({ state: 'disabled', disabled_at: now })
      .where('id', '=', operatorId)
      .where('state', '!=', 'disabled')
      .executeTakeFirst(),
  );
  if (r.numUpdatedRows !== 1n) return false;
  await tx.db
    .updateTable('platform.operator_session')
    .set({ ended_at: now, end_reason: 'disabled' })
    .where('operator_id', '=', operatorId)
    .where('ended_at', 'is', null)
    .execute();
  // M17-16/17: and every read-only window of theirs in the CRM (support views, founder looks)
  await endViewsOfOperator(tx, operatorId, now);
  return true;
}

/**
 * M17-03 (PADR-102 point 5): changes an operator's role and ends every live session of theirs (reason role_changed), in the
 * caller's platform transaction, so the new role holds from the next sign-in. False when nothing changed (no such operator,
 * disabled, or the same role). M17-18: refuses (LastOwnerRefused, nothing changed) to demote the last active owner; the
 * route writes the activity-log entry.
 */
export async function changeOperatorRole(
  tx: PlatformTx,
  operatorId: string,
  role: OperatorRole,
  now: Date,
): Promise<boolean> {
  if (!isUuid(operatorId) || !(OPERATOR_ROLES as readonly string[]).includes(role)) return false;
  if (role !== 'owner') await refuseLastActiveOwner(tx, operatorId);
  const r = await lastOwnerGuarded(() =>
    tx.db
      .updateTable('platform.operator')
      .set({ role })
      .where('id', '=', operatorId)
      .where('state', '!=', 'disabled')
      .where('role', '!=', role)
      .executeTakeFirst(),
  );
  if (r.numUpdatedRows !== 1n) return false;
  await tx.db
    .updateTable('platform.operator_session')
    .set({ ended_at: now, end_reason: 'role_changed' })
    .where('operator_id', '=', operatorId)
    .where('ended_at', 'is', null)
    .execute();
  // M17-23: and every read-only window of theirs in the CRM (a look opened as an owner must not outlive the owner role)
  await endViewsOfOperator(tx, operatorId, now);
  return true;
}

// ---------- M17-18: our team (invite, the last owner, the list, an authenticator reset) ----------

/**
 * The last active owner would be disabled or demoted (nothing changed). `refusalCode` makes the activity log write it as a
 * refusal and the ops route answer 409 last_owner. A trigger in the database holds the same rule for every role.
 */
export class LastOwnerRefused extends Error {
  readonly refusalCode = 'last_owner';
  constructor() {
    super('the last active owner cannot be disabled or demoted');
  }
}

/**
 * The ONE check of "the last active owner stays" (PADR-102 point 6, M17-18), inside the caller's platform transaction: every
 * owner row is locked first (FOR UPDATE), so two owners disabling or demoting each other at the same moment are serialised
 * and the second one sees the first one's change. Refuses when `operatorId` is an active owner and no other active owner
 * exists. Called by disableOperator and changeOperatorRole, so no caller can skip it.
 */
// RULE: every code path that changes an operator's role or state MUST call refuseLastActiveOwner first, in the same
// transaction (as disableOperator and changeOperatorRole do), so the refusal is a clean 409 last_owner. The database
// trigger operator_last_owner_guard is the backstop, not the path: its 23514 is mapped by lastOwnerGuarded.
export async function refuseLastActiveOwner(tx: PlatformTx, operatorId: string): Promise<void> {
  const owners = await tx.db
    .selectFrom('platform.operator')
    .select(['id', 'state'])
    .where('role', '=', 'owner')
    .orderBy('id')
    .forUpdate()
    .execute();
  const target = owners.find((o) => o.id === operatorId);
  if (target?.state !== 'active') return;
  if (!owners.some((o) => o.id !== operatorId && o.state === 'active')) throw new LastOwnerRefused();
}

/** The database trigger's refusal of the same rule (a race the code's check did not see), as LastOwnerRefused. */
export function isLastOwnerTrigger(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string };
  return err?.code === '23514' && err.constraint === 'operator_last_owner_guard';
}
async function lastOwnerGuarded<T>(update: () => Promise<T>): Promise<T> {
  try {
    return await update();
  } catch (e) {
    if (isLastOwnerTrigger(e)) throw new LastOwnerRefused();
    throw e;
  }
}

/** An invite works for this long after it was (last) sent; an owner can send it again while the operator is invited. */
export const INVITE_DAYS = 7;
const INVITE_MS = INVITE_DAYS * 24 * 60 * 60 * 1000;
/** When an invited operator's invite stops working: (invited_at, else created_at) + 7 days. */
export const inviteExpiresAt = (row: { created_at: Date | string; invited_at: Date | string | null }): Date =>
  new Date(new Date(row.invited_at ?? row.created_at).getTime() + INVITE_MS);
/**
 * Whether an operator in this state may take the sign-in steps now: an active operator, or an invited one whose invite has
 * not run out (M17-18). The sign-in (src/platform/ops/sign-in.ts) asks this at every step.
 */
export function maySignIn(
  row: { state: string; created_at: Date | string; invited_at: Date | string | null },
  now: Date,
): boolean {
  if (row.state === 'active') return true;
  return row.state === 'invited' && inviteExpiresAt(row).getTime() > now.getTime();
}

/** An invite was refused (nothing stored): the address already belongs to an operator. */
export class OperatorInviteRefused extends Error {
  readonly refusalCode = 'conflict';
  constructor() {
    super('this address already belongs to an operator');
  }
}

/**
 * M17-18 (PADR-102 point 3): an owner invites a person to the console, inside the caller's platform transaction: a crm-ops
 * identity (subject = the operator id) and an operator row in state `invited`, the address sealed under the operator id and
 * found by its HMAC. The person becomes active at their first sign-in (M17-03), where the authenticator is set up. The
 * address is never logged or returned by this function; the caller e-mails the invite after the commit.
 */
export async function inviteOperator(
  tx: PlatformTx,
  keys: IdentityKeys,
  input: { email: string; role: OperatorRole },
  now: Date,
): Promise<{ operatorId: string; identityId: string; resent: boolean }> {
  const email = normalizeEmail(input.email);
  if (!(OPERATOR_ROLES as readonly string[]).includes(input.role))
    throw new OperatorActionInputError('role must be owner, support or billing');
  const hash = operatorEmailHash(keys, email);
  const taken = await tx.db
    .selectFrom('platform.operator')
    .select(['id', 'identity_id', 'state'])
    .where('email_hash', '=', hash)
    .forUpdate()
    .executeTakeFirst();
  if (taken) {
    // still invited (the e-mail was lost, or the 7 days ran out): send it again, with the role asked now
    if (taken.state !== 'invited') throw new OperatorInviteRefused();
    await tx.db
      .updateTable('platform.operator')
      .set({ invited_at: now, role: input.role })
      .where('id', '=', taken.id)
      .where('state', '=', 'invited')
      .execute();
    return { operatorId: taken.id, identityId: taken.identity_id, resent: true };
  }
  const operatorId = uuidv7();
  const identityId = uuidv7();
  await tx.db
    .insertInto('iam.identity')
    .values({ id: identityId, issuer: OPERATOR_ISSUER, subject: operatorId })
    .execute();
  try {
    await tx.db
      .insertInto('platform.operator')
      .values({
        id: operatorId,
        identity_id: identityId,
        issuer: OPERATOR_ISSUER,
        email_hash: hash,
        email_ciphertext: sealOperatorEmail(keys, operatorId, email),
        role: input.role,
        state: 'invited',
        created_at: now,
        invited_at: now,
      })
      .execute();
  } catch (e) {
    // the same address invited twice at the same moment: the unique hash refuses the second one
    if ((e as { code?: string }).code === '23505') throw new OperatorInviteRefused();
    throw e;
  }
  return { operatorId, identityId, resent: false };
}

/** One operator as an owner sees them on Our team: the address opened for this answer only (no-store), never logged. */
export interface OperatorView {
  operatorId: string;
  /** null when the stored address cannot be opened (a wrong key): the row still shows */
  email: string | null;
  role: OperatorRole;
  state: 'invited' | 'active' | 'disabled';
  createdAt: Date;
  disabledAt: Date | null;
  /** whether an authenticator is set up (an active credential of the crm-ops identity) */
  authenticatorSet: boolean;
  /** for an invited operator: when the invite stops working (it can be sent again); null otherwise */
  inviteExpiresAt: Date | null;
}

/** Every operator, oldest first (a handful of rows). Owners only (the route's action operator.read). */
export async function listOperators(
  tx: PlatformTx,
  keys: IdentityKeys,
  operatorId?: string,
): Promise<OperatorView[]> {
  let q = tx.db
    .selectFrom('platform.operator as o')
    .select((eb) => [
      'o.id',
      'o.email_ciphertext',
      'o.role',
      'o.state',
      'o.created_at',
      'o.disabled_at',
      'o.invited_at',
      eb
        .exists(
          eb
            .selectFrom('iam.identity_credential as c')
            .select('c.id')
            .whereRef('c.identity_id', '=', 'o.identity_id')
            .where('c.status', '=', 'active'),
        )
        .as('authenticator_set'),
    ])
    .orderBy('o.created_at')
    .orderBy('o.id');
  if (operatorId !== undefined) q = q.where('o.id', '=', operatorId);
  const rows = await q.execute();
  return rows.map((r) => {
    let email: string | null = null;
    try {
      email = openOperatorEmail(keys, r.id, r.email_ciphertext);
    } catch {
      email = null;
    }
    return {
      operatorId: r.id,
      email,
      role: r.role,
      state: r.state,
      createdAt: new Date(r.created_at),
      disabledAt: r.disabled_at ? new Date(r.disabled_at) : null,
      authenticatorSet: Boolean(r.authenticator_set),
      inviteExpiresAt: r.state === 'invited' ? inviteExpiresAt(r) : null,
    };
  });
}

/** An authenticator reset of an operator was refused (nothing changed). */
export class OperatorResetRefused extends Error {
  readonly refusalCode: 'conflict' | 'not_found';
  constructor(code: 'conflict' | 'not_found') {
    super(code === 'conflict' ? 'an operator cannot reset their own authenticator' : 'no such operator');
    this.refusalCode = code;
  }
}

/**
 * M17-18 (PADR-102 point 5, section 50: a lost authenticator needs another owner): revokes every authenticator credential of
 * the operator's crm-ops identity (reason reset_by_operator, never deleted) and ends their live sessions (factor_reset), in
 * the caller's platform transaction. Their next sign-in sets up a new authenticator. Not yourself (another owner does it).
 */
export async function resetOperatorSecondFactor(
  tx: PlatformTx,
  input: { operatorId: string; byOperatorId: string },
  now: Date,
): Promise<{ credentialsRevoked: number }> {
  if (!isUuid(input.operatorId)) throw new OperatorResetRefused('not_found');
  if (input.operatorId === input.byOperatorId) throw new OperatorResetRefused('conflict');
  const op = await tx.db
    .selectFrom('platform.operator')
    .select(['identity_id'])
    .where('id', '=', input.operatorId)
    .forUpdate()
    .executeTakeFirst();
  if (!op) throw new OperatorResetRefused('not_found');
  const r = await tx.db
    .updateTable('iam.identity_credential')
    .set({ status: 'revoked', revoked_at: now, revoked_reason: 'reset_by_operator' })
    .where('identity_id', '=', op.identity_id)
    .where('status', 'in', ['pending', 'active'])
    .executeTakeFirst();
  await tx.db
    .updateTable('platform.operator_session')
    .set({ ended_at: now, end_reason: 'factor_reset' })
    .where('operator_id', '=', input.operatorId)
    .where('ended_at', 'is', null)
    .execute();
  // M17-23: a reset means the authenticator may be in the wrong hands: its CRM windows end too
  await endViewsOfOperator(tx, input.operatorId, now);
  return { credentialsRevoked: Number(r.numUpdatedRows) };
}

/**
 * The break-glass reset (orchestrator decision 2026-12-26, under PADR-102 point 12): the terminal command
 * tools/ops/reset-operator-factor.ts resets ONE operator's authenticator when nobody can do it from the console, also when
 * that operator is the only owner. Same trust as the bootstrap (database and identity keys on an operations host); never
 * reachable over HTTP. In ONE platform transaction: every pending or active authenticator of the operator's crm-ops
 * identity is revoked, every live console session ends (factor_reset), and one activity-log row is written (the operator
 * itself as the subject, since the log names an operator). The next sign-in enrols a new app. An unknown address and a
 * disabled operator are refused the same way (`refused`), and nothing changes. `dryRun` checks and changes nothing.
 */
export async function resetOperatorFactorBreakGlass(
  db: Database,
  keys: IdentityKeys,
  input: { email: string; reasonCode: string; ticket: string; correlationId: string; dryRun: boolean },
  clock: Clock,
): Promise<
  | { status: 'refused' }
  | { status: 'would_reset'; operatorId: string; credentialsRevoked: number; sessionsEnded: number }
  | {
      status: 'reset';
      operatorId: string;
      credentialsRevoked: number;
      sessionsEnded: number;
      /** the operator's address, for the notice after the commit only: never print or log it */
      notify: string | null;
    }
> {
  if (!CODE.test(input.reasonCode))
    throw new OperatorActionInputError('reason must be a short lower-case code');
  if (!TICKET.test(input.ticket)) throw new OperatorActionInputError('ticket must look like OPS-1234');
  const hash = operatorEmailHash(keys, normalizeEmail(input.email));
  const now = clock.now();
  return db.withPlatform(async (tx) => {
    const op = await tx.db
      .selectFrom('platform.operator')
      .select(['id', 'identity_id', 'role', 'state', 'email_ciphertext'])
      .where('email_hash', '=', hash)
      .forUpdate()
      .executeTakeFirst();
    if (!op || op.state === 'disabled') return { status: 'refused' } as const;
    if (input.dryRun) {
      const creds = await tx.db
        .selectFrom('iam.identity_credential')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('identity_id', '=', op.identity_id)
        .where('status', 'in', ['pending', 'active'])
        .executeTakeFirstOrThrow();
      const live = await tx.db
        .selectFrom('platform.operator_session')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('operator_id', '=', op.id)
        .where('ended_at', 'is', null)
        .executeTakeFirstOrThrow();
      return {
        status: 'would_reset',
        operatorId: op.id,
        credentialsRevoked: Number(creds.n),
        sessionsEnded: Number(live.n),
      } as const;
    }
    const revoked = await tx.db
      .updateTable('iam.identity_credential')
      .set({ status: 'revoked', revoked_at: now, revoked_reason: 'break_glass_reset' })
      .where('identity_id', '=', op.identity_id)
      .where('status', 'in', ['pending', 'active'])
      .executeTakeFirst();
    const ended = await tx.db
      .updateTable('platform.operator_session')
      .set({ ended_at: now, end_reason: 'factor_reset' })
      .where('operator_id', '=', op.id)
      .where('ended_at', 'is', null)
      .executeTakeFirst();
    // M17-23: and every read-only window of theirs in the CRM
    await endViewsOfOperator(tx, op.id, now);
    await recordOperatorAction(
      tx,
      {
        operatorId: op.id,
        operatorRole: op.role,
        action: 'operator.factor_reset_break_glass',
        reasonCode: input.reasonCode,
        ticket: input.ticket,
        result: 'done',
        // who ran it: the terminal, never a person in the console (a fixed code; no name, no host)
        resultCode: 'break_glass',
        correlationId: input.correlationId,
      },
      clock,
    );
    let notify: string | null = null;
    try {
      notify = openOperatorEmail(keys, op.id, op.email_ciphertext);
    } catch {
      notify = null; // an address the key cannot open: no notice (the command says so)
    }
    return {
      status: 'reset',
      operatorId: op.id,
      credentialsRevoked: Number(revoked.numUpdatedRows),
      sessionsEnded: Number(ended.numUpdatedRows),
      notify,
    } as const;
  });
}

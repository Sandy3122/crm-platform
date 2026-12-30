// The ONE activity-log helper of ops actions (M17-04, PADR-102 point 7). Every ops action runs through it, so its row in
// platform.operator_action can never be forgotten:
//  * an action on platform tables runs in one `withPlatform` transaction with its 'done' row: both are saved or neither;
//  * an action inside one business runs in `withTenant` (it cannot share a transaction with a platform table: no nested
//    transactions), so an 'attempted' row is written first in its own platform transaction, the action does not run when
//    that write fails, and a second row with the result follows; rows are never updated;
//  * a refused or failed action gets its row too (in its own transaction, since the action's own one rolled back).
// Codes, ids and the platform clock's time only (recordOperatorAction checks every field); never personal data.
import type { Clock } from '../clock/index.ts';
import type { Database, PlatformTx, TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { type OperatorActionResult, type OperatorRole, recordOperatorAction } from './operators.ts';

/** who acts: the signed-in operator, the role they hold now, and the request's correlation id */
export interface OpsActor {
  operatorId: string;
  role: OperatorRole;
  correlationId?: string | undefined;
}

/** what is done: the action code, the business it acts on (none for platform actions), the reason code and ticket */
export interface OpsActionMeta {
  action: string;
  businessId?: string | null;
  reasonCode?: string | null;
  ticket?: string | null;
  /** the founder look's chosen length only */
  durationMinutes?: number | null;
}

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * How a thrown error is logged: an error carrying a `refusalCode` (a short lower-case code; the ops HTTP problems carry one
 * for every 4xx) was a refusal; anything else a failure, logged as `error` (never the message: it may hold data).
 */
function outcomeOf(e: unknown): { result: OperatorActionResult; code: string } {
  const code = (e as { refusalCode?: unknown } | null)?.refusalCode;
  return typeof code === 'string' && CODE.test(code)
    ? { result: 'refused', code }
    : { result: 'failed', code: 'error' };
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const SYSTEM_CODE = /^E[A-Z0-9_]{2,30}$/;
const CLASS_NAME = /^[A-Z][A-Za-z0-9]{1,47}$/;

/**
 * M15-S4: a safe code for WHY an ops step failed, for the log line (`cause_code`). It walks the error's `cause` chain
 * (deepest first: the wrapper says only that a step failed) and gives the first of: an ops refusal code (OpsProblem), a
 * PostgreSQL SQLSTATE as `pg_<code>`, a system code (ECONNREFUSED, ETIMEDOUT, ...) or the error's class name. Never the
 * message text: it can hold an address or a name. 'error' when nothing safe is found.
 */
export function causeCodeOf(e: unknown): string {
  const chain: object[] = [];
  let cur: unknown = e;
  while (chain.length < 6 && cur !== null && typeof cur === 'object') {
    chain.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  for (const err of chain.reverse()) {
    const f = err as { refusalCode?: unknown; code?: unknown; severity?: unknown; name?: unknown };
    if (typeof f.refusalCode === 'string' && CODE.test(f.refusalCode)) return f.refusalCode;
    if (typeof f.code === 'string' && typeof f.severity === 'string' && SQLSTATE.test(f.code))
      return `pg_${f.code}`;
    if (typeof f.code === 'string' && SYSTEM_CODE.test(f.code)) return f.code;
    if (typeof f.name === 'string' && f.name !== 'Error' && CLASS_NAME.test(f.name)) return f.name;
  }
  return 'error';
}

async function write(
  tx: PlatformTx,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  result: OperatorActionResult,
  resultCode: string | null,
  correlationId: string,
): Promise<void> {
  await recordOperatorAction(
    tx,
    {
      operatorId: actor.operatorId,
      operatorRole: actor.role,
      action: meta.action,
      businessId: meta.businessId ?? null,
      reasonCode: meta.reasonCode ?? null,
      ticket: meta.ticket ?? null,
      result,
      resultCode,
      correlationId,
      durationMinutes: meta.durationMinutes ?? null,
    },
    clock,
  );
}

/** A refused action's row (the ops permission point's refusals, and refusals before any work), in its own transaction. */
export async function recordOpsRefusal(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  code: string,
): Promise<void> {
  await db.withPlatform((tx) =>
    write(tx, clock, actor, meta, 'refused', code, actor.correlationId ?? uuidv7()),
  );
}

/**
 * M17-08: the dry run of an action (the console's preview), as one 'preview' row in its own transaction: who looked at what
 * an action would do, before doing it. Codes and ids only.
 */
export async function recordOpsPreview(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  code: string | null = null,
): Promise<void> {
  await db.withPlatform((tx) =>
    write(tx, clock, actor, meta, 'preview', code, actor.correlationId ?? uuidv7()),
  );
}

/**
 * An ops action on platform tables: `fn` and its 'done' row in ONE platform transaction. When `fn` throws, nothing of it
 * is kept, a 'refused' or 'failed' row is written in a transaction of its own, and the error is thrown on.
 */
export async function runPlatformAction<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const correlationId = actor.correlationId ?? uuidv7();
  try {
    return await db.withPlatform(async (tx) => {
      const out = await fn(tx);
      await write(tx, clock, actor, meta, 'done', null, correlationId);
      return out;
    });
  } catch (e) {
    const { result, code } = outcomeOf(e);
    await db.withPlatform((tx) => write(tx, clock, actor, meta, result, code, correlationId));
    throw e;
  }
}

/** The 'attempted' row could not be written: the action did not run. */
export class OpsLogUnavailable extends Error {
  constructor() {
    super('the activity log could not be written; the action did not run');
  }
}

/**
 * An ops action inside one business (`withTenant` with that business as the context): the 'attempted' row first, in its
 * own platform transaction (the action does not run when it cannot be written), then the action, then a row with its
 * result ('done', or 'refused' / 'failed' when it threw). Both rows carry the same correlation id.
 */
export async function runBusinessAction<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta & { businessId: string },
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  return runBusinessSteps(db, clock, actor, meta, () => db.withTenant(meta.businessId, fn));
}

/**
 * M17-07: the same rows as runBusinessAction for an action that runs several transactions of its own (making a business:
 * the provisioning role, then the tenant, then the plan), so it cannot be handed one `withTenant`. The business id is
 * known first (the caller chooses it), so the 'attempted' row names it even before the business exists.
 */
export function runBusinessSteps<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta & { businessId: string },
  fn: () => Promise<T>,
): Promise<T> {
  return runSteps(db, clock, actor, meta, fn);
}

/**
 * M17-08: the same rows for a platform action whose write runs as another role than the application role (the plan
 * editor writes the catalogue as the provisioning role), so the write and the log row cannot share one transaction.
 */
export function runPlatformSteps<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  fn: () => Promise<T>,
): Promise<T> {
  return runSteps(db, clock, actor, meta, fn);
}

async function runSteps<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  fn: () => Promise<T>,
): Promise<T> {
  const correlationId = actor.correlationId ?? uuidv7();
  try {
    await db.withPlatform((tx) => write(tx, clock, actor, meta, 'attempted', null, correlationId));
  } catch {
    throw new OpsLogUnavailable();
  }
  let out: T;
  try {
    out = await fn();
  } catch (e) {
    const { result, code } = outcomeOf(e);
    await db.withPlatform((tx) => write(tx, clock, actor, meta, result, code, correlationId));
    throw e;
  }
  await db.withPlatform((tx) => write(tx, clock, actor, meta, 'done', null, correlationId));
  return out;
}

/**
 * M17-15: an ops action that runs in several transactions of its own across the businesses a person belongs to (sign a staff
 * user out everywhere, block their sign-in, reset their second factor through the command's own function), so it can be
 * handed neither one `withPlatform` nor one `withTenant`. The same rows as runBusinessAction: 'attempted' first (the work
 * does not run when it cannot be written), then 'done', or 'refused' / 'failed' when the work threw. No business id: the
 * action names a person, and the businesses' own audit rows say where it reached.
 */
export async function runAcrossBusinesses<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  fn: () => Promise<T>,
): Promise<T> {
  const correlationId = actor.correlationId ?? uuidv7();
  try {
    await db.withPlatform((tx) => write(tx, clock, actor, meta, 'attempted', null, correlationId));
  } catch {
    throw new OpsLogUnavailable();
  }
  let out: T;
  try {
    out = await fn();
  } catch (e) {
    const { result, code } = outcomeOf(e);
    await db.withPlatform((tx) => write(tx, clock, actor, meta, result, code, correlationId));
    throw e;
  }
  await db.withPlatform((tx) => write(tx, clock, actor, meta, 'done', null, correlationId));
  return out;
}

/**
 * M17-20: an ops action that opens its own transactions (a maintenance job over one or many businesses, a mail send), so it
 * cannot share one with its log row: the 'attempted' row first (the action does not run without it), then the action, then a
 * row with its result ('done', or 'refused' / 'failed' when it threw), as `runBusinessAction` does for one business. A job
 * over many businesses that finished but where some businesses failed (`incomplete` answers true) is logged 'failed' with the
 * code 'incomplete', never 'done'.
 */
export async function runLoggedAction<T>(
  db: Database,
  clock: Clock,
  actor: OpsActor,
  meta: OpsActionMeta,
  fn: () => Promise<T>,
  incomplete?: (out: T) => boolean,
): Promise<T> {
  const correlationId = actor.correlationId ?? uuidv7();
  try {
    await db.withPlatform((tx) => write(tx, clock, actor, meta, 'attempted', null, correlationId));
  } catch {
    throw new OpsLogUnavailable();
  }
  let out: T;
  try {
    out = await fn();
  } catch (e) {
    const { result, code } = outcomeOf(e);
    await db.withPlatform((tx) => write(tx, clock, actor, meta, result, code, correlationId));
    throw e;
  }
  const partial = incomplete?.(out) === true;
  await db.withPlatform((tx) =>
    write(tx, clock, actor, meta, partial ? 'failed' : 'done', partial ? 'incomplete' : null, correlationId),
  );
  return out;
}

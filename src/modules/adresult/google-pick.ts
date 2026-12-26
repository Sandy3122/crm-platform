// M16-14c (outline m16-14c, option B): "Sign in, then pick from lists". A "Pick from a list" sign-in has no account numbers; its
// return keeps Google's new refresh token for the person to pick (GOOGLE_PICK_MS, 30 minutes from the use), on the sign-in row
// (adresult.google_sign_in.secret_ref, 99 when joined). Never the token in a row, a log, an audit row, an error or an answer.
//
// The secret of a pick goes for sure:
//   * reserve, then store (12b-1): the reference is written in the update that uses the sign-in, committed BEFORE the token is
//     stored; a crash in between leaves a row naming nothing, never a secret no row names. Every secret carries the business's tag
//     (putAt with the tenant), so the offboarding's removeAllOf finds it too.
//   * ended early (a new sign-in, cancel, the Google connection removed, the pick saved, another pick of the business): the
//     secret is removed at once (`endGooglePicks`); the row stays until the 30 minutes are over, so a token stored late is found.
//   * at the end of the 30 minutes: the work kind adresult.google_pick_end (queued in the same transaction as the use; it runs in
//     maintenance, while suspended and offboarding, so a restore, a move or a suspension cannot hold it) removes the secret, then
//     the row. The hourly clean-up does the same for any it missed (`finishGooglePicks`); the offboarding removes all at once.
//   * meanwhile a pick is used only by the person and session that made it, while the business is open (not suspended, not in
//     maintenance, not moved) and not restored since (`openGooglePick`).
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { newSecretRef, SecretError, type SecretRef, type SecretStore } from '../../platform/secrets/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { AD_CONNECTION_STORE_DEADLINE_MS, type ConnectionRun } from './connections.ts';

export const GOOGLE_PICK_MS = 30 * 60_000;
/** the secret store purpose of a pick's refresh token (the migration's check names it) */
export const GOOGLE_PICK_SECRET_PURPOSE = 'google_ads_pick';
export const GOOGLE_PICK_END_KIND = 'ad_results.google_pick_end';
/** the row goes this long after the 30 minutes: every putAt has ended by then (its own deadline is one minute) */
const LATE_PUT_MS = 2 * AD_CONNECTION_STORE_DEADLINE_MS;

/** A new reference for the pick a sign-in may become (only a sign-in without numbers keeps it). */
export const newPickRef = (): SecretRef => newSecretRef(GOOGLE_PICK_SECRET_PURPOSE);

/**
 * In the transaction that used a "Pick from a list" sign-in: every other open pick of the business ends now (one pick at a time;
 * the caller removes their secrets after the commit), and the end of this one is queued for its 30 minutes.
 */
export async function beginGooglePick(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  pick: { id: string; correlationId: string },
): Promise<SecretRef[]> {
  const now = clock.now();
  const others = await endOpenPicksIn(tx, now, { except: pick.id });
  await enqueue(tx, registry, clock, {
    kind: GOOGLE_PICK_END_KIND,
    correlationId: pick.correlationId,
    refType: 'google_sign_in',
    refId: pick.id,
    dedupeKey: `google_pick_end:${pick.id}`,
    notBefore: new Date(now.getTime() + GOOGLE_PICK_MS + LATE_PUT_MS),
  });
  return others;
}

/** Ends the open picks of the business (all, or one person's), in the caller's transaction; answers their references. */
export async function endOpenPicksIn(
  tx: TenantTx,
  now: Date,
  o: { except?: string; id?: string; memberId?: string } = {},
): Promise<SecretRef[]> {
  let q = tx.db
    .updateTable('adresult.google_sign_in')
    .set({ pick_ended_at: now })
    .where('secret_ref', 'is not', null)
    .where('pick_ended_at', 'is', null);
  if (o.except) q = q.where('id', '!=', o.except);
  if (o.id) q = q.where('id', '=', o.id);
  if (o.memberId) q = q.where('member_id', '=', o.memberId);
  const rows = await q.returning('secret_ref').execute();
  return rows.map((r) => r.secret_ref as SecretRef);
}

/**
 * Removes the business's secrets; one that is already gone is fine. Any other failure is thrown (the row still names it: tried
 * again later), also a secret of another business or deployment (M15: those codes are never "gone").
 */
export async function removePickSecrets(
  secrets: Pick<SecretStore, 'remove'>,
  refs: readonly SecretRef[],
  tenantId: string,
): Promise<void> {
  let failed: unknown;
  for (const ref of refs) {
    try {
      await secrets.remove(ref, tenantId);
    } catch (e) {
      if (!(e instanceof SecretError && e.code === 'not_found')) failed = e;
    }
  }
  if (failed) throw failed;
}

/** Ends the open picks (early) and removes their secrets now; the rows go after their 30 minutes. */
export async function endGooglePicks(
  d: { run: ConnectionRun; secrets: Pick<SecretStore, 'remove'>; clock: Clock },
  o: { id?: string; memberId?: string } = {},
): Promise<void> {
  const { refs, tenantId } = await d.run(async (tx) => ({
    refs: await endOpenPicksIn(tx, d.clock.now(), o),
    tenantId: tx.tenantId,
  }));
  await removePickSecrets(d.secrets, refs, tenantId);
}

/**
 * Outside every transaction: the token to the reserved reference, then the row is checked again. A pick that was ended meanwhile
 * (another pick, a cancel) gets its secret removed again, and nothing is kept (false).
 */
export async function storeGooglePickToken(
  d: { tenantId: string; run: ConnectionRun; secrets: Pick<SecretStore, 'putAt' | 'remove'>; clock: Clock },
  pick: { id: string; secretRef: SecretRef },
  token: string,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), AD_CONNECTION_STORE_DEADLINE_MS);
    timer.unref?.();
  });
  const stored = await Promise.race([
    d.secrets.putAt(d.tenantId, pick.secretRef, token).then(
      () => true,
      () => false,
    ),
    late,
  ]).finally(() => clearTimeout(timer));
  const stands = await d.run(async (tx) => {
    const r = await tx.db
      .selectFrom('adresult.google_sign_in')
      .select('id')
      .where('id', '=', pick.id)
      .where('secret_ref', '=', pick.secretRef)
      .where('pick_ended_at', 'is', null)
      .executeTakeFirst();
    return r !== undefined;
  });
  if (stored && stands) return true;
  await d.run((tx) => endOpenPicksIn(tx, d.clock.now(), { id: pick.id })).catch(() => undefined);
  await removePickSecrets(d.secrets, [pick.secretRef], d.tenantId).catch(() => undefined);
  return false;
}

/**
 * The open pick of this person and session, when the business may still use it (not restored since); the business's standing
 * itself (suspended, maintenance, moved) is the route's `open` check in the same transaction.
 */
export async function openGooglePick(
  tx: TenantTx,
  now: Date,
  who: { memberId: string; sessionRef: Buffer },
): Promise<{ id: string; secretRef: SecretRef } | undefined> {
  const r = await tx.db
    .selectFrom('adresult.google_sign_in')
    .select(['id', 'secret_ref', 'used_at'])
    .where('member_id', '=', who.memberId)
    .where('session_ref', '=', who.sessionRef)
    .where('secret_ref', 'is not', null)
    .where('pick_ended_at', 'is', null)
    .where('used_at', '>', new Date(now.getTime() - GOOGLE_PICK_MS))
    .orderBy('used_at', 'desc')
    .executeTakeFirst();
  if (!r?.secret_ref || !r.used_at) return undefined;
  const { lastRestoreAt } = await tenantOpenIn(tx);
  if (lastRestoreAt && lastRestoreAt.getTime() >= new Date(r.used_at).getTime()) return undefined;
  return { id: r.id, secretRef: r.secret_ref as SecretRef };
}

/**
 * The end of picks: their secrets are removed, then their references emptied, then their rows deleted. `all` (offboarding): every pick now. Otherwise only the
 * picks whose 30 minutes (and the late-put margin) are over, or the one row `id` (the work item, which runs after them).
 */
export async function finishGooglePicks(
  d: { run: ConnectionRun; secrets: Pick<SecretStore, 'remove'>; clock: Clock },
  o: { all?: boolean; id?: string } = {},
): Promise<number> {
  const cut = new Date(d.clock.now().getTime() - GOOGLE_PICK_MS - LATE_PUT_MS);
  const { rows, tenantId } = await d.run(async (tx) => {
    let q = tx.db
      .selectFrom('adresult.google_sign_in')
      .select(['id', 'secret_ref'])
      .where('secret_ref', 'is not', null);
    if (o.id) q = q.where('id', '=', o.id);
    if (!o.all) q = q.where('used_at', '<=', cut);
    return { rows: await q.orderBy('id').execute(), tenantId: tx.tenantId };
  });
  // in this order, each its own step (the database refuses to delete a row that still names a secret): a crash after the first
  // leaves the reference, removed again next time (gone is fine); after the second, a row naming nothing, which the 10-minute purge
  // or the next run deletes
  for (const row of rows) {
    const ref = row.secret_ref as SecretRef;
    await removePickSecrets(d.secrets, [ref], tenantId);
    await d.run((tx) =>
      tx.db
        .updateTable('adresult.google_sign_in')
        .set({ secret_ref: null })
        .where('id', '=', row.id)
        .where('secret_ref', '=', ref)
        .execute(),
    );
    await d.run((tx) =>
      tx.db
        .deleteFrom('adresult.google_sign_in')
        .where('id', '=', row.id)
        .where('secret_ref', 'is', null)
        .execute(),
    );
  }
  return rows.length;
}

/** The end of one pick after its 30 minutes: secret first, then the row. Queued by `beginGooglePick`. */
export function googlePickEndKind(deps: {
  clock: Clock;
  secrets?: Pick<SecretStore, 'remove'> | undefined;
}): WorkKind {
  return {
    name: GOOGLE_PICK_END_KIND,
    pool: 'd',
    priority: 2,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a refresh token must not outlive its pick' },
    // it only removes our own secret and the row naming it: it must run whatever the business's state (a restore, a move, a
    // suspension or the offboarding may come while a pick is open)
    pause: { maintenance: 'run', suspended: 'run', offboarding: 'run', besideExport: 'harmless' },
    retry: { maxAttempts: 12, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      if (!refId) return { status: 'dead', errorCode: 'bad_work_item' };
      if (!deps.secrets) return { status: 'retry', errorCode: 'secrets_unavailable' };
      const secrets = deps.secrets;
      const run: ConnectionRun = (fn) => ctx.inTenant(fn);
      try {
        await finishGooglePicks({ run, secrets, clock: deps.clock }, { id: refId, all: true });
      } catch {
        return { status: 'retry', errorCode: 'secret_not_removed' };
      }
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    },
  };
}

// M16-14a part 2 (outline m16-14a2, sections 1 and 2): a Google sign-in in progress, adresult.google_sign_in (C0, 000093). A row
// lives 10 minutes and holds only hashes: of the state Google sends back, and of the session that started it, with the member and
// the two account numbers chosen. Never the state, the code, the verifier or a token: those are in no row, log, audit row, error or
// address of ours.
//   startGoogleSignIn(tx, now, input)       the sign-in's row, in the caller's transaction: ended rows go, at most
//                                           AD_GOOGLE_SIGN_INS_OPEN open ones per business (the oldest goes), created_at and
//                                           expires_at from the platform clock (the table's default now() is never used)
//   useGoogleSignIn(tx, now, answer)        the ONE update that uses a sign-in: this state, unused, not expired, this member, this
//                                           session. Two answers at once: the row lock makes the second see it used (undefined).
//                                           It gives back what the start saw (`seen`, 000097): the swap replaces only that
//                                           connection at that version (activateAdConnection `replaces`), else the sign-in fails
// The second factor is asked at the start only, not again at the return: accepted (one session, 10 minutes, the state bound to it).
//   finishGoogleSignIn(d, reserved, input)  outside every transaction: the code is exchanged once, the refresh token is kept at
//                                           the reserved reference; anything else ends the row being made and keeps nothing
import { createHash } from 'node:crypto';
import type { Concealed, GoogleOAuthClient } from '../../platform/adresults/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { SecretRef } from '../../platform/secrets/index.ts';
import {
  AD_GOOGLE_SIGN_INS_OPEN,
  AdConnectionNotStored,
  type ConnectionDeps,
  endAdConnectionBeingMade,
  purgeGoogleSignIns,
  storeAdConnectionToken,
} from './connections.ts';

/** How long a sign-in may take, from the address to Google's answer (the table allows at most 10 minutes). */
export const GOOGLE_SIGN_IN_MS = 600_000;

/** SHA-256 of a state or a session id: what the row keeps in its place. */
export const signInHash = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export interface GoogleSignInInput {
  /** SHA-256 of the state */
  stateHash: Buffer;
  /** the Membership that started it */
  memberId: string;
  /** SHA-256 of the session row's id (never the cookie) */
  sessionRef: Buffer;
  /** null: a "Pick from a list" sign-in (M16-14c), whose numbers are picked after the return */
  accountId: string | null;
  loginAccountId: string | null;
  /** M16-14a part 2 (000097): the Google connection shown at the start and its version; null: none was shown */
  seen: { id: string; version: number } | null;
}

export async function startGoogleSignIn(tx: TenantTx, now: Date, i: GoogleSignInInput): Promise<void> {
  await purgeGoogleSignIns(tx, now);
  // a pick that holds a secret is not an open sign-in: it goes only through google-pick.ts (secret first, then the row)
  const open = await tx.db
    .selectFrom('adresult.google_sign_in')
    .select('id')
    .where('secret_ref', 'is', null)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const over = open.slice(AD_GOOGLE_SIGN_INS_OPEN - 1).map((r) => r.id);
  if (over.length > 0) await tx.db.deleteFrom('adresult.google_sign_in').where('id', 'in', over).execute();
  await tx.db
    .insertInto('adresult.google_sign_in')
    .values({
      state_hash: i.stateHash,
      member_id: i.memberId,
      session_ref: i.sessionRef,
      account_id: i.accountId,
      login_account_id: i.loginAccountId,
      seen_connection_id: i.seen?.id ?? null,
      seen_version: i.seen?.version ?? null,
      created_at: now,
      expires_at: new Date(now.getTime() + GOOGLE_SIGN_IN_MS),
    })
    .execute();
}

export async function useGoogleSignIn(
  tx: TenantTx,
  now: Date,
  a: {
    stateHash: Buffer;
    memberId: string;
    sessionRef: Buffer;
    /** M16-14c: the reference a "Pick from a list" sign-in (one without numbers) keeps, written in this same update */
    pickRef?: SecretRef | undefined;
  },
): Promise<
  | { accountId: string; loginAccountId: string | null; seen: { id: string; version: number } | null }
  | { pick: { id: string; secretRef: SecretRef } }
  | undefined
> {
  const ref = a.pickRef ?? null;
  const r = await tx.db
    .updateTable('adresult.google_sign_in')
    .set({
      used_at: now,
      secret_ref: sql<string | null>`case when account_id is null then ${ref}::text else null end`,
    })
    .where('state_hash', '=', a.stateHash)
    .where('used_at', 'is', null)
    .where('expires_at', '>', now)
    .where('member_id', '=', a.memberId)
    .where('session_ref', '=', a.sessionRef)
    .returning(['id', 'account_id', 'login_account_id', 'seen_connection_id', 'seen_version', 'secret_ref'])
    .executeTakeFirst();
  if (r && r.account_id === null && r.secret_ref)
    return { pick: { id: r.id, secretRef: r.secret_ref as SecretRef } };
  if (!r?.account_id) return undefined;
  const seen =
    r.seen_connection_id !== null && r.seen_version !== null
      ? { id: r.seen_connection_id, version: r.seen_version }
      : null;
  return { accountId: r.account_id, loginAccountId: r.login_account_id, seen };
}

/**
 * Outside every transaction (the caller committed the row being made): the code once, then the refresh token to the reserved
 * reference. `failed` for every other answer of Google (scope missing included, or the wider Google Ads scope) or a token that could not be kept: the row being
 * made is ended and nothing is stored. The access token of the exchange is dropped here.
 */
export async function finishGoogleSignIn(
  d: Pick<ConnectionDeps, 'tenantId' | 'run' | 'secrets' | 'clock'> & {
    client: Pick<GoogleOAuthClient, 'exchange'>;
  },
  reserved: { id: string; secretRef: SecretRef },
  input: { code: string; verifier: Concealed },
): Promise<'stored' | 'failed'> {
  const answer = await d.client.exchange(input).catch(() => undefined);
  // M16-14c: a sign-in that typed its numbers asked for Data Manager only; a token that also carries the Google Ads access is not
  // kept (that access comes only through "Pick from a list", which the person chose)
  if (answer?.kind !== 'connected' || answer.grantsAdwords) {
    await d.run((tx) => endAdConnectionBeingMade(tx, d.clock, reserved.id)).catch(() => undefined);
    return 'failed';
  }
  try {
    await storeAdConnectionToken(d, reserved, answer.refreshToken.expose());
  } catch (e) {
    if (!(e instanceof AdConnectionNotStored)) throw e;
    await d.run((tx) => endAdConnectionBeingMade(tx, d.clock, reserved.id)).catch(() => undefined);
    return 'failed';
  }
  return 'stored';
}

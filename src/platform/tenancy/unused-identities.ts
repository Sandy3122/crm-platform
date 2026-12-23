// M12-09 (PADR-031, 039, 071): after a clinic is deleted, removes the sign-ins of its people that nothing else uses: the
// identity with its address, second factors and passkey challenges. An operator's command (tools/ops/offboard-tenant.ts).
//
// The work list is the sign-in links to the deleted clinic, so a stopped run is simply run again: what is left is what is
// still to do. One transaction per person: the dead link goes, and the identity with it when no other link is left. What
// keeps a sign-in is the database, not this file (migration of M12-09): a Membership in any clinic (active or removed, so
// also an open invite or a session), an operator access request, a link saved at the same moment and a code request are
// foreign keys that stop the delete, also where this role cannot see them; an operator's identity is refused by a trigger.
// Then the whole transaction is undone and the person is kept. Ids and counts only, never an address.
import { type Clock, systemClock } from '../clock/index.ts';
import { type Database, isRetryableConflict, sql } from '../db/index.ts';
import { LOCAL_ISSUER } from '../identity/index.ts';
import {
  checkActor,
  hasOpenHold,
  type OffboardingActor,
  OffboardingRefused,
  offboardingStatus,
  recordEvent,
} from './offboarding.ts';

const PAGE = 200;
/** the foreign keys that stop a removal only for a while; every other one (Membership, access request) stays */
const PASSING = new Set(['login_challenge_identity_id_fkey', 'identity_tenant_identity_id_fkey']);

export interface UnusedIdentities {
  /** people with a sign-in link to the deleted clinic when the run began */
  candidates: number;
  /** removed (a dry run: would be removed, at most: a Membership elsewhere without a link shows only when trying) */
  removed: number;
  /** also linked to another clinic: kept, only the link to the deleted clinic goes */
  otherClinic: number;
  /** kept for good: a Membership (also a removed one) or an operator access request in another clinic names them */
  memberElsewhere: number;
  /** kept for now: a sign-in code that still runs, or a link saved at the same moment; run again later */
  busy: number;
  /** not an e-mail sign-in: never touched */
  notEmail: number;
}

interface Candidate {
  id: string;
  local: boolean;
  elsewhere: boolean;
}

/** One page of the people linked to the deleted clinic, in id order. */
async function page(db: Database, tenantId: string, after: string | null): Promise<Candidate[]> {
  return db.withIdentityRemover(tenantId, async (tx) => {
    const r = await sql<Candidate>`
      select l.identity_id as id, i.issuer = ${LOCAL_ISSUER} as local,
             exists (select 1 from iam.identity_tenant o
                      where o.identity_id = l.identity_id and o.sign_in_tenant <> l.sign_in_tenant) as elsewhere
        from iam.identity_tenant l join iam.identity i on i.id = l.identity_id
       where l.sign_in_tenant = ${tenantId} and (${after}::uuid is null or l.identity_id > ${after}::uuid)
       order by l.identity_id limit ${PAGE}`.execute(tx.db);
    return r.rows;
  });
}

/** Removes one person's link to the deleted clinic, and the identity when no other link is left. */
async function removeOne(
  db: Database,
  tenantId: string,
  id: string,
): Promise<'removed' | 'otherClinic' | 'memberElsewhere' | 'busy'> {
  try {
    return await db.withIdentityRemover(tenantId, async (tx) => {
      await sql`delete from iam.identity_tenant where identity_id = ${id} and sign_in_tenant = ${tenantId}`.execute(
        tx.db,
      );
      const r = await sql`
        delete from iam.identity i
         where i.id = ${id} and i.issuer = ${LOCAL_ISSUER}
           and not exists (select 1 from iam.identity_tenant l where l.identity_id = i.id)`.execute(tx.db);
      return r.numAffectedRows === 1n ? 'removed' : 'otherClinic';
    });
  } catch (e) {
    // a foreign key says it is in use, or another transaction won: nothing of this person was changed
    if (isRetryableConflict(e)) return 'busy';
    const { code, constraint } = e as { code?: unknown; constraint?: unknown };
    if (code === '23503') return PASSING.has(String(constraint)) ? 'busy' : 'memberElsewhere';
    throw e;
  }
}

/**
 * Removes (or with `dryRun` only counts) the unused sign-ins of a deleted clinic. Refused for a clinic that is not deleted
 * (`out_of_order`) and while it has an open retention hold. Safe to run again; with nobody left it writes nothing.
 */
export async function removeUnusedIdentities(
  db: Database,
  a: OffboardingActor & {
    dryRun?: boolean;
    /** tests only: throw after this many people (a crash half way through) */
    faultAfter?: number;
  },
): Promise<UnusedIdentities> {
  checkActor(a);
  const clock: Clock = a.clock ?? systemClock;
  const s = await offboardingStatus(db, a.tenantId);
  if (!s) throw new OffboardingRefused('unknown_tenant');
  if (s.state !== 'deleted') throw new OffboardingRefused('out_of_order');
  if (await hasOpenHold(db, a.tenantId)) throw new OffboardingRefused('retention_hold');

  const people: Candidate[] = [];
  for (;;) {
    const next = await page(db, a.tenantId, people.at(-1)?.id ?? null);
    people.push(...next);
    if (next.length < PAGE) break;
  }
  const out: UnusedIdentities = {
    candidates: people.length,
    removed: 0,
    otherClinic: 0,
    memberElsewhere: 0,
    busy: 0,
    notEmail: 0,
  };
  const record = (action: string, data: object) =>
    db.withProvisioner(a.tenantId, (tx) =>
      recordEvent(tx, { at: clock.now(), step: 5, action, operator: a.operator, ticket: a.ticket, data }),
    );
  if (people.length > 0 && !a.dryRun)
    await record('offboarding.identity_removal_started', { candidates: people.length });

  let done = 0;
  for (const p of people) {
    if (!p.local) out.notEmail++;
    else if (a.dryRun) out[p.elsewhere ? 'otherClinic' : 'removed']++;
    else {
      if (a.faultAfter !== undefined && done >= a.faultAfter)
        throw new Error('unused sign-ins: injected fault');
      if (!p.elsewhere) await dropExpiredCodes(db, p.id, clock.now());
      out[await removeOne(db, a.tenantId, p.id)]++;
      done++;
    }
  }
  if (people.length > 0 && !a.dryRun)
    await record('offboarding.identities_removed', {
      removed: out.removed,
      other_clinic: out.otherClinic,
      member_elsewhere: out.memberElsewhere,
      busy: out.busy,
      not_email: out.notEmail,
    });
  return out;
}

/**
 * Codes past their end would keep the sign-in for up to a day (they are swept on the next code request). Only expired ones:
 * a used one that has not expired must stay, because it voids the older codes.
 */
const dropExpiredCodes = (db: Database, identityId: string, now: Date) =>
  db.withPlatform(({ db: tx }) =>
    tx
      .deleteFrom('iam.login_challenge')
      .where('identity_id', '=', identityId)
      .where('expires_at', '<=', now)
      .execute(),
  );

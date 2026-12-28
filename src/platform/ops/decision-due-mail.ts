// M17-09 (PADR-102, PADR-031, PADR-097 point 6): the daily "Needs a decision" mail to our active owners. The worker's hourly
// scheduler calls it (src/app/worker.ts); it is not a work kind because work items belong to one business and this mail is
// platform-wide. It goes once a day however many worker copies run: the copy that claims the day's row in
// platform.ops_daily_mail sends (a try holds the row for 50 minutes; at most 3 tries a day; at least once, so a crash
// between the send and the mark may send it twice). The list is the decision-due command's own (`listDecisionDue`);
// the mail carries counts and the console's link only, never a business's name or id. It reads; it never changes a
// business: nothing happens by itself on day 30.
import { listDecisionDue } from '../billing/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import type { IdentityKeys } from '../identity/index.ts';
import type { Mailer } from '../mail/index.ts';
import { openOperatorEmail } from './operators.ts';

export const DECISION_DUE_MAIL = 'decision_due';
const MAX_TRIES = 3;
const HOLD_MS = 50 * 60_000;

export type DecisionDueMailOutcome =
  /** sent to this many owners */
  | { status: 'sent'; recipients: number }
  /** nobody is decision-due today: no mail, the day is marked done */
  | { status: 'nothing' }
  /** another copy has the day, or it is done, or its tries are used up */
  | { status: 'skipped' };

export interface DecisionDueMailDeps {
  db: Database;
  clock: Clock;
  mailer: Mailer;
  /** the identity keys that open an operator's sealed address */
  keys: IdentityKeys;
  /** the operator console's origin (https://ops.example), the mail links to its home page */
  consoleOrigin: string;
}

/** Claims today's row: true when this copy may send now. */
async function claim(db: Database, day: string, now: Date): Promise<boolean> {
  return db.withPlatform(async ({ db: tx }) => {
    await sql`insert into platform.ops_daily_mail (kind, day) values (${DECISION_DUE_MAIL}, ${day}::date)
              on conflict (kind, day) do nothing`.execute(tx);
    const r = await sql<{ tries: number }>`
      update platform.ops_daily_mail set tries = tries + 1, tried_at = ${now}
       where kind = ${DECISION_DUE_MAIL} and day = ${day}::date and sent_at is null and tries < ${MAX_TRIES}
         and (tried_at is null or tried_at < ${new Date(now.getTime() - HOLD_MS)})
      returning tries`.execute(tx);
    return r.rows.length === 1;
  });
}

async function markSent(db: Database, day: string, now: Date, recipients: number): Promise<void> {
  await db.withPlatform(({ db: tx }) =>
    sql`update platform.ops_daily_mail set sent_at = ${now}, recipients = ${recipients}
         where kind = ${DECISION_DUE_MAIL} and day = ${day}::date`.execute(tx),
  );
}

/**
 * Once a day: when this copy claims the day, the decision-due list's counts go to every ACTIVE owner (an invited or disabled
 * owner, support and billing get nothing). A failed send throws (an event code for the caller); the day is tried again an hour
 * later, up to 3 times.
 */
export async function sendDecisionDueMail(deps: DecisionDueMailDeps): Promise<DecisionDueMailOutcome> {
  const { db, clock, mailer, keys } = deps;
  const now = clock.now();
  const day = now.toISOString().slice(0, 10);
  if (!(await claim(db, day, now))) return { status: 'skipped' };
  const due = await listDecisionDue(db, clock);
  if (due.length === 0) {
    await markSent(db, day, clock.now(), 0);
    return { status: 'nothing' };
  }
  const owners = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('platform.operator')
      .select(['id', 'email_ciphertext'])
      .where('role', '=', 'owner')
      .where('state', '=', 'active')
      .orderBy('id')
      .execute(),
  );
  const link = `${new URL(deps.consoleOrigin).origin}/`;
  const counts = {
    businesses: due.length,
    bundleEnded: due.filter((d) => d.bundleId !== null).length,
    suspensionDue: due.filter((d) => d.decisionDueOn !== null).length,
  };
  for (const o of owners)
    await mailer.sendOpsDecisionDue({
      to: openOperatorEmail(keys, o.id, o.email_ciphertext),
      ...counts,
      link,
    });
  await markSent(db, day, clock.now(), owners.length);
  return { status: 'sent', recipients: owners.length };
}

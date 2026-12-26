// M12-02d: the operator commands that can still write into a clinic in maintenance between the export of a move and the move. The move
// does not refuse such an export (that would add to PADR-100 point 9); it says which command ran and when, so that a person decides.
// Every one of them leaves an audit row in the clinic. Codes and times only.
import { REMINDERS_SET_UP } from '../automation/reminders.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { MOVE_EXPORT_REQUESTED } from './move-export-mark.ts';
import { TENANT_UNITE_READ, UNITE_RESTORE_READ } from './unite-locations.ts';

const HISTORY = 'a new export is not needed: only its line in the history stays behind';
const BY_HAND = 'no export holds this: when the new clinic needs it too, run the command there';
const UNITE = 'the new clinic reads Unite itself in step 5; a Location it cannot read is compared by hand';

/** The audit action of each command. With a note, a new export is not needed. */
const COMMANDS: Readonly<Record<string, { command: string; note?: string }>> = {
  [TENANT_UNITE_READ]: { command: 'read-unite', note: UNITE },
  // a Location's own row: all there is when the command stopped half-way
  [UNITE_RESTORE_READ]: { command: 'read-unite', note: UNITE },
  'security.ip_allowlist.cleared_by_operator': { command: 'clear-ip-allowlist' },
  'operator_access.requested': { command: 'request-operator-access', note: HISTORY },
  // the new clinic sets up its own
  [REMINDERS_SET_UP]: { command: 'set-up-reminders', note: HISTORY },
  'retention.earlier_erasures_cleared': { command: 'clear-erased-messages', note: HISTORY },
  'second_factor.reset_by_operator': { command: 'reset-second-factor', note: HISTORY },
  // M17-15: People in the operator console (sessions and the sign-in block live on the person, not in the export)
  'auth.sessions_ended_by_operator': { command: 'console-people', note: HISTORY },
  'auth.sign_in_blocked_by_operator': { command: 'console-people', note: HISTORY },
  'auth.sign_in_unblocked_by_operator': { command: 'console-people', note: HISTORY },
  'tenant.clinic_phone_set': { command: 'clinic-phone', note: BY_HAND },
  'tenant.plan_set': { command: 'set-plan', note: BY_HAND },
  'billing.bundle_recorded': { command: 'record-bundle', note: BY_HAND },
  'billing.payment_recorded': { command: 'record-bundle', note: BY_HAND },
  'feed.renewed': { command: 'renew-feed', note: HISTORY },
};

export interface CommandAfterExport {
  command: string;
  /** its last row, by the clock of the database */
  at: Date;
  /** why a new export is not needed; null: it is */
  note: string | null;
}

/**
 * Each command once, the earliest first. The ids of the export and of the clinic's own rows are made in time order. The rows a move
 * brought in have ids without an order, but keep the time they had in the old clinic: so the time of the request counts too.
 */
export async function commandsAfterExport(tx: TenantTx, exportId: string): Promise<CommandAfterExport[]> {
  const r = await sql<{ action: string; at: Date }>`
    select action, max(at) as at from platform.audit_log
     where actor_type = 'operator' and id > ${exportId}::uuid
       and at >= (select min(q.at) from platform.audit_log q
                   where q.entity_type = 'tenant' and q.entity_id = ${tx.tenantId} and q.action = ${MOVE_EXPORT_REQUESTED}
                     and q.data ->> 'export_id' = ${exportId})
       and action in (${sql.join(Object.keys(COMMANDS))})
     group by action order by 2`.execute(tx.db);
  const last = new Map<string, CommandAfterExport>();
  for (const { action, at } of r.rows) {
    const c = COMMANDS[action];
    if (!c) continue;
    last.delete(c.command); // a later row of the same command: its place is later too
    last.set(c.command, { command: c.command, at, note: c.note ?? null });
  }
  return [...last.values()];
}

/** For the operator's screen and the ticket. */
export function commandLines(commands: readonly CommandAfterExport[]): string[] {
  if (commands.length === 0) return [];
  const lost = commands.some((c) => c.note === null);
  return [
    `CHECK: ${commands.length} operator command(s) wrote into the old clinic after this export was asked for. What they wrote is not in the export:`,
    ...commands.map((c) => `  ${c.command}  ${c.at.toISOString()}${c.note === null ? '' : `  (${c.note})`}`),
    ...(lost
      ? [
          'Make a new export: if the old clinic is already marked as moved, cancel the move first; then open the old clinic, close it again and run export-for-move. After a cancel: set-up-reminders before that opening, and another new tenant for the next move (runbook 1a).',
        ]
      : []),
  ];
}

// The lines about Meta leads that two operator commands print after a move (M12-02e): ops:move-connections when it connects the Page,
// and ops:tenant-lifecycle when the new tenant is opened. Counts, inbox ids and times only.
import type { LeadsLeft, OpenUntil } from '../../src/platform/restore/leads-left.ts';

export function leadLines(l: LeadsLeft): string[] {
  const out = [
    `leads not in the new tenant yet: ${l.toSweep}. The first sweep brings them, if it is opened now`,
  ];
  if (l.maybeErased > 0)
    out.push(
      `WARNING: ${l.maybeErased} lead(s) have no Inquiry in the old clinic any more: maybe a person who was erased. The first sweep may bring them back: check the new leads after the opening.`,
    );
  if (l.notComing.length > 0)
    out.push(
      `WARNING: ${l.notComing.length} lead(s) of the old clinic are NOT in the new tenant and do NOT come by themselves (made more than 48 hours before an opening now, or in a time when the Page was, or may still have been, another clinic's, or their Page was given up). Get them from Meta by hand. Inbox ids in the old clinic:`,
      ...l.notComing.map((id) => `  ${id}`),
    );
  return out;
}

/** `openUntil` in src/platform/restore/leads-left.ts */
export function openBeforeLine({ openBefore: at, leadsFrom, otherInMove }: OpenUntil, now: Date): string {
  const who = otherInMove
    ? 'a Page was last held by another clinic that is itself being moved, or was moved a short time ago. This tenant connected it at'
    : 'another clinic had a Page until';
  const other = leadsFrom
    ? `\nWARNING: ${who} ${leadsFrom.toISOString()}. Leads made in the gap before that are NOT found by themselves${otherInMove ? ", because they may be the other clinic's" : ''}: get them from Meta by hand.`
    : '';
  const left = at.getTime() - now.getTime();
  const line =
    left > 0
      ? `Open the new tenant before ${at.toISOString()} (${Math.floor(left / 3_600_000)} hours left): Meta leads made in the gap are only found for 48 hours.`
      : `WARNING: the gap began more than 48 hours ago (${at.toISOString()} was the last moment). The first Meta leads made in the gap are NOT found by themselves any more: get them from Meta by hand.`;
  return line + other;
}

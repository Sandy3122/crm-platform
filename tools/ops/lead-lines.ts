// The lines about Meta leads after a move (M12-02e): ops:move-connections prints the counts when it connects the Page, and until when
// the new tenant must be open; ops:tenant-lifecycle prints that too. The leads themselves are named in one place only, the list of the
// opening (src/platform/tenancy/entries-left.ts, openingLines). Counts and times only.
import type { LeadsLeft, LeadsNotHere, OpenUntil } from '../../src/platform/restore/leads-left.ts';

export function leadLines(l: LeadsLeft): string[] {
  const out = [
    `leads not in the new tenant yet: ${l.toSweep}. The first sweep brings them, if it is opened now`,
  ];
  if (l.maybeErased > 0)
    out.push(
      `WARNING: ${l.maybeErased} lead(s) have no Inquiry in the old clinic any more: maybe a person who was erased. The first sweep leaves out only those whose number or e-mail is on record as erased, and brings the others: check the new leads after the opening.`,
    );
  if (l.notComing.length > 0)
    out.push(
      `WARNING: ${l.notComing.length} lead(s) of the old clinic do NOT come by themselves (made more than 48 hours before an opening now, or in a time when the Page was, or may still have been, another clinic's). Type nothing in yet: the dry run of the opening (ops:tenant-lifecycle end-maintenance) names each one.`,
    );
  return out;
}

/** `check-leads`: an hour after the opening. Ids and times only. */
export function notHereLines(r: LeadsNotHere | null): string[] {
  if (r === null)
    return ['This tenant was never opened as the new tenant of a move: there is nothing to compare.'];
  const out = [`opened ${r.openedAt.toISOString()}`];
  for (const page of r.waiting)
    out.push(
      `Page ${page}: NOT YET. Its first sweep since the opening has not succeeded. Type nothing in for it; run this again in an hour. Still so after three hours: look at the Page's connection in the clinic's settings.`,
    );
  if (r.missing.length > 0)
    out.push(
      `${r.missing.length} Meta lead(s) of the old clinic should have come by themselves and did NOT. Enter them by hand:`,
      ...r.missing.map((l) => `  ${l.id}  received ${l.receivedAt.toISOString()}`),
    );
  else
    out.push(
      r.waiting.length > 0
        ? 'The other Pages: nothing is missing.'
        : 'Every Meta lead that should have come by itself is here. Those marked BY HAND at the opening are still yours to enter.',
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

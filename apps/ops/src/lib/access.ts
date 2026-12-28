// The rules the access panels follow (M17-16/17), kept apart from the screens so they are tested on their own. The server
// decides every one of them again; these only keep the screen honest.
import type { FounderLook, SupportGrant } from '@ops/api/access';
import { TICKET } from '@ops/lib/business-form';
import type { OpsRole } from '@ops/nav/menu';

/** Who sees which panel: support access for owner and support, the founder look for owners only (05f section 49). */
export function accessActionsFor(role: OpsRole | undefined): { support: boolean; look: boolean } {
  return { support: role === 'owner' || role === 'support', look: role === 'owner' };
}

export const SUPPORT_MINUTES = [30, 60, 120, 240, 480] as const;
export const SUPPORT_DEFAULT_MINUTES = 120;
/** a look lasts 1 to 8 hours, 2 by default */
export const LOOK_HOURS = [1, 2, 3, 4, 5, 6, 7, 8] as const;
export const LOOK_DEFAULT_HOURS = 2;

/** A grant the signed-in operator may open now: their own, approved, not past its end. */
export function canOpenGrant(g: SupportGrant, now: Date): boolean {
  return g.mine && g.status === 'approved' && g.expiresAt !== null && Date.parse(g.expiresAt) > now.getTime();
}

/** A look that is still open (the server ends a look past its end on the next read; the screen does not wait for that). */
export function isLookOpen(l: FounderLook, now: Date): boolean {
  return l.status === 'open' && Date.parse(l.expiresAt) > now.getTime();
}

/** The field problems of the request form, before anything is sent. */
export function checkWhy(input: { reason: string; ticket: string; code?: string }): Record<string, string> {
  const problems: Record<string, string> = {};
  if (!input.reason) problems.reason = 'required';
  const ticket = input.ticket.trim();
  if (!ticket) problems.ticket = 'required';
  else if (!TICKET.test(ticket)) problems.ticket = 'format';
  if (input.code !== undefined) {
    if (!input.code) problems.code = 'required';
    else if (!/^[0-9]{6}$/.test(input.code)) problems.code = 'format';
  }
  return problems;
}

/**
 * Opens the hand-off in a new window. The window is opened at the click (a window opened after an awaited request is
 * blocked), cut from this page (no opener), then sent to the CRM address once the code is back. Returns false when the
 * browser blocked the window (the caller then offers a link).
 */
export async function openInNewWindow(
  mint: () => Promise<{ url: string }>,
  win: Pick<Window, 'open'> = window,
): Promise<{ opened: true } | { opened: false; url: string }> {
  const w = win.open('', '_blank');
  if (w) w.opener = null;
  try {
    const { url } = await mint();
    if (!w) return { opened: false, url };
    w.location.replace(url);
    return { opened: true };
  } catch (e) {
    w?.close();
    throw e;
  }
}

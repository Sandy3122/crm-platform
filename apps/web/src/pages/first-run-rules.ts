// What the first-run checklist decides (M11-16). Pure functions, no words and no DOM, so the rules are checked in plain
// node (first-run-rules.test.ts). Four steps, each done from a read the app already makes. A read that was refused or
// has not answered is `null`: that step is simply not done, and a refused members read means "not an administrator",
// which hides the whole checklist (permission-omitted: nothing is shown that the person cannot act on).

export type StepId = 'location' | 'staff' | 'whatsapp' | 'message';
export const STEPS: readonly StepId[] = ['location', 'staff', 'whatsapp', 'message'];

export interface Reads {
  /** Locations in this workspace (every workspace has at least one) */
  locations: number | null;
  /** active staff, counted up to 2 (the first one is the administrator who is reading this) */
  members: number | null;
  /** WhatsApp connections that are not removed */
  connections: number | null;
  /** the person opened the Inbox from the checklist: no cheap read says "a first message was sent" */
  inboxOpened: boolean;
}

export function stepsDone(reads: Reads): Record<StepId, boolean> {
  return {
    // every workspace starts with one Location: the step is about adding another
    location: (reads.locations ?? 0) >= 2,
    staff: (reads.members ?? 0) > 1,
    whatsapp: (reads.connections ?? 0) >= 1,
    message: reads.inboxOpened,
  };
}

export type ChecklistView = 'loading' | 'hidden' | 'show';

/**
 * loading: a read the decision needs has not answered. hidden: the person is not an administrator (the members read was
 * refused), they dismissed it, or every step is done. show: otherwise.
 */
export function checklistView(input: {
  pending: boolean;
  admin: boolean;
  dismissed: boolean;
  reads: Reads;
}): ChecklistView {
  if (input.pending) return 'loading';
  if (!input.admin || input.dismissed) return 'hidden';
  const done = stepsDone(input.reads);
  return STEPS.every((s) => done[s]) ? 'hidden' : 'show';
}

/** How many of the four are done, for "2 of 4 done". */
export const doneCount = (reads: Reads): number => {
  const done = stepsDone(reads);
  return STEPS.filter((s) => done[s]).length;
};

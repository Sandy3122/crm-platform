// The safety caps of workflow automation, in one place (PADR-051 `05d` 106-112, as amended by `05e` §12.1 points 1
// and 2; A4 points (e) and (f)). Every number here is a mentor default measured later in the load test (Q-039),
// which is why they are constants in ONE file instead of being spread through the engine.
//
// Platform operations only (PADR-051 `05d` 110): no tenant configuration, no route and no screen changes them. A
// tenant cannot raise its own flood limits, so a runaway workflow in one tenant can never be given more room than
// the platform allows. Changing a number here is a deploy, and the load test is what moves it.
//
// This file imports nothing on purpose: the messaging send path reads the two conversation caps from it, and a
// cycle between messaging and automation would be a boundary violation (`.dependency-cruiser.cjs` no-circular).

export const AUTOMATION_CAPS = {
  /**
   * The fixed hourly cap on one workflow's actions while the workflow is younger than `newWorkflowDays` (no
   * baseline exists yet), and the floor of the cap afterwards (`05e` §12.1 point 1).
   */
  breakerFixedCapPerHour: 200,
  /** After the first days: this many times the highest hourly count of the previous 7 days. */
  breakerBaselineMultiplier: 10,
  /**
   * The soft limit, as a fraction of the hard cap: crossing it warns the tenant admin and platform operations and
   * lets the actions through; reaching the hard cap pauses the workflow. `05e` §12.1 point 1 asks for the alert;
   * the fraction is the mentor default.
   */
  breakerSoftFraction: 0.8,
  /** A workflow this new has no 7-day baseline, so the fixed cap is its limit. */
  newWorkflowDays: 7,
  /**
   * At most this many automated messages per workflow per conversation per hour (`05e` §12.1 point 2). Applies to a
   * MARKETING send only: PADR-088 (accepted 2026-12-03) exempts a transactional send, which is caused by a visit the
   * clinic owns and so cannot loop with an outside bot, and which the hourly rule was dropping for real (two
   * children on one number, two visits in one hour, a visit moved inside the hour). The daily cap still holds.
   */
  perConversationPerHourPerWorkflow: 1,
  /** At most this many automated messages per conversation per day, across every workflow (`05e` §12.1 point 2). */
  perConversationPerDay: 10,
  /**
   * M16-08f (F1): an automated send WITHOUT a booking, counted by the recipient's hashed number (also with no chat yet):
   * at most this many per workflow and number per hour, whatever the category (a lead is made by an outsider, so the
   * reason for PADR-088's exemption does not hold), ...
   */
  perNumberPerHourPerWorkflow: 1,
  /** ... and at most this many automated messages a day per number, booking messages included in the count. */
  perNumberPerDay: 10,
} as const;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** The reason codes a conversation can be flagged with for staff. Fixed codes, never free text, never a name. */
export const CONVERSATION_FLAG_CODES = ['automation_cap_hour', 'automation_cap_day'] as const;
export type ConversationFlagCode = (typeof CONVERSATION_FLAG_CODES)[number];

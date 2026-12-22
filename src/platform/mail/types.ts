// The mail shapes of the one mail helper (PADR-071, 042, 094), apart from index.ts so a sender can implement them
// without importing the helper's index.
export interface LoginCodeMail {
  to: string;
  code: string;
}

/** A staff invite holds the product name and a single-use link; the token is in the link's fragment. */
export interface InviteMail {
  to: string;
  link: string;
}

/**
 * M10-04 (PADR-091 point 4): a security notice that a second factor of the person's account changed. It holds the product
 * name and what changed only: never a secret, a code, a tenant or who did it.
 */
export interface SecondFactorChangedMail {
  to: string;
  change: 'enrolled' | 'removed' | 'reset_by_operator';
}

/**
 * M11-04 (PADR-022, PADR-094): a notice to a tenant's administrators. One method for every such notice: the usage
 * notices now, renewal and lifecycle notices later (new kinds). Facts are codes, numbers and a date only: never the
 * tenant's name, a person, an amount or anything a tenant typed. The mail adds the product name.
 */
export type AdminNoticeKind = 'usage_80' | 'usage_95' | 'usage_100';

export interface AdminNoticeFacts {
  /** the limit's code, e.g. `automation_actions_month` (the mail turns it into words) */
  limit: string;
  /** how much of the limit is used, in whole percent */
  percent: number;
  /** usage_100 only: the UTC day (yyyy-mm-dd) the 7-day grace ends */
  graceEndsOn?: string;
  /** where an administrator sees usage and the plan (the staff web app) */
  link: string;
}

export interface AdminNoticeMail {
  to: string;
  kind: AdminNoticeKind;
  facts: AdminNoticeFacts;
}

export interface Mailer {
  sendLoginCode(mail: LoginCodeMail): Promise<void>;
  sendInvite(mail: InviteMail): Promise<void>;
  /** The security notice for a changed second factor; a failed send is an event code, never an address. */
  sendSecondFactorChanged(mail: SecondFactorChangedMail): Promise<void>;
  /** A notice to an administrator (usage now; renewal and lifecycle later); a failed send is an event code only. */
  sendAdminNotice(mail: AdminNoticeMail): Promise<void>;
}

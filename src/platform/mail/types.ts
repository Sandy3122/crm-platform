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
  /** M17-21: the business the invite is for, for the delivery counts only (never in the mail) */
  businessId?: string;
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
 * notices (M11-04), the renewal reminders (M11-06) and lifecycle notices later (new kinds). Facts are codes, numbers and
 * a date only: never the tenant's name, a person, an amount or anything a tenant typed. The mail adds the product name.
 */
export type UsageNoticeKind = 'usage_80' | 'usage_95' | 'usage_100';
/** M11-06 (PADR-097 point 5): a bundle ends in 30, 7 or 1 days and no following bundle is recorded */
export type RenewalNoticeKind = 'renewal_30' | 'renewal_7' | 'renewal_1';
/** M11-08 (PADR-031): the tenant was suspended or reactivated, or its maintenance ended (a start is not mailed) */
export type LifecycleNoticeKind = 'tenant_suspended' | 'tenant_reactivated' | 'maintenance_ended';
/** M12-13 (PADR-050): what an administrator must know about the webhook endpoints */
export type WebhookNoticeKind =
  | 'webhook_failing'
  | 'webhook_paused'
  | 'webhook_disabled'
  | 'webhook_undelivered'
  | 'webhook_slow'
  | 'webhook_key_lost';
/** M16-11b (PADR-101): what an administrator must know about the results sent to ad platforms (M16-12a adds its own) */
export type AdResultNoticeKind =
  | 'ad_results_rule_off'
  | 'ad_results_access_expired'
  | 'ad_results_blocked'
  | 'ad_results_none_accepted';
/** M17-13 (PADR-097 amendment 1): an automatic renewal charge did not go through (a link only) */
export type PaymentNoticeKind = 'payment_failed';
/** M17-22 (PADR-102): a notice our team wrote in the operator console, to the admins of the businesses it is for */
export type PlatformNoticeKind = 'platform_notice';
export type AdminNoticeKind =
  | PlatformNoticeKind
  | PaymentNoticeKind
  | UsageNoticeKind
  | RenewalNoticeKind
  | LifecycleNoticeKind
  | WebhookNoticeKind
  | AdResultNoticeKind;

export interface UsageNoticeFacts {
  /** the limit's code, e.g. `automation_actions_month` (the mail turns it into words) */
  limit: string;
  /** how much of the limit is used, in whole percent */
  percent: number;
  /** usage_100 only: the UTC day (yyyy-mm-dd) the 7-day grace ends */
  graceEndsOn?: string;
  /** where an administrator sees usage and the plan (the staff web app) */
  link: string;
}

/** M11-06: the end date and a link only (PADR-097 point 5: no tenant name, no amount) */
export interface RenewalNoticeFacts {
  /** the UTC day (yyyy-mm-dd) the bundle ends */
  endsOn: string;
  /** where an administrator sees the bundle and the invoices (the staff web app) */
  link: string;
}

/** M11-08: a link only (no tenant name, no reason, no phone, no person) */
export interface LifecycleNoticeFacts {
  /** where an administrator signs in (the staff web app) */
  link: string;
}

/** M12-13: a link only (no endpoint name, no address, no error text) */
export interface WebhookNoticeFacts {
  /** where an administrator signs in (the staff web app) */
  link: string;
}

/** M16-11b: a link only (no rule, stage, field, event name or platform answer) */
export interface AdResultNoticeFacts {
  /** where an administrator signs in (the staff web app) */
  link: string;
}

/**
 * M17-22: the words OUR team typed in the console (plain text, checked there: no HTML, no control characters) and a link.
 * Never anything a business or a customer typed, never a person.
 */
export interface PlatformNoticeFacts {
  title: string;
  text: string;
  /** where an administrator signs in (the staff web app) */
  link: string;
}

export type AdminNoticeFacts =
  | PlatformNoticeFacts
  | UsageNoticeFacts
  | RenewalNoticeFacts
  | LifecycleNoticeFacts
  | WebhookNoticeFacts
  | AdResultNoticeFacts;

/** M17-21: the business a notice is about, for the delivery counts only (never in the mail) */
type About = { businessId?: string };
export type AdminNoticeMail = About &
  (
    | { to: string; kind: PlatformNoticeKind; facts: PlatformNoticeFacts }
    | { to: string; kind: PaymentNoticeKind; facts: LifecycleNoticeFacts }
    | { to: string; kind: UsageNoticeKind; facts: UsageNoticeFacts }
    | { to: string; kind: RenewalNoticeKind; facts: RenewalNoticeFacts }
    | { to: string; kind: LifecycleNoticeKind; facts: LifecycleNoticeFacts }
    | { to: string; kind: WebhookNoticeKind; facts: WebhookNoticeFacts }
    | { to: string; kind: AdResultNoticeKind; facts: AdResultNoticeFacts }
  );

/**
 * M17-03 (PADR-102, section 50): the notice to an operator that their account was used to sign in to the operator console (no other facts)
 * The time only (UTC, minute): never an internet address, a device, a code or who else is on the team.
 */
export interface OperatorSignInMail {
  to: string;
  at: Date;
}

/**
 * M17-09 (PADR-102, PADR-031): the daily "Needs a decision" mail to our active owners. Counts and the console's link only:
 * never a business's name or id, a person, an amount or a reason text.
 */
export interface OpsDecisionDueMail {
  to: string;
  /** businesses on the list */
  businesses: number;
  /** of those, whose last bundle ended with no later one recorded */
  bundleEnded: number;
  /** of those, whose suspension reached its decision day */
  suspensionDue: number;
  /** the operator console's home page */
  link: string;
}

/** M17-21 (PADR-102): the operator console's test send: the product name and the time only */
export interface TestMail {
  to: string;
  at: Date;
}

/**
 * M17-18 (PADR-102 point 3): the invite to our own operator console: its address only (no name, no role, no
 * code): the person signs in there with this e-mail address and sets up an authenticator app at the first sign-in.
 */
export interface OperatorInviteMail {
  to: string;
  /** the console's own address, e.g. https://ops.example.com */
  consoleUrl: string;
}

export interface Mailer {
  sendLoginCode(mail: LoginCodeMail): Promise<void>;
  /** M11-15: the self-serve signup code (its own fixed text: the code and the product name, nothing else) */
  sendSignupCode(mail: LoginCodeMail): Promise<void>;
  sendInvite(mail: InviteMail): Promise<void>;
  /** The security notice for a changed second factor; a failed send is an event code, never an address. */
  sendSecondFactorChanged(mail: SecondFactorChangedMail): Promise<void>;
  /** A notice to an administrator (usage, renewal, lifecycle, webhooks); a failed send is an event code only. */
  sendAdminNotice(mail: AdminNoticeMail): Promise<void>;
  /** M17-03: the operator console's sign-in code (its own fixed text, so it is never mistaken for a CRM code) */
  sendOperatorCode(mail: LoginCodeMail): Promise<void>;
  /** M17-03: "your operator account signed in" after every new operator console session */
  sendOperatorSignIn(mail: OperatorSignInMail): Promise<void>;
  /** M17-09: the daily "Needs a decision" mail to our active owners (counts and a link only) */
  sendOpsDecisionDue(mail: OpsDecisionDueMail): Promise<void>;
  /** M17-21: the operator console's test send to one address an owner typed */
  sendTestMessage(mail: TestMail): Promise<void>;
  /** M17-18: the invite to the operator console (its own fixed text) */
  sendOperatorInvite(mail: OperatorInviteMail): Promise<void>;
}

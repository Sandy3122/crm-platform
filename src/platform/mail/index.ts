// The one mail helper (PADR-071, 042): everything the platform sends by e-mail goes through a Mailer.
// A login mail holds a code and the product name only, never patient or tenant data. Deployments send over SMTP with TLS
// required (PADR-094, `createSmtpMailer` in smtp.ts); tests use an in-memory outbox with synthetic addresses.
import type { Mailer } from './types.ts';

export { adminNoticeText } from './notice-text.ts';
export type {
  AdminNoticeFacts,
  AdminNoticeKind,
  AdminNoticeMail,
  AdResultNoticeFacts,
  AdResultNoticeKind,
  InviteMail,
  LifecycleNoticeFacts,
  LifecycleNoticeKind,
  LoginCodeMail,
  Mailer,
  OperatorInviteMail,
  OperatorSignInMail,
  OpsDecisionDueMail,
  PaymentNoticeKind,
  PlatformNoticeFacts,
  PlatformNoticeKind,
  RenewalNoticeFacts,
  RenewalNoticeKind,
  SecondFactorChangedMail,
  TestMail,
  UsageNoticeFacts,
  UsageNoticeKind,
  WebhookNoticeFacts,
  WebhookNoticeKind,
} from './types.ts';

/**
 * Outside production only, when no sender is configured: failing loudly beats silently never sending a code. Production
 * refuses to start without the SMTP settings (PADR-094).
 */
export const unconfiguredMailer: Mailer = {
  sendLoginCode: () => Promise.reject(new Error('no mail sender configured')),
  sendSignupCode: () => Promise.reject(new Error('no mail sender configured')),
  sendInvite: () => Promise.reject(new Error('no mail sender configured')),
  sendSecondFactorChanged: () => Promise.reject(new Error('no mail sender configured')),
  sendAdminNotice: () => Promise.reject(new Error('no mail sender configured')),
  sendOperatorCode: () => Promise.reject(new Error('no mail sender configured')),
  sendOperatorSignIn: () => Promise.reject(new Error('no mail sender configured')),
  sendOpsDecisionDue: () => Promise.reject(new Error('no mail sender configured')),
  sendTestMessage: () => Promise.reject(new Error('no mail sender configured')),
  sendOperatorInvite: () => Promise.reject(new Error('no mail sender configured')),
};

export { isPlainAddress } from './address.ts';
export {
  type DeliveryCount,
  deliveryCounts,
  lookupDeliveries,
  MAIL_DELIVERY_KEEP_DAYS,
  type MailDeliveryRecorder,
  MailLookupRefused,
  mailAddressHash,
  mailErrorCode,
  pruneMailDeliveries,
  recordingMailer,
} from './delivery.ts';
export { createSmtpMailer, type SmtpConfig, type SmtpMailerOptions, SmtpSendError } from './smtp.ts';
export {
  isSystemMailKind,
  PRODUCT,
  SYSTEM_MAILS,
  type SystemMail,
  type SystemMailGroup,
  type SystemMailKind,
  systemMailText,
} from './texts.ts';

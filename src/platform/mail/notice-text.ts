// The words of an administrator notice (M11-04; PADR-022 "limit, impact, usage, actions"; PADR-094 mail content), shared by
// every sender so the SMTP mail and the development file say the same. Built from codes, numbers and a date only: the
// product name, the limit in words, the percentage, the grace end and a link. Never the tenant's name, a person, an
// amount or anything a tenant typed; a limit code this file does not know is named "a plan limit", never echoed.
// M11-06 (PADR-097 point 5): the renewal reminders say the product name, the end date and a link, nothing else.
// M11-08 (PADR-031): the lifecycle notices say the product name, what changed and a link, nothing else (never the reason).
import type {
  AdResultNoticeFacts,
  AdResultNoticeKind,
  LifecycleNoticeFacts,
  LifecycleNoticeKind,
  PaymentNoticeKind,
  PlatformNoticeFacts,
  PlatformNoticeKind,
  RenewalNoticeFacts,
  RenewalNoticeKind,
  UsageNoticeFacts,
  UsageNoticeKind,
  WebhookNoticeFacts,
  WebhookNoticeKind,
} from './types.ts';

const LIMIT_WORDS: Record<string, string> = {
  automation_actions_month: 'automation actions this month',
  ai_requests_month: 'AI requests this month',
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ACTIONS = (link: string) =>
  `What you can do: see this month's usage and your plan at\n${link}\nTo raise the limit, contact support.`;
const KEEP_GOING = 'Booking reminders and confirmations to patients always go out, whatever the usage.';

const SUBJECT: Record<UsageNoticeKind, (product: string, limit: string) => string> = {
  usage_80: (p, l) => `${p}: 80% of your ${l} used`,
  usage_95: (p, l) => `${p}: 95% of your ${l} used`,
  usage_100: (p, l) => `${p}: you have reached your ${l}`,
};

const RENEWAL_DAYS: Record<RenewalNoticeKind, string> = {
  renewal_30: '30 days',
  renewal_7: '7 days',
  renewal_1: '1 day',
};

const LIFECYCLE: Record<LifecycleNoticeKind, (product: string) => { subject: string; body: string }> = {
  tenant_suspended: (p) => ({
    subject: `${p}: your account is suspended`,
    body: 'Your account is suspended. Administrators can still sign in to read and export data; other staff cannot sign in.\n\nBooking reminders and confirmations to patients still go out. Marketing messages and automations that are not about a booking are paused.\n\nTo resolve this, contact support.',
  }),
  tenant_reactivated: (p) => ({
    subject: `${p}: your account is active again`,
    body: 'Your account is active again. Staff can sign in and work as usual.',
  }),
  maintenance_ended: (p) => ({
    subject: `${p}: maintenance has ended`,
    body: 'Maintenance on your account has ended. Staff can work as usual.',
  }),
};

// M17-13 (PADR-097 amendment 1 point 8): a failed automatic charge; says nothing changes by itself, never the amount or reason
const PAYMENT: Record<PaymentNoticeKind, (product: string) => { subject: string; body: string }> = {
  payment_failed: (p) => ({
    subject: `${p}: an automatic payment did not go through`,
    body: 'The automatic payment for your subscription did not go through. Nothing changes on your account by itself.\n\nWhat you can do: check the payment method with the payment provider, or contact support.',
  }),
};

// M12-13 (PADR-050): the webhook notices say what happened and what to do, never which address or what it answered.
const FEED =
  'Nothing is lost: the receiving system can read every change of the last 30 days from the change feed.';
const WEBHOOK: Record<WebhookNoticeKind, (product: string) => { subject: string; body: string }> = {
  webhook_failing: (p) => ({
    subject: `${p}: a webhook endpoint is failing`,
    body: `The last 5 webhooks to one of your endpoints failed. We keep trying. If nothing gets through for 3 to 4 days we stop sending to it.\n\nWhat you can do: ask whoever runs the receiving system to check it.\n\n${FEED}`,
  }),
  webhook_paused: (p) => ({
    subject: `${p}: a webhook endpoint is paused`,
    body: `One of your endpoints took no webhook for 3 to 4 days, so we stopped sending to it. It stays paused until an administrator turns it on again.\n\n${FEED}`,
  }),
  webhook_disabled: (p) => ({
    subject: `${p}: a webhook endpoint is turned off`,
    body: `One of your webhook endpoints answered that it no longer exists (410 Gone), so we stopped sending to it.\n\nWhat you can do: delete the endpoint, or ask whoever runs the receiving system.\n\n${FEED}`,
  }),
  webhook_undelivered: (p) => ({
    subject: `${p}: a webhook could not be delivered`,
    body: `At least one webhook to one of your endpoints could not be delivered: its 10 attempts failed, or it waited for more than 30 days. We stopped trying to send it. Others may have arrived.\n\n${FEED}`,
  }),
  webhook_slow: (p) => ({
    subject: `${p}: a webhook endpoint is slow`,
    body: `One of your endpoints takes 5 seconds or more to answer. Its webhooks still arrive, but we send them one at a time, so they can come late.\n\nWhat you can do: ask whoever runs the receiving system to answer first and do the work afterwards.\n\n${FEED}`,
  }),
  webhook_key_lost: (p) => ({
    subject: `${p}: a webhook endpoint needs a new signing key`,
    body: `We cannot sign webhooks for one of your endpoints, so nothing is sent to it.\n\nWhat you can do: rotate the endpoint's signing key and give the new one to the receiving system.\n\n${FEED}`,
  }),
};

// M16-11b (PADR-101): the ad-result notices say what happened and what to do, never which rule, stage, field or event name.
const AD_RESULT: Record<AdResultNoticeKind, (product: string) => { subject: string; body: string }> = {
  ad_results_rule_off: (p) => ({
    subject: `${p}: an ad result rule is switched off`,
    body: 'One of your rules for sending results to an ad platform names a stage that was retired or a value field that was removed, so it is switched off. Nothing is sent for it until it is changed.\n\nWhat you can do: open the ad result rules and choose another stage or value field, or remove the rule.',
  }),
  // M16-12a
  ad_results_access_expired: (p) => ({
    subject: `${p}: an ad platform connection needs to be renewed`,
    body: 'The access to one of your ad platform connections ended, so no results are sent over it. Results keep waiting until you connect again, or until they are too old for the platform.\n\nWhat you can do: open the ad results settings and connect the account again.',
  }),
  ad_results_blocked: (p) => ({
    subject: `${p}: an ad platform blocked your results`,
    body: 'An ad platform answered that it blocks results from one of your accounts, so the results waiting for it were not sent.\n\nWhat you can do: check the account at the ad platform, then connect it again in the ad results settings.',
  }), // M16-12a part 2b
  ad_results_none_accepted: (p) => ({
    subject: `${p}: an ad platform accepted none of your results for a day`,
    body: 'For more than a day, an ad platform has not accepted any of the results sent to it, although results were sent. Its connection still works, so the cause is usually the rule or the account at the platform.\n\nWhat you can do: open the ad results log to see what the platform answered, then check the rules and the account at the ad platform.',
  }),
};

// M17-22 (PADR-102): a notice our team wrote in the operator console. The title and text are ours (checked in
// src/platform/notices: plain text, no HTML, no control characters); the subject keeps one line whatever arrives.
// NOTE for the merge with M17-21: every mail text moves to src/platform/mail/texts.ts; this one moves with them.
function platformNoticeText(product: string, facts: PlatformNoticeFacts): { subject: string; text: string } {
  // a header line never carries a control character
  const title = [...facts.title]
    .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
    .join('')
    .trim()
    .slice(0, 120);
  return {
    subject: `${product}: ${title}`,
    text: `${facts.text.replace(/\r\n?/g, '\n')}\n\nThis notice is from the ${product} team.\n\nSign in at\n${facts.link}\n`,
  };
}

type NoticeContent =
  | { kind: PlatformNoticeKind; facts: PlatformNoticeFacts }
  | { kind: PaymentNoticeKind; facts: LifecycleNoticeFacts }
  | { kind: UsageNoticeKind; facts: UsageNoticeFacts }
  | { kind: RenewalNoticeKind; facts: RenewalNoticeFacts }
  | { kind: LifecycleNoticeKind; facts: LifecycleNoticeFacts }
  | { kind: WebhookNoticeKind; facts: WebhookNoticeFacts }
  | { kind: AdResultNoticeKind; facts: AdResultNoticeFacts };
const isWebhook = (m: NoticeContent): m is { kind: WebhookNoticeKind; facts: WebhookNoticeFacts } =>
  Object.hasOwn(WEBHOOK, m.kind);
const isAdResult = (m: NoticeContent): m is { kind: AdResultNoticeKind; facts: AdResultNoticeFacts } =>
  Object.hasOwn(AD_RESULT, m.kind);
const isRenewal = (m: NoticeContent): m is { kind: RenewalNoticeKind; facts: RenewalNoticeFacts } =>
  Object.hasOwn(RENEWAL_DAYS, m.kind);
const isPayment = (m: NoticeContent): m is { kind: PaymentNoticeKind; facts: LifecycleNoticeFacts } =>
  Object.hasOwn(PAYMENT, m.kind);
const isLifecycle = (m: NoticeContent): m is { kind: LifecycleNoticeKind; facts: LifecycleNoticeFacts } =>
  Object.hasOwn(LIFECYCLE, m.kind);

const isPlatformNotice = (m: NoticeContent): m is { kind: PlatformNoticeKind; facts: PlatformNoticeFacts } =>
  m.kind === 'platform_notice';

export function adminNoticeText(product: string, mail: NoticeContent): { subject: string; text: string } {
  if (isPlatformNotice(mail)) return platformNoticeText(product, mail.facts);
  if (isLifecycle(mail) || isWebhook(mail) || isAdResult(mail) || isPayment(mail)) {
    const { subject, body } = isWebhook(mail)
      ? WEBHOOK[mail.kind](product)
      : isAdResult(mail)
        ? AD_RESULT[mail.kind](product)
        : isPayment(mail)
          ? PAYMENT[mail.kind](product)
          : LIFECYCLE[mail.kind](product);
    return { subject, text: `${body}\n\nSign in at\n${mail.facts.link}\n` };
  }
  if (isRenewal(mail)) {
    const { facts } = mail;
    const ends = DAY.test(facts.endsOn) ? facts.endsOn : null;
    return {
      subject: `${product}: your subscription ends in ${RENEWAL_DAYS[mail.kind]}`,
      text: `Your subscription ends${ends ? ` on ${ends} (UTC)` : ' soon'} and no renewal is recorded yet.\n\nNothing changes on that day by itself.\n\nWhat you can do: see your subscription and invoices at\n${facts.link}\nTo renew, contact support.\n`,
    };
  }
  return usageText(product, mail);
}

function usageText(
  product: string,
  mail: { kind: UsageNoticeKind; facts: UsageNoticeFacts },
): { subject: string; text: string } {
  const { kind, facts } = mail;
  const limit = LIMIT_WORDS[facts.limit] ?? 'a plan limit';
  const percent = Number.isFinite(facts.percent) ? Math.max(0, Math.round(facts.percent)) : 0;
  const usage = `Usage: ${percent}% of the plan's ${limit}.`;
  const grace = facts.graceEndsOn && DAY.test(facts.graceEndsOn) ? facts.graceEndsOn : null;
  const impact =
    kind === 'usage_100'
      ? `Impact: a 7-day grace period is running${grace ? ` and ends on ${grace} (UTC)` : ''}. After it, work counted against this limit that is not a booking message stops until the next month. ${KEEP_GOING}`
      : `Impact: nothing stops yet. At 100% a 7-day grace period starts; after it, work counted against this limit that is not a booking message stops until the next month. ${KEEP_GOING}`;
  return {
    subject: SUBJECT[kind](product, limit),
    text: `${usage}\n\n${impact}\n\n${ACTIONS(facts.link)}\n`,
  };
}

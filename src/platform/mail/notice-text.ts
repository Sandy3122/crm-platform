// The words of an administrator notice (M11-04; PADR-022 "limit, impact, usage, actions"; PADR-094 mail content), shared by
// every sender so the SMTP mail and the development file say the same. Built from codes, numbers and a date only: the
// product name, the limit in words, the percentage, the grace end and a link. Never the tenant's name, a person, an
// amount or anything a tenant typed; a limit code this file does not know is named "a plan limit", never echoed.
import type { AdminNoticeKind, AdminNoticeMail } from './types.ts';

const LIMIT_WORDS: Record<string, string> = {
  automation_actions_month: 'automation actions this month',
  ai_requests_month: 'AI requests this month',
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ACTIONS = (link: string) =>
  `What you can do: see this month's usage and your plan at\n${link}\nTo raise the limit, contact support.`;
const KEEP_GOING = 'Booking reminders and confirmations to patients always go out, whatever the usage.';

const SUBJECT: Record<AdminNoticeKind, (product: string, limit: string) => string> = {
  usage_80: (p, l) => `${p}: 80% of your ${l} used`,
  usage_95: (p, l) => `${p}: 95% of your ${l} used`,
  usage_100: (p, l) => `${p}: you have reached your ${l}`,
};

export function adminNoticeText(
  product: string,
  mail: Pick<AdminNoticeMail, 'kind' | 'facts'>,
): {
  subject: string;
  text: string;
} {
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

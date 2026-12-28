// The words of every system e-mail (PADR-071, 094; M17-21), in one place: the SMTP sender sends exactly these, and the operator
// console's preview shows exactly these with made-up sample values. Built from the mail's own fields only (a code, a link, a
// change, a time, a notice kind and its facts); never a tenant's name or anything a tenant typed.
import { adminNoticeText } from './notice-text.ts';
import type {
  AdminNoticeKind,
  AdminNoticeMail,
  InviteMail,
  LoginCodeMail,
  OperatorInviteMail,
  OperatorSignInMail,
  OpsDecisionDueMail,
  SecondFactorChangedMail,
  TestMail,
} from './types.ts';

/** The product name in every mail (the web app's title). Never a tenant's name. */
export const PRODUCT = 'CRM Platform';

const CHANGE_TEXT: Record<SecondFactorChangedMail['change'], string> = {
  enrolled: 'A second sign-in factor was added to your account.',
  removed: 'A second sign-in factor was removed from your account.',
  reset_by_operator:
    'Support reset the second sign-in factors of your account. Sign in again and set up a new one.',
};
const NOT_YOU = 'If this was not you, contact your clinic administrator.';

/** Every system e-mail by its kind (the kind is also what the delivery record counts). */
export type SystemMail =
  | ({ kind: 'login_code' } & LoginCodeMail)
  | ({ kind: 'signup_code' } & LoginCodeMail)
  | ({ kind: 'invite' } & InviteMail)
  | ({ kind: 'second_factor_changed' } & SecondFactorChangedMail)
  | ({ kind: 'operator_code' } & LoginCodeMail)
  | ({ kind: 'operator_sign_in' } & OperatorSignInMail)
  | ({ kind: 'operator_invite' } & OperatorInviteMail)
  | ({ kind: 'test_message' } & TestMail)
  | ({ kind: 'ops_decision_due' } & OpsDecisionDueMail)
  | AdminNoticeMail;

export type SystemMailKind =
  | 'login_code'
  | 'signup_code'
  | 'invite'
  | 'second_factor_changed'
  | 'operator_code'
  | 'operator_sign_in'
  | 'operator_invite'
  | 'test_message'
  | 'ops_decision_due'
  | AdminNoticeKind;

export function systemMailText(mail: SystemMail, product = PRODUCT): { subject: string; text: string } {
  switch (mail.kind) {
    case 'login_code':
      return {
        subject: `Your ${product} sign-in code`,
        text: `Your ${product} sign-in code is ${mail.code}\n\nIt works once and expires in a few minutes. If you did not ask for it, ignore this e-mail.\n`,
      };
    // M11-15: the signup code; no clinic name, country or other request data, only the code and the product
    case 'signup_code':
      return {
        subject: `Your ${product} signup code`,
        text: `Your code to create your ${product} workspace is ${mail.code}\n\nIt works once and expires in a few minutes. If you did not ask for it, ignore this e-mail.\n`,
      };
    case 'invite':
      return {
        subject: `You are invited to ${product}`,
        text: `You are invited to ${product}. Open this link to accept:\n\n${mail.link}\n\nThe link works once. If you did not expect it, ignore this e-mail.\n`,
      };
    case 'second_factor_changed':
      return {
        subject: `${product}: your sign-in settings changed`,
        text: `${CHANGE_TEXT[mail.change]}\n\n${NOT_YOU}\n`,
      };
    // M17-03 (PADR-102): the operator console's own texts; the code and the product only, then the time only
    case 'operator_code':
      return {
        subject: `Your ${product} operator console code`,
        text: `Your ${product} operator console sign-in code is ${mail.code}\n\nIt works once and expires in 10 minutes. You will also need your authenticator app. If you did not ask for it, tell another owner of the operator console now\n`,
      };
    case 'operator_sign_in':
      return {
        subject: `${product}: new sign-in to the operator console`,
        text: `Your operator account signed in to the ${product} operator console at ${mail.at.toISOString().slice(0, 16).replace('T', ' ')} UTC.\n\nIf this was not you, tell another owner of the console now, so they can disable the account.\n`,
      };
    // M17-18: the invite to the console; its address only, then the sign-in steps
    case 'operator_invite':
      return {
        subject: `You are invited to the ${product} operator console`,
        text: `An owner of the ${product} operator console invited you to join it.\n\nSign in at ${mail.consoleUrl} with this e-mail address. You will get a one-time code by e-mail, then set up an authenticator app.\n\nIf you did not expect this, ignore this e-mail.\n`,
      };
    // M17-21: the operator console's test send; the product and the time only
    case 'test_message':
      return {
        subject: `${product}: test e-mail`,
        text: `This is a test e-mail from the ${product} operator console, sent at ${mail.at.toISOString().slice(0, 16).replace('T', ' ')} UTC.\n\nNothing needs to be done.\n`,
      };
    // M17-09 (PADR-102): the daily list for our owners; counts and the console's link only, never a business's name or id
    case 'ops_decision_due': {
      const n = mail.businesses;
      const word = `business${n === 1 ? '' : 'es'}`;
      return {
        subject: `${product}: ${n} ${word} need a decision`,
        text:
          `${n} ${word} need a decision today.\n\n` +
          `Bundle ended with no renewal: ${mail.bundleEnded}\nSuspension reached its decision day: ${mail.suspensionDue}\n\n` +
          `Nothing changes by itself. See the list in the operator console:\n${mail.link}\n`,
      };
    }
    default:
      // M11-04 and later: an administrator notice; the words come from facts that hold no tenant or personal data
      return adminNoticeText(product, mail);
  }
}

// ---------- the console's list of system e-mails, with made-up sample values for the preview ----------

const SAMPLE_TO = 'someone@example.test';
const SAMPLE_LINK = 'https://app.example.test/sign-in';
const SAMPLE_DAY = '2027-01-31';

export type SystemMailGroup =
  | 'sign_in'
  | 'staff'
  | 'usage'
  | 'renewal'
  | 'lifecycle'
  | 'webhooks'
  | 'ad_results'
  | 'operators';

/** Every system e-mail: its kind, its group and a sample mail with synthetic values only (code 123456, example.test links). */
export const SYSTEM_MAILS: readonly { kind: SystemMailKind; group: SystemMailGroup; sample: SystemMail }[] = [
  { kind: 'login_code', group: 'sign_in', sample: { kind: 'login_code', to: SAMPLE_TO, code: '123456' } },
  { kind: 'signup_code', group: 'sign_in', sample: { kind: 'signup_code', to: SAMPLE_TO, code: '123456' } },
  {
    kind: 'invite',
    group: 'staff',
    sample: { kind: 'invite', to: SAMPLE_TO, link: 'https://app.example.test/invite#token-sample' },
  },
  {
    kind: 'second_factor_changed',
    group: 'staff',
    sample: { kind: 'second_factor_changed', to: SAMPLE_TO, change: 'enrolled' },
  },
  ...(['usage_80', 'usage_95', 'usage_100'] as const).map((kind) => ({
    kind,
    group: 'usage' as const,
    sample: {
      kind,
      to: SAMPLE_TO,
      facts: {
        limit: 'automation_actions_month',
        percent: Number(kind.slice(6)),
        ...(kind === 'usage_100' ? { graceEndsOn: SAMPLE_DAY } : {}),
        link: SAMPLE_LINK,
      },
    },
  })),
  ...(['renewal_30', 'renewal_7', 'renewal_1'] as const).map((kind) => ({
    kind,
    group: 'renewal' as const,
    sample: { kind, to: SAMPLE_TO, facts: { endsOn: SAMPLE_DAY, link: SAMPLE_LINK } },
  })),
  // M17-12/13: a renewal payment that failed
  {
    kind: 'payment_failed',
    group: 'renewal',
    sample: { kind: 'payment_failed', to: SAMPLE_TO, facts: { link: SAMPLE_LINK } },
  },
  ...(['tenant_suspended', 'tenant_reactivated', 'maintenance_ended'] as const).map((kind) => ({
    kind,
    group: 'lifecycle' as const,
    sample: { kind, to: SAMPLE_TO, facts: { link: SAMPLE_LINK } },
  })),
  // M17-22: a notice our team wrote in the console, to a business's admins (sample text is synthetic)
  {
    kind: 'platform_notice',
    group: 'lifecycle',
    sample: {
      kind: 'platform_notice',
      to: SAMPLE_TO,
      facts: {
        title: 'Planned work on Sunday',
        text: 'The CRM is read-only from 02:00 to 03:00.',
        link: SAMPLE_LINK,
      },
    },
  },
  ...(
    [
      'webhook_failing',
      'webhook_paused',
      'webhook_disabled',
      'webhook_undelivered',
      'webhook_slow',
      'webhook_key_lost',
    ] as const
  ).map((kind) => ({
    kind,
    group: 'webhooks' as const,
    sample: { kind, to: SAMPLE_TO, facts: { link: SAMPLE_LINK } },
  })),
  ...(
    [
      'ad_results_rule_off',
      'ad_results_access_expired',
      'ad_results_blocked',
      'ad_results_none_accepted',
    ] as const
  ).map((kind) => ({
    kind,
    group: 'ad_results' as const,
    sample: { kind, to: SAMPLE_TO, facts: { link: SAMPLE_LINK } },
  })),
  {
    kind: 'operator_code',
    group: 'operators',
    sample: { kind: 'operator_code', to: SAMPLE_TO, code: '123456' },
  },
  {
    kind: 'operator_sign_in',
    group: 'operators',
    sample: { kind: 'operator_sign_in', to: SAMPLE_TO, at: new Date('2027-01-01T09:30:00Z') },
  },
  {
    kind: 'operator_invite',
    group: 'operators',
    sample: { kind: 'operator_invite', to: SAMPLE_TO, consoleUrl: 'https://ops.example.test' },
  },
  {
    kind: 'test_message',
    group: 'operators',
    sample: { kind: 'test_message', to: SAMPLE_TO, at: new Date('2027-01-01T09:30:00Z') },
  },
  {
    kind: 'ops_decision_due',
    group: 'operators',
    sample: {
      kind: 'ops_decision_due',
      to: SAMPLE_TO,
      businesses: 3,
      bundleEnded: 2,
      suspensionDue: 1,
      link: 'https://ops.example.test/',
    },
  },
];

export const isSystemMailKind = (kind: string): kind is SystemMailKind =>
  SYSTEM_MAILS.some((m) => m.kind === kind);

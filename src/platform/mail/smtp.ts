// The SMTP sender of the one mail helper (PADR-094, amends PADR-039's SES): any SMTP provider, SES's SMTP endpoint
// included. Rules: TLS always (implicit TLS, or STARTTLS that must succeed), the certificate checked, never plain text;
// bounded (timeouts and a small pool, so a slow provider cannot pile up connections in the API); plain-text bodies only
// (nothing a provider could rewrite into a tracked link, so the invite token never passes a redirect); the library never
// logs; a failed send rejects with an event code only, because a library error can hold the recipient or the user name.
import { rootCertificates } from 'node:tls';
import { createTransport } from 'nodemailer';
import { isPlainAddress } from './address.ts';
import { adminNoticeText } from './notice-text.ts';
import type {
  AdminNoticeMail,
  InviteMail,
  LoginCodeMail,
  Mailer,
  OperatorSignInMail,
  OpsDecisionDueMail,
  SecondFactorChangedMail,
} from './types.ts';

/** The deployment's one SMTP sender (from CRM_SMTP_*; see `src/platform/config`). */
export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  /** the sender address every mail goes out from */
  from: string;
  /** 'implicit': TLS from the first byte (465); 'starttls': STARTTLS required before login (587) */
  tls: 'implicit' | 'starttls';
}

export interface SmtpMailerOptions {
  /** TESTS ONLY: one more trusted CA (PEM) next to the system roots, for a self-signed test server */
  tlsCa?: string;
}

/** The product name in every mail (the web app's title). Never a tenant's name. */
const PRODUCT = 'CRM Platform';

/** A failed send: the message and fields hold an event code only, never an address, a user name or a password. */
export class SmtpSendError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`smtp send failed: ${code}`);
    this.name = 'SmtpSendError';
    this.code = code;
  }
}

/** Only a library error code such as ETLS, EAUTH or ESOCKET passes; anything else becomes a fixed word. */
function safeCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z]{2,20}$/.test(code) ? code : 'EUNKNOWN';
}

const CHANGE_TEXT: Record<SecondFactorChangedMail['change'], string> = {
  enrolled: 'A second sign-in factor was added to your account.',
  removed: 'A second sign-in factor was removed from your account.',
  reset_by_operator:
    'Support reset the second sign-in factors of your account. Sign in again and set up a new one.',
};
const NOT_YOU = 'If this was not you, contact your clinic administrator.';

export function createSmtpMailer(config: SmtpConfig, options: SmtpMailerOptions = {}): Mailer {
  const transport = createTransport({
    pool: true,
    maxConnections: 2,
    // mails are rare (codes, invites, notices): close an idle connection soon rather than hold it open
    idleTimeout: 1_000,
    host: config.host,
    port: config.port,
    secure: config.tls === 'implicit',
    requireTLS: config.tls === 'starttls',
    auth: { user: config.user, pass: config.password },
    tls: {
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(options.tlsCa ? { ca: [...rootCertificates, options.tlsCa] } : {}),
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });

  const send = async (to: string, subject: string, text: string): Promise<void> => {
    // the library parses `to`: anything but one plain address could add a recipient; refused before any connection
    if (!isPlainAddress(to)) throw new SmtpSendError('EADDRESS');
    try {
      await transport.sendMail({ from: config.from, to, subject, text });
    } catch (e) {
      // never rethrow the library error: its message and fields can hold the recipient, the user name or the server reply
      throw new SmtpSendError(safeCode(e));
    }
  };

  return {
    sendLoginCode: ({ to, code }: LoginCodeMail) =>
      send(
        to,
        `Your ${PRODUCT} sign-in code`,
        `Your ${PRODUCT} sign-in code is ${code}\n\nIt works once and expires in a few minutes. If you did not ask for it, ignore this e-mail.\n`,
      ),
    // M11-15: the signup code; no clinic name, country or other request data, only the code and the product
    sendSignupCode: ({ to, code }: LoginCodeMail) =>
      send(
        to,
        `Your ${PRODUCT} signup code`,
        `Your code to create your ${PRODUCT} workspace is ${code}\n\nIt works once and expires in a few minutes. If you did not ask for it, ignore this e-mail.\n`,
      ),
    sendInvite: ({ to, link }: InviteMail) =>
      send(
        to,
        `You are invited to ${PRODUCT}`,
        `You are invited to ${PRODUCT}. Open this link to accept:\n\n${link}\n\nThe link works once. If you did not expect it, ignore this e-mail.\n`,
      ),
    sendSecondFactorChanged: ({ to, change }: SecondFactorChangedMail) =>
      send(to, `${PRODUCT}: your sign-in settings changed`, `${CHANGE_TEXT[change]}\n\n${NOT_YOU}\n`),
    // M11-04: an administrator notice (usage; M11-06 renewal); the words come from facts that hold no tenant or
    // personal data
    sendAdminNotice: (mail: AdminNoticeMail) => {
      const { subject, text } = adminNoticeText(PRODUCT, mail);
      return send(mail.to, subject, text);
    },
    // M17-03 (PADR-102): the operator console's own texts; the code and the product only, then the time only
    sendOperatorCode: ({ to, code }: LoginCodeMail) =>
      send(
        to,
        `Your ${PRODUCT} operator console code`,
        `Your ${PRODUCT} operator console sign-in code is ${code}\n\nIt works once and expires in 10 minutes. You will also need your authenticator app. If you did not ask for it, tell another owner of the operator console now\n`,
      ),
    sendOperatorSignIn: ({ to, at }: OperatorSignInMail) =>
      send(
        to,
        `${PRODUCT}: new sign-in to the operator console`,
        `Your operator account signed in to the ${PRODUCT} operator console at ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC.\n\nIf this was not you, tell another owner of the console now, so they can disable the account.\n`,
      ),
    // M17-09 (PADR-102): counts and the console's link only, never a business's name or id
    sendOpsDecisionDue: ({ to, businesses, bundleEnded, suspensionDue, link }: OpsDecisionDueMail) =>
      send(
        to,
        `${PRODUCT}: ${businesses} business${businesses === 1 ? '' : 'es'} need a decision`,
        `${businesses} business${businesses === 1 ? '' : 'es'} need a decision today.\n\n` +
          `Bundle ended with no renewal: ${bundleEnded}\nSuspension reached its decision day: ${suspensionDue}\n\n` +
          `Nothing changes by itself. See the list in the operator console:\n${link}\n`,
      ),
  };
}

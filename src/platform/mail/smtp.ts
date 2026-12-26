// The SMTP sender of the one mail helper (PADR-094, amends PADR-039's SES): any SMTP provider, SES's SMTP endpoint
// included. Rules: TLS always (implicit TLS, or STARTTLS that must succeed), the certificate checked, never plain text;
// bounded (timeouts and a small pool, so a slow provider cannot pile up connections in the API); plain-text bodies only
// (nothing a provider could rewrite into a tracked link, so the invite token never passes a redirect); the library never
// logs; a failed send rejects with an event code only, because a library error can hold the recipient or the user name.
import { rootCertificates } from 'node:tls';
import { createTransport } from 'nodemailer';
import { isPlainAddress } from './address.ts';
import { PRODUCT, type SystemMail, systemMailText } from './texts.ts';
import type {
  AdminNoticeMail,
  InviteMail,
  LoginCodeMail,
  Mailer,
  OperatorInviteMail,
  OperatorSignInMail,
  OpsDecisionDueMail,
  SecondFactorChangedMail,
  TestMail,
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

  // M17-21: the words of every mail come from texts.ts, so the operator console's preview shows exactly what is sent
  const sendText = (mail: SystemMail): Promise<void> => {
    const { subject, text } = systemMailText(mail, PRODUCT);
    return send(mail.to, subject, text);
  };
  return {
    sendLoginCode: (m: LoginCodeMail) => sendText({ kind: 'login_code', ...m }),
    sendSignupCode: (m: LoginCodeMail) => sendText({ kind: 'signup_code', ...m }),
    sendInvite: (m: InviteMail) => sendText({ kind: 'invite', ...m }),
    sendSecondFactorChanged: (m: SecondFactorChangedMail) =>
      sendText({ kind: 'second_factor_changed', ...m }),
    sendAdminNotice: (m: AdminNoticeMail) => sendText(m),
    sendOperatorCode: (m: LoginCodeMail) => sendText({ kind: 'operator_code', ...m }),
    sendOperatorSignIn: (m: OperatorSignInMail) => sendText({ kind: 'operator_sign_in', ...m }),
    sendTestMessage: (m: TestMail) => sendText({ kind: 'test_message', ...m }),
    sendOperatorInvite: (m: OperatorInviteMail) => sendText({ kind: 'operator_invite', ...m }),
    sendOpsDecisionDue: (m: OpsDecisionDueMail) => sendText({ kind: 'ops_decision_due', ...m }),
  };
}

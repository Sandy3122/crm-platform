// DEVELOPMENT ONLY (PADR-071, 042): a Mailer that writes the newest sign-in code to a local file instead of sending
// an e-mail, so a developer can sign in on the dev web app with no mail service. The file is git-ignored, holds the
// code and the address of a synthetic dev user (never real people), and is replaced on every code, so it never holds
// more than one. The code is never given to the logger. `loadConfig` refuses CRM_DEV_MAIL_FILE unless NODE_ENV is
// development or test, and this mailer writes only to reserved example addresses, so it cannot be switched on by
// accident in a deployment and never holds a real person's address.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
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
} from '../platform/mail/index.ts';

/** Reserved or example domains only (RFC 2606 / 6761): a real person's address is never written to the file. */
const RESERVED = /(\.invalid|\.test|\.example|(^|[.@])example\.(com|org|net))$/i;

export function createDevFileMailer(file: string): Mailer {
  const write = async (to: string, text: string): Promise<void> => {
    if (!RESERVED.test(to)) throw new Error('the dev mailer writes only to reserved example addresses');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, { mode: 0o600 });
    await chmod(file, 0o600); // mode applies only when the file is created; keep it private when it already existed
  };
  return {
    sendLoginCode: ({ to, code }: LoginCodeMail) => write(to, `to: ${to}\ncode: ${code}\n`),
    sendSignupCode: ({ to, code }: LoginCodeMail) => write(to, `to: ${to}\nsignup code: ${code}\n`),
    sendInvite: ({ to, link }: InviteMail) => write(to, `to: ${to}\ninvite: ${link}\n`),
    sendSecondFactorChanged: ({ to, change }: SecondFactorChangedMail) =>
      write(to, `to: ${to}\nsecond factor: ${change}\n`),
    // codes and numbers only, like the real notice
    sendAdminNotice: (m: AdminNoticeMail) =>
      write(
        m.to,
        'endsOn' in m.facts
          ? `to: ${m.to}\nnotice: ${m.kind}\nends on: ${m.facts.endsOn}\n`
          : 'limit' in m.facts
            ? `to: ${m.to}\nnotice: ${m.kind}\nlimit: ${m.facts.limit}\npercent: ${m.facts.percent}\n`
            : `to: ${m.to}\nnotice: ${m.kind}\n`,
      ),
    sendOperatorCode: ({ to, code }: LoginCodeMail) => write(to, `to: ${to}\noperator code: ${code}\n`),
    sendOperatorSignIn: ({ to, at }: OperatorSignInMail) =>
      write(to, `to: ${to}\noperator sign-in: ${at.toISOString()}\n`),
    sendOpsDecisionDue: ({ to, businesses, link }: OpsDecisionDueMail) =>
      write(to, `to: ${to}\nneeds a decision: ${businesses}\nlink: ${link}\n`),
    sendTestMessage: ({ to, at }: TestMail) => write(to, `to: ${to}\ntest e-mail: ${at.toISOString()}\n`),
    sendOperatorInvite: ({ to, consoleUrl }: OperatorInviteMail) =>
      write(to, `to: ${to}\noperator invite: ${consoleUrl}\n`),
  };
}

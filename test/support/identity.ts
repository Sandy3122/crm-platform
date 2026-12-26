// Helpers for sign-in tests: a mail outbox with synthetic addresses and throwaway keys.
import { randomBytes } from 'node:crypto';
import type { Database } from '../../src/platform/db/index.ts';
import {
  addStaffMember as addStaffMemberReal,
  type IdentityKeys,
} from '../../src/platform/identity/index.ts';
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
} from '../../src/platform/mail/index.ts';
import { csrfOf, grantPermissions } from './api.ts';

export class OutboxMailer implements Mailer {
  readonly sent: LoginCodeMail[] = [];
  readonly invites: InviteMail[] = [];
  readonly secondFactorNotices: SecondFactorChangedMail[] = [];
  /** M11-04: the usage / renewal / lifecycle notices to tenant administrators (Mailer.sendAdminNotice) */
  readonly adminNotices: AdminNoticeMail[] = [];
  async sendLoginCode(mail: LoginCodeMail): Promise<void> {
    this.sent.push(mail);
  }
  /** M11-15: signup codes (their own template), kept apart from the sign-in codes */
  readonly signupSent: LoginCodeMail[] = [];
  async sendSignupCode(mail: LoginCodeMail): Promise<void> {
    this.signupSent.push(mail);
  }
  /** the newest signup code sent to an address */
  signupCodeFor(to: string): string {
    const m = [...this.signupSent].reverse().find((x) => x.to === to);
    if (!m) throw new Error('no signup mail was sent to that address');
    return m.code;
  }
  async sendInvite(mail: InviteMail): Promise<void> {
    this.invites.push(mail);
  }
  async sendSecondFactorChanged(mail: SecondFactorChangedMail): Promise<void> {
    this.secondFactorNotices.push(mail);
  }
  async sendAdminNotice(mail: AdminNoticeMail): Promise<void> {
    this.adminNotices.push(mail);
  }
  /** M17-03: operator console codes and sign-in notices, kept apart from the staff ones */
  readonly operatorCodes: LoginCodeMail[] = [];
  readonly operatorSignIns: OperatorSignInMail[] = [];
  async sendOperatorCode(mail: LoginCodeMail): Promise<void> {
    this.operatorCodes.push(mail);
  }
  async sendOperatorSignIn(mail: OperatorSignInMail): Promise<void> {
    this.operatorSignIns.push(mail);
  }
  readonly opsDecisionDue: OpsDecisionDueMail[] = [];
  async sendOpsDecisionDue(mail: OpsDecisionDueMail): Promise<void> {
    this.opsDecisionDue.push(mail);
  }
  /** M17-21: the operator console's test sends */
  readonly testMessages: TestMail[] = [];
  async sendTestMessage(mail: TestMail): Promise<void> {
    this.testMessages.push(mail);
  }
  /** M17-18: invites to the operator console */
  readonly operatorInvites: OperatorInviteMail[] = [];
  async sendOperatorInvite(mail: OperatorInviteMail): Promise<void> {
    this.operatorInvites.push(mail);
  }
  /** the newest operator console code sent to an address */
  operatorCodeFor(to: string): string {
    const m = [...this.operatorCodes].reverse().find((x) => x.to === to);
    if (!m) throw new Error('no operator code was sent to that address');
    return m.code;
  }
  /** the newest code sent to an address */
  codeFor(to: string): string {
    const m = [...this.sent].reverse().find((x) => x.to === to);
    if (!m) throw new Error('no mail was sent to that address');
    return m.code;
  }
}

export const testKeys = (): IdentityKeys => ({ hmacKey: randomBytes(32), encryptionKey: randomBytes(32) });

/** A POST; with a session cookie it also sends that session's CSRF token, as the staff client does. */
export const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(headers.cookie ? { 'x-csrf-token': csrfOf(headers.cookie) } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });

/** "__Host-crm_session=s1...." from a Set-Cookie header, as a Cookie header value */
export const cookieFrom = (res: Response): string => {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
};

/** addStaffMember plus a role that lets the Membership see Locations (the probe route these tests call). */
export async function addStaffMember(
  db: Database,
  keys: IdentityKeys,
  input: Parameters<typeof addStaffMemberReal>[2],
): Promise<Awaited<ReturnType<typeof addStaffMemberReal>>> {
  const m = await addStaffMemberReal(db, keys, input);
  await grantPermissions(db, input.tenantId, { kind: 'membership', id: m.membershipId }, ['locations.view']);
  return m;
}

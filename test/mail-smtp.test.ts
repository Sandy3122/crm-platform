// M10-13a-mail (PADR-094): the one mail helper gets an SMTP sender; TLS is always required and the certificate is checked.
// Written from the task's criteria and the plan (.orchestration/M10-13/03-plan.md), not from the implementation.
//
// CONTRACT these tests fix (the builder must provide exactly this):
//   src/platform/mail/smtp.ts exports `createSmtpMailer(config: SmtpConfig, options?: SmtpMailerOptions): Mailer`
//   and `src/platform/mail/index.ts` re-exports it (and the two types).
//   SmtpConfig = { host: string; port: number; user: string; password: string; from: string; tls: 'implicit' | 'starttls' }
//   SmtpMailerOptions = { tlsCa?: string }  TEST-ONLY: extra trusted CA (PEM) so a self-signed test certificate can be
//   verified; without it the system roots are used and a self-signed certificate must be refused.
//   Settings (config `smtp?: SmtpConfig`): CRM_SMTP_HOST, CRM_SMTP_PORT (default 587), CRM_SMTP_USER, CRM_SMTP_PASSWORD,
//   CRM_SMTP_FROM, CRM_SMTP_TLS ('implicit' | 'starttls'; default by port: 465 implicit, else starttls).
//   Product name in the mail: "CRM Platform" (the web app's title, apps/web/index.html:12).
//   A failed send rejects with an error whose message and fields hold no address, user name or password.
//
// Covered: a login-code mail over required STARTTLS; no plain-text fallback; an untrusted certificate refused.
// NOT covered here: implicit TLS (port 465) delivery, invite and second-factor-notice bodies, a real provider (the owner's
// SMTP account is a go-live item), the settings (src/platform/config/api-production.test.ts).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSmtpMailer, SmtpSendError } from '../src/platform/mail/index.ts';
import { expectRefused } from './support/network-guard.ts';

expectRefused('127.0.0.1'); // the test's own mail server asks a name server who its client is; the answer does not matter

const USER = 'smtp-user-synthetic';
// Made at run time: a synthetic value, never a literal in the repository (secret scanners).
const PASSWORD = randomUUID();
const FROM = 'no-reply@mail.example.invalid';
const TO = 'amira.test@example.com';
const CODE = '482916';

let dir: string;
let cert: string;
let key: string;

beforeAll(() => {
  // a throw-away self-signed certificate for 127.0.0.1, made now in a temp directory: nothing is committed
  dir = mkdtempSync(join(tmpdir(), 'crm-smtp-test-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  );
  cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
  key = readFileSync(join(dir, 'key.pem'), 'utf8');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Received {
  messages: { from: string; to: string[]; raw: string }[];
  authAttempts: { user: string; secure: boolean }[];
}

async function withServer<T>(
  options: SMTPServerOptions,
  run: (port: number, got: Received) => Promise<T>,
): Promise<T> {
  const got: Received = { messages: [], authAttempts: [] };
  const server = new SMTPServer({
    logger: false,
    authOptional: false,
    onAuth(auth, session, cb) {
      got.authAttempts.push({ user: String(auth.username), secure: session.secure });
      if (auth.username === USER && auth.password === PASSWORD) return cb(null, { user: 'ok' });
      return cb(new Error('Invalid login'));
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        got.messages.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        cb();
      });
    },
    ...options,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run((server.server.address() as AddressInfo).port, got);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const config = (port: number) => ({
  host: '127.0.0.1',
  port,
  user: USER,
  password: PASSWORD,
  from: FROM,
  tls: 'starttls' as const,
});

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e as Error;
  }
  throw new Error('the send was expected to be refused, but it succeeded');
}

/** Everything an error could leak through: message, name, stack and every own field, including nested ones. */
function everythingIn(e: Error): string {
  return [e.message, e.name, e.stack ?? '', JSON.stringify(e, Object.getOwnPropertyNames(e))].join('\n');
}

describe('SMTP sender: login code over required STARTTLS (M10-13a-mail)', () => {
  it('delivers a login-code mail through an SMTP server over STARTTLS: code and product name in, no tenant data, credentials sent only after TLS', async () => {
    await withServer({ secure: false, key, cert, allowInsecureAuth: false }, async (port, got) => {
      const mailer = createSmtpMailer(config(port), { tlsCa: cert });
      await mailer.sendLoginCode({ to: TO, code: CODE });

      expect(got.messages).toHaveLength(1);
      const m = got.messages[0];
      if (!m) throw new Error('no message was delivered');
      expect(m.from).toBe(FROM);
      expect(m.to).toEqual([TO]);
      expect(m.raw).toContain(CODE);
      expect(m.raw).toContain('CRM Platform');
      // a login mail holds the code and the product name only (PADR-071): no credential, no other address
      expect(m.raw).not.toContain(PASSWORD);
      expect(m.raw).not.toContain(USER);
      // (the Message-ID header is generated by the sender library and carries the From domain: not an address)
      const addresses = m.raw.replace(/^Message-ID:.*$/gim, '').match(/[\w.+-]+@[\w.-]+\.[a-z]+/gi) ?? [];
      expect(new Set(addresses.map((a) => a.toLowerCase()))).toEqual(new Set([FROM, TO]));
      // the login (AUTH) happened, and only on the encrypted connection
      expect(got.authAttempts).toEqual([{ user: USER, secure: true }]);
    });
  });

  it('refuses a server that does not offer TLS: the send rejects, nothing is delivered, no password is sent, the error holds no address or credential', async () => {
    // authOptional and allowInsecureAuth are on: if the sender fell back to plain text this server would accept the mail,
    // so a rejection can only come from the sender requiring TLS
    await withServer(
      {
        secure: false,
        hideSTARTTLS: true,
        disabledCommands: ['STARTTLS'],
        authOptional: true,
        allowInsecureAuth: true,
      },
      async (port, got) => {
        const mailer = createSmtpMailer(config(port), { tlsCa: cert });
        const e = await failure(mailer.sendLoginCode({ to: TO, code: CODE }));
        expect(got.messages).toHaveLength(0);
        expect(got.authAttempts).toHaveLength(0);
        const leaked = everythingIn(e);
        for (const secret of [TO, 'amira.test', PASSWORD, USER, CODE]) expect(leaked).not.toContain(secret);
      },
    );
  });

  it('refuses a certificate it does not trust (negative case of "certificate checked"): same server as the first test, no test CA given', async () => {
    await withServer({ secure: false, key, cert }, async (port, got) => {
      const mailer = createSmtpMailer(config(port)); // no tlsCa: the self-signed certificate is not trusted
      const e = await failure(mailer.sendLoginCode({ to: TO, code: CODE }));
      expect(got.messages).toHaveLength(0);
      expect(got.authAttempts).toHaveLength(0);
      const leaked = everythingIn(e);
      for (const secret of [TO, 'amira.test', PASSWORD, USER, CODE]) expect(leaked).not.toContain(secret);
    });
  });
  // Fix round 1 (isolation-auditor MEDIUM): `to` is a header the library PARSES, so "a,c@evil.example" would deliver the
  // sign-in code to c@evil.example too, and "x<attacker@evil.example>" to the attacker. Anything that is not one plain
  // address is refused with the code EADDRESS before any connection or message.
  it.each([
    'victim.test@example.com,attacker@evil.example',
    'x<attacker@evil.example>',
    'friends: attacker@evil.example;',
    'a;attacker@evil.example',
  ])('refuses a recipient that is not one plain address (%s) before anything is sent', async (bad) => {
    await withServer({ secure: false, key, cert }, async (port, got) => {
      const mailer = createSmtpMailer(config(port), { tlsCa: cert });
      const e = await failure(mailer.sendLoginCode({ to: bad, code: CODE }));
      expect(e).toBeInstanceOf(SmtpSendError);
      expect((e as SmtpSendError).code).toBe('EADDRESS');
      expect(got.messages).toHaveLength(0);
      expect(got.authAttempts).toHaveLength(0);
      for (const secret of ['attacker', 'victim.test', PASSWORD, USER, CODE])
        expect(everythingIn(e)).not.toContain(secret);
    });
    // the same recipient shapes in the other two mails: one path, so one rule
    await withServer({ secure: false, key, cert }, async (port, got) => {
      const mailer = createSmtpMailer(config(port), { tlsCa: cert });
      const invite = await failure(
        mailer.sendInvite({ to: bad, link: 'https://app.example.invalid/invite#t' }),
      );
      const notice = await failure(mailer.sendSecondFactorChanged({ to: bad, change: 'removed' }));
      expect((invite as SmtpSendError).code).toBe('EADDRESS');
      expect((notice as SmtpSendError).code).toBe('EADDRESS');
      expect(got.messages).toHaveLength(0);
    });
  });

  it('a plain address still goes through the same check (positive case of the recipient rule)', async () => {
    await withServer({ secure: false, key, cert }, async (port, got) => {
      await createSmtpMailer(config(port), { tlsCa: cert }).sendLoginCode({
        to: 'Amira.Test+tag@Example.com',
        code: CODE,
      });
      expect(got.messages.map((m) => m.to.map((a) => a.toLowerCase()))).toEqual([
        ['amira.test+tag@example.com'],
      ]);
    });
  });

  // Fix round 1 (LOW): the library's own error text holds the recipient the server refused; ours holds a code only.
  it('a send the server refuses at the recipient rejects with a code only: no address, user or password in message, stack or any field', async () => {
    await withServer(
      {
        secure: false,
        key,
        cert,
        onRcptTo(address, _session, cb) {
          cb(new Error(`550 mailbox ${address.address} unavailable, login ${USER} ${PASSWORD}`));
        },
      },
      async (port, got) => {
        const mailer = createSmtpMailer(config(port), { tlsCa: cert });
        const e = await failure(mailer.sendLoginCode({ to: TO, code: CODE }));
        expect(e).toBeInstanceOf(SmtpSendError);
        expect((e as SmtpSendError).code).toMatch(/^E[A-Z]{2,20}$/);
        expect(got.messages).toHaveLength(0);
        const leaked = everythingIn(e);
        for (const secret of [TO, 'amira.test', 'unavailable', PASSWORD, USER, CODE])
          expect(leaked).not.toContain(secret);
      },
    );
  });

  // Fix round 1 (LOW): implicit TLS (port 465 style: TLS from the first byte), tls 'implicit'.
  it('delivers a login-code mail over implicit TLS (secure server, tls implicit); a plain-text server on that setting is refused', async () => {
    await withServer({ secure: true, key, cert }, async (port, got) => {
      await createSmtpMailer({ ...config(port), tls: 'implicit' }, { tlsCa: cert }).sendLoginCode({
        to: TO,
        code: CODE,
      });
      expect(got.messages).toHaveLength(1);
      expect(got.messages[0]?.raw).toContain(CODE);
      expect(got.authAttempts).toEqual([{ user: USER, secure: true }]);
    });
    // implicit TLS against a server that speaks plain text: no login, no mail
    await withServer(
      { secure: false, key, cert, authOptional: true, allowInsecureAuth: true },
      async (port, got) => {
        const e = await failure(
          createSmtpMailer({ ...config(port), tls: 'implicit' }, { tlsCa: cert }).sendLoginCode({
            to: TO,
            code: CODE,
          }),
        );
        expect(got.messages).toHaveLength(0);
        expect(got.authAttempts).toHaveLength(0);
        for (const secret of [TO, PASSWORD, USER]) expect(everythingIn(e)).not.toContain(secret);
      },
    );
  });
});

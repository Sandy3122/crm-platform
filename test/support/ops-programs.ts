// The two programs that people run for a partner, started here as those people start them: an operator makes a sandbox
// (tools/ops/create-sandbox.ts), and the clinic's administrator registers the partner's client (tools/ops/register-client.mjs).
import { type ChildProcess, spawn } from 'node:child_process';
import { expect } from 'vitest';
import type { Clock } from '../../src/platform/clock/index.ts';
import type { IdentityKeys } from '../../src/platform/identity/index.ts';
import type { TestDb } from './db.ts';
import { DB_PASSWORD } from './env.ts';
import type { OutboxMailer } from './identity.ts';
import { codeAt } from './second-factor.ts';

const closed = (child: ChildProcess) => new Promise<number | null>((r) => child.on('close', r));

/**
 * ops:create-sandbox against this test's own database. It has the real time, not a test clock. `keys`: the identity keys of the API
 * the administrator signs in at. The address goes in on standard input and must never come out again.
 */
export async function runCreateSandbox(
  t: TestDb,
  keys: IdentityKeys,
  o: { operator: string; ticket: string; partner: string; address: string },
  more: string[] = [],
): Promise<{ code: number | null; out: string }> {
  const args = ['--operator', o.operator, '--ticket', o.ticket, '--partner', o.partner, '--country', 'AE'];
  const child = spawn(process.execPath, ['tools/ops/create-sandbox.ts', ...args, ...more], {
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
      CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
    },
  });
  let out = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (d: Buffer) => {
      out += d;
    });
  child.stdin.end(`${o.address}\n`);
  const code = await closed(child);
  expect(out).not.toContain(o.address);
  return { code, out };
}

export interface Administrator {
  email: string;
  /** the secret in the administrator's authenticator app */
  secret: Uint8Array;
  mail: OutboxMailer;
  clock: Clock;
}

/** Runs register-client.mjs and types an answer to each question, as the administrator would. `stopAt`: Ctrl-C at that question. */
export async function runRegisterClient(
  who: Administrator,
  o: { apiUrl: string; publicKeyFile: string; role: string; factor?: string; stopAt?: string },
): Promise<{ status: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ['tools/ops/register-client.mjs'], {
    env: {
      PATH: process.env.PATH,
      API_URL: o.apiUrl,
      CRM_API_HOST: 'api.example.com',
      PUBLIC_KEY_FILE: o.publicKeyFile,
      CLIENT_NAME: 'Calendar bridge',
      PURPOSE: 'Reads Contacts for the calendar',
      ROLE: o.role,
    },
  });
  const answers: [question: string, answer: () => string][] = [
    ['the address we gave you? (yes/no): ', () => 'yes'],
    ['Your e-mail address: ', () => who.email],
    ['The code from the e-mail (not shown): ', () => who.mail.codeFor(who.email)],
    ['authenticator app (not shown): ', () => o.factor ?? codeAt(who.secret, who.clock.now())],
    ['Register it? (yes/no): ', () => 'yes'],
  ];
  let out = '';
  let err = '';
  child.stderr.on('data', (d: Buffer) => {
    err += d;
  });
  child.stdout.on('data', (d: Buffer) => {
    out += d;
    const next = answers[0];
    if (!next || !out.endsWith(next[0])) return;
    answers.shift();
    if (o.stopAt && next[0].includes(o.stopAt)) child.kill('SIGINT');
    else child.stdin.write(`${next[1]()}\n`);
  });
  return { status: await closed(child), out, err };
}

/** The client id that register-client.mjs prints for the partner. */
export const printedClientId = (out: string): string => /partner: (sc1\.\S+)$/m.exec(out)?.[1] as string;

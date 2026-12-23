// M12-18: tools/ops/register-client.mjs, our own tool with which a clinic's administrator registers a partner's client until the screen
// of M12-25 exists, and, since M12-25b, gives an existing client a new key or another role (docs/runbooks/partner-sandbox.md section 5). It handles sign-in codes and a session, so its refusals are tested:
// the host, a private key, codes on the screen, and Ctrl-C. Real API, real sign-in, synthetic data only.
import { spawn } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSandbox } from '../src/app/sandbox.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { startWorld, type World } from './support/contract-world.ts';
import { addStaffMember, cookieFrom, OutboxMailer, post } from './support/identity.ts';
import { makeKeyPair } from './support/partner-samples.ts';
import { codeAt, enrol } from './support/second-factor.ts';
import { postToken, tokenForm } from './support/service-client.ts';

const TOOL = 'tools/ops/register-client.mjs';
const tool = await import(new URL(`../${TOOL}`, import.meta.url).href);
const email = 'partner.admin@example.invalid';
const mail = new OutboxMailer();
const { publicJwk, privateKeyPem } = makeKeyPair();
const dir = mkdtempSync(join(tmpdir(), 'crm-register-'));
const publicKeyFile = join(dir, 'public.json');
let w: World;
let tenantId: string;
let secret: Buffer;

beforeAll(async () => {
  w = await startWorld({ mailer: mail });
  const by = { operator: 'ops.handle', ticket: 'OPS-1218', correlationId: uuidv7() };
  const sandbox = { partner: 'sample-partner', number: 1, country: 'AE' as const, adminEmail: email, by };
  ({ tenantId } = await createSandbox(w.t.db, w.keys, sandbox, w.clock));
  // the admin sets up the authenticator app, as on the settings screen
  await post(w.base, '/v1/auth/code', { email });
  const session = await post(w.base, '/v1/auth/session', { email, code: mail.codeFor(email) });
  expect(session.status).toBe(201);
  ({ secret } = await enrol(w, cookieFrom(session).slice('__Host-crm_session='.length)));
  writeFileSync(publicKeyFile, JSON.stringify(publicJwk));
}, 180_000);
afterAll(async () => {
  rmSync(dir, { recursive: true });
  await w?.stop();
});

/** Runs the program and types an answer to each question, as the administrator would. `stopAt`: Ctrl-C at that question. */
async function run(
  o: {
    role?: string;
    key?: string;
    factor?: string;
    apiUrl?: string;
    stopAt?: string;
    /** M12-25b: `new-key` or `change-role` for the client with this id (sc1....) */
    action?: 'new-key' | 'change-role';
    client?: string;
    /** change-role on a client that is limited to Locations: where, or the word that widens */
    location?: string;
    widen?: string;
    /** who signs in: the administrator unless given */
    as?: { email: string; secret: Buffer };
  } = {},
) {
  w.clock.advance(4 * 60_000); // an authenticator code works once, and five e-mail codes are sent in 15 minutes
  const who = o.as ?? { email, secret };
  const child = spawn(process.execPath, [TOOL], {
    env: {
      PATH: process.env.PATH,
      API_URL: o.apiUrl ?? w.base,
      CRM_API_HOST: 'api.example.com',
      PUBLIC_KEY_FILE: o.key ?? publicKeyFile,
      CLIENT_NAME: 'Calendar bridge',
      PURPOSE: 'Reads Contacts for the calendar',
      ROLE: o.role ?? 'Front desk',
      ...(o.action ? { ACTION: o.action, CLIENT: o.client ?? '' } : {}),
      ...(o.location ? { LOCATION: o.location } : {}),
      ...(o.widen ? { WIDEN: o.widen } : {}),
    },
  });
  const last = { 'new-key': 'Change the key? (yes/no): ', 'change-role': 'Change the role? (yes/no): ' };
  const answers: [question: string | RegExp, answer: () => string][] = [
    ['the address we gave you? (yes/no): ', () => 'yes'],
    ['Your e-mail address: ', () => who.email],
    ['The code from the e-mail (not shown): ', () => mail.codeFor(who.email)],
    ['authenticator app (not shown): ', () => o.factor ?? codeAt(who.secret, w.clock.now())],
    [
      o.action === 'change-role' ? /\(yes\/no\): $/ : o.action ? last[o.action] : 'Register it? (yes/no): ',
      () => 'yes',
    ],
  ];
  let out = '';
  let err = '';
  child.stderr.on('data', (d: Buffer) => {
    err += d;
  });
  child.stdout.on('data', (d: Buffer) => {
    out += d;
    const next = answers[0];
    if (!next || !(typeof next[0] === 'string' ? out.endsWith(next[0]) : next[0].test(out))) return;
    answers.shift();
    if (o.stopAt && typeof next[0] === 'string' && next[0].includes(o.stopAt)) child.kill('SIGINT');
    else child.stdin.write(`${next[1]()}\n`);
  });
  const status = await new Promise((r) => child.on('close', r));
  return { status, out, err };
}
const count = async (sql: string) => Number((await w.root.query(sql, [tenantId])).rows[0].n);
const active = () =>
  count(`select count(*) n from iam.service_client where tenant_id = $1 and status = 'active'`);
const openSessions = () =>
  count(`select count(*) n from iam.session where tenant_id = $1 and ended_at is null`);

/** The partner's side: a token for the client id the program printed, and reads with it. */
async function signedIn(out: string) {
  const clientId = /partner: (sc1\.\S+)$/m.exec(out)?.[1] as string;
  const key = { alg: 'ES256' as const, privateKey: createPrivateKey(privateKeyPem) };
  const granted = await postToken(w, tokenForm({ clientId, key }, w.clock.now()));
  const { access_token } = (await granted.json()) as { access_token: string };
  return (path: string) => fetch(w.base + path, { headers: { authorization: `Bearer ${access_token}` } });
}

describe('register-client.mjs', () => {
  it('registers a client with the steps of the runbook, signs out, and the partner can call the API', async () => {
    const before = await openSessions();
    const { status, out, err } = await run();
    expect({ status, err }).toEqual({ status: 0, err: '' });
    expect(out).toContain(`You will sign in at: ${new URL(w.base).host}`);
    expect(await openSessions()).toBe(before);
    const get = await signedIn(out);
    expect(((await (await get('/v1/contacts')).json()) as { data: unknown[] }).data).toHaveLength(6);
    // as the guides and the runbook say: a role made for people opens no feed, the one made for programs does
    expect((await get('/v1/changes')).status).toBe(403);
    const program = await signedIn((await run({ role: 'Partner program' })).out);
    for (const path of ['/v1/changes', '/v1/webhook-endpoints', '/v1/contacts'])
      expect((await program(path)).status, path).toBe(200);
    for (const path of ['/v1/deals', '/v1/tasks']) expect((await program(path)).status, path).toBe(403);
    const roles = await w.root.query(
      `select distinct r.name from iam.role r join iam.role_permission p on p.role_id = r.id and p.tenant_id = r.tenant_id
        where r.tenant_id = $1 and p.permission in ('changes.view', 'webhooks.manage') order by r.name`,
      [tenantId],
    );
    expect(roles.rows).toEqual([{ name: 'Partner program' }, { name: 'Tenant admin' }]);
  });

  it.each([
    ['a wrong authenticator code', { factor: '000000' }, 'not_accepted'],
    ['a role that does not exist', { role: 'No such role' }, 'Front desk'],
    ['a role a client may not have', { role: 'Tenant admin' }, 'admin_role'],
    ['Ctrl-C after signing in', { stopAt: 'Register it?' }, 'stopped'],
  ])('%s: no client is left, and the session is ended', async (_what, o, why) => {
    const before = [await active(), await openSessions()];
    const { status, out, err } = await run(o);
    expect(status).toBe(1);
    expect(err).toContain(why);
    expect(out).toContain('Signed out.');
    expect(out).not.toContain('Done');
    expect([await active(), await openSessions()]).toEqual(before);
  });

  it('a new key and a new role for a client that exists: the old key works until the end of the overlap, nothing is registered again', async () => {
    const first = await run();
    const clientId = /partner: (sc1\.\S+)$/m.exec(first.out)?.[1] as string;
    const old = { alg: 'ES256' as const, privateKey: createPrivateKey(privateKeyPem) };
    const next = makeKeyPair();
    const nextFile = join(dir, 'next.json');
    writeFileSync(nextFile, JSON.stringify(next.publicJwk));
    const fresh = { alg: 'ES256' as const, privateKey: createPrivateKey(next.privateKeyPem) };
    const tokenStatus = async (key: typeof old) =>
      (await postToken(w, tokenForm({ clientId, key }, w.clock.now()))).status;
    expect(await tokenStatus(fresh)).toBe(401);

    const before = await active();
    const rotated = await run({ action: 'new-key', client: clientId, key: nextFile });
    expect({ status: rotated.status, err: rotated.err }).toEqual({ status: 0, err: '' });
    expect(rotated.out).toContain('Signed out.');
    expect([await tokenStatus(fresh), await tokenStatus(old), await active()]).toEqual([200, 200, before]);

    // the role: replaced by the one named, and the client keeps its id and its key
    const program = await run({ action: 'change-role', client: clientId, role: 'Partner program' });
    expect({ status: program.status, err: program.err }).toEqual({ status: 0, err: '' });
    const granted = await postToken(w, tokenForm({ clientId, key: fresh }, w.clock.now()));
    const { access_token } = (await granted.json()) as { access_token: string };
    const headers = { authorization: `Bearer ${access_token}` };
    const feed = await fetch(`${w.base}/v1/changes`, { headers });
    expect(feed.status).toBe(200);
    expect(await active()).toBe(before);
    // a client left without a role (its second call failed): the same job gives it the role
    await w.root.query(
      `delete from iam.role_assignment where tenant_id = $1
        and service_client_id = (select id from iam.service_client where tenant_id = $1 and client_id = $2)`,
      [tenantId, clientId],
    );
    const bare = await run({ action: 'change-role', client: clientId, role: 'Front desk' });
    expect({ status: bare.status, err: bare.err }).toEqual({ status: 0, err: '' });
    expect(bare.out).toContain('Now it has: no role.');
    const again = await postToken(w, tokenForm({ clientId, key: fresh }, w.clock.now()));
    const given = (await again.json()) as { access_token: string };
    const read = await fetch(`${w.base}/v1/contacts`, {
      headers: { authorization: `Bearer ${given.access_token}` },
    });
    expect(read.status).toBe(200);
    // a client the clinic does not have is not changed, and nothing is made
    const none = await run({ action: 'new-key', client: 'sc1.nobody', key: nextFile });
    expect(none.status).toBe(1);
    expect(none.err).toContain('no client sc1.nobody');
  });

  it('a client limited to Locations keeps that: refused without a choice, LOCATION keeps it to that place, WIDEN needs the word', async () => {
    // a second Location, and the Contacts split between the two
    const [{ id: first }] = (
      await w.root.query(`select id from platform.location where tenant_id = $1`, [tenantId])
    ).rows;
    const second = uuidv7();
    await w.root.query(
      `insert into platform.location (tenant_id, id, name, country_code, time_zone, phone_country)
       values ($1, $2, 'Second Clinic', 'AE', 'Asia/Dubai', 'AE')`,
      [tenantId, second],
    );
    await w.root.query(
      `update contact.contact set location_id = case when id in
         (select id from contact.contact where tenant_id = $1 order by id limit 2) then $3::uuid else $2::uuid end
        where tenant_id = $1`,
      [tenantId, first, second],
    );
    const clientId = /partner: (sc1\.\S+)$/m.exec((await run()).out)?.[1] as string;
    const key = { alg: 'ES256' as const, privateKey: createPrivateKey(privateKeyPem) };
    const reads = async () => {
      const granted = await postToken(w, tokenForm({ clientId, key }, w.clock.now()));
      const { access_token } = (await granted.json()) as { access_token: string };
      const headers = { authorization: `Bearer ${access_token}` };
      const answer = (await (await fetch(`${w.base}/v1/contacts`, { headers })).json()) as {
        data: { id: string }[];
      };
      return answer.data.map((c) => c.id);
    };
    const held = async () =>
      (
        await w.root.query(
          `select scope_type, location_id from iam.role_assignment where tenant_id = $1
            and service_client_id = (select id from iam.service_client where tenant_id = $1 and client_id = $2)
            order by 1, 2`,
          [tenantId, clientId],
        )
      ).rows;
    const job = { action: 'change-role' as const, client: clientId, role: 'Partner program' };

    expect((await reads()).length).toBe(6);
    const there = await run({ ...job, location: 'Second Clinic' });
    expect({ status: there.status, err: there.err }).toEqual({ status: 0, err: '' });
    expect(there.out).toContain('"Partner program" at Second Clinic');
    const kept = await held();
    expect(kept).toEqual([{ scope_type: 'location', location_id: second }]);
    expect((await reads()).length).toBe(2);

    // no choice: refused, and the grant is as it was
    const refused = await run(job);
    expect(refused.status).toBe(1);
    expect(refused.err).toContain('LOCATION=');
    expect(refused.err).toContain('WIDEN=yes');
    expect(refused.out).toContain('Signed out.');
    expect(await held()).toEqual(kept);
    // only the word yes widens
    const wrong = await run({ ...job, widen: 'true' });
    expect(wrong.status).toBe(1);
    expect(wrong.err).toContain('the word yes');
    expect(await held()).toEqual(kept);
    // the other Location: the first Location's Contacts are not readable, only the other's
    const moved = await run({ ...job, location: first });
    expect(moved.status).toBe(0);
    expect(await held()).toEqual([{ scope_type: 'location', location_id: first }]);
    expect((await reads()).length).toBe(4);
    // the whole clinic, with the word: the question says ALL locations
    const wide = await run({ ...job, widen: 'yes' });
    expect({ status: wide.status, err: wide.err }).toEqual({ status: 0, err: '' });
    expect(wide.out).toContain('ALL locations');
    expect(await held()).toEqual([{ scope_type: 'tenant', location_id: null }]);
    expect((await reads()).length).toBe(6);
  });

  it('a signed-in person without the right to manage service clients changes nothing, and is signed out', async () => {
    const other = 'front.desk.person@example.invalid';
    await addStaffMember(w.t.db, w.keys, { tenantId, email: other });
    await post(w.base, '/v1/auth/code', { email: other });
    const session = await post(w.base, '/v1/auth/session', { email: other, code: mail.codeFor(other) });
    expect(session.status).toBe(201);
    const { secret: theirs } = await enrol(w, cookieFrom(session).slice('__Host-crm_session='.length));

    const first = await run();
    const clientId = /partner: (sc1\.\S+)$/m.exec(first.out)?.[1] as string;
    const next = makeKeyPair();
    const nextFile = join(dir, 'other.json');
    writeFileSync(nextFile, JSON.stringify(next.publicJwk));
    const before = [await active(), await openSessions()];
    const as = { email: other, secret: theirs };
    for (const o of [
      { action: 'new-key' as const, key: nextFile },
      { action: 'change-role' as const, role: 'Partner program' },
    ]) {
      const { status, out, err } = await run({ ...o, client: clientId, as });
      expect(status).toBe(1);
      expect(err).toContain('403');
      expect(out).toContain('Signed out.');
      expect(out).not.toContain('Done');
    }
    // the client still has its first key only, and no new key was accepted
    const key = { alg: 'ES256' as const, privateKey: createPrivateKey(next.privateKeyPem) };
    expect((await postToken(w, tokenForm({ clientId, key }, w.clock.now()))).status).toBe(401);
    expect([await active(), await openSessions()]).toEqual(before);
  });

  it('a private key is refused before anything is sent, and is not printed', async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const file = join(dir, 'private.json');
    for (const part of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k']) {
      writeFileSync(file, JSON.stringify({ kty: 'RSA', n: 'x', [part]: 'made-up-value' }));
      expect(() => tool.readPublicKey(file), part).toThrow(/PRIVATE key/);
    }
    const { status, out, err } = await run({ key: file, apiUrl });
    server.close();
    expect({ status, requests }).toEqual({ status: 1, requests: 0 });
    expect(out + err).not.toContain('made-up-value');
    writeFileSync(file, privateKeyPem);
    expect(() => tool.readPublicKey(file)).toThrow(
      /^PUBLIC_KEY_FILE cannot be read as a public key in JSON form$/,
    );
  });

  it('talks only to this computer and the one configured host, unless the flag is given', () => {
    const at = tool.checkedOrigin;
    expect(at('http://127.0.0.1:3000', undefined)).toBe('http://127.0.0.1:3000');
    expect(at('https://api.example.com/x', 'api.example.com')).toBe('https://api.example.com');
    expect(() => at('http://api.example.com', 'api.example.com')).toThrow(/https/);
    for (const other of ['https://evil.example.net', 'https://api.example.com.evil.example.net'])
      expect(() => at(other, 'api.example.com')).toThrow(/not our host/);
    expect(() => at('https://api.example.com', undefined)).toThrow(/not our host/);
    expect(at('https://test.example.net', 'api.example.com', true)).toBe('https://test.example.net');
    expect(() => at('http://test.example.net', undefined, true)).toThrow(/https/);
  });

  it('in a terminal a code is not shown while it is typed, and Ctrl-C reaches the program', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = '';
    let interrupted = 0;
    output.on('data', (d: Buffer) => {
      shown += d;
    });
    const onInterrupt = () => void interrupted++;
    const prompt = tool.createPrompt({ input, output, terminal: true, onInterrupt });
    const name = prompt.ask('Name');
    input.write('visible\r');
    expect(await name).toBe('visible');
    const code = prompt.ask('Code', { secret: true });
    input.write('246810\r');
    expect(await code).toBe('246810');
    expect(shown).toContain('visible');
    expect(shown).toContain('Code: ');
    expect(shown).not.toMatch(/246|810/);
    input.write('\x03');
    await new Promise((r) => setImmediate(r));
    expect(interrupted).toBe(1);
    prompt.close();
  });
});

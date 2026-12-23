// M12-20, first part (docs/build/TASKS-M12.md): a partner in a sandbox, from the operator's command to the day its access is taken away,
// as one story on real PostgreSQL 18. The API is `composeApi`, the worker's work is `composeWorkerRuntime`; both use one secret
// store, as the two processes do. The partner is the sample programs of docs/api/samples, the files a partner copies.
//
// Steps (each asserted):
//   1 the operator makes the sandbox with ops:create-sandbox; its administrator signs in, sets up the authenticator app and
//     registers the partner's client with register-client.mjs, with the ready role "Partner program";
//   2 the partner gets a token, reads everything, and makes its webhook endpoint; a change arrives as a signed webhook that the
//     sample receiver AND the outside package `standardwebhooks` accept, and starts the next sync; no old name stays in the copy;
//   3 the receiver answers 410: the endpoint is off. The clinic changes, merges and erases; the partner catches up from the feed;
//   4 the endpoint is on again and one lost webhook is sent again with the same `webhook-id`; a repeat is dropped, an old one refused;
//   5 the key is changed: for 24 hours the old and the new key both fit, after that only the new one; the sample receiver refuses a
//     changed body and a webhook that only the old key signed;
//   6 a second sandbox: nothing of it is in any answer, page, webhook or copy, and the partner's key does not fit the client there;
//   7 after 31 days the place in the feed is gone (410): a full read;
//   8 the administrator disables the client: its token ends at once, no new one, a webhook that waits is not sent, the copy stands still.
// After steps 2, 3, 6 and 7 the copy is equal to what the API shows the partner, and holds the same records as the clinic sees.
//
// Done by hand, because no command or route exists: nothing is written to a table. The clock is moved, the worker's pools b and c
// are run one round at a time, and the hourly call that starts the purge of the feed is made here (the process makes it in
// src/app/worker.ts). Pools a and d do not run: no messages, no mail to administrators.
// Not as in production: `fetch` is replaced, so that a call to the one token address given to partners reaches this API; the endpoint's
// address is a small server of this test (`front`) that notes each webhook and hands it to the partner's receiver; the settings for
// service tokens (issuer, address, signing key) are made here, not read from the environment; and signup is an empty part, because the
// API needs it to show the sign-in routes and nobody signs up. Secrets and mail are kept in memory.
// Not here: https on port 443 and public addresses (webhook-egress*.test.ts; this receiver is on this machine), three days of
// retries and slow receivers (webhook-*.test.ts), key types and the `v1` signature (api-samples.test.ts). Synthetic data only.
import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebhookAsymmetric } from 'standardwebhooks';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { ensureFeedPurge } from '../src/platform/feed/index.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { createEmailCodeProvider } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { POOL_CONCURRENCY, type Runtime, TENANT_CAP } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { sandboxTenantId } from '../src/platform/tenancy/sandbox-id.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { withSession } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';
import { printedClientId, runCreateSandbox, runRegisterClient } from './support/ops-programs.ts';
import {
  type ApiClient,
  createReceiver,
  type Json,
  MemoryStore,
  makeKeyPair,
  PartnerClient,
  PartnerSync,
  RESOURCES,
  sorted,
  truth,
} from './support/partner-samples.ts';
import { enrol } from './support/second-factor.ts';
import { postToken, tokenForm } from './support/service-client.ts';
import { TOKEN_ENDPOINT_URL } from './support/service-client-keys.ts';
import { type Hit, Receiver } from './support/webhook-rig.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SESSION = '__Host-crm_session=';
const HOOKS = '/v1/webhook-endpoints';
/** The ready role opens no Deals and no tasks, so this partner leaves them out, as sync.mjs says. */
const { deal: _deal, task: _task, ...KEPT } = RESOURCES;

// the operator's command has the real time, so this story starts now
const clock = new TestClock(new Date());
const keys = testKeys();
const mail = new OutboxMailer();
const secrets = new InMemorySecretStore(); // one store: the API writes the signing keys, the worker reads them
const front = new Receiver();
const { publicJwk, privateKeyPem } = makeKeyPair();
let dir: string;
let t: TestDb;
let server: ApiServer;
let worker: Runtime;
let pools: { b: WorkerPool; c: WorkerPool };
let base = '';

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  await front.start();
  dir = mkdtempSync(join(tmpdir(), 'crm-m12-exit-'));
  const loaded = loadConfig({
    ...process.env,
    NODE_ENV: 'test',
    CRM_HTTP_PORT: '0',
    CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
    CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
    CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
    CRM_WEBHOOK_LOCAL_RECEIVERS: front.origin,
  } as NodeJS.ProcessEnv);
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const config = {
    ...loaded,
    serviceTokens: {
      issuer: 'https://id.test.invalid',
      audience: 'crm-api',
      endpointUrl: TOKEN_ENDPOINT_URL,
      signingKey: signingKey as never,
      signingKid: 'm12-exit-key-1',
    },
  };
  const logger = createLogger({ clock, destination: { write: () => true } as never });
  server = composeApi({
    db: t.db,
    config,
    clock,
    logger,
    log: logger.with({ tenantId: 'platform', correlationId: 'm12-exit' }),
    identity: createEmailCodeProvider({ db: t.db, clock, keys, mailer: mail }),
    signup: {} as never, // only mounted: nobody signs up here
    secrets,
    mailer: mail,
  }).server;
  base = `http://127.0.0.1:${await server.listen()}`;
  worker = composeWorkerRuntime({
    config,
    db: t.db,
    clock,
    logger,
    secrets,
    mailer: mail,
    gallaboxBaseUrl: 'http://127.0.0.1:9', // a sandbox has no WhatsApp; nothing listens there
  });
  // with the sizes the worker process gives them
  const pool = (letter: 'b' | 'c') =>
    new WorkerPool(t.db, worker.registry, clock, {
      pool: letter,
      workerId: `m12-exit-${letter}`,
      concurrency: POOL_CONCURRENCY[letter],
      ...(TENANT_CAP[letter] ? { inflightCapPerTenant: TENANT_CAP[letter] } : {}),
    });
  pools = { b: pool('b'), c: pool('c') };
  // the token address a partner is given is not where this API listens: exactly that address leads to it
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    real(url === TOKEN_ENDPOINT_URL ? `${base}/v1/oauth/token` : url, init),
  );
}, 120_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  program?.closeAllConnections();
  program?.close();
  front.stop();
  await server?.shutdown();
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// ---- the worker ----------------------------------------------------------------------------------------------------------
const drain = async (letter: 'b' | 'c') => {
  for (let i = 0; i < 100; i++) if ((await pools[letter].runOnce()).length === 0) return;
  throw new Error(`pool ${letter} never came to rest`);
};
/** Until every change has its number in the feed; a webhook for it then waits to be sent. */
async function number(tenantId: string) {
  const until = Date.now() + 20_000;
  do {
    await drain('b');
    const left = await t.db.withTenant(tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.change_entry where seq is null`.execute(
        tx.db,
      ),
    );
    if (left.rows[0]?.n === 0) return;
    // a transaction that is still open somewhere on this server holds it up: the worker looks again a second later
    // (a second of the story for each look: few enough looks that a webhook does not grow too old meanwhile)
    await new Promise((r) => setTimeout(r, 200));
    clock.advance(1_000);
  } while (Date.now() < until);
  throw new Error('changes are still waiting for a number');
}
const work = async (tenantId: string) => {
  await number(tenantId);
  await drain('c');
};

// ---- the people of a sandbox ---------------------------------------------------------------------------------------------
type Answer = { status: number; body: Json; etag: string };
/** A sandbox made by the operator's program, and its administrator, who signs in again when the session has run out. */
async function sandbox(partner: string, email: string) {
  const by = { operator: 'ops.handle', ticket: 'OPS-1220', partner, address: email };
  const run = await runCreateSandbox(t, keys, by, ['--yes']);
  expect(run.code, run.out).toBe(0);
  clock.set(new Date(Math.max(Date.now(), clock.now().getTime())));
  let cookie = '';
  let since = 0;
  const signIn = async () => {
    expect((await post(base, '/v1/auth/code', { email })).status).toBeLessThan(300);
    const session = await post(base, '/v1/auth/session', { email, code: mail.codeFor(email) });
    expect(session.status).toBe(201);
    cookie = cookieFrom(session).slice(SESSION.length);
    since = clock.now().getTime();
    return cookie;
  };
  const call = async (method: string, path: string, body?: unknown, etag?: string): Promise<Answer> => {
    if (clock.now().getTime() - since > 50 * MINUTE) await signIn();
    const res = await fetch(`${base}${path}`, {
      method,
      ...withSession(cookie, {
        ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
        ...(etag ? { 'if-match': etag } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300);
    return { status: res.status, body: JSON.parse(text), etag: res.headers.get('etag') ?? '' };
  };
  const tenantId = sandboxTenantId(partner, 1);
  expect(run.out).toContain(tenantId);
  return {
    tenantId,
    email,
    signIn,
    call,
    /** every record of the types the partner keeps, as `type/id` with its version */
    async records(): Promise<string[]> {
      const all: string[] = [];
      for (const [type, path] of Object.entries(KEPT)) {
        const { body } = await call(
          'GET',
          `${path}?limit=200${type === 'company' ? '&include_archived=true' : ''}`,
        );
        expect(body.next_cursor).toBeNull();
        all.push(...body.data.map((r: Json) => `${type}/${r.id} ${r.version}`));
      }
      return all.sort();
    },
    async contact(name: string): Promise<string> {
      const { body } = await call('GET', '/v1/contacts?limit=200');
      return body.data.find((r: Json) => r.name === name).id;
    },
    async rename(id: string, name: string) {
      const { etag } = await call('GET', `/v1/contacts/${id}`);
      await call('PATCH', `/v1/contacts/${id}`, { name }, etag);
    },
    add: async (name: string): Promise<string> => (await call('POST', '/v1/contacts', { name })).body.id,
    erase: (id: string) => call('POST', `/v1/contacts/${id}/erasure`, {}),
  };
}
type Sandbox = Awaited<ReturnType<typeof sandbox>>;
/** The administrator sets up the authenticator app and registers a client with the ready role. Gives the client's id. */
async function register(at: Sandbox, jwk: object): Promise<string> {
  const { secret } = await enrol({ base, clock }, await at.signIn());
  clock.advance(4 * MINUTE); // an authenticator code works once
  const publicKeyFile = join(dir, 'client-public.json');
  writeFileSync(publicKeyFile, JSON.stringify(jwk));
  const run = await runRegisterClient(
    { email: at.email, secret, mail, clock },
    { apiUrl: base, publicKeyFile, role: 'Partner program' },
  );
  expect({ status: run.status, err: run.err }).toEqual({ status: 0, err: '' });
  const id = printedClientId(run.out);
  expect(id).toContain(at.tenantId);
  return id;
}
/** Asks for a token for this client, signed with this key. */
const tokenFor = (id: string, pem: string) =>
  postToken(
    { base },
    tokenForm({ clientId: id, key: { alg: 'ES256', privateKey: createPrivateKey(pem) } }, clock.now()),
  );

// ---- the partner's side --------------------------------------------------------------------------------------------------
const store = new MemoryStore();
const done = new Set<string>();
/** the changes its receiver passed on: the reason to run the sync */
const queue: Json[] = [];
/** the public keys the partner trusts now */
let trusted: string[] = [];
let program: Server | undefined;
let programUrl = '';

/** Gives a webhook to the partner's receiver, as it came. */
const deliver = async (hit: Hit): Promise<number> =>
  (await fetch(programUrl, { method: 'POST', headers: webhookHeaders(hit), body: hit.body })).status;
const webhookHeaders = (hit: Hit) =>
  Object.fromEntries(Object.entries(hit.headers).filter(([name]) => name.startsWith('webhook-')));
/** The check of the outside package, at the time of this story. */
function outsideCheck(hit: Hit, key: string): boolean {
  vi.useFakeTimers({ toFake: ['Date'], now: clock.now() });
  try {
    new WebhookAsymmetric(endpointId, [key]).verify(hit.body, webhookHeaders(hit));
    return true;
  } catch {
    return false;
  } finally {
    vi.useRealTimers();
  }
}
/** Runs the sync when a webhook asked for it. */
async function reactToWebhooks() {
  expect(queue.length).toBeGreaterThan(0);
  queue.length = 0;
  await sync.run();
}
/** The copy is what the API shows the partner, and the partner misses nothing that the clinic sees. */
async function copyIsEqual() {
  expect(sorted(store.records)).toEqual(sorted(await truth(partner, KEPT)));
  expect([...store.records].map(([key, r]) => `${key} ${r.version}`).sort()).toEqual(await A.records());
}
const endpoint = async () => await partner.request('GET', `${HOOKS}/${endpointId}`);
const deliveries = async (state: string): Promise<Json[]> =>
  (await partner.request('GET', `${HOOKS}/${endpointId}/deliveries?state=${state}`)).body.data;

// ---- the story's shared state ----------------------------------------------------------------------------------------------
let A: Sandbox;
let B: Sandbox;
let clientId = '';
let partner: ApiClient;
let sync: InstanceType<typeof PartnerSync>;
let endpointId = '';
let one = '';
let two = '';

describe('M12-20: a partner in a sandbox, end to end', () => {
  it('step 1: the operator makes the sandbox, its administrator registers the partner with the ready role', async () => {
    A = await sandbox('exit-lab-one', 'admin.one@example.invalid');
    B = await sandbox('exit-lab-two', 'admin.two@example.invalid');
    clientId = await register(A, publicJwk);
    const now = () => clock.now().getTime();
    // the usual limit of calls a minute holds here: told to wait, the program waits, on the clock of this story
    const wait = async (ms: number) => clock.advance(Math.ceil(ms));
    partner = new PartnerClient({
      apiUrl: base,
      tokenUrl: TOKEN_ENDPOINT_URL,
      clientId,
      privateKeyPem,
      now,
      wait,
    });
    sync = new PartnerSync(partner, store, KEPT);
    // the role is narrow: what it does not name stays closed
    await expect(partner.request('GET', '/v1/deals')).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    });
  }, 120_000);

  it('step 2: the first full read, the endpoint, and a change that arrives as a signed webhook', async () => {
    two = await A.contact('Sample Person Two');
    one = await A.contact('Sample Person One');
    await A.call('POST', '/v1/conversations', { channel: 'whatsapp', contact_id: one });
    await number(A.tenantId);
    await sync.run();
    expect(Object.keys(KEPT).map((type) => store.ids(type).length)).toEqual([6, 2, 3, 1]);
    await copyIsEqual();

    const made = await partner.request('POST', HOOKS, {
      body: {
        name: 'Record copy',
        url: front.url,
        subscriptions: [
          { resource_type: 'contact', change_types: ['created', 'updated', 'merged', 'erased'] },
          { resource_type: 'inquiry', change_types: ['created', 'updated'] },
        ],
      },
    });
    endpointId = made.body.endpoint.id;
    trusted = [made.body.endpoint.keys[0].public_key];
    program = createReceiver({
      endpointId,
      keys: () => trusted,
      seen: (id) => done.has(id),
      remember: (id) => void done.add(id),
      onChange: (entry) => void queue.push(entry),
      now: () => clock.now().getTime(),
    });
    await new Promise<void>((r) => program?.listen(0, '127.0.0.1', r));
    programUrl = `http://127.0.0.1:${(program.address() as AddressInfo).port}`;
    front.answer = async (hit) => ({ status: await deliver(hit) });

    await A.rename(two, 'Sample Person 2');
    await work(A.tenantId);
    expect(front.hits).toHaveLength(1);
    const hit = front.hits[0] as Hit;
    expect(queue).toMatchObject([{ resource_type: 'contact', id: two, change_type: 'updated' }]);
    expect(outsideCheck(hit, trusted[0] as string)).toBe(true);
    expect(outsideCheck({ ...hit, body: `${hit.body} ` }, trusted[0] as string)).toBe(false);
    expect(await deliveries('delivered')).toMatchObject([
      { webhook_id: hit.headers['webhook-id'], last_status: 204 },
    ]);
    await reactToWebhooks();
    expect(store.records.get(`contact/${two}`)?.name).toBe('Sample Person 2');

    // the person in the conversation gets another name: the old one is nowhere in the copy
    expect(JSON.stringify([...store.records])).toContain('Sample Person One');
    await A.rename(one, 'Sample Person Renamed');
    await work(A.tenantId);
    await reactToWebhooks();
    expect(store.records.get(`contact/${one}`)?.name).toBe('Sample Person Renamed');
    expect(JSON.stringify([...store.records])).not.toContain('Sample Person One');
    await copyIsEqual();
  });

  it('step 3: the receiver is gone; the clinic changes, merges and erases; the feed brings all of it', async () => {
    front.hits.length = 0;
    front.answer = () => ({ status: 410 });
    await A.rename(two, 'Sample Person Two again');
    await A.rename(await A.contact('Sample Person Five'), 'Sample Person 5');
    const seven = await A.add('Sample Person Seven');
    const eight = await A.add('Sample Person Eight');
    await work(A.tenantId);
    expect((await endpoint()).body.state).toBe('disabled');
    const lost = await deliveries('dead');
    expect(lost).toHaveLength(4);
    // the first answers of 410 ended it: what still waited was never sent
    expect(front.hits.length).toBeLessThan(4);
    expect(lost.filter((d) => d.last_status === 410)).toHaveLength(front.hits.length);

    // no webhook tells the partner of these
    const three = await A.contact('Sample Person Three');
    const ofOne = ['inquiry', 'conversation'].flatMap((type) => store.idsOfContact(type, one));
    expect(ofOne).toHaveLength(2);
    const merge = (await A.call('POST', '/v1/contact-merges', { loser_id: one, survivor_id: seven })).body;
    await A.call('POST', `/v1/contact-merges/${merge.id}/confirm`, {}, `"${merge.version}"`);
    await A.erase(three);
    const before = front.hits.length;
    await work(A.tenantId);
    expect(front.hits).toHaveLength(before);
    expect(queue).toEqual([]);

    expect(store.has('contact', one) && store.has('contact', three)).toBe(true);
    await sync.run(); // the partner's own round, every few minutes
    await copyIsEqual();
    expect([one, three, seven, eight].map((id) => store.has('contact', id))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(['inquiry', 'conversation'].flatMap((type) => store.idsOfContact(type, seven))).toEqual(ofOne);
  });

  it('step 4: on again, one lost webhook is sent again; a repeat is dropped and an old one refused', async () => {
    const lost = front.hits.find((h) => h.data.id === two) as Hit;
    const id = lost.headers['webhook-id'] as string;
    front.hits.length = 0;
    front.answer = async (hit) => ({ status: await deliver(hit) });
    clock.advance(10 * MINUTE);
    const enabled = await partner.request('POST', `${HOOKS}/${endpointId}/enable`, {
      ifMatch: (await endpoint()).etag as string,
    });
    expect(enabled.body.state).toBe('healthy');
    const delivery = (await deliveries('dead')).find((d) => d.webhook_id === id);
    const again = await partner.request('POST', `${HOOKS}/${endpointId}/deliveries/${delivery.id}/replay`);
    expect(again.status).toBe(202);
    await work(A.tenantId);
    // only the one that was asked for
    expect(front.hits.map((h) => h.headers['webhook-id'])).toEqual([id]);
    const hit = front.hits[0] as Hit;
    expect(outsideCheck(hit, trusted[0] as string)).toBe(true);
    expect(queue).toHaveLength(1);

    expect(await deliver(hit)).toBe(204);
    expect(queue).toHaveLength(1);
    await reactToWebhooks();
    // the first copy, from before the endpoint went off, is too old now, and so is this one 6 minutes later
    expect(await deliver(lost)).toBe(401);
    clock.advance(6 * MINUTE);
    expect(await deliver(hit)).toBe(401);
    expect(outsideCheck(hit, trusted[0] as string)).toBe(false);
    expect(queue).toEqual([]);
  });

  it('step 5: a new key: both fit for 24 hours, then only the new one', async () => {
    const old = trusted[0] as string;
    const next = async (name: string): Promise<Hit> => {
      front.hits.length = 0;
      await A.rename(two, name);
      await work(A.tenantId);
      expect(front.hits).toHaveLength(1);
      await reactToWebhooks(); // the partner's receiver took it with the keys it trusts now
      return front.hits[0] as Hit;
    };
    const rotated = await partner.request('POST', `${HOOKS}/${endpointId}/rotate-key`, {
      ifMatch: (await endpoint()).etag as string,
    });
    const fresh = rotated.body.endpoint.keys.map((k: Json) => k.public_key).find((k: string) => k !== old);
    expect(rotated.body.endpoint.keys).toHaveLength(2);
    // the partner has not changed its settings yet: it still trusts only the old key
    const during = await next('Sample Person Two, key one');
    expect([old, fresh].map((key) => outsideCheck(during, key))).toEqual([true, true]);
    trusted = [fresh];
    // the partner's own receiver, not only the outside package: it takes this webhook with the new key, but not with another body,
    // and not when only the old key has signed it
    expect(await deliver(during)).toBe(204);
    expect(await deliver({ ...during, body: during.body.replace('updated', 'erased') })).toBe(401);
    const signatures = (during.headers['webhook-signature'] as string).split(' ');
    expect(signatures).toHaveLength(2);
    const [byOld] = signatures
      .map((s): Hit => ({ ...during, headers: { ...during.headers, 'webhook-signature': s } }))
      .filter((hit) => outsideCheck(hit, old)) as [Hit];
    expect(await deliver(byOld)).toBe(401);
    clock.advance(24 * HOUR + MINUTE);
    const after = await next('Sample Person Two, key two');
    expect([old, fresh].map((key) => outsideCheck(after, key))).toEqual([false, true]);
    expect((await endpoint()).body.keys).toHaveLength(1);
  });

  it('step 6: a second sandbox: nothing of it reaches the partner, and its key does not fit the client there', async () => {
    front.hits.length = 0;
    const theirs = (await B.records()).map((r) => r.split(' ')[0] as string);
    expect(theirs).toHaveLength(11);
    for (const key of theirs) {
      const [type, id] = key.split('/') as [string, string];
      await expect(partner.request('GET', `${KEPT[type]}/${id}`), key).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
      });
    }
    await B.rename(await B.contact('Sample Person Two'), 'Sample Person of the second sandbox');
    await work(B.tenantId);
    await A.rename(two, 'Sample Person Two');
    await work(A.tenantId);
    expect(front.hits.map((h) => h.data.id)).toEqual([two]);
    await reactToWebhooks();
    await copyIsEqual();
    const feed = (await partner.request('GET', '/v1/changes?limit=200')).body;
    expect(feed.next_cursor).toBeNull();
    const seen = JSON.stringify([feed, front.hits, [...store.records]]);
    expect(seen).toContain(two);
    for (const key of theirs) expect(seen).not.toContain(key.split('/')[1]);

    // the other sandbox has a client of its own: its key gets a token, the partner's key does not
    const their = makeKeyPair();
    const there = await register(B, their.publicJwk);
    expect((await tokenFor(there, their.privateKeyPem)).status).toBe(200);
    expect((await tokenFor(there, privateKeyPem)).status).toBe(401);
  }, 120_000);

  it('step 7: after 31 days the place in the feed is gone: a full read makes the copy equal again', async () => {
    const cursor = store.cursor as string;
    const six = await A.contact('Sample Person Six');
    await A.erase(six);
    await work(A.tenantId);
    queue.length = 0; // the partner's program is down, and stays down
    clock.advance(31 * 24 * HOUR);
    await t.db.withTenant(A.tenantId, (tx) => ensureFeedPurge(tx, worker.registry, clock, uuidv7()));
    await drain('b');
    const place = `/v1/changes?cursor=${cursor}`;
    await expect(partner.request('GET', place)).rejects.toMatchObject({
      status: 410,
      code: 'cursor_expired',
    });
    expect(store.has('contact', six)).toBe(true);
    await sync.run();
    expect(store.has('contact', six)).toBe(false);
    expect(store.cursor).not.toBe(cursor);
    await copyIsEqual();
  });

  it('step 8: the client is disabled: no call, no token, no webhook, and the copy stands still', async () => {
    front.hits.length = 0;
    const token = () => tokenFor(clientId, privateKeyPem);
    const { access_token } = (await (await token()).json()) as Json;
    const read = async () =>
      (await fetch(`${base}/v1/contacts`, { headers: { authorization: `Bearer ${access_token}` } })).status;
    expect(await read()).toBe(200);
    const copy = sorted(store.records);

    // this webhook waits when the access ends
    await A.rename(two, 'Sample Person Two, too late');
    await number(A.tenantId);
    const client = (await A.call('GET', '/v1/service-clients')).body.data.find(
      (c: Json) => c.client_id === clientId,
    );
    await A.call('POST', `/v1/service-clients/${client.id}/disable`, undefined, client.etag);
    expect(await read()).toBe(401);
    expect((await token()).status).toBe(401);
    await drain('c');
    const after = await A.add('Sample Person Nine');
    await work(A.tenantId);
    expect(front.hits).toEqual([]);
    const { data } = (await A.call('GET', `${HOOKS}/${endpointId}/deliveries?limit=1`)).body;
    expect(data).toMatchObject([{ state: 'dropped', last_error: 'client_disabled', attempts: 0 }]);

    await expect(sync.run()).rejects.toMatchObject({ status: 401 });
    expect(sorted(store.records)).toEqual(copy);
    expect(store.has('contact', after)).toBe(false);
  });
});

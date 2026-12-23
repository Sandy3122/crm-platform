// M12-18: the code samples of the partner guides, run as a partner would run them: against the real composed API with the
// made-up records of a sandbox, and against webhooks signed by the CRM. No outside address is used. Synthetic data only.
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebhookAsymmetricSigner } from 'standardwebhooks';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSandbox } from '../src/app/sandbox.ts';
import { loadSandboxData } from '../src/app/sandbox-data.ts';
import { signWebhook } from '../src/platform/egress/index.ts';
import { ensureFeedPurge, feedPurgeKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { startWorld, type World } from './support/contract-world.ts';
import { makeSandbox } from './support/db.ts';
import { cookieFrom, OutboxMailer, post } from './support/identity.ts';
import {
  type ApiClient,
  createReceiver,
  MemoryStore,
  makeKeyPair,
  PartnerClient,
  PartnerSync,
  RESOURCES,
  verifyWebhook,
} from './support/partner-samples.ts';
import { codeAt, enrol } from './support/second-factor.ts';
import { registerClient, type Tenant } from './support/service-client.ts';
import { TOKEN_ENDPOINT_URL, thumbprintRef } from './support/service-client-keys.ts';
import { webhookRig } from './support/webhook-rig.ts';

let w: World;
let rig: ReturnType<typeof webhookRig>;
const mail = new OutboxMailer();
const servers: Server[] = [];
const HOUR = 3_600_000;
const RIGHTS = [
  'changes.view',
  'contacts.view',
  'contacts.manage',
  'companies.view',
  'inquiries.view',
  'deals.view',
  'tasks.view',
  'conversations.view',
];
/** what the clinic does itself in these tests: a hold and an erasure are not for a partner */
const CLINIC = [...RIGHTS, 'retention.manage', 'retention_hold.view'];

const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** A partner with a key pair made by the sample, registered in a new sandbox, and its client program. */
async function partner(name: string) {
  const tenant: Tenant = await makeSandbox(w.t.db, `${name} ${uuidv7().slice(-6)}`);
  await loadSandboxData(
    { db: w.t.db, clock: w.clock },
    { tenantId: tenant.tenantId, membershipId: tenant.adminMembershipId as string, currency: 'AED' },
  );
  await rig.number(tenant);
  const signIn = async (permissions: string[]) => {
    const { publicJwk, privateKeyPem } = makeKeyPair();
    const key = { alg: 'ES256', publicJwk, thumbprint: thumbprintRef(publicJwk) } as never;
    const { clientId } = await registerClient(w.t.db, tenant, { permissions, key });
    const now = () => w.clock.now().getTime();
    return { apiUrl: w.base, tokenUrl: TOKEN_ENDPOINT_URL, clientId, privateKeyPem, now };
  };
  const settings = await signIn(RIGHTS);
  return {
    tenant,
    settings,
    api: new PartnerClient(settings),
    clinic: new PartnerClient(await signIn(CLINIC)),
  };
}

/** Everything the API shows this client now, in the form the store keeps it. */
async function truth(api: ApiClient) {
  const all = new Map<string, unknown>();
  for (const [type, path] of Object.entries(RESOURCES))
    for await (const r of api.list(type === 'company' ? `${path}?include_archived=true` : path))
      all.set(`${type}/${r.id}`, r);
  return all;
}
/** `shared` of a phone says that another Contact has it too: it changes with the OTHER Contact, without an entry (syncing.md) */
const sorted = (m: Map<string, unknown>) =>
  JSON.parse(
    JSON.stringify(
      [...m].sort(([a], [b]) => (a < b ? -1 : 1)),
      (key, value) => (key === 'shared' ? undefined : value),
    ),
  );

beforeAll(async () => {
  // an erasure of a person with a phone needs it; read once, when the API starts
  vi.stubEnv('CRM_ERASURE_FINGERPRINT_KEY', randomBytes(32).toString('base64'));
  w = await startWorld({ mailer: mail });
  // the token address this API knows is not where it listens: exactly that address leads to it, and any other fails
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    real(url === TOKEN_ENDPOINT_URL ? `${w.base}/v1/oauth/token` : url, init),
  );
  vi.unstubAllEnvs();
  rig = webhookRig(w.t, w.clock, []);
  rig.registry.register(feedPurgeKind({ clock: w.clock, registry: () => rig.registry }));
}, 180_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await w?.stop();
});

describe('getting started', () => {
  it('the key of make-key.mjs is accepted, and client.mjs reads, creates and changes a record', async () => {
    const { api } = await partner('Samples start');
    const listed = (await api.request('GET', '/v1/contacts?limit=5')).body;
    expect(listed.data).toHaveLength(5);

    const key = uuidv7();
    const body = { name: 'Sample Person Seven' };
    const made = await api.request('POST', '/v1/contacts', { body, idempotencyKey: key });
    const again = await api.request('POST', '/v1/contacts', { body, idempotencyKey: key });
    expect(made.status).toBe(201);
    expect(again.body.id).toBe(made.body.id);

    const path = `/v1/contacts/${made.body.id}`;
    const { etag } = await api.request('GET', path);
    const change = { body: { name: 'Sample Person 7' }, ifMatch: etag as string };
    await api.request('PATCH', path, change);
    expect((await api.request('GET', path)).body.name).toBe('Sample Person 7');
    await expect(api.request('PATCH', path, change)).rejects.toMatchObject({
      status: 412,
      code: 'precondition_failed',
    });
    w.clock.advance(2 * HOUR); // the token has ended: the client gets a new one by itself
    expect((await api.request('GET', path)).status).toBe(200);
  });

  it('first-call.mjs runs from the command line; a wrong key is a refusal, not a crash', async () => {
    const { settings } = await partner('Samples first call');
    // a program of its own has the real time, and this API has the clock of the tests: a small server stands in for it
    const seen: string[] = [];
    const base = await listen(
      createServer((req, res) => {
        seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`.trim());
        res.writeHead(200, { 'content-type': 'application/json' });
        const token = { access_token: 'not-a-real-token', token_type: 'Bearer', expires_in: 900 };
        res.end(
          JSON.stringify(req.method === 'POST' ? token : { data: [{ id: 'id-1' }], next_cursor: null }),
        );
      }),
    );
    const dir = mkdtempSync(join(tmpdir(), 'crm-sample-'));
    writeFileSync(join(dir, 'client-key.pem'), settings.privateKeyPem);
    const child = spawn(process.execPath, ['docs/api/samples/first-call.mjs'], {
      env: {
        PATH: process.env.PATH,
        API_URL: base,
        TOKEN_URL: `${base}/another/place/token`, // the token address as given, not one made from API_URL
        CLIENT_ID: settings.clientId,
        PRIVATE_KEY_FILE: join(dir, 'client-key.pem'),
      },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      out += d;
    });
    await new Promise((r) => child.on('close', r));
    rmSync(dir, { recursive: true });
    expect(out).toBe('id-1\n');
    expect(seen).toEqual(['POST /another/place/token', 'GET /v1/contacts?limit=5 Bearer not-a-real-token']);

    const other = new PartnerClient({ ...settings, privateKeyPem: makeKeyPair().privateKeyPem });
    await expect(other.request('GET', '/v1/contacts')).rejects.toMatchObject({
      status: 401,
      code: 'invalid_client',
    });
    const printed = spawnSync(process.execPath, ['docs/api/samples/make-key.mjs'], { encoding: 'utf8' });
    expect(printed.stdout).toContain('"crv": "P-256"');
  });

  it.each([
    ['ES256', () => generateKeyPairSync('ec', { namedCurve: 'P-256' })],
    ['EdDSA', () => generateKeyPairSync('ed25519')],
    ['RS256', () => generateKeyPairSync('rsa', { modulusLength: 2048 })],
  ])('client.mjs signs with the algorithm of its key: %s', async (alg, make) => {
    const tenant = await makeSandbox(w.t.db, `Samples ${alg} ${uuidv7().slice(-6)}`);
    const pair = make();
    const publicJwk = pair.publicKey.export({ format: 'jwk' });
    const key = { alg, publicJwk, thumbprint: thumbprintRef(publicJwk) } as never;
    const { clientId } = await registerClient(w.t.db, tenant, { permissions: ['contacts.view'], key });
    const api = new PartnerClient({
      apiUrl: w.base,
      tokenUrl: TOKEN_ENDPOINT_URL,
      clientId,
      privateKeyPem: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
      now: () => w.clock.now().getTime(),
    });
    expect((await api.request('GET', '/v1/contacts')).status).toBe(200);
  });

  it('waits as long as it is told, repeats with the same Idempotency-Key, and gives up in the end', async () => {
    const answers: [number, Record<string, string>, object][] = [
      [200, {}, { access_token: 'not-a-real-token', expires_in: 900 }],
      [429, { 'retry-after': '7' }, { code: 'rate_limited' }],
      [409, { 'retry-after': '1' }, { code: 'request_in_progress' }],
      [503, {}, { code: 'tenant_maintenance' }],
      [201, {}, { id: 'made' }],
    ];
    const keys: unknown[] = [];
    const base = await listen(
      createServer((req, res) => {
        keys.push(req.headers['idempotency-key']);
        const [status, headers, body] = answers.shift() ?? [500, {}, { code: 'internal_error' }];
        res.writeHead(status, headers).end(JSON.stringify(body));
      }),
    );
    const waits: number[] = [];
    const api = new PartnerClient({
      apiUrl: base,
      tokenUrl: `${base}/v1/oauth/token`,
      clientId: 'sc1.example',
      privateKeyPem: makeKeyPair().privateKeyPem,
      wait: async (ms) => void waits.push(ms),
    });
    expect((await api.request('POST', '/v1/contacts', { body: {} })).body).toEqual({ id: 'made' });
    expect(new Set(keys.slice(1)).size).toBe(1);
    expect(keys[1]).toBeTruthy();
    expect(waits[0]).toBeGreaterThanOrEqual(7000);
    expect(waits[1]).toBeGreaterThanOrEqual(1000);
    keys.length = 0;
    await expect(api.request('GET', '/v1/contacts')).rejects.toMatchObject({ status: 500 });
    expect(keys).toHaveLength(5);
  });
});

describe('register-client.mjs', () => {
  const email = 'partner.admin@example.invalid';
  const { publicJwk, privateKeyPem } = makeKeyPair();
  const dir = mkdtempSync(join(tmpdir(), 'crm-register-'));
  let secret: Buffer;
  let tenantId: string;

  beforeAll(async () => {
    const by = { operator: 'ops.handle', ticket: 'OPS-1218', correlationId: uuidv7() };
    const sandbox = { partner: 'sample-partner', number: 1, country: 'AE' as const, adminEmail: email, by };
    ({ tenantId } = await createSandbox(w.t.db, w.keys, sandbox, w.clock));
    // the admin sets up the authenticator app, as on the settings screen
    await post(w.base, '/v1/auth/code', { email });
    const session = await post(w.base, '/v1/auth/session', { email, code: mail.codeFor(email) });
    expect(session.status).toBe(201);
    const cookie = cookieFrom(session).slice('__Host-crm_session='.length);
    ({ secret } = await enrol(w, cookie));
    writeFileSync(join(dir, 'public.json'), JSON.stringify(publicJwk));
    writeFileSync(join(dir, 'private.json'), JSON.stringify({ ...publicJwk, d: 'x' }));
  });
  afterAll(() => rmSync(dir, { recursive: true }));

  /** Runs the program and types an answer to each question, as the administrator would. */
  async function run(o: { role?: string; key?: string; code?: () => string; apiUrl?: string } = {}) {
    w.clock.advance(4 * 60_000); // an authenticator code works once, and five e-mail codes are sent in 15 minutes
    const sent = mail.sent.length;
    const child = spawn(process.execPath, ['docs/api/samples/register-client.mjs'], {
      env: {
        PATH: process.env.PATH,
        API_URL: o.apiUrl ?? w.base,
        PUBLIC_KEY_FILE: join(dir, o.key ?? 'public.json'),
        CLIENT_NAME: 'Calendar bridge',
        PURPOSE: 'Reads Contacts for the calendar',
        ROLE: o.role ?? 'Front desk',
      },
    });
    const answers: [string, () => string][] = [
      ['Your e-mail address: ', () => email],
      [
        'The code from the e-mail: ',
        () => {
          expect(mail.sent.length).toBe(sent + 1);
          return mail.codeFor(email);
        },
      ],
      ['authenticator app: ', o.code ?? (() => codeAt(secret, w.clock.now()))],
      ['Go on? (yes/no): ', () => 'yes'],
    ];
    let out = '';
    let err = '';
    child.stderr.on('data', (d: Buffer) => {
      err += d;
    });
    child.stdout.on('data', (d: Buffer) => {
      out += d;
      const next = answers[0];
      if (next && out.endsWith(next[0])) {
        answers.shift();
        child.stdin.write(`${next[1]()}\n`);
      }
    });
    const status = await new Promise((r) => child.on('close', r));
    return { status, out, err };
  }
  const count = async (sql: string) => Number((await w.root.query(sql, [tenantId])).rows[0].n);
  const active = () =>
    count(`select count(*) n from iam.service_client where tenant_id = $1 and status = 'active'`);
  const openSessions = () =>
    count(`select count(*) n from iam.session where tenant_id = $1 and ended_at is null`);

  it('an administrator registers a client with the steps of the runbook, and the partner can call the API', async () => {
    const before = await openSessions();
    const { status, out, err } = await run();
    expect({ status, err }).toEqual({ status: 0, err: '' });
    const clientId = /partner: (sc1\.\S+)\n$/.exec(out)?.[1] as string;
    expect(await openSessions()).toBe(before); // signed out
    const api = new PartnerClient({
      apiUrl: w.base,
      tokenUrl: TOKEN_ENDPOINT_URL,
      clientId,
      privateKeyPem,
      now: () => w.clock.now().getTime(),
    });
    expect((await api.request('GET', '/v1/contacts')).body.data).toHaveLength(6);
    // what the guide and the runbook say of today (M12-25 changes it, and then those texts)
    await expect(api.request('GET', '/v1/changes')).rejects.toMatchObject({ status: 403 });
    const roles = await w.root.query(
      `select distinct r.name from iam.role r join iam.role_permission p on p.role_id = r.id and p.tenant_id = r.tenant_id
        where r.tenant_id = $1 and p.permission in ('changes.view', 'webhooks.manage')`,
      [tenantId],
    );
    expect(roles.rows).toEqual([{ name: 'Tenant admin' }]);
  });

  it('a wrong authenticator code, a wrong role, a private key and an unsafe address leave no client behind', async () => {
    const before = await active();
    const refused = async (o: Parameters<typeof run>[0], why: string) => {
      const { status, out, err } = await run(o);
      expect(status).toBe(1);
      expect(err).toContain(why);
      expect(out).not.toContain('Done');
      expect(await active()).toBe(before);
    };
    await refused({ code: () => '000000' }, 'not_accepted');
    await refused({ role: 'No such role' }, 'Front desk');
    await refused({ role: 'Tenant admin' }, 'admin_role');
    await refused({ key: 'private.json' }, 'invalid_jwk');
    await refused({ apiUrl: 'http://api.example.com' }, 'must start with https://');
  });
});

describe('sync.mjs', () => {
  it('first load, changes, a merge, a hold and its release, an erasure and an expired cursor: the copy is equal each time', async () => {
    const { tenant, api, clinic } = await partner('Samples sync');
    const store = new MemoryStore();
    const sync = new PartnerSync(api, store);
    const catchUp = async () => {
      await rig.number(tenant);
      await sync.run();
      expect(sorted(store.records)).toEqual(sorted(await truth(api)));
    };
    await catchUp();
    expect(store.ids('contact')).toHaveLength(6);
    expect(store.ids('inquiry')).toHaveLength(3);
    expect(store.ids('deal')).toHaveLength(2);
    expect(store.ids('task')).toHaveLength(2);
    const firstCursor = store.cursor;

    const made = (await api.request('POST', '/v1/contacts', { body: { name: 'Sample Person Eight' } })).body;
    await catchUp();
    expect(store.has('contact', made.id)).toBe(true);

    // a Contact with records of its own is merged into another one: the records follow
    const owner = [...store.records.values()].find((r) => r.primary_contact_id)?.primary_contact_id as string;
    const merge = (
      await api.request('POST', '/v1/contact-merges', { body: { loser_id: owner, survivor_id: made.id } })
    ).body;
    await api.request('POST', `/v1/contact-merges/${merge.id}/confirm`, { body: {}, ifMatch: '"1"' });
    await catchUp();
    expect(store.has('contact', owner)).toBe(false);
    expect(store.idsOfContact('deal', made.id).length).toBeGreaterThan(0);

    const hold = `/v1/contacts/${made.id}/retention-hold`;
    await clinic.request('POST', hold, { body: { reason: 'dispute', review_on: '2027-01-15' } });
    await catchUp();
    expect(store.idsOfContact('deal', made.id)).toEqual([]);
    await clinic.request('POST', `${hold}/release`, { body: { reason: 'resolved' } });
    await catchUp();
    expect(store.idsOfContact('deal', made.id).length).toBeGreaterThan(0);

    await clinic.request('POST', `/v1/contacts/${made.id}/erasure`, { body: {} });
    await catchUp();
    expect(store.has('contact', made.id)).toBe(false);

    // the cursor of the first day is too old after 31 days, and the entries are gone: a full read, by itself
    store.cursor = firstCursor;
    store.put('contact', { id: 'left-over' });
    w.clock.advance(31 * 24 * HOUR);
    await w.t.db.withTenant(tenant.tenantId, (tx) => ensureFeedPurge(tx, rig.registry, w.clock, uuidv7()));
    await rig.drain('b');
    await expect(api.request('GET', `/v1/changes?cursor=${firstCursor}`)).rejects.toMatchObject({
      status: 410,
      code: 'cursor_expired',
    });
    await catchUp();
    expect(store.has('contact', 'left-over')).toBe(false);
    expect(store.cursor).not.toBe(firstCursor);
  });
});

describe('webhooks', () => {
  const v2a = () => {
    const signing = `whsk_${randomBytes(32).toString('base64')}`;
    return { signing, trusted: new WebhookAsymmetricSigner(signing).publicKey() };
  };
  const v1 = () => {
    const secret = `whsec_${randomBytes(32).toString('base64')}`;
    return { signing: secret, trusted: secret };
  };
  const at = new Date('2026-12-23T08:00:00Z');
  const message = (id = uuidv7()) => ({
    id,
    endpointId: 'endpoint-1',
    timestamp: at,
    body: Buffer.from('{"type":"contact.updated","timestamp":"2026-12-23T08:00:00Z","data":{"id":"Zoë"}}'),
  });

  it('verify-webhook.mjs accepts the example values of the guide, and nothing near them', () => {
    const example = JSON.parse(readFileSync('docs/api/samples/webhook-example.json', 'utf8'));
    const input = {
      headers: example.headers,
      rawBody: example.body,
      endpointId: example.endpoint_id,
      keys: [example.public_key],
      now: Number(example.headers['webhook-timestamp']) * 1000,
    };
    expect(verifyWebhook(input)).toBe(true);
    // it is what the CRM itself would send
    const signed = signWebhook(
      {
        id: example.headers['webhook-id'],
        endpointId: example.endpoint_id,
        timestamp: new Date(input.now),
        body: Buffer.from(example.body),
      },
      ['whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY='], // the public example of the specification, not a credential
    );
    expect(example.headers).toEqual(signed);
    expect(verifyWebhook({ ...input, rawBody: example.body.replace('"4"', '"5"') })).toBe(false);
    expect(verifyWebhook({ ...input, now: input.now + 301_000 })).toBe(false);
  });

  it.each([
    ['v2a', v2a],
    ['v1', v1],
  ])('%s: both keys of a rotation pass; another key, body, endpoint or time does not', (scheme, newKey) => {
    const [old, current, stranger] = [newKey(), newKey(), newKey()];
    const m = message();
    const input = (signing: string[], more: object = {}) => ({
      headers: { ...signWebhook(m, signing) } as Record<string, string>,
      rawBody: m.body,
      endpointId: m.endpointId,
      keys: [old.trusted, current.trusted],
      now: at.getTime(),
      ...more,
    });
    expect(verifyWebhook(input([old.signing]))).toBe(true);
    expect(verifyWebhook(input([current.signing, old.signing]))).toBe(true);
    // a receiver that still knows only the old key, during the 24 hours
    expect(verifyWebhook(input([current.signing, old.signing], { keys: [old.trusted] }))).toBe(true);
    expect(verifyWebhook(input([stranger.signing]))).toBe(false);
    expect(verifyWebhook(input([old.signing], { rawBody: `${m.body} ` }))).toBe(false);
    expect(verifyWebhook(input([old.signing], { headers: {} }))).toBe(false);
    for (const seconds of [-301, 301])
      expect(verifyWebhook(input([old.signing], { now: at.getTime() + seconds * 1000 }))).toBe(false);
    expect(verifyWebhook(input([old.signing], { now: at.getTime() + 299_000 }))).toBe(true);
    // v1 has no endpoint in what is signed, v2a has
    expect(verifyWebhook(input([old.signing], { endpointId: 'endpoint-2' }))).toBe(scheme === 'v1');
  });

  it('receiver.mjs takes a signed change once, answers a ping, and refuses what is not signed', async () => {
    const key = v2a();
    const done = new Set<string>();
    const changes: { id: string }[] = [];
    let broken = false;
    const url = await listen(
      createReceiver({
        endpointId: 'endpoint-1',
        keys: () => [key.trusted],
        seen: (id) => done.has(id),
        remember: (id) => void done.add(id),
        onChange: (entry) => {
          if (broken) throw new Error('queue is down');
          changes.push(entry);
        },
        now: () => at.getTime(),
      }),
    );
    const send = async (m: ReturnType<typeof message>, signing = key.signing) =>
      (await fetch(url, { method: 'POST', headers: { ...signWebhook(m, [signing]) }, body: m.body })).status;
    const first = message();
    broken = true;
    expect(await send(first)).toBe(500); // sent again later, and then it counts
    broken = false;
    expect(await send(first)).toBe(204);
    expect(await send(first)).toBe(204); // the same webhook-id: nothing more is done
    expect(changes).toEqual([{ id: 'Zoë' }]);
    const ping = { ...message(), body: Buffer.from('{"type":"webhook.ping","timestamp":"x","data":{}}') };
    expect(await send(ping)).toBe(204);
    expect(await send(message(), v2a().signing)).toBe(401);
    expect((await fetch(url)).status).toBe(405);
    const big = { ...message(), body: Buffer.alloc(70_000, 32) };
    expect(await send(big)).toBe(413);
    expect(changes).toHaveLength(1);
  });

  it('a webhook sent by the real delivery passes the sample receiver', async () => {
    const at = { endpointId: '', keys: [] as string[] };
    const ids: string[] = [];
    const server = createServer();
    const origin = await listen(server);
    const real = webhookRig(w.t, w.clock, [{ origin } as never]);
    const s = await real.side();
    const endpoint = await real.endpoint(s, { url: `${origin}/crm` } as never);
    Object.assign(at, { endpointId: endpoint.id, keys: [endpoint.publicKey] });
    server.on(
      'request',
      createReceiver({
        endpointId: at.endpointId,
        keys: () => at.keys,
        seen: () => false,
        remember: () => undefined,
        onChange: (entry) => void ids.push(entry.id),
        now: () => w.clock.now().getTime(),
      }).listeners('request')[0] as never,
    );
    await real.change(s);
    await real.drain('c');
    expect(ids).toEqual([s.contactId]);
    expect((await real.deliveries(s.tenant, endpoint.id)).map((d) => d.status)).toEqual([204]);
  });
});

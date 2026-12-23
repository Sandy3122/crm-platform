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
import { loadSandboxData } from '../src/app/sandbox-data.ts';
import { signWebhook } from '../src/platform/egress/index.ts';
import { ensureFeedPurge, feedPurgeKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { startWorld, type World } from './support/contract-world.ts';
import { makeSandbox } from './support/db.ts';
import {
  createReceiver,
  type Json,
  MemoryStore,
  makeKeyPair,
  PartnerClient,
  PartnerSync,
  sorted,
  truth,
  verifyWebhook,
} from './support/partner-samples.ts';
import { registerClient, type Tenant } from './support/service-client.ts';
import { TOKEN_ENDPOINT_URL, thumbprintRef } from './support/service-client-keys.ts';
import { webhookRig } from './support/webhook-rig.ts';

let w: World;
let rig: ReturnType<typeof webhookRig>;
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

beforeAll(async () => {
  // an erasure of a person with a phone needs it; read once, when the API starts
  vi.stubEnv('CRM_ERASURE_FINGERPRINT_KEY', randomBytes(32).toString('base64'));
  w = await startWorld();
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

// The client here gets its rights straight in the database: no role of a clinic gives `changes.view` to a client yet. A client registered
// the ordinary way reads the feed first in the test of M12-25.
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

describe('sync.mjs, a conversation', () => {
  it('is saved the same way from a list and from its own read: without the name and without the headline', async () => {
    const row = { id: 'c-1', contact_id: null, version: 1 };
    const pages: Json[] = [[], [{ resource_type: 'conversation', id: 'c-1', change_type: 'updated' }]];
    const api = {
      request: async (_method: string, path: string) => ({
        status: 200,
        etag: null,
        body: path.startsWith('/v1/changes')
          ? { data: pages.shift(), next_cursor: null, resume_cursor: 'place' }
          : { ...row, referral_headline: 'Sample offer' },
      }),
      async *list() {
        yield { ...row, contact_display_name: 'Sample Person One' };
      },
    };
    const store = new MemoryStore();
    const sync = new PartnerSync(api, store, { conversation: '/v1/conversations' });
    for (const _way of ['first load', 'change']) {
      await sync.run();
      expect([...store.records.values()]).toEqual([row]);
    }
    expect(pages).toEqual([]);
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

// M15-IX group B, IX-10 (PADR-111 points 1 and 3): a staff member sends a photo or file. The upload is stored encrypted through
// the files helper; the reply sends it through the one send path (simulated provider); the provider fetches it through the
// public one-time link GET /v1/media-links/{token}. What is tested (AGENTS.md "What we test": a message that reaches a
// customer, an external system, tenant isolation): it works end to end, through its own send kind (messaging.send_media); the
// link expires and is used up; a link serves its one file only; a token naming another business, or with a forged tag, answers
// 404; the link carries nothing but the opaque token; a HEAD uses up no fetch; a business that is not active gets no file;
// outside the 24-hour window the file is refused like a text; the wrong caller, another business and a Location outside scope
// are refused; a failure after the file was written leaves no file; an unsent upload is gone after a day.
// Synthetic data only (invented names, example.invalid, +97150... test digits).

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerContactPermissions } from '../src/modules/contact/index.ts';
import {
  ATTACHMENT_EXPIRE_KIND,
  registerConversationKinds,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  applyTemplates,
  createSimulatedChannel,
  mediaLinkKey,
  mintMediaLink,
  newMediaToken,
  type SimulatedChannel,
  tenantOfMediaToken,
} from '../src/platform/messaging/index.ts';
import { createSendPath, SEND_MEDIA_KIND, sendKind, sendMediaKind } from '../src/platform/messaging/send.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2027-01-01T09:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const PUBLIC = 'https://crm.example.invalid';
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));
const FULL = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'health_data.view',
  'locations.view',
];
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from(`synthetic png ${randomBytes(8).toString('hex')}`),
]);
const PDF = Buffer.from(`%PDF-1.4 synthetic ${randomBytes(8).toString('hex')}`);

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let pool: WorkerPool;
let sendPool: WorkerPool;
let bulkPool: WorkerPool;
let dir: string;
const files = () => createFiles({ dir: join(dir, 'files'), encryptionKey: FILES_KEY });
const FILES_KEY = randomBytes(32);
const LINK_KEY = mediaLinkKey(FILES_KEY);
const sims = new Map<string, SimulatedChannel>();
const logLines: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'media-send-'));
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  const port = createInboundIdentity({ clock });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(inboundProcessKind(clock, { port: () => port, bus: () => bus }));
  const sendDeps = {
    ...createSendDeps({
      clock,
      registry,
      logger: createLogger({
        clock,
        destination: {
          write: (line: string) => {
            logLines.push(line);
            return true;
          },
        } as never,
      }),
      metrics: new MetricsRegistry(),
      publicBaseUrl: PUBLIC,
      mediaLinkKey: LINK_KEY,
    }),
    channelFor: (connectionId: string) => {
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
  };
  registry.register(sendKind(sendDeps));
  registry.register(sendMediaKind(sendDeps));
  const sendPath = createSendPath(sendDeps);
  const f = files();
  // the module's kinds: the end of an unsent upload and the file's deletion
  registerConversationKinds(registry, { clock, media: { files: f, download: undefined } });
  api = await startApi(t.db, clock, {
    logSink: (line) => logLines.push(line),
    registry,
    permissions,
    files: f,
    mediaLinkKey: LINK_KEY,
    configure: (server) =>
      registerConversationRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        sendPath,
        files: f,
      }),
  });
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-media-in', concurrency: 2 });
  sendPool = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-media-out', concurrency: 2 });
  bulkPool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'w-media-bulk', concurrency: 2 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

interface Person {
  cookie: string;
  id: string;
}
interface World {
  tenantId: string;
  routeId: string;
  connId: string;
  loc1: string;
  loc2: string;
  sim: SimulatedChannel;
  agent: Person;
  agent2: Person;
  viewer: Person;
  loc2Only: Person;
}

let seq = 0;
async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `media-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return { cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []), id: m.membershipId };
  }
  return {
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
    id: m.membershipId,
  };
}

async function world(label: string): Promise<World> {
  const tn = await makeTenant(t.db, `${label} ${++seq}`);
  const n = `${seq}-${uuidv7()}`;
  const loc1 = tn.locationIds[0] as string;
  const loc2 = await t.db.withTenant(tn.tenantId, async ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name: `${label} second`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  const ids = await t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${n}`);
    const connId = await createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${n}`.slice(0, 60),
    });
    return { routeId, connId };
  });
  await t.db.withTenant(tn.tenantId, (tx) =>
    sql`insert into inbound.connection_location (connection_id, location_id) values (${ids.connId}, ${loc1})`.execute(
      tx.db,
    ),
  );
  const sim = createSimulatedChannel({ clock });
  sims.set(ids.connId, sim);
  return {
    tenantId: tn.tenantId,
    ...ids,
    loc1,
    loc2,
    sim,
    agent: await staff(tn.tenantId, FULL),
    agent2: await staff(tn.tenantId, FULL),
    viewer: await staff(tn.tenantId, ['conversations.view', 'contacts.view', 'locations.view']),
    loc2Only: await staff(tn.tenantId, FULL, loc2),
  };
}

let phoneSeq = 3000;
const drain = async (p: WorkerPool) => {
  for (let i = 0; i < 40; i++) if ((await p.runOnce()).length === 0) return;
};
/** A customer writes in (at `at`, by default five minutes ago): the WhatsApp thread, its id. */
async function thread(
  w: World,
  at = new Date(clock.now().getTime() - 5 * MIN),
): Promise<{ id: string; digits: string }> {
  const digits = `97150002${phoneSeq++}`;
  await t.db.withTenant(w.tenantId, async (tx) => {
    const id = `wamid.media-${++seq}-${randomBytes(4).toString('hex')}`;
    const r = await storeInboxEntry(tx, {
      routeId: w.routeId,
      system: 'gallabox',
      vendorEventId: id,
      eventType: 'message',
      payload: {
        id,
        accountId: 'acct-synthetic',
        channelId: 'chan-synthetic',
        whatsapp: { from: digits, type: 'text', text: { body: 'hello there' }, time: at.toISOString() },
      },
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
  });
  await drain(pool);
  const conv = await t.db.withTenant(w.tenantId, async (tx) =>
    sql<{ conversation_id: string }>`select conversation_id from inbound.whatsapp_conversation
      where contact_wa_id = ${digits}`.execute(tx.db),
  );
  return { id: conv.rows[0]?.conversation_id as string, digits };
}

const json = async (r: Response) => {
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json, headers: r.headers };
};
const upload = async (p: Person, conversationId: string, bytes: Buffer, type: string) =>
  json(
    await fetch(`${api.base}/v1/conversations/${conversationId}/attachments`, {
      method: 'POST',
      headers: withSession(p.cookie, { 'idempotency-key': uuidv7(), 'content-type': type }).headers,
      body: bytes,
    }),
  );
const reply = async (p: Person, conversationId: string, body: unknown) =>
  json(
    await fetch(`${api.base}/v1/conversations/${conversationId}/reply`, {
      method: 'POST',
      headers: withSession(p.cookie, { 'idempotency-key': uuidv7(), 'content-type': 'application/json' })
        .headers,
      body: JSON.stringify(body),
    }),
  );
/** the provider's fetch: the link's path on this test server (the public origin is the deployment's) */
const fetchLink = async (link: string) => {
  const r = await fetch(`${api.base}${link.slice(PUBLIC.length)}`);
  return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()), headers: r.headers };
};
const linkOf = (w: World, attemptId?: string): string => {
  const sent = w.sim.controls.messages
    .filter((m) => attemptId === undefined || m.attemptId === attemptId)
    .at(-1);
  const c = sent?.request.content;
  if (c?.kind !== 'media' || c.link === undefined) throw new Error('no media send');
  return c.link;
};

let A: World;
let B: World;
let unusedLink = '';
beforeAll(async () => {
  A = await world('Media A');
  B = await world('Media B');
}, 60_000);

describe('a staff photo or file, through the one send path and the one-time link', () => {
  it('upload, send with a caption, the provider fetches it once through an opaque link; the message shows it stored', async () => {
    const th = await thread(A);
    const up = await upload(A.agent, th.id, PNG, 'image/png');
    expect(up.status).toBe(201);
    expect(up.json).toMatchObject({
      kind: 'image',
      mime: 'image/png',
      bytes: PNG.length,
      conversation_id: th.id,
    });
    const sent = await reply(A.agent, th.id, { attachment_id: up.json.id, text: 'Your appointment card' });
    expect(sent.status).toBe(202);
    // the message takes the upload's id, so the file is its own
    expect(sent.json.id).toBe(up.json.id);
    await drain(sendPool);
    const link = linkOf(A);
    const request = A.sim.controls.messages.at(-1)?.request;
    expect(request?.content).toMatchObject({
      kind: 'media',
      media: 'image',
      mimeType: 'image/png',
      caption: 'Your appointment card',
    });
    // the link is the public address and the opaque token, nothing else: no query, no fragment, no further path, no number,
    // no chat, upload or message id, no text. The token names the business in its first 16 bytes (base64url, not hidden);
    // the rest is 32 random bytes and the server's tag.
    const url = new URL(link);
    expect(`${url.origin}`).toBe(PUBLIC);
    expect([url.search, url.hash, url.username, url.password]).toEqual(['', '', '', '']);
    const m = /^\/v1\/media-links\/([A-Za-z0-9_-]{86})$/.exec(url.pathname);
    expect(m).not.toBeNull();
    const token = m?.[1] as string;
    expect(link).toBe(`${PUBLIC}/v1/media-links/${token}`);
    for (const v of [th.digits, th.id, up.json.id, 'appointment', 'Your']) expect(link).not.toContain(v);
    const raw = Buffer.from(token, 'base64url');
    expect(raw).toHaveLength(64);
    expect(raw.subarray(0, 16).toString('hex')).toBe(A.tenantId.replaceAll('-', ''));
    expect(tenantOfMediaToken(token, LINK_KEY)).toBe(A.tenantId);
    // the file went through its own send kind (an older worker never claims it), through the one send path
    const kinds = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ kind: string }>`select w.kind from platform.work_item w
        join inbound.message_attempt a on a.work_item_id = w.id
        where a.id = ${A.sim.controls.messages.at(-1)?.attemptId ?? ''}`.execute(tx.db),
    );
    expect(kinds.rows.map((r) => r.kind)).toEqual([SEND_MEDIA_KIND]);

    const got = await fetchLink(link);
    expect(got.status).toBe(200);
    expect(got.bytes.equals(PNG)).toBe(true);
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(got.headers.get('cache-control')).toBe('no-store');
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');

    const msgs = await json(
      await fetch(`${api.base}/v1/conversations/${th.id}/messages`, {
        headers: withSession(A.agent.cookie).headers,
      }),
    );
    expect((msgs.json.data as Json[]).find((m) => m.id === up.json.id)).toMatchObject({
      direction: 'outbound',
      content_kind: 'image',
      media_status: 'stored',
      media_mime: 'image/png',
    });
    // a sent upload cannot be sent twice
    expect((await reply(A.agent, th.id, { attachment_id: up.json.id })).status).toBe(404);
  });

  it('a link answers five fetches, then 404; each link serves its own file only', async () => {
    const th = await thread(A);
    const [one, two] = [
      await upload(A.agent, th.id, PNG, 'image/png'),
      await upload(A.agent, th.id, PDF, 'application/pdf'),
    ];
    const mint = (id: string, mime: string) =>
      t.db.withTenant(A.tenantId, (tx) =>
        mintMediaLink(tx, clock, {
          fileKey: `conversation-media/${id}`,
          mime,
          baseUrl: PUBLIC,
          key: LINK_KEY,
        }),
      );
    // the files are stored; a link names one of them
    await reply(A.agent, th.id, { attachment_id: one.json.id });
    await reply(A.agent, th.id, { attachment_id: two.json.id });
    const l1 = await mint(one.json.id, 'image/png');
    const l2 = await mint(two.json.id, 'application/pdf');
    unusedLink = l2;
    expect((await fetchLink(l2)).bytes.equals(PDF)).toBe(true);
    // a HEAD is no route (404) and uses up no fetch: five GETs still follow
    for (let i = 0; i < 6; i++) {
      const head = await fetch(`${api.base}${l1.slice(PUBLIC.length)}`, { method: 'HEAD' });
      expect(head.status).toBe(404);
    }
    for (let i = 0; i < 5; i++) expect((await fetchLink(l1)).bytes.equals(PNG)).toBe(true);
    const used = await fetchLink(l1);
    expect(used.status).toBe(404);
    const unknown = await fetchLink(`${PUBLIC}/v1/media-links/${randomBytes(48).toString('base64url')}`);
    expect(unknown.status).toBe(404);
  });

  it('a token naming another business, or moved to another business, answers the same 404', async () => {
    const th = await thread(A);
    const up = await upload(A.agent, th.id, PNG, 'image/png');
    await reply(A.agent, th.id, { attachment_id: up.json.id });
    const link = await t.db.withTenant(A.tenantId, (tx) =>
      mintMediaLink(tx, clock, {
        fileKey: `conversation-media/${up.json.id}`,
        mime: 'image/png',
        baseUrl: PUBLIC,
        key: LINK_KEY,
      }),
    );
    const token = link.slice(link.lastIndexOf('/') + 1);
    const raw = Buffer.from(token, 'base64url');
    const bTenant = Buffer.from(B.tenantId.replaceAll('-', ''), 'hex');
    // the business part changed, the tag left as it was: refused by the tag, before any database work
    const moved = Buffer.concat([bTenant, raw.subarray(16)]).toString('base64url');
    expect(tenantOfMediaToken(moved, LINK_KEY)).toBeUndefined();
    expect((await fetchLink(`${PUBLIC}/v1/media-links/${moved}`)).status).toBe(404);
    // a well-tagged token naming B with A's random part: B has no such row (row level security)
    const retagged = newMediaToken(LINK_KEY, B.tenantId, raw.subarray(16, 48));
    expect(tenantOfMediaToken(retagged, LINK_KEY)).toBe(B.tenantId);
    expect((await fetchLink(`${PUBLIC}/v1/media-links/${retagged}`)).status).toBe(404);
    // a token tagged with another key is refused
    const foreignKey = newMediaToken(randomBytes(32), A.tenantId, raw.subarray(16, 48));
    expect((await fetchLink(`${PUBLIC}/v1/media-links/${foreignKey}`)).status).toBe(404);
    // the real token still works: the 404 was the other business's
    expect((await fetchLink(link)).status).toBe(200);
  });

  it('outside the 24-hour window the file is refused like a text, and the upload stays to send later', async () => {
    const th = await thread(A, new Date(clock.now().getTime() - 25 * HOUR));
    const up = await upload(A.agent, th.id, PNG, 'image/png');
    const r = await reply(A.agent, th.id, { attachment_id: up.json.id, text: 'late' });
    expect(r.status).toBe(400);
    expect(r.json.errors.map((e: Json) => e.code)).toEqual(['outside_window']);
    const kept = await t.db.withTenant(A.tenantId, (tx) =>
      sql`select 1 from conversation.attachment where id = ${up.json.id}`.execute(tx.db),
    );
    expect(kept.rows).toHaveLength(1);
  });

  it('the wrong caller, a wrong type, another business and a Location outside scope are refused', async () => {
    const th = await thread(A);
    expect((await upload(A.viewer, th.id, PNG, 'image/png')).status).toBe(403);
    expect((await upload(A.loc2Only, th.id, PNG, 'image/png')).status).toBe(404);
    expect((await upload(B.agent, th.id, PNG, 'image/png')).status).toBe(404);
    const html = await upload(A.agent, th.id, Buffer.from('<html></html>'), 'text/html');
    expect(html.json.errors).toEqual([{ field: 'content-type', code: 'type_not_allowed' }]);
    const fake = await upload(A.agent, th.id, Buffer.from('not a png at all'), 'image/png');
    expect(fake.json.errors).toEqual([{ field: 'content-type', code: 'type_mismatch' }]);
    // an upload is its uploader's: a colleague, and another business, cannot send it
    const up = await upload(A.agent, th.id, PNG, 'image/png');
    expect((await reply(A.agent2, th.id, { attachment_id: up.json.id })).status).toBe(404);
    expect((await reply(B.agent, th.id, { attachment_id: up.json.id })).status).toBe(404);
  });

  it('a business that is not active gets no file, and its refused fetches are not counted', async () => {
    const th = await thread(A);
    const up = await upload(A.agent, th.id, PNG, 'image/png');
    await reply(A.agent, th.id, { attachment_id: up.json.id });
    const link = await t.db.withTenant(A.tenantId, (tx) =>
      mintMediaLink(tx, clock, {
        fileKey: `conversation-media/${up.json.id}`,
        mime: 'image/png',
        baseUrl: PUBLIC,
        key: LINK_KEY,
      }),
    );
    const root = await t.raw('postgres');
    await root.query(`update platform.tenant set state = 'suspended' where id = $1`, [A.tenantId]);
    try {
      for (let i = 0; i < 6; i++) expect((await fetchLink(link)).status).toBe(404);
    } finally {
      await root.query(`update platform.tenant set state = 'active' where id = $1`, [A.tenantId]);
    }
    for (let i = 0; i < 5; i++) expect((await fetchLink(link)).status).toBe(200);
  });

  it('a failure after the file was written (here: at commit) leaves no file and answers the error', async () => {
    const th = await thread(A);
    const stored = () =>
      (readdirSync(join(dir, 'files'), { recursive: true }) as string[]).filter((f) =>
        statSync(join(dir, 'files', f)).isFile(),
      ).length;
    const before = stored();
    const root = await t.raw('postgres');
    await root.query(`create or replace function conversation.m15ix_refuse() returns trigger language plpgsql as
      $$begin raise exception 'injected failure'; end$$`);
    await root.query(`create constraint trigger m15ix_refuse after insert on conversation.attachment
      deferrable initially deferred for each row execute function conversation.m15ix_refuse()`);
    try {
      const up = await upload(A.agent, th.id, PNG, 'image/png');
      expect(up.status).toBe(500);
    } finally {
      await root.query('drop trigger m15ix_refuse on conversation.attachment');
      await root.query('drop function conversation.m15ix_refuse()');
    }
    expect(stored()).toBe(before);
    // and with the failure gone, the same upload is stored
    expect((await upload(A.agent, th.id, PNG, 'image/png')).status).toBe(201);
    expect(stored()).toBe(before + 1);
  });

  // last: the clock moves past the sessions' hour
  it('a link expires after an hour, fetched or not', async () => {
    expect((await fetchLink(unusedLink)).status).toBe(200);
    clock.advance(61 * MIN);
    expect((await fetchLink(unusedLink)).status).toBe(404);
  });

  // after the hour: the clock moves a day
  it('an upload that is not sent is gone a day later: its end item deletes the row and the file', async () => {
    const agent = await staff(A.tenantId, FULL);
    const th = await thread(A);
    const up = await upload(agent, th.id, PDF, 'application/pdf');
    expect(up.status).toBe(201);
    const row = () =>
      t.db.withTenant(
        A.tenantId,
        async (tx) =>
          (await sql`select 1 from conversation.attachment where id = ${up.json.id}`.execute(tx.db)).rows
            .length,
      );
    const fileThere = async () =>
      files()
        .get(A.tenantId, `conversation-media/${up.json.id}`)
        .then(
          () => true,
          () => false,
        );
    const item = await t.db.withTenant(A.tenantId, async (tx) =>
      sql<{ not_before: Date }>`select not_before from platform.work_item
        where kind = ${ATTACHMENT_EXPIRE_KIND} and ref_id = ${up.json.id}`.execute(tx.db),
    );
    expect(new Date(item.rows[0]?.not_before as Date).getTime()).toBe(
      new Date(up.json.created_at).getTime() + 24 * HOUR,
    );
    // before the day is over nothing happens
    await drain(bulkPool);
    expect(await row()).toBe(1);
    expect(await fileThere()).toBe(true);
    clock.advance(24 * HOUR + MIN);
    await drain(bulkPool); // the end item, then the file's media_delete
    await drain(bulkPool);
    expect(await row()).toBe(0);
    expect(await fileThere()).toBe(false);
  });
});

describe('M15-TPL-SEND follow-up: a template with an image header and a link button', () => {
  const body = 'Hi {{variable_1}}, your card is attached.';
  const card = {
    providerTemplateId: 'tp_card',
    name: 'visit_card',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
    shape: {
      body,
      variables: ['variable_1'],
      header: 'image',
      sample: false,
      unsupported: null,
      urlButtons: [{ index: 1, url: 'https://example.invalid/visit/{{1}}' }],
    },
  } as const;
  // a link whose whole address is the ending: only the origin rule keeps it on the template's own site
  const bare = {
    providerTemplateId: 'tp_bare',
    name: 'visit_link',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
    shape: {
      body: 'Hi {{variable_1}}.',
      variables: ['variable_1'],
      header: 'none',
      sample: false,
      unsupported: null,
      urlButtons: [{ index: 0, url: 'https://example.invalid{{1}}' }],
    },
  } as const;
  const noTasks = {
    clock,
    affectedBookings: async () => [],
    tasks: { deadlineTasks: async () => undefined },
  } as unknown as Parameters<typeof applyTemplates>[0];
  // the provider knows them (the simulator refuses a template it has not been told of) and the registry holds them
  const register = async (w: World) => {
    w.sim.controls.setTemplate(card);
    w.sim.controls.setTemplate(bare);
    await t.db.withTenant(w.tenantId, (tx) => applyTemplates(noTasks, tx, w.connId, [card, bare]));
  };
  const asha = 'Synthetic-Asha-Tpl';
  const ending = 'Synthetic-Ending-Quince';
  const tpl = (over: Record<string, unknown> = {}) => ({
    template_name: 'visit_card',
    language: 'en',
    body_values: { variable_1: asha },
    button_values: [{ index: 1, text: ending }],
    ...over,
  });
  const sentCount = (w: World) => w.sim.controls.messages.length;

  it('needs the header file of the right kind and the link text; what goes out is the file by its one-time link and the text, and the thread shows the filled body', async () => {
    const w = await world('Media template');
    await register(w);
    const th = await thread(w);
    const listed = await json(
      await fetch(`${api.base}/v1/conversations/${th.id}/templates`, withSession(w.agent.cookie)),
    );
    expect(listed.json.data.find((x: Json) => x.name === 'visit_card')).toMatchObject({
      header: 'image',
      url_buttons: [{ index: 1, url: 'https://example.invalid/visit/{{1}}' }],
    });

    // no file, a file of another kind, and no link text: each refused, nothing queued
    const none = await reply(w.agent, th.id, tpl());
    expect(none.status).toBe(400);
    expect(none.json.errors).toEqual([{ field: 'attachment_id', code: 'required' }]);
    const pdf = await upload(w.agent, th.id, PDF, 'application/pdf');
    expect((await reply(w.agent, th.id, tpl({ attachment_id: pdf.json.id }))).json.errors).toEqual([
      { field: 'attachment_id', code: 'header_type' },
    ]);
    const png = await upload(w.agent, th.id, PNG, 'image/png');
    const noText = await reply(w.agent, th.id, tpl({ button_values: [], attachment_id: png.json.id }));
    expect(noText.json.errors).toEqual([{ field: 'button_values.1', code: 'required' }]);
    expect((await reply(w.agent, th.id, tpl({ attachment_id: png.json.id, text: 'no' }))).status).toBe(400);
    await drain(sendPool);
    expect(sentCount(w)).toBe(0);

    const sent = await reply(w.agent, th.id, tpl({ attachment_id: png.json.id }));
    expect(sent.status).toBe(202);
    await drain(sendPool);
    const content = w.sim.controls.messages.at(-1)?.request.content;
    expect(content).toMatchObject({
      kind: 'template',
      templateName: 'visit_card',
      bodyValues: { variable_1: asha },
      urlButtonValues: [{ index: 1, text: ending }],
      header: { media: 'image', mimeType: 'image/png', name: 'image.png' },
    });
    const link = content?.kind === 'template' ? content.header?.link : undefined;
    expect(link?.startsWith(`${PUBLIC}/v1/media-links/`)).toBe(true);
    expect((await fetchLink(link as string)).bytes.equals(PNG)).toBe(true); // the provider fetches the file once
    const msgs = await json(
      await fetch(`${api.base}/v1/conversations/${th.id}/messages?order=newest`, withSession(w.agent.cookie)),
    );
    expect(msgs.json.data[0].body).toBe(`Hi ${asha}, your card is attached.`);

    // nothing of the values, the link token or the number is in the logs or the audit rows (codes and ids only)
    const token = (link as string).split('/').at(-1) as string;
    const needles = [ending, token, asha, th.digits].map((n) => n.toLowerCase());
    for (const line of logLines)
      for (const n of needles) expect(line.toLowerCase(), 'a log line').not.toContain(n);
    const pg = await t.raw('postgres');
    for (const table of ['platform.audit_log', 'platform.change_entry', 'platform.business_event']) {
      const r = await pg.query<{ n: string }>(
        `select count(*)::text as n from ${table} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
        needles,
      );
      expect(Number(r.rows[0]?.n), table).toBe(0);
    }
  });

  it("another person's, another chat's and another business's upload answer 404 with nothing sent; a viewer is refused 403", async () => {
    const w = await world('Media template callers');
    // a second business made now (the first ones' sessions ended when an earlier test moved the clock a day on)
    const B2 = await world('Media template other business');
    await register(w);
    await register(B2); // business B has the same template, so the only thing that can refuse is the upload itself
    const th = await thread(w);
    const other = await thread(w);
    const bTh = await thread(B2);
    const theirs = await upload(w.agent2, th.id, PNG, 'image/png'); // a colleague's upload, on this chat
    const elsewhere = await upload(w.agent, other.id, PNG, 'image/png'); // my own, but on another chat
    const mine = await upload(w.agent, th.id, PNG, 'image/png');
    const sentBefore = [sentCount(w), sentCount(B2)];
    for (const [caller, chat, id] of [
      [w.agent, th.id, theirs.json.id],
      [w.agent, th.id, elsewhere.json.id],
      [B2.agent, bTh.id, mine.json.id], // business B's agent, on B's own chat, with A's upload id
    ] as const) {
      const r = await reply(caller, chat, tpl({ attachment_id: id }));
      expect(r.status).toBe(404);
    }
    const viewer = await reply(w.viewer, th.id, tpl({ attachment_id: mine.json.id }));
    expect(viewer.status).toBe(403);
    await drain(sendPool);
    expect([sentCount(w), sentCount(B2)]).toEqual(sentBefore);
    // the upload was never taken: its owner can still send it
    expect((await reply(w.agent, th.id, tpl({ attachment_id: mine.json.id }))).status).toBe(202);
  });

  it('a link ending keeps the template address on its own site: a space, a control character, a backslash or a change of site is refused and never echoed', async () => {
    const w = await world('Media template ending');
    await register(w);
    const th = await thread(w);
    const base = { template_name: 'visit_link', language: 'en', body_values: { variable_1: asha } };
    const wrong = [
      'has space',
      'tab\there',
      'back\\slash',
      'ctl\u0001',
      '.evil.example',
      'orders', // no slash: it would extend the host name itself,
      '@evil.example',
      ':81/x',
    ];
    for (const text of wrong) {
      const r = await reply(w.agent, th.id, { ...base, button_values: [{ index: 0, text }] });
      expect(r.status, text).toBe(400);
      expect(r.json.errors, text).toEqual([{ field: 'button_values.0', code: 'invalid' }]);
      expect(r.text).not.toContain('evil');
    }
    await drain(sendPool);
    expect(sentCount(w)).toBe(0);
    // a plain ending on the same site goes out, and an encoded one is kept as it is
    for (const text of ['/orders/1234', '/a%20b']) {
      const r = await reply(w.agent, th.id, { ...base, button_values: [{ index: 0, text }] });
      expect(r.status, `${text} ${r.text}`).toBe(202);
    }
  });
});

// M15-S111 (owner 2027-01-01: "If we have any images we should show"): a WhatsApp photo, voice note or file is saved and shown.
// Through the REAL composed server and inbox processor (test/support/chat-join-rig.ts), the media work kinds of the conversation
// module on their own pool-d registry with a FAKE download (no outside call), and the one files helper on a temporary folder.
// Real PostgreSQL 18 at schema 111. Synthetic data only (made-up ids and links, the reserved phone range).
//
// Criteria proved here:
//   * a photo is written `pending` with its kind; the work reads the link from the raw entry, stores the bytes through the files
//     helper under a key of ids only and marks the message `stored` with its type and size; the link is in no table but the inbox
//   * a file bigger than the cap is `too_big` and a refused type (HTML) is `failed`; neither leaves a file
//   * a file's name is kept with the same visibility as the body
//   * the media route serves the bytes to a viewer of the body, never cached; another business's viewer and a viewer without
//     the body permission get the same 404
//   * an erasure clears the columns and its queued work deletes the stored file
// Run: npx vitest run test/whatsapp-media.test.ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEDIA_MAX_BYTES, mediaDeleteKind, mediaFetchKind } from '../src/modules/conversation/media.ts';
import type { DownloadResult, MediaDownloader } from '../src/platform/egress/index.ts';
import { createFiles, type Files, FilesError } from '../src/platform/files/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  chatOf,
  contactOfChat,
  type JoinRig,
  type Person,
  phone,
  RIG_FILES_KEY,
  STAFF,
  scanTables,
  setUpLeads,
  startJoinRig,
  type Tenant,
} from './support/chat-join-rig.ts';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let B: Tenant;
let staffA: Person;
let staffB: Person;
/** may see threads, not bodies */
let noBodyA: Person;
let root: string;
let files: Files;

/** the fake download: answers what the test sets, and notes every address it was asked for */
let answer: DownloadResult = { kind: 'status', status: 404 };
const asked: string[] = [];
const download: MediaDownloader = {
  async get(url, o) {
    asked.push(url);
    if (answer.kind === 'ok' && answer.body.byteLength > o.maxBytes) return { kind: 'too_big' };
    return answer;
  },
};
const registry = new WorkRegistry();

/** runs every due media item (pool d of the test's own registry: only the media kinds) */
async function runMedia(): Promise<void> {
  const pool = new WorkerPool(rig.t.db, registry, rig.clock, {
    pool: 'd',
    workerId: 'media-test',
    concurrency: 1,
    inflightCapPerTenant: 8,
    perTenantPerRound: 8,
    random: () => 0,
  });
  for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
}

const PHOTO = Buffer.from('synthetic-jpeg-bytes-s111');

async function messageOf(chat: string) {
  return (
    await pg.query(
      `select id, content_kind, attachment_name, media_status, media_mime, media_bytes, media_key
         from conversation.message_stub where conversation_id = $1`,
      [chat],
    )
  ).rows[0] as {
    id: string;
    content_kind: string | null;
    attachment_name: string | null;
    media_status: string | null;
    media_mime: string | null;
    media_bytes: number | null;
    media_key: string | null;
  };
}

/** a received message with media, processed; answers its chat and message row */
async function received(
  tn: Tenant,
  media: { type: string; [k: string]: unknown },
): Promise<{ chat: string; from: string; message: Awaited<ReturnType<typeof messageOf>> }> {
  const from = phone();
  await rig.receive(tn, { from, media });
  const chat = await chatOf(pg, tn, from);
  if (!chat) throw new Error('no chat');
  return { chat, from, message: await messageOf(chat) };
}

const mediaPath = (chat: string, id: string) => `/v1/conversations/${chat}/messages/${id}/media`;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'crm-media-'));
  rig = await startJoinRig('2027-01-01T09:00:00Z', { filesRoot: root });
  pg = rig.pg;
  files = createFiles({ dir: root, encryptionKey: RIG_FILES_KEY });
  registry.register(mediaFetchKind({ clock: rig.clock, files, download }));
  registry.register(mediaDeleteKind({ files }));
  A = await rig.tenant('Media A', 'AE');
  B = await rig.tenant('Media B', 'AE');
  for (const tn of [A, B]) await setUpLeads(rig, tn);
  staffA = await rig.member(A.tenantId, STAFF);
  staffB = await rig.member(B.tenantId, STAFF);
  noBodyA = await rig.member(
    A.tenantId,
    STAFF.filter((p) => p !== 'health_data.view'),
  );
});

afterAll(async () => {
  await rig?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

describe('a photo is saved and shown', () => {
  let chat: string;
  let id: string;
  const link = 'https://media.synthetic.invalid/signed/photo-s111-a';

  it('is written pending, fetched from the raw entry, stored through the files helper and marked stored', async () => {
    answer = { kind: 'ok', status: 200, contentType: 'image/jpeg', body: PHOTO };
    const r = await received(A, {
      type: 'image',
      image: { id: 'media-id-synthetic-s111-a', mime_type: 'image/jpeg', url: link },
    });
    chat = r.chat;
    id = r.message.id;
    expect(r.message).toMatchObject({ content_kind: 'image', media_status: 'pending', media_key: null });
    await runMedia();
    expect(asked).toContain(link);
    const m = await messageOf(chat);
    expect(m).toMatchObject({
      media_status: 'stored',
      media_mime: 'image/jpeg',
      media_bytes: PHOTO.byteLength,
      media_key: `conversation-media/${id}`,
    });
    expect((await files.get(A.tenantId, `conversation-media/${id}`)).equals(PHOTO)).toBe(true);
    // the signed link is in no table but the raw inbox entry (the work item holds the message id only)
    const hits = await scanTables(pg, [link]);
    expect(Object.keys(hits).filter((t) => t !== 'inbound.inbox')).toEqual([]);
  });

  it('the route serves it to a viewer of the body, never cached; the message list names the kind and the state', async () => {
    const res = await rig.send('GET', staffA, mediaPath(chat, id));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer()).equals(PHOTO)).toBe(true);
    const list = await (await rig.send('GET', staffA, `/v1/conversations/${chat}/messages`)).json();
    expect(list.data[0]).toMatchObject({
      content_kind: 'image',
      media_status: 'stored',
      media_mime: 'image/jpeg',
    });
  });

  it('another business and a viewer without the body permission get the same 404', async () => {
    expect((await rig.send('GET', staffB, mediaPath(chat, id))).status).toBe(404);
    expect((await rig.send('GET', noBodyA, mediaPath(chat, id))).status).toBe(404);
    // the kind is not personal; the state, the type and the file are the customer's content
    const list = await (await rig.send('GET', noBodyA, `/v1/conversations/${chat}/messages`)).json();
    expect(list.data[0].content_kind).toBe('image');
    expect(list.data[0]).not.toHaveProperty('media_status');
    expect(list.data[0]).not.toHaveProperty('media_mime');
  });

  it('an erasure clears the columns and its queued work deletes the stored file', async () => {
    const contact = await contactOfChat(pg, chat);
    const erased = await rig.erase(staffA, contact);
    expect(erased.status).toBeLessThan(300);
    await rig.run();
    await runMedia();
    expect(await messageOf(chat)).toMatchObject({
      attachment_name: null,
      media_status: null,
      media_mime: null,
      media_bytes: null,
      media_key: null,
    });
    await expect(files.get(A.tenantId, `conversation-media/${id}`)).rejects.toBeInstanceOf(FilesError);
    expect((await rig.send('GET', staffA, mediaPath(chat, id))).status).toBe(404);
  });
});

describe('what is refused', () => {
  it('a file over the cap is too_big, and nothing is stored', async () => {
    answer = {
      kind: 'ok',
      status: 200,
      contentType: 'video/mp4',
      body: Buffer.alloc(MEDIA_MAX_BYTES + 1),
    };
    const r = await received(A, {
      type: 'video',
      video: { id: 'media-id-synthetic-s111-b', url: 'https://media.synthetic.invalid/signed/video-s111-b' },
    });
    await runMedia();
    expect(await messageOf(r.chat)).toMatchObject({ media_status: 'too_big', media_key: null });
    expect(await files.list(A.tenantId, `conversation-media/${r.message.id}`)).toEqual([]);
  });

  it('a type outside the list (HTML) is failed, and nothing is stored; a file name is kept with the body rule', async () => {
    answer = { kind: 'ok', status: 200, contentType: 'text/html', body: Buffer.from('<p>synthetic</p>') };
    const r = await received(A, {
      type: 'document',
      document: {
        id: 'media-id-synthetic-s111-c',
        filename: 'Synthetic report s111.pdf',
        mime_type: 'application/pdf',
        url: 'https://media.synthetic.invalid/signed/doc-s111-c',
      },
    });
    expect(r.message).toMatchObject({
      content_kind: 'document',
      attachment_name: 'Synthetic report s111.pdf',
    });
    await runMedia();
    expect(await messageOf(r.chat)).toMatchObject({ media_status: 'failed', media_key: null });
    expect(await files.list(A.tenantId, `conversation-media/${r.message.id}`)).toEqual([]);
    const seen = await (await rig.send('GET', staffA, `/v1/conversations/${r.chat}/messages`)).json();
    expect(seen.data[0].attachment_name).toBe('Synthetic report s111.pdf');
    const hidden = await (await rig.send('GET', noBodyA, `/v1/conversations/${r.chat}/messages`)).json();
    expect(hidden.data[0]).not.toHaveProperty('attachment_name');
  });

  it('a body with no usable link is failed without any download', async () => {
    const before = asked.length;
    const r = await received(A, { type: 'audio', audio: { id: 'media-id-synthetic-s111-d', voice: true } });
    expect(r.message.content_kind).toBe('voice');
    await runMedia();
    expect(await messageOf(r.chat)).toMatchObject({ media_status: 'failed' });
    expect(asked.length).toBe(before);
  });
});

describe('erased while the file was being fetched (review 2027-01-01)', () => {
  it('a file an earlier attempt stored before it could mark the message is deleted after the erasure', async () => {
    answer = { kind: 'ok', status: 200, contentType: 'image/jpeg', body: PHOTO };
    const r = await received(A, {
      type: 'image',
      image: { id: 'media-id-synthetic-s111-e', url: 'https://media.synthetic.invalid/signed/photo-s111-e' },
    });
    expect(r.message.media_status).toBe('pending');
    // an attempt that wrote the file and stopped before its update (a crash, a lost lease)
    const key = `conversation-media/${r.message.id}`;
    await files.put(A.tenantId, key, PHOTO);
    const erased = await rig.erase(staffA, await contactOfChat(pg, r.chat));
    expect(erased.status).toBeLessThan(300);
    await rig.run();
    await runMedia();
    expect(await messageOf(r.chat)).toMatchObject({ media_status: null, media_key: null });
    await expect(files.get(A.tenantId, key)).rejects.toBeInstanceOf(FilesError);
  });
});

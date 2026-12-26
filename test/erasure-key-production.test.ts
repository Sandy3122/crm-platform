// M12-20-F2: the erasure key (CRM_ERASURE_FINGERPRINT_KEY). In production neither the API nor the worker starts without it,
// with one clear line that names the setting and shows no value; development and tests go on without it as before.
// M12-29-F2 (A2): the same for CRM_DB_HOST, CRM_DB_NAME and CRM_DB_PASSWORD, which otherwise mean localhost, crm_dev and none.
// Where the key is left out (development), an erasure that needs it is refused and says why: 500 `internal_error` with the
// detail `fingerprint_key_missing`, and that reason code in the log. That now also covers a WhatsApp sender known only by a
// user id (src/app/message-erasure.ts), who could otherwise come back unseen. Real PostgreSQL 18; synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMessageErasure, senderErasedAt } from '../src/app/message-erasure.ts';
import {
  addContactPoint,
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
  registerContactPermissions,
  registerErasureRoutes,
} from '../src/modules/contact/index.ts';
import { conversationErasureHook } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { assertApiProductionConfig, assertWorkerProductionConfig } from '../src/platform/config/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { ErasureRefusedWithoutKey, fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { connection, newChat } from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const SECRET = randomUUID(); // synthetic, made at run time (secret scanners); must never show in a message
/** The database settings production must name (synthetic host). */
const DATABASE = { CRM_DB_HOST: 'db.example.invalid', CRM_DB_NAME: 'crm', CRM_DB_PASSWORD: SECRET };
/** Everything else the API needs in production (synthetic); the erasure key is what each case leaves out or adds. */
const API_PRODUCTION: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  CRM_HTTP_TRUST_PROXY_HOPS: '1',
  CRM_OPERATOR_ISSUERS: 'https://ops.example.invalid/realms/prod-sim',
  CRM_SMTP_HOST: 'smtp.example.invalid',
  CRM_SMTP_USER: 'smtp-user-synthetic',
  CRM_SMTP_PASSWORD: SECRET,
  CRM_SMTP_FROM: 'no-reply@mail.example.invalid',
  CRM_IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
  CRM_IDENTITY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  CRM_SERVICE_TOKEN_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  CRM_SERVICE_TOKEN_SIGNING_KEY_KID: 'platform-key-1',
  CRM_SERVICE_TOKEN_ISSUER: 'https://id.example.com/',
  CRM_SERVICE_TOKEN_ENDPOINT_URL: 'https://api.example.com/v1/oauth/token',
  ...DATABASE,
};
const KEY = randomBytes(32).toString('base64');
const MISSING = /^CRM_ERASURE_FINGERPRINT_KEY must be set in production: /;

const message = (f: () => void): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

describe('production does not start without the erasure key', () => {
  it('the API: missing or blank is refused in one line naming the setting, never a value; with the key it starts', () => {
    for (const value of [undefined, '', '  ']) {
      const text = message(() =>
        assertApiProductionConfig({ ...API_PRODUCTION, CRM_ERASURE_FINGERPRINT_KEY: value }),
      );
      expect(text, JSON.stringify(value)).toMatch(MISSING);
      for (const v of Object.values(API_PRODUCTION)) if (v && v.length > 12) expect(text).not.toContain(v);
    }
    expect(() =>
      assertApiProductionConfig({ ...API_PRODUCTION, CRM_ERASURE_FINGERPRINT_KEY: KEY }),
    ).not.toThrow();
  });

  it('the worker: the same check, and development and tests start without the key as before', () => {
    for (const value of [undefined, ' '])
      expect(
        message(() =>
          assertWorkerProductionConfig({
            NODE_ENV: 'production',
            ...DATABASE,
            CRM_ERASURE_FINGERPRINT_KEY: value,
          }),
        ),
      ).toMatch(MISSING);
    expect(() =>
      assertWorkerProductionConfig({ NODE_ENV: 'production', ...DATABASE, CRM_ERASURE_FINGERPRINT_KEY: KEY }),
    ).not.toThrow();
    for (const NODE_ENV of ['development', 'test']) {
      expect(() => assertWorkerProductionConfig({ NODE_ENV })).not.toThrow();
      expect(() => assertApiProductionConfig({ NODE_ENV })).not.toThrow();
    }
  });

  it('the database settings: missing or blank is refused by the API and the worker, naming the setting, never a value', () => {
    for (const name of ['CRM_DB_HOST', 'CRM_DB_NAME', 'CRM_DB_PASSWORD'] as const)
      for (const value of [undefined, ' ']) {
        const changed = { [name]: value, CRM_ERASURE_FINGERPRINT_KEY: KEY };
        for (const text of [
          message(() => assertApiProductionConfig({ ...API_PRODUCTION, ...changed })),
          message(() => assertWorkerProductionConfig({ NODE_ENV: 'production', ...DATABASE, ...changed })),
        ]) {
          expect(text, `${name}=${JSON.stringify(value)}`).toMatch(
            new RegExp(`^${name} must be set in production: `),
          );
          for (const v of [SECRET, 'db.example.invalid']) expect(text).not.toContain(v);
        }
      }
  });

  /** the real worker program, as production starts it, with these settings only */
  const worker = (env: Record<string, string>) => {
    const run = spawnSync(process.execPath, ['src/app/worker.ts'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...env },
    });
    return { output: `${run.stdout}${run.stderr}`, status: run.status };
  };

  it('the real worker program stops at once without the key, or without a database setting, naming it and no value', () => {
    const noKey = worker(DATABASE);
    expect(noKey.status).not.toBe(0);
    expect(noKey.output).toContain('CRM_ERASURE_FINGERPRINT_KEY must be set in production');
    const noHost = worker({ CRM_DB_NAME: 'crm', CRM_DB_PASSWORD: SECRET, CRM_ERASURE_FINGERPRINT_KEY: KEY });
    expect(noHost.status).not.toBe(0);
    expect(noHost.output).toContain('CRM_DB_HOST must be set in production');
    for (const run of [noKey, noHost]) for (const v of [SECRET, KEY]) expect(run.output).not.toContain(v);
  });
});

// ---- where the key is left out: the refusal says why ---------------------------------------------------------------

const clock = new TestClock('2032-04-01T08:00:00Z');
const registry = new WorkRegistry();
registry.register(idempotencyExpireKind(clock, () => registry));
registry.register(feedSequencerKind(clock, () => registry));
const permissions = registerContactPermissions(platformPermissions());
const ERASE = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'retention.manage',
  'retention_hold.view',
];
const logLines: string[] = [];
let t: TestDb;
let pg: Client;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let cookie: string;
let connectionId: string;

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const person = (name: string, phone?: string) =>
  t.db.withTenant(A.tenantId, async (tx) => {
    const c = await createContact(ctx(tx), { name, locationId: A.locationIds[0] as string });
    if (phone) await addContactPoint(ctx(tx), c.id, { kind: 'phone', value: phone });
    return c.id;
  });
/** a WhatsApp thread of this Contact whose sender is known only by a provider user id (no phone) */
const userThread = (contactId: string, userId: string) =>
  newChat(pg, A, {
    createdAt: new Date(clock.now().getTime() - 3_600_000),
    contactId,
    sender: { connectionId, referral: null, waId: userId, kind: 'provider_user' },
  });
const status = async (id: string) =>
  (await pg.query('select status from contact.contact where id = $1', [id])).rows[0]?.status;
const erasePost = (id: string) =>
  fetch(`${api.base}/v1/contacts/${id}/erasure`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: '{}',
  });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  pg = await t.raw('postgres');
  registry.register(contactErasureKind(t.db));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (line) => logLines.push(line),
    configure: (server) =>
      // as the API is composed without the key (development): no keys for the erasure or its messages
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [conversationErasureHook],
        messages: createMessageErasure(undefined),
      }),
  });
  A = await makeTenant(t.db, 'Erasure key A', 'AE');
  cookie = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now(), ERASE);
  connectionId = await connection(t, A.tenantId);
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('an erasure that needs the key, without it', () => {
  it('of a person with an own number: 500 that names fingerprint_key_missing, in the answer and the log; nothing erased', async () => {
    const phone = '+971500088101';
    const id = await person('Keyless Quorbin', phone);
    const res = await erasePost(id);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; detail?: string };
    expect(body).toMatchObject({ code: 'internal_error', detail: 'fingerprint_key_missing' });
    expect(await status(id)).toBe('active');
    const line = logLines.find((l) => l.includes('"http.unhandled_error"'));
    expect(line).toBeDefined();
    expect(JSON.parse(line as string)).toMatchObject({
      error_code: 'internal_error',
      reason_code: 'fingerprint_key_missing',
    });
    for (const l of logLines) {
      expect(l).not.toContain('Quorbin');
      expect(l).not.toContain('500088101');
    }
  });

  it('of a WhatsApp sender known only by a user id: refused too, nothing erased; with the key the sender is remembered', async () => {
    const userId = `synthetic-wa-user-${randomBytes(4).toString('hex')}`;
    const id = await person('Keyless Varnish');
    const chat = await userThread(id, userId);
    const res = await erasePost(id);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'internal_error', detail: 'fingerprint_key_missing' });
    expect(await status(id)).toBe('active');
    const linked = await pg.query('select contact_id from conversation.conversation where id = $1', [chat]);
    expect(linked.rows).toEqual([{ contact_id: id }]);
    // the same port called straight: the refusal is the typed one
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        eraseContact(ctx(tx), id, {
          keys: undefined,
          grants: new Grants(ERASE.map((permission) => ({ permission, scope: { type: 'tenant' as const } }))),
          hooks: [conversationErasureHook],
          messages: createMessageErasure(undefined),
        }),
      ),
    ).rejects.toBeInstanceOf(ErasureRefusedWithoutKey);

    // control: with a key the same erasure goes through and the sender is known as erased afterwards
    const keys = fingerprintKeys(randomBytes(32));
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctx(tx), id, {
        keys,
        grants: new Grants(ERASE.map((permission) => ({ permission, scope: { type: 'tenant' as const } }))),
        hooks: [conversationErasureHook],
        messages: createMessageErasure(keys),
      }),
    );
    expect(await status(id)).toBe('erased');
    const erasedAt = await t.db.withTenant(A.tenantId, (tx) =>
      senderErasedAt(keys)(tx, { kind: 'provider_user', key: userId }),
    );
    expect(erasedAt).toBeInstanceOf(Date);
  });
});

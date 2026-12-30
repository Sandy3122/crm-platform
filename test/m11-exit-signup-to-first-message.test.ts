// M11-17 exit (docs/build/TASKS-M11.md, "M11-17"): a NEW clinic goes from signup to its first message to a patient, as one
// story on real PostgreSQL 18, through the REAL compositions: `composeApi` with the e-mail-code provider, the signup
// service and one mailer (as main.ts builds them), and `composeWorkerRuntime` (as worker.ts builds it) running the work.
// The provider is the local Gallabox fake (test/support/gallabox-fake.ts); a guard on fetch fails the file if any request
// leaves the machine.
//
// Steps (each asserted):
//   1 GET /v1/signup/options, POST /v1/signup/start, the code from the test outbox, POST /v1/signup/verify: the clinic is
//     active on plan 1 with one Location, and the answer's cookie is a working admin session;
//   2 the admin connects WhatsApp over HTTP (202, the worker finishes it), maps the Location and sets the category of the
//     marketing template; the next template read makes it sendable;
//   3 the admin adds the patient over HTTP (phone in the Location's country); the patient writes in on the webhook and
//     the thread lands in the inbox on that Contact;
//   4 the first message is a marketing template: without marketing consent the send path refuses it (400
//     consent_missing, nothing recorded, nothing sent); with the patient's opt-in it is accepted (202), the worker sends it
//     through the fake, the provider's `sent` status moves it to sent, and the usage answer counts it as marketing;
//   5 plan 1 applies to the new tenant: the usage answer says plan1 and 3 Locations; two more Locations are added, the
//     fourth is refused 403 plan_limit_reached and nothing is made;
//   6 a second clinic, signed up the same way, sees none of it (404 or empty) and its own data only;
//   7 no address, clinic name, phone or code in any log line.
// Consent has no staff route (it comes from a hosted form, an inbound opt-in or an import), so step 4 records it with the
// contact module's own command, the way a hosted form does. Synthetic data only (.invalid addresses, 97150000xxxx).

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { createSignupService } from '../src/app/signup.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { recordConsent } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type Captured, capture, withSession } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const BASE_URL = 'https://crm.example.test';
const ORIGIN = 'https://app.example.invalid';
const PARK_KEY = 'park-key-synthetic-'.padEnd(48, 'x');
const WA = '/v1/integrations/whatsapp';
const SESSION = '__Host-crm_session=';
const CLINIC_A = 'Exit Smile Dental Clinic';
const CLINIC_B = 'Exit Other Dental Clinic';
const EMAIL_A = 'owner.exit-a@example.invalid';
const EMAIL_B = 'owner.exit-b@example.invalid';
const PATIENT_NAME = 'Rania Exitpatient';
const PATIENT_DIGITS = '971500000171';
const OFFER = 'spring_checkup_offer';

const clock = new TestClock('2026-12-22T07:00:00Z');
const keys: IdentityKeys = testKeys();
const mail = new OutboxMailer();
const logs: string[] = [];
let t: TestDb;
let fake: GallaboxFake;
let secretsDir: string;
let server: ApiServer;
let api: Runtime;
let worker: Runtime;
let poolA: WorkerPool;
let poolB: WorkerPool;
let base = '';
let realFetch: typeof fetch;

beforeAll(async () => {
  // nothing may leave the machine: every request must go to a loopback address
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input.toString() : (input as Request).url,
    );
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
      throw new Error(`m11-exit: a request left the machine: ${url.hostname}`);
    return realFetch(input, init);
  }) as typeof fetch;

  t = await createTestDb({ appPoolSize: 8 });
  fake = new GallaboxFake();
  fake.addTemplate(OFFER, 'en', 'MARKETING', 'approved');
  await fake.start();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-m11-exit-secrets-'));
  const secrets = new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' });
  const config = loadConfig({
    ...process.env,
    NODE_ENV: 'test',
    CRM_HTTP_PORT: '0',
    CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
    CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
    CRM_WEBAUTHN_ORIGIN: ORIGIN,
    CRM_WEBHOOK_PARK_KEY: PARK_KEY,
    CRM_PUBLIC_BASE_URL: BASE_URL,
    CRM_ERASURE_FINGERPRINT_KEY: Buffer.alloc(32, 9).toString('base64'),
  } as NodeJS.ProcessEnv);
  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logs.push(line);
        return true;
      },
    } as never,
  });
  const log = logger.with({ tenantId: 'platform', correlationId: 'm11-exit' });
  // as main.ts builds them: sign-in and signup over the same keys and the one mailer
  const identity = createEmailCodeProvider({ db: t.db, clock, keys, mailer: mail });
  const signup = createSignupService({
    db: t.db,
    clock,
    mailer: mail,
    keys,
    settings: { countries: ['AE', 'IN'], dailyCap: 50, hostingCountry: 'IN', mailsPerHour: 200 },
  });
  const composed = composeApi({
    db: t.db,
    config,
    log,
    logger,
    clock,
    identity,
    signup,
    secrets,
    mailer: mail,
  });
  server = composed.server;
  api = composed.runtime;
  base = `http://127.0.0.1:${await server.listen()}`;
  worker = composeWorkerRuntime({
    config,
    db: t.db,
    clock,
    logger,
    secrets,
    mailer: mail,
    gallaboxBaseUrl: fake.baseUrl,
  });
  poolA = new WorkerPool(t.db, worker.registry, clock, { pool: 'a', workerId: 'exit-a', concurrency: 2 });
  poolB = new WorkerPool(t.db, worker.registry, clock, { pool: 'b', workerId: 'exit-b', concurrency: 2 });
}, 120_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await server?.shutdown();
  await fake?.stop();
  await t?.dispose();
  if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
});

// ---- helpers ------------------------------------------------------------------------------------------------------------
const call = (cookie: string, method: string, path: string, body?: unknown): Promise<Captured> =>
  capture(`${base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const notFound = (c: Captured) => {
  expect(c.status, c.body).toBe(404);
};
const drain = async (pools: ('a' | 'b')[] = ['a', 'b']) => {
  for (let i = 0; i < 10; i++) {
    let n = 0;
    for (const p of pools) n += (await (p === 'a' ? poolA : poolB).runOnce()).length;
    if (n === 0) return;
  }
};
const hook = (token: string, body: unknown) =>
  capture(`${base}/webhooks/gallabox/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const limitOf = (usage: Json, name: string): Json => usage.limits.find((l: Json) => l.name === name);

/** the whole self-serve signup through the real routes; the bare session value ("s1.<tenant>.<secret>") */
async function signUp(
  email: string,
  clinic: string,
  country: string,
): Promise<{ tenantId: string; cookie: string }> {
  const options = await fetch(`${base}/v1/signup/options`);
  expect(options.status).toBe(200);
  expect(((await options.json()) as Json).countries).toContain(country);
  expect((await post(base, '/v1/signup/start', { email, clinic_name: clinic, country })).status).toBe(202);
  const res = await post(base, '/v1/signup/verify', {
    email,
    code: mail.signupCodeFor(email),
    clinic_name: clinic,
    country,
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as Json;
  expect(body.status).toBe('signed_in');
  return { tenantId: body.tenant_id, cookie: cookieFrom(res).slice(SESSION.length) };
}

// ---- the story's shared state -------------------------------------------------------------------------------------------
let A: { tenantId: string; cookie: string };
let B: { tenantId: string; cookie: string };
let locationA = '';
let connId = '';
let token = '';
let contactId = '';
let pointId = '';
let threadId = '';

describe('M11-17 exit: a new clinic from signup to its first message to a patient', () => {
  it('step 1: the clinic signs up through the real routes and its session is an admin of an active plan 1 tenant', async () => {
    A = await signUp(EMAIL_A, CLINIC_A, 'AE');
    const who = ok(await call(A.cookie, 'GET', '/v1/auth/session'), 200);
    expect(who.tenant_id).toBe(A.tenantId);
    const locations = ok(await call(A.cookie, 'GET', '/v1/locations'), 200).data as Json[];
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ name: CLINIC_A, country_code: 'AE', time_zone: 'Asia/Dubai' });
    locationA = locations[0].id;
    expect(ok(await call(A.cookie, 'GET', '/v1/usage'), 200).plan).toBe('plan1');
    // "make leads from new WhatsApp chats" (on by default since M15-S7-4) off through the business's own setting: this story
    // is about the first message, and counts the business's records (the chat lead is proved in whatsapp-chat-lead.test.ts)
    expect(
      ok(await call(A.cookie, 'PUT', '/v1/integrations/whatsapp/chat-leads', { make_leads: false }), 200),
    ).toEqual({ make_leads: false });
  });

  it('step 2: the admin connects WhatsApp, maps the Location and categorizes the template; it becomes sendable', async () => {
    const queued = ok(
      await call(A.cookie, 'POST', `${WA}/connections`, {
        account_id: FAKE_ACCOUNT,
        channel_id: FAKE_CHANNEL,
        api_key: FAKE_KEY,
        api_secret: FAKE_SECRET,
        display_phone: '+971 4 000 0171',
      }),
      202,
    );
    await drain();
    const done = ok(await call(A.cookie, 'GET', `${WA}/requests/${queued.id}`), 200);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    connId = done.connection_id;
    const hookUrl = [...fake.webhooks.values()][0]?.requestUrl as string;
    expect(hookUrl.startsWith(`${BASE_URL}/webhooks/gallabox/`)).toBe(true);
    token = hookUrl.slice(hookUrl.lastIndexOf('/') + 1);
    ok(await call(A.cookie, 'PUT', `${WA}/locations/${locationA}`, { connection_id: connId }), 200);

    const before = ok(await call(A.cookie, 'GET', `${WA}/connections/${connId}/templates`), 200)
      .data as Json[];
    const offer = before.find((x) => x.name === OFFER);
    expect(offer, 'the template was read from the provider').toBeDefined();
    expect(offer).toMatchObject({ sendable: false, blocked_reason: 'awaiting_platform_category' });
    ok(
      await call(A.cookie, 'POST', `${WA}/templates/${offer.id}/platform-category`, {
        platform_category: 'marketing',
      }),
      200,
    );
    clock.advance(5 * 60_000);
    await drain(['b']); // the read the category change queued
    const after = ok(await call(A.cookie, 'GET', `${WA}/connections/${connId}/templates`), 200)
      .data as Json[];
    expect(after.find((x) => x.name === OFFER)).toMatchObject({ sendable: true, blocked_reason: null });
  });

  it('step 3: the admin adds the patient; the patient writes in and the thread is in the inbox on that Contact', async () => {
    const made = ok(
      await call(A.cookie, 'POST', '/v1/contacts', {
        name: PATIENT_NAME,
        location_id: locationA,
        contact_points: [{ kind: 'phone', value: `+${PATIENT_DIGITS}`, primary: true }],
      }),
      201,
    );
    contactId = made.id;
    const contact = ok(await call(A.cookie, 'GET', `/v1/contacts/${contactId}`), 200);
    // the id in an answer is one per Contact (M12-27); the clinic's own point id is read from the table
    pointId = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (
          await db
            .selectFrom('contact.contact_point')
            .select('id')
            .where('value', '=', `+${PATIENT_DIGITS}`)
            .executeTakeFirstOrThrow()
        ).id,
    );
    expect(contact.contact_points[0]).toMatchObject({ kind: 'phone', value: `+${PATIENT_DIGITS}` });

    const inbound = {
      id: `wamid.synthetic-exit-${randomBytes(4).toString('hex')}`,
      accountId: FAKE_ACCOUNT,
      channelId: FAKE_CHANNEL,
      whatsapp: {
        from: PATIENT_DIGITS,
        type: 'text',
        text: { body: 'Hello, do you have a check-up offer?' },
        time: clock.now().toISOString(),
      },
    };
    expect((await hook(token, inbound)).status).toBe(200);
    await drain(['b']);
    const threads = ok(await call(A.cookie, 'GET', '/v1/conversations'), 200).data as Json[];
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ location_id: locationA, contact_id: contactId });
    threadId = threads[0].id;
  });

  it('step 4: the first message is refused without marketing consent and sent with it, through the one send path', async () => {
    const send = () =>
      call(A.cookie, 'POST', `/v1/conversations/${threadId}/reply`, {
        template_name: OFFER,
        language: 'en',
        body_values: {},
      });
    const messages = async () =>
      ok(await call(A.cookie, 'GET', `/v1/conversations/${threadId}/messages?order=oldest`), 200)
        .data as Json[];

    // the gate: no marketing consent, so nothing is recorded, queued or sent
    const refused = await send();
    expect(refused.status, refused.body).toBe(400);
    expect(JSON.parse(refused.body).errors).toEqual([
      expect.objectContaining({ field: 'template_name', code: 'consent_missing' }),
    ]);
    expect((await messages()).filter((m) => m.direction === 'outbound')).toEqual([]);
    await drain();
    expect(fake.messages.size).toBe(0);

    // the patient opts in (as a hosted form records it)
    await t.db.withTenant(A.tenantId, (tx) =>
      recordConsent(
        {
          tx,
          clock,
          registry: api.registry,
          actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
          origin: 'user',
        },
        {
          contactPointId: pointId,
          contactId,
          channel: 'whatsapp',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'form',
        },
      ),
    );

    const accepted = ok(await send(), 202);
    expect(accepted.id).toBeTruthy();
    expect(fake.messages.size).toBe(0); // accepted is not sent: the worker sends
    await drain(['a']);
    expect(fake.messages.size).toBe(1);
    const sentReq = fake.requests.find(
      (r) => r.method === 'POST' && (r.body as Json)?.whatsapp?.type === 'template',
    );
    expect(sentReq?.body).toMatchObject({
      channelId: FAKE_CHANNEL,
      recipient: { phone: PATIENT_DIGITS },
      whatsapp: { type: 'template', template: { templateName: OFFER } },
    });
    const outbound = () => messages().then((ms) => ms.filter((m) => m.direction === 'outbound'));
    expect(await outbound()).toHaveLength(1);
    expect((await outbound())[0].delivery_status).toBe('accepted');

    // the provider says it was sent: the message is recorded as sent
    const providerId = [...fake.messages.keys()][0] as string;
    const status = {
      id: providerId,
      status: 'sent',
      timestamp: String(Math.floor(clock.now().getTime() / 1000)),
      recipient_id: PATIENT_DIGITS,
    };
    expect((await hook(token, status)).status).toBe(200);
    expect((await outbound())[0].delivery_status).toBe('sent');

    // and it counts in this month's WhatsApp volume as marketing
    const usage = ok(await call(A.cookie, 'GET', '/v1/usage'), 200);
    expect(usage.whatsapp.by_category).toMatchObject({ marketing: 1 });
  });

  it('step 5: plan 1 applies: two more Locations are added, the fourth is refused and nothing is made', async () => {
    const before = ok(await call(A.cookie, 'GET', '/v1/usage'), 200);
    expect(before.plan).toBe('plan1');
    expect(limitOf(before, 'locations')).toMatchObject({ effective: 3, current: 1 });
    for (const name of ['Exit Branch Two', 'Exit Branch Three'])
      ok(
        await call(A.cookie, 'POST', '/v1/locations', { name, country_code: 'AE', time_zone: 'Asia/Dubai' }),
        201,
      );
    const fourth = await call(A.cookie, 'POST', '/v1/locations', {
      name: 'Exit Branch Four',
      country_code: 'AE',
      time_zone: 'Asia/Dubai',
    });
    expect(fourth.status, fourth.body).toBe(403);
    expect(JSON.parse(fourth.body)).toMatchObject({
      code: 'plan_limit_reached',
      errors: [expect.objectContaining({ field: 'locations' })],
    });
    expect(ok(await call(A.cookie, 'GET', '/v1/locations'), 200).data).toHaveLength(3);
    expect(limitOf(ok(await call(A.cookie, 'GET', '/v1/usage'), 200), 'locations').current).toBe(3);
  });

  it('step 6: a second clinic signed up the same way sees none of it', async () => {
    B = await signUp(EMAIL_B, CLINIC_B, 'IN');
    expect(B.tenantId).not.toBe(A.tenantId);
    // its own world only
    const locations = ok(await call(B.cookie, 'GET', '/v1/locations'), 200).data as Json[];
    expect(locations.map((l) => l.name)).toEqual([CLINIC_B]);
    expect(ok(await call(B.cookie, 'GET', '/v1/conversations'), 200).data).toEqual([]);
    expect(ok(await call(B.cookie, 'GET', '/v1/contacts'), 200).data).toEqual([]);
    expect(ok(await call(B.cookie, 'GET', `${WA}/connections`), 200).data).toEqual([]);
    const usageB = ok(await call(B.cookie, 'GET', '/v1/usage'), 200);
    expect(usageB.plan).toBe('plan1');
    expect(limitOf(usageB, 'locations').current).toBe(1);
    expect(usageB.whatsapp.by_category.marketing ?? 0).toBe(0);
    // A's records answer like unknown ones
    notFound(await call(B.cookie, 'GET', `/v1/contacts/${contactId}`));
    notFound(await call(B.cookie, 'GET', `/v1/conversations/${threadId}`));
    notFound(await call(B.cookie, 'GET', `/v1/conversations/${threadId}/messages`));
    notFound(
      await call(B.cookie, 'POST', `/v1/conversations/${threadId}/reply`, {
        template_name: OFFER,
        language: 'en',
      }),
    );
    notFound(await call(B.cookie, 'GET', `/v1/locations/${locationA}`));
    notFound(await call(B.cookie, 'GET', `${WA}/connections/${connId}`));
    notFound(await call(B.cookie, 'GET', `${WA}/connections/${connId}/templates`));
    // and B's attempts changed nothing for A: still one outbound message, still one provider send
    expect(fake.messages.size).toBe(1);
    const aOut = (
      ok(await call(A.cookie, 'GET', `/v1/conversations/${threadId}/messages?order=oldest`), 200)
        .data as Json[]
    ).filter((m) => m.direction === 'outbound');
    expect(aOut).toHaveLength(1);
  });

  it('step 7: no address, clinic name, phone or code in any log line', () => {
    expect(logs.length).toBeGreaterThan(0);
    const codes = mail.signupSent.map((m) => m.code);
    const personal = [
      EMAIL_A,
      EMAIL_B,
      CLINIC_A,
      CLINIC_B,
      PATIENT_NAME,
      PATIENT_DIGITS,
      FAKE_KEY,
      FAKE_SECRET,
    ];
    for (const line of logs) {
      for (const value of personal) expect(line).not.toContain(value);
      for (const code of codes) expect(line).not.toContain(`"${code}"`);
      expect(line).not.toContain(token);
    }
  });
});

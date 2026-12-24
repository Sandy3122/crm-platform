// M5-08 server-side website forms (`POST /v1/form-submissions`) and the processing of hosted-form entries, over HTTP
// and the real worker on real PostgreSQL, through the composed runtime and the real modules (written with the code by
// the builder; no separate test-writer run for this slice).
//
// Criteria (TASKS-M5 M5-08, M5-07 conditions):
//   * a submission becomes a Contact and an Inquiry with source `website`; mapping and consent work as for Meta;
//   * the same submission twice creates one Inquiry; the same Idempotency-Key and body replays; another body with the
//     same key answers 422 `idempotency_key_reused` (the API rules; the task text says 409);
//   * a client without `forms.submit` answers 403 (a staff session too); a client of tenant B cannot write into A (A's
//     key answers B exactly like an unknown key), and a disabled form answers the same;
//   * a submission with no phone and no e-mail is refused (400) and stores nothing;
//   * without the lead wiring, a hosted-form entry is only marked processed (the behaviour the A10 proofs rely on).
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { findContactsByPoint, listContactPoints } from '../src/modules/contact/index.ts';
import { listInquiriesOfContact } from '../src/modules/inquiry/index.ts';
import { registerFormSubmissionRoute } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { hostedPayload, hostedVendorEventId } from '../src/platform/inbound/hosted-processing.ts';
import { HOSTED_ANSWERS_PURGE_KIND } from '../src/platform/inbound/hosted-purge.ts';
import { createHostedForm, storeInboxEntry } from '../src/platform/inbound/index.ts';
import type { LeadWiring } from '../src/platform/inbound/lead-processing.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import { buildRuntime, type Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeServiceClient,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const PATH = '/v1/form-submissions';
const clock = new TestClock('2026-11-23T11:00:00Z');
let t: TestDb;
let api: ApiHarness;
let runtime: Runtime;
let pool: WorkerPool;
let A: Tenant;
let B: Tenant;
let formA: string;
let keyA: string;
let tokenA: string;
let tokenNoPerm: string;
let tokenB: string;

beforeAll(async () => {
  t = await createTestDb();
  runtime = composeRuntime(t.db, clock);
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    rateLimit: { partnerPerMinute: 100_000, uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
    configure: (s) => registerFormSubmissionRoute(s.app, s.pipeline, { clock, registry: runtime.registry }),
  });
  A = await makeTenant(t.db, 'Website Forms A', 'AE');
  B = await makeTenant(t.db, 'Website Forms B', 'IN');
  keyA = `site-a-${uuidv7()}`;
  formA = await t.db.withTenant(A.tenantId, (tx) =>
    createHostedForm(tx, { formKey: keyA, allowedOrigins: ['https://clinic-a.example.com'] }),
  );
  await t.db.withTenant(B.tenantId, (tx) =>
    createHostedForm(tx, { formKey: `site-b-${uuidv7()}`, allowedOrigins: ['https://clinic-b.example.com'] }),
  );
  await makeServiceClient(t.db, A.tenantId, 'website-a', ['forms.submit']);
  await makeServiceClient(t.db, A.tenantId, 'reporting-a', ['locations.view']);
  await makeServiceClient(t.db, B.tenantId, 'website-b', ['forms.submit']);
  tokenA = await api.token({ tenantId: A.tenantId, clientId: 'website-a' });
  tokenNoPerm = await api.token({ tenantId: A.tenantId, clientId: 'reporting-a' });
  tokenB = await api.token({ tenantId: B.tenantId, clientId: 'website-b' });
  pool = new WorkerPool(t.db, runtime.registry, clock, { pool: 'b', workerId: 'm5-08', concurrency: 1 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const submit = (token: string, body: Json, key: string = uuidv7()): Promise<Captured> =>
  capture(`${api.base}${PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body),
  });
const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
const entries = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['id', 'vendor_event_id', 'processed', 'hosted_form_id', 'payload'])
      .execute(),
  );
const contactsByPhone = (tenant: Tenant, e164: string) =>
  t.db.withTenant(tenant.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: e164 }));
const inquiriesOf = (tenant: Tenant, contactId: string) =>
  t.db.withTenant(tenant.tenantId, (tx) => listInquiriesOfContact(tx, contactId));
const body = (submissionId: string, phone: string, extra: Json = {}): Json => ({
  form_key: keyA,
  submission_id: submissionId,
  fields: { full_name: 'Synthetic Website Person', phone, best_time: 'Mornings' },
  consents: { whatsapp_optin: true },
  ...extra,
});

describe('a website form entry becomes a Contact and an Inquiry', () => {
  it('source website, mapped consent on the phone with source website_form, unmapped answer listed', async () => {
    await t.db.withTenant(A.tenantId, (tx) =>
      setFieldMapping(
        tx,
        { hostedFormId: formA },
        HOSTED_FORM_ID,
        'whatsapp_optin',
        { kind: 'consent', channel: 'whatsapp', purpose: 'marketing' },
        clock.now(),
      ),
    );
    const r = await submit(tokenA, body('sub-0000001', '+971500000801'));
    expect(r.status, r.body).toBe(202);
    expect(JSON.parse(r.body)).toEqual({ submission_id: 'sub-0000001', status: 'accepted' });
    const stored = (await entries(A)).find(
      (e) => e.vendor_event_id === hostedVendorEventId(formA, 'sub-0000001'),
    );
    expect(stored).toMatchObject({ hosted_form_id: formA, processed: false });
    await drain();
    expect((await entries(A)).find((e) => e.id === stored?.id)?.processed).toBe(true);
    // the inbox never held the answers (it is never rewritten), and their separate copy is gone once processed: the
    // answers now live only in records an erasure reaches
    const done = (await entries(A)).find((e) => e.id === stored?.id);
    expect(JSON.stringify(done?.payload)).not.toContain('Synthetic Website Person');
    const kept = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.hosted_submission')
        .select('inbox_id')
        .where('inbox_id', '=', stored?.id as string)
        .execute(),
    );
    expect(kept).toEqual([]);
    const [contactId, ...more] = await contactsByPhone(A, '+971500000801');
    expect(more).toEqual([]);
    const inquiries = await inquiriesOf(A, contactId as string);
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0]?.firstTouch).toMatchObject({ sourceCategory: 'website', provenance: 'captured' });
    await t.db.withTenant(A.tenantId, async (tx) => {
      const points = await listContactPoints(tx, contactId as string);
      const phone = points.find((p) => p.kind === 'phone');
      const consents = await tx.db
        .selectFrom('contact.consent')
        .select(['contact_point_id', 'channel', 'kind', 'source', 'evidence_ref'])
        .where('contact_id', '=', contactId as string)
        .execute();
      expect(consents).toEqual([
        {
          contact_point_id: phone?.id,
          channel: 'whatsapp',
          kind: 'opt_in',
          source: 'website_form',
          evidence_ref: 'sub-0000001',
        },
      ]);
      const unmapped = await tx.db
        .selectFrom('inbound.unmapped_answer')
        .select(['form_id', 'field_key', 'reason', 'raw_values', 'contact_id', 'hosted_form_id'])
        .where('inbox_id', '=', stored?.id as string)
        .execute();
      expect(unmapped).toEqual([
        {
          form_id: 'hosted',
          field_key: 'best_time',
          reason: 'no_mapping',
          raw_values: ['Mornings'],
          contact_id: contactId,
          hosted_form_id: formA,
        },
      ]);
      // the work item and the audit row hold ids only
      const items = await tx.db.selectFrom('platform.work_item').selectAll().execute();
      const audit = await tx.db.selectFrom('platform.audit_log').selectAll().execute();
      const text = JSON.stringify([items, audit]);
      for (const pii of ['500000801', 'Synthetic Website Person', 'Mornings'])
        expect(text).not.toContain(pii);
    });
  });

  it('no consent without the mapped box', async () => {
    const r = await submit(tokenA, body('sub-0000002', '+971500000802', { consents: { newsletter: true } }));
    expect(r.status, r.body).toBe(202);
    await drain();
    const [contactId] = await contactsByPhone(A, '+971500000802');
    const consents = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('contact.consent')
        .select('id')
        .where('contact_id', '=', contactId as string)
        .execute(),
    );
    expect(consents).toEqual([]);
  });

  it('a resubmission creates one Inquiry (another Idempotency-Key, the same submission id)', async () => {
    const b = body('sub-0000003', '+971500000803');
    expect((await submit(tokenA, b)).status).toBe(202);
    const again = await submit(tokenA, b);
    expect(again.status).toBe(202);
    expect(JSON.parse(again.body)).toEqual({ submission_id: 'sub-0000003', status: 'accepted' });
    const mine = (await entries(A)).filter(
      (e) => e.vendor_event_id === hostedVendorEventId(formA, 'sub-0000003'),
    );
    expect(mine).toHaveLength(1);
    await drain();
    const [contactId] = await contactsByPhone(A, '+971500000803');
    expect(await inquiriesOf(A, contactId as string)).toHaveLength(1);
  });

  it('Idempotency-Key: same key and body replays; another body with that key is 422; no key is 400', async () => {
    const key = uuidv7();
    const b = body('sub-0000004', '+971500000804');
    const first = await submit(tokenA, b, key);
    const replay = await submit(tokenA, b, key);
    expect(replay.status).toBe(202);
    expect(replay.headers.find(([k]) => k === 'idempotent-replayed')?.[1]).toBe('true');
    expect(replay.body).toBe(first.body);
    const other = await submit(tokenA, body('sub-0000005', '+971500000805'), key);
    expect(other.status).toBe(422);
    expect(JSON.parse(other.body).code).toBe('idempotency_key_reused');
    const noKey = await capture(`${api.base}${PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: JSON.stringify(body('sub-0000006', '+971500000806')),
    });
    expect(JSON.parse(noKey.body).code).toBe('idempotency_key_required');
    const ids = (await entries(A)).map((e) => e.vendor_event_id);
    expect(ids).toContain(hostedVendorEventId(formA, 'sub-0000004'));
    expect(ids).not.toContain(hostedVendorEventId(formA, 'sub-0000005'));
    expect(ids).not.toContain(hostedVendorEventId(formA, 'sub-0000006'));
  });
});

describe('mapping works as for Meta', () => {
  it("a tenant's own key mapped to the phone identifies the person (at submit time and in processing)", async () => {
    const key = `site-a-map-${uuidv7()}`;
    const form = await t.db.withTenant(A.tenantId, async (tx) => {
      const id = await createHostedForm(tx, { formKey: key, allowedOrigins: ['https://map.example.com'] });
      await setFieldMapping(
        tx,
        { hostedFormId: id },
        HOSTED_FORM_ID,
        'mobile',
        { kind: 'contact', field: 'phone' },
        clock.now(),
      );
      return id;
    });
    const r = await submit(tokenA, {
      form_key: key,
      submission_id: 'sub-0000040',
      fields: { mobile: '+971500000840' },
    });
    expect(r.status, r.body).toBe(202);
    await drain();
    const [contactId, ...more] = await contactsByPhone(A, '+971500000840');
    expect(more).toEqual([]);
    expect(await inquiriesOf(A, contactId as string)).toHaveLength(1);
    // the same key on a form with no map identifies nobody: refused before anything is stored
    const none = await submit(tokenA, {
      form_key: keyA,
      submission_id: 'sub-0000041',
      fields: { mobile: '+971500000841' },
    });
    expect(none.status).toBe(400);
    expect(form).toBeTruthy();
  });
});

describe('who may submit', () => {
  it('a client without forms.submit answers 403, before the body is read', async () => {
    const r = await submit(tokenNoPerm, body('sub-0000010', '+971500000810'));
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body).code).toBe('forbidden');
    expect((await submit(tokenNoPerm, { nonsense: true })).status).toBe(403);
  });

  it('a staff session answers 403 even with forms.submit (service clients only)', async () => {
    const m = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'web-staff@example.invalid',
    });
    const cookie = await makeSession(t.db, A.tenantId, m.membershipId, clock.now(), ['forms.submit']);
    const r = await capture(`${api.base}${PATH}`, {
      method: 'POST',
      ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify(body('sub-0000011', '+971500000811')),
    });
    expect(r.status).toBe(403);
  });

  it("a client of tenant B cannot write into A: A's key answers B like an unknown key; nothing is stored", async () => {
    const beforeA = (await entries(A)).length;
    const beforeB = (await entries(B)).length;
    const viaA = await submit(tokenB, body('sub-0000012', '+919800000812'));
    const unknown = await submit(
      tokenB,
      body('sub-0000012', '+919800000812', { form_key: `unknown-${uuidv7()}` }),
    );
    expect(viaA.status).toBe(404);
    expect(stable(viaA)).toEqual(stable(unknown));
    expect((await entries(A)).length).toBe(beforeA);
    expect((await entries(B)).length).toBe(beforeB);
  });

  it('a disabled form answers the same 404', async () => {
    const key = `site-a-off-${uuidv7()}`;
    await t.db.withTenant(A.tenantId, async (tx) => {
      const id = await createHostedForm(tx, { formKey: key, allowedOrigins: ['https://off.example.com'] });
      await tx.db
        .updateTable('inbound.hosted_form')
        .set({ status: 'disabled' })
        .where('id', '=', id)
        .execute();
    });
    const off = await submit(tokenA, body('sub-0000013', '+971500000813', { form_key: key }));
    const unknown = await submit(
      tokenA,
      body('sub-0000013', '+971500000813', { form_key: `unknown-${uuidv7()}` }),
    );
    expect(off.status).toBe(404);
    expect(stable(off)).toEqual(stable(unknown));
  });
});

describe('refused bodies store nothing', () => {
  it('no phone and no e-mail: 400 not_identified; bad keys and values: 400', async () => {
    const before = (await entries(A)).length;
    const none = await submit(tokenA, {
      form_key: keyA,
      submission_id: 'sub-0000020',
      fields: { full_name: 'Synthetic Name Only' },
    });
    expect(none.status).toBe(400);
    expect(JSON.parse(none.body).errors).toEqual([{ field: 'fields', code: 'not_identified' }]);
    for (const bad of [
      { form_key: keyA, submission_id: 'short', fields: { phone: '+971500000821' } },
      { form_key: keyA, submission_id: 'sub-0000021', fields: { 'Bad Key': '+971500000821' } },
      { form_key: keyA, submission_id: 'sub-0000021', fields: { phone: 5 } },
      { form_key: keyA, submission_id: 'sub-0000021', fields: {} },
      {
        form_key: keyA,
        submission_id: 'sub-0000021',
        fields: { phone: '+971500000821' },
        consents: { x: 'yes' },
      },
      { form_key: keyA, submission_id: 'sub-0000021', fields: { phone: '+971500000821' }, extra: 1 },
    ]) {
      const r = await submit(tokenA, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    const big = await submit(tokenA, {
      form_key: keyA,
      submission_id: 'sub-0000022',
      fields: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, 'x'.repeat(1_900)])),
    });
    // over the route's body limit: 400 (the server answers every client error as `bad_request`), stored nothing
    expect(big.status).toBe(400);
    expect((await entries(A)).length).toBe(before);
  });

  it('a phone the locale component rejects (and no e-mail) is refused at submit time by the rule processing applies', async () => {
    const before = (await entries(A)).length;
    const r = await submit(tokenA, body('sub-0000031', 'not a phone'));
    expect(r.status).toBe(400);
    expect((await entries(A)).length).toBe(before);
  });
});

describe('without the lead wiring', () => {
  it('a hosted-form entry is only marked processed (as before M5; the A10 proofs rely on it)', async () => {
    const bare = buildRuntime(clock);
    expect(bare.inbound.leads).toBeUndefined();
    const id = await t.db.withTenant(B.tenantId, async (tx) => {
      const form = await createHostedForm(tx, {
        formKey: `bare-${uuidv7()}`,
        allowedOrigins: ['https://b.example.com'],
      });
      const e = await storeInboxEntry(tx, {
        hostedFormId: form,
        system: 'hosted_form',
        vendorEventId: hostedVendorEventId(form, 'sub-0000030'),
        eventType: 'form.submitted',
        payload: hostedPayload({
          submissionId: 'sub-0000030',
          submittedAt: clock.now(),
          answers: [{ key: 'phone', values: ['+919800000830'] }],
          checkboxes: [],
        }),
        source: 'hosted_form',
      });
      await enqueueInboxProcessing(tx, bare.registry, clock, e.id, uuidv7());
      return e.id;
    });
    const barePool = new WorkerPool(t.db, bare.registry, clock, {
      pool: 'b',
      workerId: 'm5-08-bare',
      concurrency: 1,
    });
    for (let i = 0; i < 10; i += 1) if ((await barePool.runOnce()).length === 0) break;
    const row = (await entries(B)).find((e) => e.id === id);
    expect(row?.processed).toBe(true);
    expect(await contactsByPhone(B, '+919800000830')).toEqual([]);
  });
});

// last: it moves the clock past the tokens of the tests above
describe('no erasure key configured, in a clinic that erased somebody', () => {
  it('the website is told 202; the answers wait longer than the retries and the 30 days of their deletion; with the key it is one lead', async () => {
    const keys = fingerprintKeys(Buffer.alloc(32, 7));
    const saved = runtime.inbound.leads as LeadWiring;
    const logs: string[] = [];
    runtime.inbound.leads = { ...saved, intake: createLeadIntake({ clock }) };
    runtime.inbound.logger = createLogger({
      clock,
      destination: { write: (l: string) => logs.push(l) > 0 } as never,
    });
    const phone = '+971500000890';
    await t.db.withTenant(A.tenantId, (tx) =>
      recordErasure(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        keys,
        { entityType: 'contact', recordId: uuidv7(), phones: ['+971500000891'] },
      ),
    );
    const r = await submit(tokenA, body('sub-0000090', phone));
    expect(r.status, r.body).toBe(202);
    const id = (await entries(A)).find((e) => e.vendor_event_id === hostedVendorEventId(formA, 'sub-0000090'))
      ?.id as string;
    const held = () =>
      t.db.withTenant(A.tenantId, async (tx) => ({
        item: await tx.db
          .selectFrom('platform.work_item')
          .select(['state', 'failures'])
          .where('ref_id', '=', id)
          .executeTakeFirst(),
        answers: (
          await tx.db
            .selectFrom('inbound.hosted_submission')
            .select('inbox_id')
            .where('inbox_id', '=', id)
            .execute()
        ).length,
        purges: (
          await tx.db
            .selectFrom('platform.work_item')
            .select('id')
            .where('kind', '=', HOSTED_ANSWERS_PURGE_KIND)
            .where('state', '=', 'done')
            .execute()
        ).length,
      }));
    try {
      await drain();
      const before = (await held()).purges;
      for (let i = 0; i < 12; i++) {
        clock.advance(3 * 86_400_000);
        await drain();
      }
      const now = await held();
      expect(now).toMatchObject({ item: { state: 'ready', failures: 0 }, answers: 1 });
      expect(now.purges).toBeGreaterThan(before); // the deletion ran, and left them
      expect(await contactsByPhone(A, phone)).toEqual([]);
      const said = logs.filter((l) => l.includes('inbound.held_without_erasure_key'));
      expect(said).toHaveLength(13);
      for (const l of said) expect(JSON.parse(l)).toMatchObject({ reason_code: 'fingerprint_key_missing' });
      expect(logs.join()).not.toMatch(/971500000890|Synthetic Website Person/);

      runtime.inbound.leads = { ...saved, intake: createLeadIntake({ clock, keys }) };
      clock.advance(3 * 86_400_000);
      await drain();
    } finally {
      runtime.inbound.leads = saved;
      runtime.inbound.logger = undefined;
    }
    clock.advance(86_400_000);
    await drain();
    const made = await contactsByPhone(A, phone);
    expect(made).toHaveLength(1);
    expect(await inquiriesOf(A, made[0] as string)).toHaveLength(1);
    expect((await held()).answers).toBe(0);
  });
});

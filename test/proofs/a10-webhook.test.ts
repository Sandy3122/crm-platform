// S17-26 slice 1: proof A10 (a), (b), (d) through the real HTTP route /webhooks/meta (PADR-045).
// The signature is checked over the raw bytes before anything is parsed or stored.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { connectRoute } from '../../src/platform/inbound/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { type ApiHarness, startApi } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const SECRET = 'test-app-secret-not-real';
const PAGE = 'page-777';
const PHONE = 'phone-888';

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, undefined, {
    webhooks: { appSecret: SECRET },
    registry: buildRuntime(new TestClock()).registry,
  });
  A = await makeTenant(t.db, 'Clinic Alpha', 'AE');
  await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', PAGE));
  await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'whatsapp', PHONE));
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const post = (body: string, signature?: string) =>
  fetch(`${api.base}/webhooks/meta`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signature ? { 'x-hub-signature-256': signature } : {}),
    },
    body,
  });
const leadBody = (pageId: string, leadId: string) =>
  JSON.stringify({
    object: 'page',
    entry: [{ id: pageId, changes: [{ field: 'leadgen', value: { leadgen_id: leadId, page_id: pageId } }] }],
  });
const inboxCount = () =>
  t.db.withTenant(A.tenantId, async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select((e) => e.fn.countAll().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );
const parkedCount = () =>
  t.db.withRouter(async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('inbound.parked_notification')
          .select((e) => e.fn.countAll().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );

describe('A10 (a) invalid signature is rejected before storage', () => {
  const body = leadBody(PAGE, 'lead-bad-1');
  const cases: [string, string | undefined][] = [
    ['no signature header', undefined],
    ['wrong secret', sign(body, 'another-secret')],
    ['signature of a different body', sign(leadBody(PAGE, 'other'))],
    ['not hex', 'sha256=zzzz'],
    ['missing sha256= prefix', createHmac('sha256', SECRET).update(body).digest('hex')],
  ];
  it.each(cases)('401 and nothing stored: %s', async (_name, signature) => {
    const before = [await inboxCount(), await parkedCount()];
    const res = await post(body, signature);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('unauthenticated');
    expect([await inboxCount(), await parkedCount()]).toEqual(before);
  });

  it('a body changed after signing is rejected (the exact raw bytes are signed)', async () => {
    const signed = sign(body);
    const res = await post(`${body} `, signed);
    expect(res.status).toBe(401);
  });

  it('a signed body that is not JSON is a 400 and stores nothing', async () => {
    const before = await inboxCount();
    const res = await post('not json', sign('not json'));
    expect(res.status).toBe(400);
    expect(await inboxCount()).toBe(before);
  });
});

describe('A10 (b), (d) routed, parked and duplicate events through the route', () => {
  it('a valid lead for a connected Page lands in that tenant inbox', async () => {
    const body = leadBody(PAGE, 'lead-1');
    const before = await inboxCount();
    const res = await post(body, sign(body));
    expect(res.status).toBe(200);
    expect(await inboxCount()).toBe(before + 1);
  });

  it('the same event sent again creates nothing (vendor retry)', async () => {
    const body = leadBody(PAGE, 'lead-2');
    await post(body, sign(body));
    const before = await inboxCount();
    expect((await post(body, sign(body))).status).toBe(200);
    expect(await inboxCount()).toBe(before);
  });

  it('an unknown Page answers 200 and is parked with identifiers only', async () => {
    const body = leadBody('page-unknown', 'lead-3');
    const before = [await inboxCount(), await parkedCount()];
    expect((await post(body, sign(body))).status).toBe(200);
    expect(await inboxCount()).toBe(before[0]);
    expect(await parkedCount()).toBe((before[1] as number) + 1);
    const row = await t.db.withRouter((tx) =>
      tx.db
        .selectFrom('inbound.parked_notification')
        .selectAll()
        .where('vendor_event_id', '=', 'lead-3')
        .executeTakeFirstOrThrow(),
    );
    expect(Object.keys(row).sort()).toEqual(
      ['external_id', 'id', 'received_at', 'resolved', 'resolved_at', 'system', 'vendor_event_id'].sort(),
    );
  });

  it('a WhatsApp message and a status are stored once each', async () => {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-1',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: PHONE },
                messages: [{ id: 'wamid.1', type: 'text' }],
                statuses: [{ id: 'wamid.0', status: 'delivered' }],
              },
            },
          ],
        },
      ],
    });
    const before = await inboxCount();
    expect((await post(body, sign(body))).status).toBe(200);
    expect((await post(body, sign(body))).status).toBe(200);
    expect(await inboxCount()).toBe(before + 2);
  });
});

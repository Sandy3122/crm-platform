// M12-06b-F2: the keyed hash of a recipient (`inbound.message_attempt.recipient_hash`, which goes into the export file) is
// keyed per business. Before, one platform key gave the same code for the same number in every business, so two businesses
// could put their exports side by side and see which customers they share.
//   - the same number in two businesses gives two different codes (and neither holds the number);
//   - inside one business the same number always gives the same code, so its own exports agree and its per-number limit
//     still counts every send;
//   - another business's sends never count for this business's limit.
// Synthetic data only: reserved phone range 97150000xxxx, names invented. Time from the TestClock.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-12-26T09:00:00Z');
const sims = new Map<string, SimulatedChannel>();
const outboxMem = new Map<string, { to: ContactRef; content: OutboundContent }>();
const deps = {
  registry: new WorkRegistry(),
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({ clock, destination: { write: () => true } as never }),
  recipientKey: 'm12-06b-f2-test-key-not-a-secret',
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
  consent: { canSend: async () => true },
  locations: {
    connectionForLocation: async (tx: TenantTx, locationId: string) =>
      (
        await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        )
      ).rows[0]?.connection_id,
  },
  outbox: {
    keep: async (_tx: TenantTx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outboxMem.set(attemptId, p);
    },
    load: async (_tx: TenantTx, attemptId: string) => {
      const p = outboxMem.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
} as unknown as SendDeps;
const send = createSendPath(deps);
deps.registry.register(sendKind(deps));

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 4 });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

interface World {
  tenantId: string;
  locationId: string;
}
async function world(label: string): Promise<World> {
  const tn = await provisionTenant(t.db, {
    name: label,
    countryCode: 'AE',
    locations: [{ name: `${label} one`, countryCode: 'AE' }],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-of-${label}` },
  });
  const locationId = tn.locationIds[0] as string;
  const connectionId = await t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${label}`.slice(0, 60),
    });
  });
  const sim = createSimulatedChannel({ clock });
  sims.set(connectionId, sim);
  await t.db.withTenant(tn.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connectionId}, ${locationId})`.execute(tx.db);
    sim.controls.setTemplate({
      providerTemplateId: 'tp_appointment_reminder',
      name: 'appointment_reminder',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await registerTemplate(
      tx,
      {
        connection_id: connectionId,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
  });
  return { tenantId: tn.tenantId, locationId };
}

const ask = (w: World, digits: string, workflow = uuidv7()) =>
  t.db.withTenant(w.tenantId, (tx) =>
    send.requestSend(tx, {
      category: 'transactional',
      content: {
        kind: 'template',
        templateName: 'appointment_reminder',
        language: 'en',
        bodyValues: { name: 'Okapi Quartz' },
      },
      locationId: w.locationId,
      senderKey: digits,
      to: { kind: 'phone', digits },
      idempotencyKey: `k-${uuidv7()}`,
      correlationId: uuidv7(),
      automationWorkflowId: workflow,
    }),
  );

/** the codes as the export reads them: the business's own rows, under its row level security */
const codes = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    (
      await sql<{ recipient_hash: string }>`
          select recipient_hash from inbound.message_attempt order by created_at, id`.execute(tx.db)
    ).rows.map((r) => r.recipient_hash),
  );

describe('M12-06b-F2: the recipient code is keyed per business', () => {
  it('the same number gives one code inside a business and different codes in two businesses; no code holds the number', async () => {
    const a = await world('F2 hash a');
    const b = await world('F2 hash b');
    const digits = '971500004101';
    for (const w of [a, a, b]) expect(await ask(w, digits)).toEqual(expect.objectContaining({ ok: true }));
    const [a1, a2] = await codes(a);
    const [b1] = await codes(b);
    expect(a1).toMatch(/^[0-9a-f]{32}$/);
    expect(a2, 'one business: its own exports agree with each other').toBe(a1);
    expect(b1, 'two businesses: the same customer cannot be matched').not.toBe(a1);
    for (const c of [a1, b1]) expect(c).not.toContain(digits);
    // the whole table, read past row level security: no code of A appears in any other business
    const pg = await t.raw('postgres');
    const shared = await pg.query(
      'select count(*)::int n from inbound.message_attempt where recipient_hash = $1 and tenant_id <> $2',
      [a1, a.tenantId],
    );
    expect(shared.rows[0]?.n).toBe(0);
  });

  it("the business's own per-number limit still counts by the code; another business's sends never count", async () => {
    const a = await world('F2 cap a');
    const b = await world('F2 cap b');
    const digits = '971500004102';
    const wf = uuidv7();
    expect(await ask(b, digits, wf)).toEqual(expect.objectContaining({ ok: true }));
    expect(await ask(a, digits, wf), 'B sent to this number: it does not count for A').toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(await ask(a, digits, wf), "A's own hourly rule still finds A's first send").toEqual({
      ok: false,
      code: 'conversation_cap',
    });
  });
});

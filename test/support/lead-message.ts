// Test support for M16-08f part 2b (the message action for leads): the lab of workflow-lead.ts with the REAL send path of the
// worker, talking to the local Gallabox fake. So "a message went" means a request reached the provider, counted by the
// number it was sent to. Synthetic data only: reserved phone range 97150000xxxx, invented names, `.invalid` mail.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeRuntime } from '../../src/app/compose.ts';
import { composeWorkerRuntime } from '../../src/app/worker.ts';
import {
  addContactPoint,
  createContact,
  listContactPoints,
  recordConsent,
} from '../../src/modules/contact/index.ts';
import { createInquiry } from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  optOut,
  registerTemplate,
  upsertConversation,
} from '../../src/platform/inbound/index.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { LocalFileSecretStore } from '../../src/platform/secrets/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { grantPermissions } from './api.ts';
import { createTestDb } from './db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './gallabox-fake.ts';
import type { Lab, World } from './workflow-lead.ts';

export interface MsgLab extends Lab {
  fake: GallaboxFake;
  secrets: LocalFileSecretStore;
}

const FINGERPRINT_KEY = Buffer.alloc(32, 9).toString('base64');

export async function startMessageLab(at = '2026-12-14T09:00:00Z'): Promise<MsgLab> {
  const clock = new TestClock(at);
  const t = await createTestDb({ appPoolSize: 12 });
  const logLines: string[] = [];
  const logger = createLogger({
    clock,
    destination: {
      write: (l: string) => {
        logLines.push(l);
        return true;
      },
    } as never,
  });
  const fake = new GallaboxFake();
  await fake.start();
  const dir = mkdtempSync(join(tmpdir(), 'crm-lead-message-'));
  const secrets = new LocalFileSecretStore(dir, { NODE_ENV: 'test' });
  const config = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    NODE_ENV: 'test',
    CRM_ERASURE_FINGERPRINT_KEY: FINGERPRINT_KEY,
  } as NodeJS.ProcessEnv);
  const api = composeRuntime(t.db, clock);
  const worker = composeWorkerRuntime({
    config,
    db: t.db,
    clock,
    logger,
    secrets,
    gallaboxBaseUrl: fake.baseUrl,
  });
  const root = await t.raw('postgres');
  return {
    t,
    clock,
    api,
    worker,
    root,
    logLines,
    fake,
    secrets,
    dispose: async () => {
      await fake.stop();
      await t.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** the right a publisher needs to name a message step (the action's own permission) */
export const MESSAGE_RIGHT = 'conversations.manage';
export const MINUTE = 60_000;
/** the template names each fake already serves */
const served = new WeakMap<GallaboxFake, Set<string>>();

export interface TemplateSpec {
  name: string;
  meta: 'UTILITY' | 'MARKETING';
  platform: 'transactional' | 'marketing';
  status?: 'APPROVED' | 'PAUSED';
}
export const WELCOME: TemplateSpec = { name: 'welcome_note', meta: 'UTILITY', platform: 'transactional' };
export const PROMO: TemplateSpec = { name: 'seasonal_offer', meta: 'MARKETING', platform: 'marketing' };

/** the publisher of the world may name message steps */
export const mayMessage = (lab: MsgLab, w: World) =>
  grantPermissions(lab.t.db, w.tenant.tenantId, w.admin, [MESSAGE_RIGHT]);

/** a working WhatsApp number of the business for one Location, with its templates (the provider is the fake) */
export async function connectNumber(
  lab: MsgLab,
  w: World,
  o: { locationId?: string; templates?: TemplateSpec[] } = {},
): Promise<string> {
  const tenantId = w.tenant.tenantId;
  const secretRef = await lab.secrets.put(
    tenantId,
    'gallabox_keys',
    JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
  );
  const tag = randomBytes(4).toString('hex');
  const connection = await lab.t.db.withConnector(tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${tag}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${tag}`,
      displayPhone: '+971500000000',
      wabaId: `waba_${tag}`,
    });
  });
  await lab.root.query(
    `update inbound.whatsapp_connection set provider = 'gallabox', secret_ref = $2, provider_account_id = $3,
            provider_channel_id = $4, webhook_token_digest = $5 where id = $1`,
    [connection, secretRef, FAKE_ACCOUNT, FAKE_CHANNEL, randomBytes(32).toString('hex')],
  );
  await lab.t.db.withTenant(tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${o.locationId ?? w.loc1})`.execute(tx.db);
    for (const sp of o.templates ?? [WELCOME, PROMO]) {
      if (!served.get(lab.fake)?.has(sp.name)) {
        lab.fake.addTemplate(sp.name, 'en', sp.meta, 'approved');
        served.set(lab.fake, (served.get(lab.fake) ?? new Set()).add(sp.name));
      }
      await registerTemplate(
        tx,
        {
          connection_id: connection,
          meta_status: sp.status ?? 'APPROVED',
          template_name: sp.name,
          language: 'en',
          meta_category: sp.meta,
          platform_category: sp.platform,
        },
        lab.clock,
      );
    }
  });
  return connection;
}

let phoneSeq = 1000 + Math.floor(Math.random() * 7000);
/** a fresh made-up number: [+97150000nnnn, 97150000nnnn] */
export const newNumber = (): [string, string] => {
  const n = ++phoneSeq;
  return [`+97150000${n}`, `97150000${n}`];
};

export interface Lead {
  id: string;
  contactId: string;
  pointId: string | null;
  digits: string | null;
}
/**
 * A lead through the real commands. `request`: how the request came in (`null`: a lead typed by staff or sent through the API,
 * which has no proven request); `hoursAgo`: when the person made the request (the lead is stored now).
 */
export async function msgLead(
  w: World,
  o: {
    phone?: [string, string] | null;
    request?: 'website' | 'webhook' | 'meta_form' | null;
    hoursAgo?: number;
    locationId?: string;
    name?: string;
  } = {},
): Promise<Lead> {
  const phone = o.phone === undefined ? newNumber() : o.phone;
  const locationId = o.locationId ?? w.loc1;
  const request = o.request === undefined ? 'website' : o.request;
  return w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const c = await createContact(w.ctx(tx), {
      name: o.name ?? `Ottoline Brackenridge-Vasquez ${++w.seq}`,
      locationId,
    });
    let pointId: string | null = null;
    if (phone) pointId = (await addContactPoint(w.ctx(tx), c.id, { kind: 'phone', value: phone[0] })).id;
    const inquiry = await createInquiry(w.ctx(tx), {
      contactId: c.id,
      locationId,
      ...(request ? { requestChannel: request } : {}),
      ...(o.hoursAgo !== undefined
        ? { firstTouchAt: new Date(w.clock.now().getTime() - o.hoursAgo * 3_600_000) }
        : {}),
    });
    return { id: inquiry.id, contactId: c.id, pointId, digits: phone ? phone[1] : null };
  });
}

/** a recorded yes for marketing messages on WhatsApp */
export async function optIn(w: World, lead: Lead): Promise<void> {
  await w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const points = await listContactPoints(tx, lead.contactId);
    const point = points.find((p) => p.kind === 'phone');
    if (!point) throw new Error('no phone');
    await recordConsent(w.ctx(tx), {
      contactPointId: point.id,
      contactId: lead.contactId,
      channel: 'whatsapp',
      purpose: 'marketing',
      kind: 'opt_in',
      source: 'staff',
    });
  });
}

/** the number said STOP to this connection of the business */
export async function said_stop(lab: MsgLab, w: World, connectionId: string, digits: string): Promise<void> {
  await lab.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    await upsertConversation(tx, connectionId, digits, lab.clock);
    await optOut(tx, connectionId, digits, lab.clock);
  });
}

/** messages that reached the provider for a number (a request counts, whatever the provider answered) */
export const sentTo = (lab: MsgLab, digits: string) =>
  lab.fake.requests.filter(
    (r) =>
      r.method === 'POST' &&
      r.url === '/devapi/messages/whatsapp' &&
      (r.body as { recipient?: { phone?: string } } | undefined)?.recipient?.phone === digits,
  );

/** the staff Tasks on a lead */
export const tasksOf = (w: World, leadId: string) =>
  w.q<{ id: string; type_code: string; execution_key: string | null }>(
    'select id, type_code, execution_key from task.task where tenant_id = $1 and inquiry_id = $2 order by id',
    [leadId],
  );

const pool = (lab: MsgLab, name: 'a' | 'b', worker: string) =>
  new WorkerPool(lab.t.db, lab.worker.registry, lab.clock, {
    pool: name,
    workerId: worker,
    concurrency: 4,
    inflightCapPerTenant: 8,
  });
/** runs the automation (pool b) and the sends (pool a) until nothing is due; two workers of each at once */
export async function drainAll(lab: MsgLab): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const got = await Promise.all([
      pool(lab, 'b', 'm-b1').runOnce(),
      pool(lab, 'b', 'm-b2').runOnce(),
      pool(lab, 'a', 'm-a1').runOnce(),
      pool(lab, 'a', 'm-a2').runOnce(),
    ]);
    if (got.every((g) => g.length === 0)) return;
  }
  throw new Error('the queue did not drain');
}
/** only the automation's own runs: what they ask the send path to do is queued, nothing is sent */
export async function drainRunsOnly(lab: MsgLab): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await pool(lab, 'b', 'm-only-b').runOnce()).length === 0) return;
  throw new Error('the queue did not drain');
}
/** only the sends */
export async function drainSendsOnly(lab: MsgLab): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await pool(lab, 'a', 'm-only-a').runOnce()).length === 0) return;
  throw new Error('the queue did not drain');
}

export const uid = uuidv7;

/** another lead of the SAME person (same Contact), with a proven request */
export async function sameperson(w: World, lead: Lead, o: { locationId?: string } = {}): Promise<Lead> {
  const id = await w.t.db.withTenant(
    w.tenant.tenantId,
    async (tx) =>
      (
        await createInquiry(w.ctx(tx), {
          contactId: lead.contactId,
          locationId: o.locationId ?? w.loc1,
          requestChannel: 'website',
        })
      ).id,
  );
  return { ...lead, id };
}

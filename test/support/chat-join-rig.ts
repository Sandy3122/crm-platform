// M16-06b: one rig for the tests of the click on a business's WhatsApp button, joined to the chat and the lead (server side). Written
// from the task's criteria and the approved plan (.local/m16-plans/m16-06-plan.md, the parts on top win, and m16-06a-repairs.md C6)
// before the code; synthetic data only.
//
// The REAL composed server (`composeApi`: every route the app serves, nothing mounted by hand, so the tests do not depend on how the
// builder names a register function) with a source address taken from X-Forwarded-For (one hop), the real inbox processor and the
// real identity port of that runtime (`app.runtime`), a worker pool on the runtime's own registry, and a raw client of the
// `postgres` role for reading rows and planting exact ones. Real PostgreSQL 18. Time: the platform clock (TestClock).
//
// What the plan fixes, and this file assumes (one place, so a different name is a one-line change):
//   POST /v1/public/websites/{key}/whatsapp-taps   content type text/plain, body `{"code":"XXXXX-XXXXX","visit":{...}}` as JSON text
//   inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
//   conversation.conversation_visit (tenant_id, conversation_id, visit, click_ids, clicked_at, joined_at)
//   the code is 10 characters of `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, written XXXXX-XXXXX, found anywhere in a text message

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { type ComposedApi, composeApi } from '../../src/app/compose.ts';
import { senderErasedAt } from '../../src/app/message-erasure.ts';
import { createContact } from '../../src/modules/contact/index.ts';
import { createInquiry, ensureInquirySetup, type InquiryCtx } from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { loadConfig } from '../../src/platform/config/index.ts';
import type { TenantTx } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, storeInboxEntry } from '../../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../../src/platform/inbound/process.ts';
import { addWebsite, type WebsiteView } from '../../src/platform/inbound/websites.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { setChatLeads } from '../../src/platform/messaging/chat-leads.ts';
import { fingerprintKeys } from '../../src/platform/retention/index.ts';
import { createLocation } from '../../src/platform/tenancy/locations.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { type Captured, capture, grantPermissions, makeSession, withSession } from './api.ts';
import { createTestDb, makeTenant, type TestDb } from './db.ts';
import { postToken, registerClient, tokenForm } from './service-client.ts';
import { trackingCtx } from './tracking-rig.ts';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const MIN = 60_000;
export const ORIGIN_SHOP = 'https://shop.example.com';

export type Tenant = Awaited<ReturnType<typeof makeTenant>> & { routeId: string; connId: string };
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** a code of the plan's shape (5 + 5 characters, no I, L, O, U) */
export function newCode(): string {
  const pick = () => ALPHABET.charAt((randomBytes(1)[0] ?? 0) % 32);
  return `${Array.from({ length: 5 }, pick).join('')}-${Array.from({ length: 5 }, pick).join('')}`;
}
/** the same code with one character changed to another of the alphabet (a mistyped code) */
export function mistype(code: string): string {
  const i = 3;
  const c = code.charAt(i);
  const other = ALPHABET.charAt((ALPHABET.indexOf(c) + 1) % 32);
  return `${code.slice(0, i)}${other}${code.slice(i + 1)}`;
}

export interface Person {
  cookie: string;
  membershipId: string;
  tenantId: string;
  /** when the session was made (platform clock): a session is made again when the clock has moved on, so a test may jump in time */
  at: Date;
  perms: string[];
  /** an API client (a service client): a bearer token made again for every call, from the platform clock */
  bearer?: () => Promise<string>;
}

export interface JoinRig {
  t: TestDb;
  app: ComposedApi;
  base: string;
  clock: TestClock;
  /** every log line the server and the worker pools wrote */
  logged: string[];
  /** a raw client of the postgres role (closed by stop) */
  pg: Client;
  /** the context of the module commands (a person's change), inside a tenant transaction */
  ctx(tx: TenantTx): never;
  /** a second raw client (for a statement that waits while pg is busy) */
  pg2(): Promise<Client>;
  /**
   * A business with a connected WhatsApp number. `chatLeads: false` turns off "make leads from new WhatsApp chats" (on by default,
   * M15-S7-4) for a test that is about something else and counts leads, events or versions.
   */
  tenant(label: string, country?: 'AE' | 'IN', o?: { chatLeads?: boolean }): Promise<Tenant>;
  site(tn: Tenant, o?: { origins?: string[]; name?: string }): Promise<WebsiteView>;
  /** POST /v1/public/websites/:key/whatsapp-taps */
  tap(
    key: string,
    o?: {
      origin?: string;
      ip?: string;
      code?: string;
      visit?: Json;
      /** the exact body text (instead of code and visit) */
      raw?: string;
      /** extra members of the JSON body (code and visit are always there unless `raw` is given) */
      extra?: Json;
      contentType?: string;
    },
  ): Promise<Captured>;
  /** a visit as the script sends it (wire shape), with the markers the test plants; times from the platform clock */
  visit(over?: Json): Json;
  /** an incoming Gallabox message of a sender of the business, stored and queued (not processed) */
  message(
    tn: Tenant,
    m: {
      from: string;
      text?: string | null;
      at?: Date;
      id?: string;
      /** the id the inbox stores it under (default: the message id); two entries with one message id make a redelivery that dedupe does not catch */
      vendorEventId?: string;
      type?: 'text' | 'button';
      /** M15-WA-M: a message that is not text, as the provider's type and its own object (replaces `type` and `text`) */
      media?: { type: string; [field: string]: unknown };
      referral?: Record<string, string>;
      name?: string;
    },
  ): Promise<{ inboxId: string; wamid: string }>;
  /** the worker runs everything due on pool b (the platform clock does not move) */
  run(): Promise<void>;
  /** a message stored and processed */
  receive(...a: Parameters<JoinRig['message']>): Promise<{ inboxId: string; wamid: string }>;
  /** a worker pool of one: two of them claim two items at the same moment */
  pool(pool?: 'b' | 'd', name?: string): WorkerPool;
  /** a staff member; `scoped` grants more rights at one Location only */
  member(
    tenantId: string,
    perms?: string[],
    scoped?: { perms: string[]; locationId: string }[],
  ): Promise<Person>;
  /** an API client (service client) with a registered key; the same rights as `member` */
  client(tn: Tenant, perms?: string[], scoped?: { perms: string[]; locationId: string }[]): Promise<Person>;
  /** one more Location of the business */
  location(tn: Tenant, name: string): Promise<string>;
  send(
    method: string,
    who: Person,
    path: string,
    body?: unknown,
    extra?: Record<string, string>,
  ): Promise<Response>;
  /** PATCH /v1/conversations/:id with the current version */
  link(who: Person, conversationId: string, inquiryId: string | null): Promise<Response>;
  /** POST /v1/contacts/:id/erasure (the real route, with the erasure key of this rig) */
  erase(who: Person, contactId: string): Promise<Response>;
  stop(): Promise<void>;
}

/** the permissions of a person who links chats, reads leads and erases people */
export const STAFF = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'inquiries.view',
  'locations.view',
  'retention.manage',
  'retention_hold.view',
  'health_data.view',
];

/** STAFF with the right to change a lead: what linking a chat to a lead needs to FILL the lead (the link itself needs only STAFF) */
export const EDITOR = [...STAFF, 'inquiries.manage'];

/** M15-S111: the rig's files folder and key (a test that reads saved media writes to the same place with `createFiles`) */
export const RIG_FILES_KEY = Buffer.alloc(32, 9);

export async function startJoinRig(
  now = '2026-12-25T09:00:00Z',
  o: { filesRoot?: string } = {},
): Promise<JoinRig> {
  const clock = new TestClock(now);
  const logged: string[] = [];
  const t = await createTestDb({ appPoolSize: 12 });
  const sink = {
    write: (line: string) => {
      logged.push(line);
      return true;
    },
  } as never;
  const log = createLogger({ clock, destination: sink }).with({
    tenantId: 'platform',
    correlationId: 'chat-join',
  });
  const erasureKey = Buffer.alloc(32, 7);
  const config = loadConfig({
    CRM_ERASURE_FINGERPRINT_KEY: erasureKey.toString('base64'),
    ...(o.filesRoot
      ? { NODE_ENV: 'test', FILES_ROOT: o.filesRoot, FILES_ENCRYPTION_KEY: RIG_FILES_KEY.toString('base64') }
      : {}),
  });
  // one balancer hop is believed, so a test names the source of a request with X-Forwarded-For
  config.http = { ...config.http, port: 0, trustProxyHops: 1 };
  // API clients: a token endpoint and a bearer verifier on a key of this run
  config.serviceTokens = {
    issuer: 'https://id.test.invalid',
    audience: 'crm-api',
    endpointUrl: 'https://api.test.invalid/v1/oauth/token',
    signingKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'jwk',
    }) as never,
    signingKid: 'join-rig-key-1',
  };
  const root = createLogger({ clock, destination: sink });
  const app = composeApi({ db: t.db, config, log, logger: root, clock });
  // as the worker does: what the inbox processor says about a join goes to the same log (ids and codes only)
  app.runtime.inbound.logger = root;
  // as the worker does: a message written before an erasure and handled after it is blanked, not processed (M12-21)
  app.runtime.inbound.erasedAt = senderErasedAt(fingerprintKeys(erasureKey));
  const base = `http://127.0.0.1:${await app.server.listen()}`;
  const pg = await t.raw('postgres');
  const clients: Client[] = [];
  let seq = 0;
  let sourceSeq = 0;

  const rig: JoinRig = {
    t,
    app,
    base,
    clock,
    logged,
    pg,
    ctx: (tx) =>
      ({
        tx,
        clock,
        registry: app.runtime.registry,
        bus: app.runtime.bus,
        actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
        origin: 'user',
      }) as never,
    async pg2() {
      const c = await t.raw('postgres');
      clients.push(c);
      return c;
    },
    async tenant(label, country = 'AE', o = {}) {
      const tn = await makeTenant(t.db, label, country);
      if (o.chatLeads === false)
        await t.db.withTenant(tn.tenantId, (tx) => setChatLeads(tx, clock, false, null));
      const n = `${++seq}-${uuidv7()}`;
      const routeId = await t.db.withConnector(tn.tenantId, (tx) =>
        connectRoute(tx, 'gallabox', `digest-join-${n}`),
      );
      const connId = await t.db.withConnector(tn.tenantId, (tx) =>
        createWhatsAppConnection(tx, {
          routeId,
          phoneNumberId: `pn_join_${n}`.slice(0, 60),
          displayPhone: '+971500000000',
          wabaId: `waba_join_${n}`.slice(0, 60),
        }),
      );
      return { ...tn, routeId, connId };
    },
    site: (tn, o = {}) =>
      t.db.withTenant(tn.tenantId, (tx) =>
        addWebsite(trackingCtx(tx, clock), {
          name: o.name ?? `Join Site ${++seq}`,
          allowedOrigins: o.origins ?? [ORIGIN_SHOP],
        }),
      ),
    tap: (key, o = {}) => {
      const body =
        o.raw ??
        JSON.stringify({
          code: o.code ?? newCode(),
          visit: o.visit === undefined ? rig.visit() : o.visit,
          ...(o.extra ?? {}),
        });
      return capture(`${base}/v1/public/websites/${encodeURIComponent(key)}/whatsapp-taps`, {
        method: 'POST',
        headers: {
          'content-type': o.contentType ?? 'text/plain;charset=UTF-8',
          ...(o.origin ? { origin: o.origin } : {}),
          // each call is a source of its own unless the test names one: a limit per source never decides a test about something else
          'x-forwarded-for':
            o.ip ?? `10.${(++sourceSeq >> 16) & 255}.${(sourceSeq >> 8) & 255}.${sourceSeq & 255}`,
        },
        body,
      });
    },
    visit(over = {}) {
      const ago = (ms: number) => new Date(clock.now().getTime() - ms).toISOString();
      const n = ++seq;
      return {
        visitor_id: `v_join_${n}`,
        first: {
          at: ago(2 * DAY),
          page: `https://shop.example.com/offer-${n}`,
          referrer: 'https://search.example.com/',
          values: { utm_source: 'google', utm_campaign: `spring_${n}` },
        },
        latest: {
          at: ago(3 * HOUR),
          page: `https://shop.example.com/book-${n}`,
          values: { utm_source: 'newsletter', utm_medium: 'email' },
        },
        click_ids: { gclid: `GclidJoin${n}Quill` },
        clicked_at: ago(DAY),
        ...over,
      };
    },
    async message(tn, m) {
      const n = ++seq;
      const wamid = m.id ?? `wamid.synthetic-join-${n}-${randomBytes(4).toString('hex')}`;
      const at = m.at ?? new Date(clock.now().getTime() - MIN);
      const type = m.type ?? 'text';
      const body = {
        id: wamid,
        accountId: 'acct-synthetic',
        channelId: 'chan-synthetic',
        whatsapp: {
          from: m.from,
          time: at.toISOString(),
          ...(m.media
            ? m.media
            : {
                type,
                ...(type === 'text'
                  ? { text: { body: m.text ?? 'hello there' } }
                  : { button: { text: 'Yes', payload: 'x' } }),
              }),
          ...(m.referral ? { referral: m.referral } : {}),
        },
        contact: { name: m.name ?? `Join Synthetic ${m.from.slice(-4)}` },
      };
      const inboxId = await t.db.withTenant(tn.tenantId, async (tx) => {
        const r = await storeInboxEntry(tx, {
          routeId: tn.routeId,
          system: 'gallabox',
          vendorEventId: m.vendorEventId ?? wamid,
          eventType: 'message',
          payload: body,
        });
        await enqueueInboxProcessing(tx, app.runtime.registry, clock, r.id, uuidv7());
        return r.id;
      });
      return { inboxId, wamid };
    },
    async run() {
      const pool = rig.pool('b', 'join-run');
      for (let i = 0; i < 40; i++) if ((await pool.runOnce()).length === 0) return;
    },
    async receive(tn, m) {
      const r = await rig.message(tn, m);
      await rig.run();
      return r;
    },
    pool: (pool = 'b', name = `join-${++seq}`) =>
      // the claim holds one item of a business at a time unless its in-flight cap is raised: without this the "same moment" is serial
      new WorkerPool(t.db, app.runtime.registry, clock, {
        pool,
        workerId: name,
        concurrency: 1,
        inflightCapPerTenant: 8,
        perTenantPerRound: 8,
        random: () => 0,
      }),
    async member(tenantId, perms = STAFF, scoped = []) {
      const identityId = uuidv7();
      await t.db.withPlatform(async (tx) => {
        await tx.db
          .insertInto('iam.identity')
          .values({
            id: identityId,
            issuer: 'https://id.test.invalid/realms/crm',
            subject: `s-${identityId}`,
          })
          .execute();
      });
      const membershipId = await t.db.withTenant(tenantId, async (tx) => {
        const row = await tx.db
          .insertInto('iam.membership')
          .values({ identity_id: identityId })
          .returning('id')
          .executeTakeFirstOrThrow();
        return row.id;
      });
      const cookie = await makeSession(t.db, tenantId, membershipId, clock.now(), perms);
      for (const g of scoped)
        await grantPermissions(
          t.db,
          tenantId,
          { kind: 'membership', id: membershipId },
          g.perms,
          g.locationId,
        );
      return { cookie, membershipId, tenantId, at: clock.now(), perms };
    },
    async client(tn, perms = STAFF, scoped = []) {
      const c = await registerClient(t.db, tn, { permissions: perms });
      for (const g of scoped)
        await grantPermissions(
          t.db,
          tn.tenantId,
          { kind: 'service_client', id: c.id },
          g.perms,
          g.locationId,
        );
      return {
        cookie: '',
        membershipId: '',
        tenantId: tn.tenantId,
        at: clock.now(),
        perms,
        bearer: async () => {
          const res = await postToken({ base }, tokenForm(c, clock.now()));
          if (res.status !== 200) throw new Error(`no token: ${res.status} ${await res.text()}`);
          return ((await res.json()) as { access_token: string }).access_token;
        },
      };
    },
    async location(tn, name) {
      return (
        await t.db.withTenant(tn.tenantId, (tx) => createLocation(tx, { name, countryCode: 'AE' }, clock))
      ).id;
    },
    send: async (method, who, path, body, extra = {}) => {
      if (who.bearer) {
        return fetch(`${base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${await who.bearer()}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
            ...extra,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'manual',
        });
      }
      if (Math.abs(clock.now().getTime() - who.at.getTime()) > 5 * MIN) {
        who.cookie = await makeSession(t.db, who.tenantId, who.membershipId, clock.now(), who.perms);
        who.at = clock.now();
      }
      return fetch(`${base}${path}`, {
        method,
        ...withSession(who.cookie, {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
          ...extra,
        }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
      });
    },
    async link(who, conversationId, inquiryId) {
      const v = (
        await pg.query('select version from conversation.conversation where id = $1', [conversationId])
      ).rows[0]?.version as number;
      return rig.send(
        'PATCH',
        who,
        `/v1/conversations/${conversationId}`,
        { inquiry_id: inquiryId },
        { 'if-match': `"${v}"` },
      );
    },
    erase: (who, contactId) => rig.send('POST', who, `/v1/contacts/${contactId}/erasure`, {}),
    async stop() {
      for (const c of clients) await c.end().catch(() => undefined);
      await app.server.shutdown();
      await t.dispose();
    },
  };
  return rig;
}

/** A tap as the script would store it: the website of the business, the code and the visit, through the public route. */
export async function tapOf(
  rig: JoinRig,
  site: WebsiteView,
  o: { code?: string; visit?: Json; origin?: string; ip?: string } = {},
): Promise<{ code: string; visit: Json; res: Captured }> {
  const code = o.code ?? newCode();
  const visit = o.visit ?? rig.visit();
  const res = await rig.tap(site.publicKey, {
    code,
    visit,
    origin: o.origin ?? ORIGIN_SHOP,
    ...(o.ip ? { ip: o.ip } : {}),
  });
  return { code, visit, res };
}

/** the text of a customer's message with the code on a last line, as the button writes it */
export const withCode = (code: string, text = 'Hello, I want to book a visit'): string =>
  `${text}\nRef: ${code}`;

/** a phone number of the reserved range, one per call */
let phoneSeq = 0;
export const phone = (): string => `97150006${String(7000 + ++phoneSeq).padStart(4, '0')}`.slice(0, 12);

export const countOf = async (pg: Client, query: string, params: unknown[] = []): Promise<number> =>
  Number((await pg.query(`select count(*)::int as n from (${query}) q`, params)).rows[0]?.n);

/** the planted strings that are in any text or json column of any table, by table (as the postgres role); a hit names the table and the rows */
export async function scanTables(pg: Client, needles: string[]): Promise<Record<string, number>> {
  const tables = (
    await pg.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await pg.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles
        .map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`)
        .join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

/** the number of rows of the table that hold the website's taps */
export const tapsOf = async (pg: Client, tenantId: string, websiteId?: string): Promise<number> =>
  Number(
    (
      await pg.query(
        `select count(*)::int as n from inbound.whatsapp_tap where tenant_id = $1 and ($2::uuid is null or website_id = $2)`,
        [tenantId, websiteId ?? null],
      )
    ).rows[0]?.n,
  );

export interface Fault {
  arm(): Promise<void>;
  disarm(): Promise<void>;
  remove(): Promise<void>;
}
/**
 * A planted fault: a trigger on a table that raises while it is armed. `deferred` makes it a constraint trigger that fails at COMMIT,
 * which no savepoint can catch (the whole processing transaction fails). Written as the postgres role on this test's own database.
 */
export async function plantFault(
  pg: Client,
  o: { name: string; table: string; deferred?: boolean },
): Promise<Fault> {
  const flag = `public.fault_${o.name}`;
  await pg.query(`create table if not exists ${flag} (armed boolean not null)`);
  await pg.query(`delete from ${flag}`);
  await pg.query(`insert into ${flag} values (false)`);
  await pg.query(`grant select on ${flag} to public`);
  await pg.query(
    `create or replace function public.fault_fn_${o.name}() returns trigger language plpgsql security definer set search_path = pg_catalog, public as
     $f$ begin if (select armed from ${flag} limit 1) then raise exception 'planted fault' using errcode = 'P0001'; end if; return new; end $f$`,
  );
  await pg.query(`drop trigger if exists fault_${o.name} on ${o.table}`);
  await pg.query(
    o.deferred
      ? `create constraint trigger fault_${o.name} after insert on ${o.table} deferrable initially deferred for each row execute function public.fault_fn_${o.name}()`
      : `create trigger fault_${o.name} before insert on ${o.table} for each row execute function public.fault_fn_${o.name}()`,
  );
  const set = (v: boolean) => pg.query(`update ${flag} set armed = ${v}`).then(() => undefined);
  return {
    arm: () => set(true),
    disarm: () => set(false),
    remove: async () => {
      await pg.query(`drop trigger if exists fault_${o.name} on ${o.table}`);
    },
  };
}

/** the settings of a business's leads (stages), once */
export const setUpLeads = (rig: JoinRig, tn: { tenantId: string }) =>
  rig.t.db.withTenant(tn.tenantId, (tx) => ensureInquirySetup(rig.ctx(tx) as InquiryCtx));

/** a person (contact) of the business, for a chat planted straight into the tables */
export async function newPerson(rig: JoinRig, tn: Tenant, name: string): Promise<string> {
  return (
    await rig.t.db.withTenant(tn.tenantId, (tx) =>
      createContact(rig.ctx(tx), { name, locationId: tn.locationIds[0] as string }),
    )
  ).id;
}

/** the contact a chat is resolved to */
export const contactOfChat = async (pg: Client, chat: string): Promise<string> =>
  (await pg.query('select contact_id from conversation.conversation where id = $1', [chat])).rows[0]
    ?.contact_id as string;

/** a lead of the person, made the way the lead intake makes one; `extra` is what createInquiry takes (a visit, identifiers, ...) */
export async function newLead(
  rig: JoinRig,
  tn: Tenant,
  contactId: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  return (
    await rig.t.db.withTenant(tn.tenantId, (tx) =>
      createInquiry(rig.ctx(tx) as InquiryCtx, {
        contactId,
        locationId: tn.locationIds[0] as string,
        sourceCategory: 'google_ads',
        campaignId: `cmp_lead_${Math.floor(Math.random() * 1e6)}`,
        ...extra,
      }),
    )
  ).id;
}

/** everything of a lead that a join may touch, as the postgres role reads it */
export async function leadView(pg: Client, leadId: string) {
  const one = async (q: string) => (await pg.query(q, [leadId])).rows;
  return {
    version: (await one('select version from inquiry.inquiry where id = $1'))[0]?.version as number,
    firstTouch: (await one('select to_jsonb(f) as j from inquiry.first_touch f where inquiry_id = $1'))[0]
      ?.j as Record<string, unknown>,
    identifier: (
      await one(
        "select to_jsonb(i) - 'result_seed' as j from inquiry.first_touch_identifier i where inquiry_id = $1",
      )
    )[0]?.j as Record<string, unknown> | undefined,
    touches: await one(
      'select kind, visitor_id, page, referrer, touched_at from inquiry.touch where inquiry_id = $1 order by kind',
    ),
    values: await one(
      'select kind, name, value from inquiry.touch_value where inquiry_id = $1 order by kind, name',
    ),
    clickIds: await one('select name, value from inquiry.touch_click_id where inquiry_id = $1 order by name'),
  };
}
export const eventsOfLead = async (pg: Client, leadId: string): Promise<string[]> =>
  (
    await pg.query(
      'select type from platform.business_event where entity_id = $1 order by created_at, type',
      [leadId],
    )
  ).rows.map((r) => r.type as string);

/** the chat a sender of the business has (undefined: none yet) */
export const chatOf = async (
  pg: Client,
  tn: { tenantId: string },
  from: string,
): Promise<string | undefined> =>
  (
    await pg.query(
      'select conversation_id from inbound.whatsapp_conversation where tenant_id = $1 and contact_wa_id = $2',
      [tn.tenantId, from],
    )
  ).rows[0]?.conversation_id;

/** a tap, a short wait, and the message of a sender with the code; answers the chat and what was sent */
export async function tapThenMessage(
  rig: JoinRig,
  tn: Tenant,
  site: WebsiteView,
  o: {
    from?: string;
    text?: (code: string) => string;
    visit?: Json;
    code?: string;
    referral?: Record<string, string>;
  } = {},
) {
  const from = o.from ?? phone();
  const tapped = await tapOf(rig, site, {
    ...(o.code ? { code: o.code } : {}),
    ...(o.visit ? { visit: o.visit } : {}),
  });
  if (tapped.res.status !== 204)
    throw new Error(`the tap was refused: ${tapped.res.status} ${tapped.res.body}`);
  rig.clock.advance(2 * MIN);
  const text = (o.text ?? withCode)(tapped.code);
  const sent = await rig.receive(tn, { from, text, ...(o.referral ? { referral: o.referral } : {}) });
  const chat = await chatOf(rig.pg, tn, from);
  if (!chat) throw new Error('no chat after the message');
  return { from, text, tapped, ...sent, chat };
}

// M16-06a: rows for the tests of the WhatsApp click's storage and deletions. Written from the plan
// (.local/m16-plans/m16-06-plan.md, section 4), before the code; synthetic data only.
//
// The rows are written as the database owner (a raw `postgres` client), so each case is exact and a table's own rules
// (rights, triggers) are not what the planting depends on; the tests that ARE about those rules go through the application role.
//
// Names this file ASSUMES from the plan (this file only, so a different name is a one-line change):
//   inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
//   conversation.conversation_visit (tenant_id, conversation_id, visit, click_ids, clicked_at, joined_at)
//   conversation.conversation_identifier.clicked_at
import { createHash, randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { uuidv7 } from '../../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection } from '../../src/platform/inbound/index.ts';
import type { TestDb } from './db.ts';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;

export interface Tenant {
  tenantId: string;
  locationIds: string[];
}

let seq = 0;

/** the stored form of a code: SHA-256 of the normalised text (32 bytes) */
export const codeHash = (code: string): Buffer => createHash('sha256').update(code.toUpperCase()).digest();
export const newCode = (): string => {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const pick = () => alphabet.charAt((randomBytes(1)[0] ?? 0) % 32);
  return `${Array.from({ length: 5 }, pick).join('')}-${Array.from({ length: 5 }, pick).join('')}`;
};

/** a website of the business (the tap names the website it came from) */
export async function newWebsite(pg: Client, tenantId: string): Promise<string> {
  const id = uuidv7();
  await pg.query(
    `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins)
     values ($1, $2, $3, $4, $5)`,
    [tenantId, id, `Site ${++seq}`, randomBytes(24).toString('base64url'), ['https://shop.example.com']],
  );
  return id;
}

export interface TapRow {
  code?: string;
  websiteId: string;
  createdAt: Date;
  /** default: 7 days after the tap */
  expiresAt?: Date;
  visit?: Record<string, unknown>;
}
export async function newTap(
  pg: Client,
  tenantId: string,
  o: TapRow,
): Promise<{ code: string; hash: Buffer }> {
  const code = o.code ?? newCode();
  const hash = codeHash(code);
  await pg.query(
    `insert into inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
     values ($1, $2, $3, $4::jsonb, $5, $6)`,
    [
      tenantId,
      hash,
      o.websiteId,
      JSON.stringify(
        o.visit ?? { visitor_id: `v_${++seq}`, first: { page: 'https://shop.example.com/offer' } },
      ),
      o.createdAt,
      o.expiresAt ?? new Date(o.createdAt.getTime() + 7 * DAY),
    ],
  );
  return { code, hash };
}
export const tapCount = async (pg: Client, tenantId: string): Promise<number> =>
  (await pg.query('select count(*)::int as n from inbound.whatsapp_tap where tenant_id = $1', [tenantId]))
    .rows[0].n as number;

export interface ChatRow {
  /** when the chat began (default: now) */
  createdAt: Date;
  ctwaClid?: string | null;
  /** the chat's own click time; null: none is stored (an older row, an older export) */
  clickedAt?: Date | null;
  waSourceUrl?: string | null;
  waHeadline?: string | null;
  metaLeadId?: string | null;
  rawSourceValue?: string | null;
  /** the chat's visit (a tap joined to it) */
  visit?: {
    visit?: Record<string, unknown>;
    clickIds?: Record<string, string> | null;
    clickedAt?: Date | null;
    joinedAt?: Date;
  };
  /** the sender row behind the chat, with the ad data of its first message (a connection id from `connection`) */
  sender?: {
    connectionId: string;
    referral: Record<string, unknown> | null;
    createdAt?: Date;
    waId?: string;
    /** a WhatsApp number (default) or a provider user (a sender with no phone) */
    kind?: 'phone' | 'provider_user';
    /** when the first message was SENT (the time the referral ages from); absent: none stored (an older row) */
    firstTouchAt?: Date | null;
  };
  /** no identifier row at all */
  noIdentifier?: boolean;
  /** a Contact the chat is resolved to (default: held for staff, nobody known) */
  contactId?: string;
}
/** a chat (held for staff unless `contactId` is told), with the rows the plan names. Answers the chat id. */
export async function newChat(pg: Client, tn: Tenant, o: ChatRow): Promise<string> {
  const id = uuidv7();
  await pg.query('set session_replication_role = replica'); // nothing here is about the foreign keys; rules of tables are off
  try {
    await pg.query(
      `insert into conversation.conversation (tenant_id, id, channel, contact_id, identity_state, location_id, first_touch, created_at, updated_at)
       values ($1, $2, 'whatsapp', $5, $6, $3, '{}', $4, $4)`,
      [
        tn.tenantId,
        id,
        tn.locationIds[0],
        o.createdAt,
        o.contactId ?? null,
        o.contactId ? 'resolved' : 'held_for_staff',
      ],
    );
    if (!o.noIdentifier)
      await pg.query(
        `insert into conversation.conversation_identifier
           (tenant_id, conversation_id, ctwa_clid, meta_lead_id, wa_source_url, wa_headline, raw_source_value, clicked_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          tn.tenantId,
          id,
          o.ctwaClid === undefined ? `CtwaChat${++seq}` : o.ctwaClid,
          o.metaLeadId ?? null,
          o.waSourceUrl === undefined ? 'https://ads.example.com/offer' : o.waSourceUrl,
          o.waHeadline === undefined ? 'Spring offer' : o.waHeadline,
          o.rawSourceValue ?? null,
          o.clickedAt ?? null,
        ],
      );
    if (o.visit)
      await pg.query(
        `insert into conversation.conversation_visit (tenant_id, conversation_id, visit, click_ids, clicked_at, joined_at)
         values ($1, $2, $3::jsonb, $4::jsonb, $5, $6)`,
        [
          tn.tenantId,
          id,
          JSON.stringify(
            o.visit.visit ?? {
              visitor_id: `v_chat_${++seq}`,
              first: { page: 'https://shop.example.com/offer' },
            },
          ),
          o.visit.clickIds === undefined
            ? JSON.stringify({ gclid: `GclidChat${seq}` })
            : o.visit.clickIds === null
              ? null
              : JSON.stringify(o.visit.clickIds),
          o.visit.clickedAt === undefined ? o.createdAt : o.visit.clickedAt,
          o.visit.joinedAt ?? o.createdAt,
        ],
      );
    if (o.sender)
      await pg.query(
        `insert into inbound.whatsapp_conversation
           (tenant_id, id, connection_id, contact_wa_id, sender_kind, conversation_id, last_inbound_at, window_expires_at, first_touch_referral, created_at, updated_at, first_touch_at)
         values ($1, $2, $3, $4, $10, $5, $6, $7, $8::jsonb, $9, $9, $11)`,
        [
          tn.tenantId,
          uuidv7(),
          o.sender.connectionId,
          o.sender.waId ?? `971500066${String(++seq).padStart(3, '0')}`,
          id,
          o.createdAt,
          new Date(o.createdAt.getTime() + DAY),
          o.sender.referral === null ? null : JSON.stringify(o.sender.referral),
          o.sender.createdAt ?? o.createdAt,
          o.sender.kind ?? 'phone',
          o.sender.firstTouchAt ?? null,
        ],
      );
  } finally {
    await pg.query('set session_replication_role = default');
  }
  return id;
}

/** a WhatsApp number (connection) of the business, for the sender rows */
export async function connection(t: TestDb, tenantId: string): Promise<string> {
  const n = ++seq;
  return t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-chat-click-${n}-${uuidv7()}`),
      phoneNumberId: `provider-number-chat-${n}`,
      displayPhone: '+971500000000',
      wabaId: `provider-waba-chat-${n}`,
    }),
  );
}

export const identifierOf = async (pg: Client, conversationId: string) =>
  (
    await pg.query(
      `select ctwa_clid, clicked_at, wa_source_url, wa_headline, meta_lead_id, raw_source_value
         from conversation.conversation_identifier where conversation_id = $1`,
      [conversationId],
    )
  ).rows[0] as
    | {
        ctwa_clid: string | null;
        clicked_at: Date | null;
        wa_source_url: string | null;
        wa_headline: string | null;
        meta_lead_id: string | null;
        raw_source_value: string | null;
      }
    | undefined;
export const visitOf = async (pg: Client, conversationId: string) =>
  (
    await pg.query(
      'select visit, click_ids, clicked_at, joined_at from conversation.conversation_visit where conversation_id = $1',
      [conversationId],
    )
  ).rows[0] as
    | {
        visit: Record<string, unknown>;
        click_ids: Record<string, string> | null;
        clicked_at: Date | null;
        joined_at: Date;
      }
    | undefined;
export const referralOf = async (pg: Client, conversationId: string) =>
  (
    await pg.query(
      'select first_touch_referral as r from inbound.whatsapp_conversation where conversation_id = $1',
      [conversationId],
    )
  ).rows[0]?.r as Record<string, unknown> | null | undefined;

// M16-06a: where the WhatsApp click is stored (plan .local/m16-plans/m16-06-plan.md, section 4 and the changes after the plan check):
//   inbound.whatsapp_tap          a code's hash with the visit of a tap, at most 7 days; the app role may select, insert, delete
//   conversation.conversation_visit   the visit joined to a chat; no click id may sit inside `visit`, the click ids are apart
//   conversation.conversation_identifier.clicked_at, inquiry.first_touch_identifier.wa_clicked_at / wa_ad_id / wa_ad_type
//   inbound.whatsapp_conversation.first_touch_referral: an update may only remove the key ctwa_clid
// What is proven here: the table rules, and the triggers that let a stored value be filled or emptied and never changed to
// another value (for the app role and the owner). The isolation of both new tables and the rights of the roles are the A1
// proof test/proofs/a1-m16-chat-click.test.ts.
// Real PostgreSQL 18. Synthetic data only. The errors are the check violation (23514) the earlier click-id trigger gives.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  codeHash,
  connection,
  DAY,
  identifierOf,
  newChat,
  newWebsite,
  referralOf,
  type Tenant,
} from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let A: Tenant;
let registry: ReturnType<typeof composeRuntime>['registry'];

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Chat click storage A', 'AE');
  registry = composeRuntime(t.db, clock).registry;
}, 90_000);
afterAll(async () => t?.dispose());

/** run as the application role in this tenant */
const app = <R = Record<string, unknown>>(tn: Tenant, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
/** the error code of the database (or 'ok') */
async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
const asOwner = async (text: string, values: unknown[] = []) => {
  await pg.query('set session_replication_role = replica'); // plant a value without the rules of the table
  try {
    await pg.query(text, values);
  } finally {
    await pg.query('set session_replication_role = default');
  }
};
const CHECK = '23514';
const DENIED = '42501';
const NOW = clock.now();

describe('the table rules', () => {
  const plant = async (o: { hash?: Buffer; visit?: unknown; created?: Date; expires?: Date }) => {
    const site = await newWebsite(pg, A.tenantId);
    const created = o.created ?? NOW;
    return pgCode(
      pg.query(
        `insert into inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
         values ($1, $2, $3, $4::jsonb, $5, $6)`,
        [
          A.tenantId,
          o.hash ?? codeHash(`RULE-${uuidv7()}`),
          site,
          JSON.stringify(o.visit ?? { visitor_id: 'v_rule' }),
          created,
          o.expires ?? new Date(created.getTime() + 7 * DAY),
        ],
      ),
    );
  };
  it('a tap: a hash of 32 bytes, a visit that is an object of at most 16 KiB, an end after the start and at most 7 days after it, one row for a code', async () => {
    expect(await plant({})).toBe('ok');
    expect(await plant({ expires: new Date(NOW.getTime() + 7 * DAY) })).toBe('ok'); // exactly 7 days
    expect(await plant({ hash: Buffer.alloc(31, 1) })).toBe(CHECK); // not a SHA-256
    expect(await plant({ hash: Buffer.alloc(33, 1) })).toBe(CHECK);
    expect(await plant({ visit: ['not', 'an', 'object'] })).toBe(CHECK);
    expect(await plant({ visit: 'text' })).toBe(CHECK);
    expect(await plant({ visit: { page: randomBytes(24_000).toString('hex') } })).toBe(CHECK); // 48 KB of text
    expect(await plant({ expires: NOW })).toBe(CHECK); // ends when it starts
    expect(await plant({ expires: new Date(NOW.getTime() - 1) })).toBe(CHECK);
    expect(await plant({ expires: new Date(NOW.getTime() + 7 * DAY + 1) })).toBe(CHECK);
    const same = codeHash('RULE-DUPLICATE');
    expect(await plant({ hash: same })).toBe('ok');
    expect(await plant({ hash: same })).toBe('23505'); // the first visit is never replaced
  });

  it('the visit of a chat: a click id always has its time; a visit without click ids has none; one row for a chat', async () => {
    const chat = await newChat(pg, A, { createdAt: NOW });
    const ins = (id: string, clickIds: unknown, clickedAt: Date | null) =>
      pgCode(
        pg.query(
          `insert into conversation.conversation_visit (tenant_id, conversation_id, visit, click_ids, clicked_at, joined_at)
           values ($1, $2, '{"visitor_id":"v_rule"}'::jsonb, $3::jsonb, $4, $5)`,
          [A.tenantId, id, clickIds === null ? null : JSON.stringify(clickIds), clickedAt, NOW],
        ),
      );
    const other = async () => newChat(pg, A, { createdAt: NOW });
    expect(await ins(await other(), { gclid: 'GclidRule' }, null)).toBe(CHECK); // an id without a time
    expect(await ins(await other(), null, null)).toBe('ok'); // a visit without click ids
    expect(await ins(chat, { gclid: 'GclidRule' }, NOW)).toBe('ok');
    expect(await ins(chat, null, null)).toBe('23505');
  });
});

describe("the click ids of a chat's visit and their time stay together (repair C5, D4)", () => {
  const T1 = new Date('2032-02-10T00:00:00Z');
  const T2 = new Date('2032-02-11T00:00:00Z');
  async function visit(ids: Record<string, string> | null, at: Date | null, joined: Date = T1) {
    const chat = await newChat(pg, A, {
      createdAt: joined,
      visit: { clickIds: ids, clickedAt: at, joinedAt: joined },
    });
    const read = async () =>
      (
        await pg.query(
          'select click_ids, clicked_at, joined_at from conversation.conversation_visit where conversation_id = $1',
          [chat],
        )
      ).rows[0] as { click_ids: unknown; clicked_at: Date | null; joined_at: Date };
    const upd = (set: ReturnType<typeof sql>) =>
      pgCode(app(A, sql`update conversation.conversation_visit set ${set} where conversation_id = ${chat}`));
    return { chat, read, upd };
  }

  it('the time changes only together with the click ids: a later or an earlier time for the same ids is refused, for the app role and the owner', async () => {
    const v = await visit({ gclid: 'GclidTogether' }, T1);
    expect(await v.upd(sql`clicked_at = ${T2}`)).toBe(CHECK); // a later time for the same ids
    expect(await v.upd(sql`clicked_at = ${new Date(T1.getTime() - DAY)}`)).toBe(CHECK); // an earlier one
    expect(
      await pgCode(
        pg.query('update conversation.conversation_visit set clicked_at = $2 where conversation_id = $1', [
          v.chat,
          T2,
        ]),
      ),
    ).toBe(CHECK);
    expect(await v.read()).toMatchObject({ click_ids: { gclid: 'GclidTogether' }, clicked_at: T1 });
    // the same statement is allowed when it changes nothing
    expect(await v.upd(sql`clicked_at = ${T1}`)).toBe('ok');
  });

  it('a set of click ids is never changed into another without its own new time; with it, it is allowed; both may be emptied together', async () => {
    const v = await visit({ gclid: 'GclidFirst' }, T1);
    expect(await v.upd(sql`click_ids = '{"gclid":"GclidSecond"}'::jsonb`)).toBe(CHECK); // another set, the old time
    expect(await v.read()).toMatchObject({ click_ids: { gclid: 'GclidFirst' }, clicked_at: T1 });
    expect(await v.upd(sql`click_ids = '{"gclid":"GclidSecond"}'::jsonb, clicked_at = ${T2}`)).toBe('ok');
    expect(await v.read()).toMatchObject({ click_ids: { gclid: 'GclidSecond' }, clicked_at: T2 });
    // emptied together: allowed (the 90-day deletion); the ids emptied while the time stays: refused
    const kept = await visit({ gclid: 'GclidKept' }, T1);
    expect(await kept.upd(sql`click_ids = null`)).toBe(CHECK);
    expect(await kept.upd(sql`click_ids = null, clicked_at = null`)).toBe('ok');
    expect(await kept.read()).toMatchObject({ click_ids: null, clicked_at: null });
    // an empty visit takes ids with their time, never ids alone
    expect(await kept.upd(sql`click_ids = '{"fbclid":"FbclidLater"}'::jsonb`)).toBe(CHECK);
    expect(await kept.upd(sql`click_ids = '{"fbclid":"FbclidLater"}'::jsonb, clicked_at = ${T2}`)).toBe('ok');
  });

  it('a visit is never joined earlier (D4): an earlier time is refused, the same or a later one is allowed', async () => {
    const v = await visit({ gclid: 'GclidJoined' }, T1, T1);
    expect(await v.upd(sql`joined_at = ${new Date(T1.getTime() - DAY)}`)).toBe(CHECK);
    expect(await v.read()).toMatchObject({ joined_at: T1 });
    expect(await v.upd(sql`joined_at = ${T1}`)).toBe('ok');
    expect(await v.upd(sql`joined_at = ${T2}`)).toBe('ok');
  });
});

describe('a stored click is filled or emptied, and never changed to another value', () => {
  /** a lead with its identifier row */
  async function lead(tn: Tenant): Promise<string> {
    const ctx = (tx: TenantTx): InquiryCtx =>
      ({
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
      }) as unknown as ContactCtx as InquiryCtx;
    return t.db.withTenant(tn.tenantId, async (tx) => {
      const p = await createContact(ctx(tx) as ContactCtx, {
        name: 'Chat click lead',
        locationId: tn.locationIds[0] as string,
      });
      return (
        await createInquiry(ctx(tx), { contactId: p.id, locationId: tn.locationIds[0] as string } as never)
      ).id;
    });
  }
  const LEAD_COLUMNS: Record<string, [unknown, unknown]> = {
    ctwa_clid: ['CtwaOne', 'CtwaTwo'],
    gclid: ['GclidOne', 'GclidTwo'],
    gbraid: ['GbraidOne', 'GbraidTwo'],
    wbraid: ['WbraidOne', 'WbraidTwo'],
    fbclid: ['FbclidOne', 'FbclidTwo'],
    fbc: ['fb.1.1.One', 'fb.1.1.Two'],
    fbp: ['fb.1.2.One', 'fb.1.2.Two'],
    clicked_at: [new Date('2032-02-01T00:00:00Z'), new Date('2032-02-02T00:00:00Z')],
    wa_clicked_at: [new Date('2032-02-01T00:00:00Z'), new Date('2032-02-02T00:00:00Z')],
    wa_source_url: ['https://ads.example.com/one', 'https://ads.example.com/two'],
    wa_headline: ['Headline one', 'Headline two'],
    wa_ad_id: ['ad_one', 'ad_two'],
    wa_ad_type: ['image', 'video'],
  };

  it.each(Object.keys(LEAD_COLUMNS))(
    'lead %s: empty to a value and a value to empty are allowed; one value to another is refused, for the app role and for the owner',
    async (column) => {
      const [one, two] = LEAD_COLUMNS[column] as [unknown, unknown];
      const id = await lead(A);
      const set = (value: unknown) => ({
        app: () =>
          t.db.withTenant(A.tenantId, async (tx) => {
            await sql`update inquiry.first_touch_identifier set ${sql.ref(column)} = ${value} where inquiry_id = ${id}`.execute(
              tx.db,
            );
          }),
        owner: () =>
          pg.query(`update inquiry.first_touch_identifier set ${column} = $2 where inquiry_id = $1`, [
            id,
            value,
          ]),
      });
      const read = async () =>
        (
          await pg.query(`select ${column} as v from inquiry.first_touch_identifier where inquiry_id = $1`, [
            id,
          ])
        ).rows[0].v;
      // plant the first value without the rules of the table (a click id also needs its time when it is filled by an update)
      await asOwner(`update inquiry.first_touch_identifier set ${column} = $2 where inquiry_id = $1`, [
        id,
        one,
      ]);
      expect(await read()).toEqual(one);
      for (const who of ['app', 'owner'] as const) {
        expect(await pgCode(set(two)[who]()), `${column} ${who} another value`).toBe(CHECK);
        expect(await read(), `${column} ${who} unchanged`).toEqual(one);
      }
      // the same value again changes nothing and is allowed
      expect(await pgCode(set(one).app())).toBe('ok');
      // emptied: allowed; and then a value may be filled again (a later click)
      expect(await pgCode(set(null).app())).toBe('ok');
      expect(await read()).toBeNull();
    },
  );

  it('an empty place is filled by the app role: the ad columns of a lead and the click id with its time', async () => {
    const id = await lead(A);
    const app1 = (text: ReturnType<typeof sql>) => pgCode(app(A, text));
    expect(
      await app1(sql`update inquiry.first_touch_identifier
        set wa_source_url = 'https://ads.example.com/filled', wa_headline = 'Filled headline', wa_ad_id = 'ad_filled', wa_ad_type = 'image'
        where inquiry_id = ${id}`),
    ).toBe('ok');
    expect(
      await app1(sql`update inquiry.first_touch_identifier set ctwa_clid = 'CtwaFilled', wa_clicked_at = ${new Date(NOW.getTime() - DAY)}
        where inquiry_id = ${id}`),
    ).toBe('ok');
    expect(
      await app1(sql`update inquiry.first_touch_identifier set gclid = 'GclidFilled', clicked_at = ${new Date(NOW.getTime() - DAY)}
        where inquiry_id = ${id}`),
    ).toBe('ok');
    const r = (
      await pg.query(
        'select ctwa_clid, wa_clicked_at, gclid, clicked_at, wa_ad_id, wa_ad_type from inquiry.first_touch_identifier where inquiry_id = $1',
        [id],
      )
    ).rows[0];
    expect(r).toMatchObject({
      ctwa_clid: 'CtwaFilled',
      gclid: 'GclidFilled',
      wa_ad_id: 'ad_filled',
      wa_ad_type: 'image',
    });
    expect(r.wa_clicked_at).toBeInstanceOf(Date);
  });

  it('a click id filled without its click time is refused (a click id always has its time, or the 90 days could not be counted)', async () => {
    const withoutTime = await lead(A);
    expect(
      await pgCode(
        app(
          A,
          sql`update inquiry.first_touch_identifier set ctwa_clid = 'CtwaNoTime' where inquiry_id = ${withoutTime}`,
        ),
      ),
    ).toBe(CHECK);
    expect(
      await pgCode(
        app(
          A,
          sql`update inquiry.first_touch_identifier set gclid = 'GclidNoTime' where inquiry_id = ${withoutTime}`,
        ),
      ),
    ).toBe(CHECK);
    const r = (
      await pg.query('select ctwa_clid, gclid from inquiry.first_touch_identifier where inquiry_id = $1', [
        withoutTime,
      ])
    ).rows[0];
    expect(r).toEqual({ ctwa_clid: null, gclid: null });
  });

  it('the ad id and the ad type follow the pattern of the first source: letters, digits and . _ : - only', async () => {
    const id = await lead(A);
    for (const bad of ['has space', 'semi;colon', 'x'.repeat(101), '<script>']) {
      expect(
        await pgCode(
          app(A, sql`update inquiry.first_touch_identifier set wa_ad_id = ${bad} where inquiry_id = ${id}`),
        ),
        `ad id ${bad}`,
      ).toBe(CHECK);
      expect(
        await pgCode(
          app(A, sql`update inquiry.first_touch_identifier set wa_ad_type = ${bad} where inquiry_id = ${id}`),
        ),
        `ad type ${bad}`,
      ).toBe(CHECK);
    }
    expect(
      await pgCode(
        app(
          A,
          sql`update inquiry.first_touch_identifier set wa_ad_id = 'ad_ok.1:2-3' where inquiry_id = ${id}`,
        ),
      ),
    ).toBe('ok');
  });

  it("the chat's identifier row: empty to a value and a value to empty are allowed; one value to another is refused, for the app role and for the owner", async () => {
    const cols: Record<string, [unknown, unknown]> = {
      ctwa_clid: ['CtwaChatOne', 'CtwaChatTwo'],
      clicked_at: [new Date('2032-02-01T00:00:00Z'), new Date('2032-02-02T00:00:00Z')],
      wa_source_url: ['https://ads.example.com/one', 'https://ads.example.com/two'],
      wa_headline: ['Headline one', 'Headline two'],
    };
    for (const [column, [one, two]] of Object.entries(cols)) {
      const chat = await newChat(pg, A, {
        createdAt: NOW,
        ctwaClid: null,
        waSourceUrl: null,
        waHeadline: null,
      });
      const read = async () => (await identifierOf(pg, chat)) as unknown as Record<string, unknown>;
      // empty to a value: allowed. A click id comes with its time in the same statement; a time is never filled alone
      // (the next test), so that of an older row is planted without the rules of the table.
      if (column === 'clicked_at') {
        await asOwner(
          'update conversation.conversation_identifier set ctwa_clid = $2, clicked_at = $3 where conversation_id = $1',
          [chat, 'CtwaChatTime', one],
        );
      } else {
        const fill =
          column === 'ctwa_clid'
            ? sql`update conversation.conversation_identifier set ctwa_clid = ${one}, clicked_at = ${new Date('2032-02-01T00:00:00Z')} where conversation_id = ${chat}`
            : sql`update conversation.conversation_identifier set ${sql.ref(column)} = ${one} where conversation_id = ${chat}`;
        expect(await pgCode(app(A, fill)), `${column} filled`).toBe('ok');
      }
      expect((await read())[column]).toEqual(one);
      // one value to another: refused for both
      const change = (who: 'app' | 'owner') =>
        who === 'app'
          ? app(
              A,
              sql`update conversation.conversation_identifier set ${sql.ref(column)} = ${two} where conversation_id = ${chat}`,
            )
          : pg.query(
              `update conversation.conversation_identifier set ${column} = $2 where conversation_id = $1`,
              [chat, two],
            );
      expect(await pgCode(change('app')), `${column} app`).toBe(CHECK);
      expect(await pgCode(change('owner')), `${column} owner`).toBe(CHECK);
      expect((await read())[column], `${column} unchanged`).toEqual(one);
    }
    // a click id and its time go to empty together
    const chat = await newChat(pg, A, {
      createdAt: NOW,
      ctwaClid: 'CtwaEmptied',
      clickedAt: new Date('2032-02-01T00:00:00Z'),
    });
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set ctwa_clid = null, clicked_at = null where conversation_id = ${chat}`,
        ),
      ),
    ).toBe('ok');
    expect(await identifierOf(pg, chat)).toMatchObject({ ctwa_clid: null, clicked_at: null });
    // the Meta lead id and the raw value are written once and never by an update
    const fixed = await newChat(pg, A, { createdAt: NOW, metaLeadId: 'lead-fixed' });
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set meta_lead_id = 'lead-other' where conversation_id = ${fixed}`,
        ),
      ),
    ).toBe(DENIED);
  });

  it('a click time is filled only in the same update that fills its id: an id that is already there is never given another time (thread and Lead)', async () => {
    const T = new Date('2032-02-20T00:00:00Z');
    const stored = async (chat: string) => await identifierOf(pg, chat);
    // the thread: an id from before the time was kept (an older row), then a time alone: refused, and nothing changes
    const old = await newChat(pg, A, {
      createdAt: new Date(NOW.getTime() - 100 * DAY),
      ctwaClid: 'CtwaOlder',
    });
    expect(await stored(old)).toMatchObject({ ctwa_clid: 'CtwaOlder', clicked_at: null });
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set clicked_at = ${T} where conversation_id = ${old}`,
        ),
      ),
    ).toBe(CHECK);
    expect(await stored(old)).toMatchObject({ ctwa_clid: 'CtwaOlder', clicked_at: null });
    // a time with no id at all is refused too
    const bare = await newChat(pg, A, { createdAt: NOW, ctwaClid: null });
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set clicked_at = ${T} where conversation_id = ${bare}`,
        ),
      ),
    ).toBe(CHECK);
    expect(await stored(bare)).toMatchObject({ ctwa_clid: null, clicked_at: null });
    // the id and its time together are the one way in
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set ctwa_clid = 'CtwaTogether', clicked_at = ${T} where conversation_id = ${bare}`,
        ),
      ),
    ).toBe('ok');
    expect(await stored(bare)).toMatchObject({ ctwa_clid: 'CtwaTogether' });

    // the Lead: the WhatsApp click id without its time, then the time alone
    const upd = (id: string, set: ReturnType<typeof sql>) =>
      pgCode(app(A, sql`update inquiry.first_touch_identifier set ${set} where inquiry_id = ${id}`));
    const row = async (id: string) =>
      (
        await pg.query(
          'select ctwa_clid, wa_clicked_at, gclid, clicked_at from inquiry.first_touch_identifier where inquiry_id = $1',
          [id],
        )
      ).rows[0];
    const wa = await lead(A);
    await asOwner(
      "update inquiry.first_touch_identifier set ctwa_clid = 'CtwaLeadOlder' where inquiry_id = $1",
      [wa],
    );
    expect(await upd(wa, sql`wa_clicked_at = ${T}`)).toBe(CHECK);
    expect(await row(wa)).toMatchObject({ ctwa_clid: 'CtwaLeadOlder', wa_clicked_at: null });
    // while the WhatsApp id is untimed, no website click time may be filled either (it would time the id by the back door)
    expect(await upd(wa, sql`gclid = 'GclidBackDoor', clicked_at = ${T}`)).toBe(CHECK);
    expect(await row(wa)).toMatchObject({ gclid: null, clicked_at: null });
    // a website id without its time, then the time alone
    const web = await lead(A);
    await asOwner(
      "update inquiry.first_touch_identifier set gclid = 'GclidLeadOlder' where inquiry_id = $1",
      [web],
    );
    expect(await upd(web, sql`clicked_at = ${T}`)).toBe(CHECK);
    // a second website id with its own time does not re-time the first one
    expect(await upd(web, sql`fbclid = 'FbclidSecond', clicked_at = ${T}`)).toBe(CHECK);
    expect(await row(web)).toMatchObject({ gclid: 'GclidLeadOlder', clicked_at: null });
    // a time with no id at all
    const none = await lead(A);
    expect(await upd(none, sql`wa_clicked_at = ${T}`)).toBe(CHECK);
    expect(await upd(none, sql`clicked_at = ${T}`)).toBe(CHECK);
    // the same update that fills the id fills its time: allowed (the way a linked thread's click is carried over)
    expect(await upd(none, sql`ctwa_clid = 'CtwaLeadNew', wa_clicked_at = ${T}`)).toBe('ok');
    expect(await upd(none, sql`gclid = 'GclidLeadNew', clicked_at = ${T}`)).toBe('ok');
    expect(await row(none)).toMatchObject({ ctwa_clid: 'CtwaLeadNew', gclid: 'GclidLeadNew' });
  });

  it('a click time cannot be emptied while its id stays (F2): the thread, and the Lead for the WhatsApp click and for the website ids', async () => {
    const T = new Date('2032-02-20T00:00:00Z');
    // the thread
    const chat = await newChat(pg, A, { createdAt: NOW, ctwaClid: 'CtwaTimeStays', clickedAt: T });
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set clicked_at = null where conversation_id = ${chat}`,
        ),
      ),
    ).toBe(CHECK);
    expect(await identifierOf(pg, chat)).toMatchObject({ ctwa_clid: 'CtwaTimeStays', clicked_at: T });
    expect(
      await pgCode(
        app(
          A,
          sql`update conversation.conversation_identifier set ctwa_clid = null, clicked_at = null where conversation_id = ${chat}`,
        ),
      ),
    ).toBe('ok'); // both together: the way the 90-day deletion does it
    expect(await identifierOf(pg, chat)).toMatchObject({ ctwa_clid: null, clicked_at: null });

    // the Lead
    const upd = (id: string, set: ReturnType<typeof sql>) =>
      pgCode(app(A, sql`update inquiry.first_touch_identifier set ${set} where inquiry_id = ${id}`));
    const row = async (id: string) =>
      (
        await pg.query(
          'select ctwa_clid, wa_clicked_at, gclid, fbp, clicked_at from inquiry.first_touch_identifier where inquiry_id = $1',
          [id],
        )
      ).rows[0];
    const wa = await lead(A);
    await upd(wa, sql`ctwa_clid = 'CtwaLeadStays', wa_clicked_at = ${T}`);
    expect(await upd(wa, sql`wa_clicked_at = null`)).toBe(CHECK);
    expect(await row(wa)).toMatchObject({ ctwa_clid: 'CtwaLeadStays', wa_clicked_at: T });
    expect(await upd(wa, sql`ctwa_clid = null, wa_clicked_at = null`)).toBe('ok');
    // the website ids: any one of the six staying keeps the time
    const web = await lead(A);
    await upd(web, sql`gclid = 'GclidLeadStays', fbp = 'fb.1.9.Stays', clicked_at = ${T}`);
    expect(await upd(web, sql`clicked_at = null`)).toBe(CHECK);
    expect(await upd(web, sql`gclid = null, clicked_at = null`)).toBe(CHECK); // fbp still stays
    expect(await row(web)).toMatchObject({ gclid: 'GclidLeadStays', fbp: 'fb.1.9.Stays', clicked_at: T });
    expect(await upd(web, sql`gclid = null, fbp = null, clicked_at = null`)).toBe('ok');
    // a WhatsApp id that has no time of its own cannot lose the website time either
    const odd = await lead(A);
    await asOwner(
      "update inquiry.first_touch_identifier set ctwa_clid = 'CtwaUntimed', clicked_at = $2 where inquiry_id = $1",
      [odd, T],
    );
    expect(await upd(odd, sql`clicked_at = null`)).toBe(CHECK);
    expect(await row(odd)).toMatchObject({ ctwa_clid: 'CtwaUntimed', wa_clicked_at: null, clicked_at: T });
  });

  it("the sender row's first ad data: an update may only remove the key ctwa_clid; every other change is refused; the update of every message still works", async () => {
    const connectionId = await connection(t, A.tenantId);
    const referral = {
      ctwa_clid: 'CtwaReferral',
      source_url: 'https://ads.example.com/r',
      headline: 'Referral headline',
      source_type: 'ad',
    };
    const make = async (r: Record<string, unknown> | null) => {
      const chat = await newChat(pg, A, { createdAt: NOW, sender: { connectionId, referral: r } });
      return chat;
    };
    const update = (chat: string, set: ReturnType<typeof sql>) =>
      pgCode(app(A, sql`update inbound.whatsapp_conversation set ${set} where conversation_id = ${chat}`));
    const chat = await make(referral);
    // the update of every message (the window moves on) never looks at the referral
    expect(
      await update(chat, sql`last_inbound_at = ${new Date(NOW.getTime() + 1000)}, updated_at = ${NOW}`),
    ).toBe('ok');
    expect(await referralOf(pg, chat)).toEqual(referral);
    // another value, a changed other key, an added click id, a removed other key: refused
    expect(
      await update(
        chat,
        sql`first_touch_referral = jsonb_set(first_touch_referral, '{ctwa_clid}', '"CtwaOther"')`,
      ),
    ).toBe(CHECK);
    expect(
      await update(
        chat,
        sql`first_touch_referral = jsonb_set(first_touch_referral, '{headline}', '"Changed"')`,
      ),
    ).toBe(CHECK);
    expect(await update(chat, sql`first_touch_referral = first_touch_referral - 'headline'`)).toBe(CHECK);
    expect(
      await update(chat, sql`first_touch_referral = first_touch_referral || '{"extra":"x"}'::jsonb`),
    ).toBe(CHECK);
    const none = await make({ source_url: 'https://ads.example.com/none' });
    expect(
      await update(
        none,
        sql`first_touch_referral = first_touch_referral || '{"ctwa_clid":"CtwaLate"}'::jsonb`,
      ),
    ).toBe(CHECK);
    expect(await referralOf(pg, chat)).toEqual(referral);
    expect(await referralOf(pg, none)).toEqual({ source_url: 'https://ads.example.com/none' });
    // the key removed and the rest kept: allowed
    expect(await update(chat, sql`first_touch_referral = first_touch_referral - 'ctwa_clid'`)).toBe('ok');
    const { ctwa_clid: _gone, ...rest } = referral;
    expect(await referralOf(pg, chat)).toEqual(rest);
  });
});

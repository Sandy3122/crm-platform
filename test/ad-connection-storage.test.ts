// M16 C0: the rules of the two tables of a business's connections to Meta and Google, as the database holds them (plan m16-12b-14
// section 4, and the changes after the plan check, points 2 to 5). Storage only: no route, no call to Meta or Google.
//   * one `active` and one `pending` connection per business, platform and purpose, unique in the database; two writers at the same
//     moment leave one; another business, platform or purpose is another place
//   * a `pending` or `active` connection names a secret; a `needs_token` one never does (a restore or a move never carries a token)
//   * the reference is only ever emptied, never set to another one; a removed connection stays removed; only a connection being made
//     becomes `active` ("live" never comes back by a restore or a move); an `active` one never goes back to being made
//   * the checks of a row: Meta's dataset number, Google's ten digits (and only `results`), the manager account only for Google, the
//     WhatsApp account exactly for `whatsapp`, the form of the reference, the health and its code
//   * a Google sign-in lasts at most 10 minutes, its state hash is 32 bytes and unique in its business
// Each rule has a case that fails on purpose (a value the database must refuse). Real PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { newSecretRef } from '../src/platform/secrets/index.ts';
import {
  CHECK,
  customerId,
  datasetId,
  GOOGLE_PURPOSE,
  insertConnection,
  insertSignIn,
  META_PURPOSE,
  MINUTE,
  pgCode,
  UNIQUE,
} from './support/ad-connection.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let pg: Client;
let A: { tenantId: string };
let B: { tenantId: string };
/** two businesses that hold no connection yet, for the race */
let C: { tenantId: string };
let D: { tenantId: string };

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Ad connection storage A', 'AE');
  B = await makeTenant(t.db, 'Ad connection storage B', 'IN');
  C = await makeTenant(t.db, 'Ad connection storage C', 'AE');
  D = await makeTenant(t.db, 'Ad connection storage D', 'IN');
}, 120_000);
afterAll(async () => t?.dispose());

const meta = () => newSecretRef(META_PURPOSE) as string;
const google = () => newSecretRef(GOOGLE_PURPOSE) as string;
/** the statement of the application role, in the business */
const app = <R = Record<string, unknown>>(who: { tenantId: string }, query: ReturnType<typeof sql>) =>
  t.db.withTenant(who.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const statusOf = async (id: string) =>
  (await pg.query('select status, secret_ref from adresult.connection where id = $1', [id])).rows[0] as {
    status: string;
    secret_ref: string | null;
  };

describe('one working and one pending connection per business, platform and purpose', () => {
  it('a second active or a second pending connection of the same place is refused; another purpose, platform or business is accepted', async () => {
    const first = await insertConnection(pg, A.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'active',
    });
    expect(
      await pgCode(
        insertConnection(pg, A.tenantId, { platform: 'meta', purpose: 'results', status: 'active' }),
      ),
    ).toBe(UNIQUE);
    await insertConnection(pg, A.tenantId, { platform: 'meta', purpose: 'results', status: 'pending' });
    expect(
      await pgCode(
        insertConnection(pg, A.tenantId, { platform: 'meta', purpose: 'results', status: 'pending' }),
      ),
    ).toBe(UNIQUE);
    // the other purposes of Meta, Google's only purpose and the other business are other places
    for (const purpose of ['test', 'whatsapp'] as const)
      expect(
        await pgCode(insertConnection(pg, A.tenantId, { platform: 'meta', purpose, status: 'active' })),
        purpose,
      ).toBe('ok');
    expect(
      await pgCode(
        insertConnection(pg, A.tenantId, { platform: 'google', purpose: 'results', status: 'active' }),
      ),
    ).toBe('ok');
    expect(
      await pgCode(
        insertConnection(pg, B.tenantId, { platform: 'meta', purpose: 'results', status: 'active' }),
      ),
    ).toBe('ok');
    // removed and needs_token rows are not limited: any number may wait for their secret to go, or for a token
    for (let i = 0; i < 3; i++) {
      expect(
        await pgCode(
          insertConnection(pg, A.tenantId, { platform: 'meta', purpose: 'results', status: 'removed' }),
        ),
      ).toBe('ok');
      expect(
        await pgCode(
          insertConnection(pg, A.tenantId, { platform: 'meta', purpose: 'test', status: 'needs_token' }),
        ),
      ).toBe('ok');
    }
    expect((await statusOf(first.id)).status).toBe('active');
  });

  it('four writers at the same moment: one connection is reserved, and the swap leaves exactly one working one (really concurrent, repeated)', async () => {
    for (let round = 0; round < 8; round++) {
      const who = round % 2 === 0 ? C : D;
      const platform = round % 4 < 2 ? 'meta' : 'google';
      const purpose = platform === 'meta' ? (round < 4 ? 'test' : 'whatsapp') : 'results';
      const place = [who.tenantId, platform, purpose];
      const account = platform === 'meta' ? datasetId() : customerId();
      const wa = () => (purpose === 'whatsapp' ? datasetId() : null);
      // the application only reserves: four writers insert a connection being made, one place has one
      const reserved = await Promise.all(
        Array.from({ length: 4 }, () =>
          pgCode(
            app(
              who,
              sql`insert into adresult.connection (platform, purpose, account_id, wa_account_id, secret_ref, status)
                  values (${platform}, ${purpose}, ${account}, ${wa()}, ${platform === 'meta' ? meta() : google()}, 'pending')`,
            ),
          ),
        ),
      );
      expect(
        reserved.filter((c) => c === 'ok'),
        `round ${round}: one writer reserved`,
      ).toHaveLength(1);
      expect(
        reserved.filter((c) => c === UNIQUE),
        `round ${round}: the others were refused by the key`,
      ).toHaveLength(3);
      const pending = (
        await pg.query(
          `select id from adresult.connection where tenant_id = $1 and platform = $2 and purpose = $3 and status = 'pending'`,
          place,
        )
      ).rows[0].id as string;
      // a working connection is already there: nobody makes the new one active without removing the old one in the same transaction
      const old = await insertConnection(pg, who.tenantId, {
        platform,
        purpose,
        status: 'active',
        waAccountId: wa(),
      });
      const without = await Promise.all(
        Array.from({ length: 4 }, () =>
          pgCode(app(who, sql`update adresult.connection set status = 'active' where id = ${pending}`)),
        ),
      );
      expect(without, `round ${round}: no activation beside a working one`).toEqual([
        UNIQUE,
        UNIQUE,
        UNIQUE,
        UNIQUE,
      ]);
      // the swap, four at once: whoever is first, one working connection is left, and it is the new one
      const swapped = await Promise.all(
        Array.from({ length: 4 }, () =>
          pgCode(
            t.db.withTenant(who.tenantId, async (tx) => {
              await sql`update adresult.connection set status = 'removed' where id = ${old.id} and status = 'active'`.execute(
                tx.db,
              );
              await sql`update adresult.connection set status = 'active' where id = ${pending}`.execute(
                tx.db,
              );
              return [];
            }),
          ),
        ),
      );
      expect(
        swapped.filter((c) => c === 'ok').length,
        `round ${round}: a swap went through`,
      ).toBeGreaterThanOrEqual(1);
      const active = (
        await pg.query(
          `select id from adresult.connection where tenant_id = $1 and platform = $2 and purpose = $3 and status = 'active'`,
          place,
        )
      ).rows.map((r) => r.id);
      expect(active, `round ${round}: one working connection, the new one`).toEqual([pending]);
      await pg.query(
        `update adresult.connection set status = 'removed' where tenant_id = $1 and platform = $2 and purpose = $3 and status = 'active'`,
        place,
      );
    }
  });
});

describe('a connection being made or working names its secret; one that needs a token never does', () => {
  it('pending and active need a reference; needs_token never has one; removed may keep one until the secret is gone', async () => {
    const base = { platform: 'google', purpose: 'results' } as const;
    expect(
      await pgCode(insertConnection(pg, A.tenantId, { ...base, status: 'active', secretRef: null })),
    ).toBe(CHECK);
    expect(
      await pgCode(insertConnection(pg, A.tenantId, { ...base, status: 'pending', secretRef: null })),
    ).toBe(CHECK);
    expect(
      await pgCode(insertConnection(pg, A.tenantId, { ...base, status: 'needs_token', secretRef: google() })),
    ).toBe(CHECK);
    expect(
      await pgCode(insertConnection(pg, A.tenantId, { ...base, status: 'needs_token', secretRef: null })),
    ).toBe('ok');
    expect(
      await pgCode(insertConnection(pg, A.tenantId, { ...base, status: 'removed', secretRef: google() })),
    ).toBe('ok');
    expect(
      await pgCode(insertConnection(pg, A.tenantId, { ...base, status: 'removed', secretRef: null })),
    ).toBe('ok');
    // the form of the reference: only what the secret store makes
    for (const bad of ['plain-text-token', 'sec_meta_events_token_short', `${meta()}x`, meta().toUpperCase()])
      expect(
        await pgCode(
          insertConnection(pg, A.tenantId, {
            platform: 'meta',
            purpose: 'test',
            status: 'removed',
            secretRef: bad,
          }),
        ),
        bad,
      ).toBe(CHECK);
  });

  it('the reference is only ever emptied, never set to another; the application role cannot swap one secret for another', async () => {
    const c = await insertConnection(pg, A.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'removed',
    });
    const other = meta();
    expect(
      await pgCode(pg.query('update adresult.connection set secret_ref = $2 where id = $1', [c.id, other])),
    ).toBe(CHECK);
    expect((await statusOf(c.id)).secret_ref).toBe(c.secretRef);
    expect(
      await pgCode(app(A, sql`update adresult.connection set secret_ref = ${other} where id = ${c.id}`)),
    ).toBe(CHECK);
    // emptying is allowed (the secret is gone), and a second time too
    expect(
      await pgCode(pg.query('update adresult.connection set secret_ref = null where id = $1', [c.id])),
    ).toBe('ok');
    expect(
      await pgCode(pg.query('update adresult.connection set secret_ref = null where id = $1', [c.id])),
    ).toBe('ok');
    // and once empty, no new reference is set either
    expect(
      await pgCode(pg.query('update adresult.connection set secret_ref = $2 where id = $1', [c.id, other])),
    ).toBe(CHECK);
  });
});

describe('the states only go forward: "live" never comes back', () => {
  it('a removed connection stays removed; only a connection being made becomes active; an active one never goes back to being made', async () => {
    const removed = await insertConnection(pg, B.tenantId, {
      platform: 'meta',
      purpose: 'test',
      status: 'removed',
      secretRef: null,
    });
    for (const to of ['active', 'pending', 'needs_token'])
      expect(
        await pgCode(pg.query('update adresult.connection set status = $2 where id = $1', [removed.id, to])),
        `removed to ${to}`,
      ).not.toBe('ok');
    expect((await statusOf(removed.id)).status).toBe('removed');
    // needs_token (a restore, a move) cannot become active by itself: the business connects again, which makes a new row
    const needs = await insertConnection(pg, B.tenantId, {
      platform: 'google',
      purpose: 'results',
      status: 'needs_token',
      secretRef: null,
    });
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'active' where id = ${needs.id}`)),
    ).toBe(CHECK);
    expect((await statusOf(needs.id)).status).toBe('needs_token');
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'removed' where id = ${needs.id}`)),
    ).toBe('ok');
    // the way forward is allowed: pending -> active -> removed
    const made = await insertConnection(pg, B.tenantId, {
      platform: 'meta',
      purpose: 'whatsapp',
      status: 'pending',
    });
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'active' where id = ${made.id}`)),
    ).toBe('ok');
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'pending' where id = ${made.id}`)),
    ).toBe(CHECK);
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'needs_token' where id = ${made.id}`)),
    ).not.toBe('ok');
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'removed' where id = ${made.id}`)),
    ).toBe('ok');
    expect((await statusOf(made.id)).status).toBe('removed');
    expect(
      await pgCode(app(B, sql`update adresult.connection set status = 'active' where id = ${made.id}`)),
    ).not.toBe('ok');
  });
});

describe('the checks of a row', () => {
  it('Meta takes a dataset number of digits; Google takes ten digits and only the purpose results; the manager account is Google only', async () => {
    const ok = (o: Parameters<typeof insertConnection>[2]) =>
      pgCode(insertConnection(pg, B.tenantId, { status: 'removed', secretRef: null, ...o }));
    expect(await ok({ platform: 'meta', accountId: '123456789012345678' })).toBe('ok');
    for (const bad of ['', 'abc', '12 34', '1'.repeat(21), '12-34'])
      expect(await ok({ platform: 'meta', accountId: bad }), `meta ${bad}`).toBe(CHECK);
    expect(await ok({ platform: 'google', accountId: customerId() })).toBe('ok');
    for (const bad of ['123456789', '12345678901', '123-456-7890', 'abcdefghij'])
      expect(await ok({ platform: 'google', accountId: bad }), `google ${bad}`).toBe(CHECK);
    expect(await ok({ platform: 'google', purpose: 'test' })).toBe(CHECK);
    expect(await ok({ platform: 'google', purpose: 'whatsapp', waAccountId: datasetId() })).toBe(CHECK);
    expect(await ok({ platform: 'google', loginAccountId: customerId() })).toBe('ok');
    expect(await ok({ platform: 'google', loginAccountId: '12345' })).toBe(CHECK);
    expect(await ok({ platform: 'meta', loginAccountId: customerId() })).toBe(CHECK);
    expect(
      await pgCode(
        pg.query(
          `insert into adresult.connection (tenant_id, platform, purpose, account_id, status) values ($1, 'other', 'results', '1', 'removed')`,
          [B.tenantId],
        ),
      ),
    ).toBe(CHECK);
    expect(await ok({ platform: 'meta', purpose: 'other' as never })).toBe(CHECK);
  });

  it('the WhatsApp account is there exactly for the purpose whatsapp, and holds digits', async () => {
    const ok = (o: Parameters<typeof insertConnection>[2]) =>
      pgCode(
        insertConnection(pg, B.tenantId, { platform: 'meta', status: 'removed', secretRef: null, ...o }),
      );
    expect(await ok({ purpose: 'whatsapp', waAccountId: datasetId() })).toBe('ok');
    expect(await ok({ purpose: 'whatsapp', waAccountId: null })).toBe(CHECK);
    expect(await ok({ purpose: 'whatsapp', waAccountId: 'abc' })).toBe(CHECK);
    expect(await ok({ purpose: 'results', waAccountId: datasetId() })).toBe(CHECK);
    expect(await ok({ purpose: 'test', waAccountId: datasetId() })).toBe(CHECK);
    expect(await ok({ purpose: 'results', waAccountId: null })).toBe('ok');
  });

  it('the health and its short code: three known healths; a code is lower-case letters, digits and underscores, at most 64 characters', async () => {
    const c = await insertConnection(pg, B.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'removed',
      secretRef: null,
    });
    const set = (health: string, code: string | null) =>
      pgCode(
        pg.query('update adresult.connection set health = $2, health_code = $3 where id = $1', [
          c.id,
          health,
          code,
        ]),
      );
    for (const h of ['ok', 'access_expired', 'blocked']) expect(await set(h, null), h).toBe('ok');
    expect(await set('broken', null)).toBe(CHECK);
    expect(await set('ok', 'token_expired')).toBe('ok');
    for (const bad of ['Token Expired', 'a-b', '', 'x'.repeat(65), 'a b'])
      expect(await set('ok', bad), bad).toBe(CHECK);
    expect(await set('ok', 'x'.repeat(64))).toBe('ok');
  });
});

describe('a Google sign-in in progress', () => {
  it('lasts at most 10 minutes; its state hash is 32 bytes and unique in the business; a second business may use the same hash', async () => {
    const at = new Date();
    expect(
      await pgCode(
        insertSignIn(pg, A.tenantId, { createdAt: at, expiresAt: new Date(at.getTime() + 10 * MINUTE) }),
      ),
    ).toBe('ok');
    expect(
      await pgCode(
        insertSignIn(pg, A.tenantId, {
          createdAt: at,
          expiresAt: new Date(at.getTime() + 10 * MINUTE + 1000),
        }),
      ),
    ).toBe(CHECK);
    expect(await pgCode(insertSignIn(pg, A.tenantId, { createdAt: at, expiresAt: at }))).toBe(CHECK);
    expect(await pgCode(insertSignIn(pg, A.tenantId, { stateHash: Buffer.alloc(31, 1) }))).toBe(CHECK);
    expect(await pgCode(insertSignIn(pg, A.tenantId, { sessionRef: Buffer.alloc(33, 1) }))).toBe(CHECK);
    const state = Buffer.alloc(32, 5);
    expect(await pgCode(insertSignIn(pg, A.tenantId, { stateHash: state }))).toBe('ok');
    expect(await pgCode(insertSignIn(pg, A.tenantId, { stateHash: state }))).toBe(UNIQUE);
    expect(await pgCode(insertSignIn(pg, B.tenantId, { stateHash: state }))).toBe('ok');
    expect(await pgCode(insertSignIn(pg, A.tenantId, { accountId: '12345' }))).toBe(CHECK);
    expect(await pgCode(insertSignIn(pg, A.tenantId, { loginAccountId: 'abcdefghij' }))).toBe(CHECK);
  });

  it('is used up once: the one statement "set used_at where used_at is null" wins for one of two answers at the same moment (repeated)', async () => {
    for (let round = 0; round < 8; round++) {
      const id = await insertSignIn(pg, A.tenantId);
      const won = await Promise.all(
        Array.from({ length: 4 }, () =>
          app(
            A,
            sql`update adresult.google_sign_in set used_at = now() where id = ${id} and used_at is null returning id`,
          ),
        ),
      );
      expect(won.flat(), `round ${round}`).toHaveLength(1);
    }
  });
});

describe('the new column of the settings', () => {
  it('send_website_leads is off by default, a new setting and an old one alike; the application role may change it and nothing else of the key', async () => {
    await pg.query(
      `insert into adresult.setting (tenant_id, platform, mode, version, created_at, updated_at) values ($1, 'meta', 'off', 1, now(), now())`,
      [A.tenantId],
    );
    const row = async () =>
      (
        await pg.query(
          'select send_website_leads from adresult.setting where tenant_id = $1 and platform = $2',
          [A.tenantId, 'meta'],
        )
      ).rows[0];
    expect((await row()).send_website_leads).toBe(false);
    expect(
      await pgCode(
        app(A, sql`update adresult.setting set send_website_leads = true where platform = 'meta'`),
      ),
    ).toBe('ok');
    expect((await row()).send_website_leads).toBe(true);
    expect(
      (
        await pg.query(
          `select has_column_privilege('crm_app', 'adresult.setting'::regclass, 'platform', 'UPDATE') as ok`,
        )
      ).rows[0].ok,
    ).toBe(false);
  });
});

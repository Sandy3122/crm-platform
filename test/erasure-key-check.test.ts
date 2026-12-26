// M12-20-F2 (rights audit, M3, and its re-check): a wrong or changed erasure key is found at the start of the API and the worker,
// and by the worker every hour. At the start (`erasureKeyStartCheck`) it counts per ERASURE: one that fits proves the key and the
// program starts; it refuses (in production; the caller acts on `refuse`) only when at least 3 erasures were checked and none fits.
// Fewer, a damaged erasure among good ones, a dropped key version: start and alarm. An unreadable business is skipped; after the
// time limit nothing more runs. The hourly check of one business: the right key is quiet, a wrong one alarms for that business.
// No line carries a key, a fingerprint or a number. Real PostgreSQL 18; synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkErasureKey, erasureKeyStartCheck } from '../src/app/erasure-key-check.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { Database, TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { type FingerprintKeys, fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-05-01T08:00:00Z');
const ROOT_ONE = randomBytes(32);
const ROOT_TWO = randomBytes(32);
const ONE = fingerprintKeys(ROOT_ONE);
const TWO = fingerprintKeys(ROOT_TWO);
const PHONE = '+971500077123';
let t: TestDb; // "broken" (read first) and "mixed": three erasures with ONE, one odd one with TWO
let three: TestDb; // one business, three erasures with TWO
let pair: TestDb; // one business, two erasures with TWO
let empty: TestDb; // a new installation: a business, no erasure
let broken: string;
let mixed: string;
let threeId: string;
const lines: {
  level: string;
  event: string;
  tenant_id: string;
  reason_code?: string;
  count?: number;
}[] = [];
const raw: string[] = [];
const log = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      raw.push(l);
      return lines.push(JSON.parse(l)) > 0;
    },
  } as never,
});
const said = (event: string) =>
  lines
    .filter((l) => l.event === event)
    .map((l) => [l.tenant_id, l.reason_code, ...(l.count === undefined ? [] : [l.count])]);

const erase = (db: TestDb, tenantId: string, keys: FingerprintKeys) =>
  db.db.withTenant(tenantId, (tx) =>
    recordErasure(
      { tx, clock, actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() } },
      keys,
      { entityType: 'contact', recordId: uuidv7(), phones: [PHONE] },
    ),
  );
/** a business with `n` erasures made with `keys` */
async function business(db: TestDb, name: string, n: number, keys: FingerprintKeys): Promise<string> {
  const id = (await makeTenant(db.db, name, 'AE')).tenantId;
  for (let i = 0; i < n; i++) await erase(db, id, keys);
  return id;
}
/** the real database, but one business cannot be read, or every read waits */
function wrapped(o: { unreadable?: string; delayMs?: number }) {
  let reads = 0;
  const db = {
    withDispatcher: (fn: never) => t.db.withDispatcher(fn),
    withTenant: async (id: string, fn: (tx: TenantTx) => Promise<unknown>) => {
      reads++;
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      if (id === o.unreadable) throw Object.assign(new Error('synthetic failure'), { code: 'synthetic' });
      return t.db.withTenant(id, fn);
    },
  } as unknown as Database;
  return { db, reads: () => reads };
}

beforeAll(async () => {
  t = await createTestDb();
  three = await createTestDb();
  pair = await createTestDb();
  empty = await createTestDb();
  broken = await business(t, 'Key check broken', 1, ONE);
  mixed = await business(t, 'Key check mixed', 3, ONE);
  await erase(t, mixed, TWO); // a damaged or moved-in erasure
  if (broken > mixed) throw new Error('the businesses must be read in the order they were made');
  threeId = await business(three, 'Key check three', 3, TWO);
  await business(pair, 'Key check pair', 2, TWO);
  await makeTenant(empty.db, 'Key check new installation', 'AE');
}, 120_000);
afterAll(async () => {
  for (const db of [empty, pair, three, t]) await db?.dispose();
});

describe('at the start, per erasure', () => {
  it('one business with one odd erasure among good ones: it starts and alarms; an unreadable business is skipped', async () => {
    lines.length = 0;
    const { db } = wrapped({ unreadable: broken }); // the first business is skipped; the next one decides
    const start = await erasureKeyStartCheck(db, ONE, log);
    expect(start).toEqual({ fit: 3, unfit: 1, incomplete: false });
    expect(said('retention.erasure_key_unfit').sort()).toEqual(
      [
        [mixed, 'fingerprint_key_wrong', 1],
        ['platform', 'fingerprint_key_wrong', 1],
      ].sort(),
    );
    expect(said('retention.erasure_key_check_failed')).toEqual([[broken, undefined]]);
  });

  it('one business, three erasures, none fits: refuses the start, naming the setting and no value', async () => {
    const start = await erasureKeyStartCheck(three.db, ONE, log);
    expect(start).toMatchObject({ fit: 0, unfit: 3, incomplete: false });
    expect(start.refuse).toBe(
      'CRM_ERASURE_FINGERPRINT_KEY does not fit any of the erasures checked: it is not the key they were made with',
    );
  });

  it('two erasures, none fits: it starts and alarms', async () => {
    lines.length = 0;
    expect(await erasureKeyStartCheck(pair.db, ONE, log)).toEqual({ fit: 0, unfit: 2, incomplete: false });
    expect(said('retention.erasure_key_unfit')).toContainEqual(['platform', 'fingerprint_key_wrong', 2]);
  });

  it('the time limit: it starts, warns, and nothing more runs after it', async () => {
    lines.length = 0;
    const w = wrapped({ delayMs: 150 });
    const start = await erasureKeyStartCheck(w.db, fingerprintKeys(randomBytes(32)), log, { timeoutMs: 20 });
    expect(start).toEqual({ fit: 0, unfit: 0, incomplete: true });
    expect(said('retention.erasure_key_check_incomplete')).toEqual([['platform', undefined, 0]]);
    const reads = w.reads();
    await new Promise((r) => setTimeout(r, 600));
    expect(w.reads()).toBe(reads);
  });

  it('a key version that was dropped: an alarm, never a refusal; a new installation is quiet', async () => {
    lines.length = 0;
    const dropped = await erasureKeyStartCheck(t.db, fingerprintKeys(randomBytes(32), 2), log);
    expect(dropped.refuse).toBeUndefined();
    expect(said('retention.erasure_key_unfit')).toContainEqual([mixed, 'fingerprint_key_missing', 1]);
    lines.length = 0;
    expect(await erasureKeyStartCheck(empty.db, fingerprintKeys(randomBytes(32)), log)).toEqual({
      fit: 0,
      unfit: 0,
      incomplete: false,
    });
    expect(lines.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });
});

describe('every hour, per business', () => {
  it('the right key is quiet; a wrong key alarms for that business', async () => {
    lines.length = 0;
    expect(await checkErasureKey(three.db, TWO, threeId, log)).toBe('fit');
    expect(said('retention.erasure_key_unfit')).toEqual([]);
    expect(await checkErasureKey(t.db, ONE, mixed, log)).toBe('wrong');
    expect(said('retention.erasure_key_unfit')).toEqual([[mixed, 'fingerprint_key_wrong']]);
  });

  it('no line carries a key, a fingerprint or the number', () => {
    expect(raw.length).toBeGreaterThan(0);
    for (const l of raw)
      for (const v of [
        ROOT_ONE.toString('base64'),
        ROOT_TWO.toString('base64'),
        ROOT_ONE.toString('hex'),
        '500077123',
      ])
        expect(l).not.toContain(v);
  });
});

// M12-20-F2 (rights audit, M3): a wrong or changed erasure key is found at the start of the API and the worker, and by the worker
// every hour. At the start (`erasureKeyStartCheck`): a key that fits no business, or erasures that need a key version that is not
// configured, refuse the start (in production; the caller acts on `refuse`); one business that does not fit among others that do
// starts and alarms with the count; no erasures: quiet. The hourly check of one business (`checkErasureKey`): the right key is
// quiet, a configured older version still counts, a wrong key alarms for exactly that business. No line carries a key, a
// fingerprint or a number. Real PostgreSQL 18; synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkErasureKey, erasureKeyStartCheck } from '../src/app/erasure-key-check.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-05-01T08:00:00Z');
const ROOT_ONE = randomBytes(32);
const ROOT_TWO = randomBytes(32);
const ONE = fingerprintKeys(ROOT_ONE);
const TWO = fingerprintKeys(ROOT_TWO);
const PHONE = '+971500077123';
let t: TestDb;
let empty: TestDb; // a new installation: businesses, no erasure
let one: string; // erased somebody with key ONE
let two: string; // erased somebody with key TWO
let none: string; // erased nobody
const lines: { level: string; event: string; tenant_id: string; reason_code?: string; count?: number }[] = [];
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
const alarms = () =>
  lines
    .filter((l) => l.event === 'retention.erasure_key_unfit')
    .map((l) => [l.tenant_id, l.reason_code, l.level, ...(l.count === undefined ? [] : [l.count])]);

const erase = (tenantId: string, keys: typeof ONE) =>
  t.db.withTenant(tenantId, (tx) =>
    recordErasure(
      { tx, clock, actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() } },
      keys,
      { entityType: 'contact', recordId: uuidv7(), phones: [PHONE] },
    ),
  );

beforeAll(async () => {
  t = await createTestDb();
  empty = await createTestDb();
  await makeTenant(empty.db, 'Key check new installation', 'AE');
  one = (await makeTenant(t.db, 'Key check one', 'AE')).tenantId;
  two = (await makeTenant(t.db, 'Key check two', 'AE')).tenantId;
  none = (await makeTenant(t.db, 'Key check none', 'AE')).tenantId;
  await erase(one, ONE);
  await erase(two, TWO);
}, 90_000);
afterAll(async () => {
  await empty?.dispose();
  await t?.dispose();
});

describe('at the start', () => {
  it('a key that fits no business refuses the start, naming the setting and no value', async () => {
    lines.length = 0;
    const start = await erasureKeyStartCheck(t.db, fingerprintKeys(randomBytes(32)), log);
    expect(start).toMatchObject({ fit: 0, wrong: 2, incomplete: false });
    expect(start.refuse).toBe(
      'CRM_ERASURE_FINGERPRINT_KEY does not fit the erasures of any business: it is not the key they were made with',
    );
  });

  it('one business of two does not fit: it starts, and the alarm names the business and the count', async () => {
    lines.length = 0;
    const start = await erasureKeyStartCheck(t.db, ONE, log);
    expect(start).toEqual({ fit: 1, wrong: 1, incomplete: false });
    expect(alarms().sort()).toEqual(
      [
        [two, 'fingerprint_key_wrong', 'error'],
        ['platform', 'fingerprint_key_wrong', 'error', 1],
      ].sort(),
    );
  });

  it('a new installation without erasures starts quietly, whatever the key', async () => {
    lines.length = 0;
    expect(await erasureKeyStartCheck(empty.db, fingerprintKeys(randomBytes(32)), log)).toEqual({
      fit: 0,
      wrong: 0,
      incomplete: false,
    });
    expect(lines.filter((l) => l.level !== 'info' && l.level !== 'debug')).toEqual([]);
  });

  it('a key version that was dropped while erasures still need it refuses the start, naming the version', async () => {
    const start = await erasureKeyStartCheck(t.db, fingerprintKeys(ROOT_ONE, 2), log);
    expect(start.refuse).toBe(
      'CRM_ERASURE_FINGERPRINT_KEY: erasures need key version 1, which is not configured; give that version again beside the current key',
    );
    // with the old version given beside the new current one, the start goes on
    const rotated = fingerprintKeys(randomBytes(32), 2, { 1: ROOT_ONE });
    expect((await erasureKeyStartCheck(t.db, rotated, log)).refuse).toBeUndefined();
  });
});

describe('every hour, per business', () => {
  it('the right key and a business without erasures are quiet; a wrong key alarms for that business only', async () => {
    lines.length = 0;
    expect(await checkErasureKey(t.db, ONE, one, log)).toBe('fit');
    expect(await checkErasureKey(t.db, ONE, none, log)).toBe('none');
    expect(alarms()).toEqual([]);
    // the same key, read in the other business: its erasures were made with another key
    expect(await checkErasureKey(t.db, ONE, two, log)).toBe('wrong');
    expect(alarms()).toEqual([[two, 'fingerprint_key_wrong', 'error']]);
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

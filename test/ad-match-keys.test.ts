// M16-12a part 2b: `hashedKeysOf` and `matchKeysPresent` (src/modules/adresult/match-keys.ts), the ONLY function that holds a plain phone
// or e-mail, and the Pacific-midnight helper of the daily limit (src/platform/adresults/pace.ts). Real PostgreSQL 18; synthetic values.
//   * normalisation per platform with known SHA-256 vectors: Meta phone = digits with the country code and no plus, e-mail trimmed and
//     lower-case (dots kept); Google phone = E.164 with the plus, e-mail trimmed, lower-case, dots removed for Gmail-family addresses
//   * only the switched-on keys, only the primary phone and e-mail, nothing for a person who has none
//   * a number shared with other active people is returned unless one of them said no (or counts as opted out); a person's own "no"
//     is the sender's business (the last look), not this function's
//   * the answer holds hashes only: lower-case hex of 64 characters, never a plain value, whatever happens
//   * `matchKeysPresent` answers booleans only
//   * the next Pacific midnight, on both sides of the two clock changes of 2034, never a fixed offset
// Not covered: a value that cannot be normalised (the Contact module refuses to store one, so no such row can be made here).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { hashedKeysOf, matchKeysPresent } from '../src/modules/adresult/match-keys.ts';
import { addContactPoint } from '../src/modules/contact/index.ts';
import { nextPacificMidnight } from '../src/platform/adresults/pace.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { primaryPerson as person, sha256, VECTORS } from './support/ad-keys.ts';
import { ctxOf, say } from './support/ad-sharing.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-10-03T08:00:00Z');
let t: TestDb;
let root: Client;
let registry: ReturnType<typeof composeRuntime>['registry'];
beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
}, 90_000);
afterAll(async () => t?.dispose());

const rig = () => ({ t, clock, registry });
const HEX = /^[0-9a-f]{64}$/;
const keys = (
  tenantId: string,
  contactId: string,
  platform: 'meta' | 'google',
  want = { phone: true, email: true },
) => t.db.withTenant(tenantId, (tx) => hashedKeysOf(tx, contactId, platform, want));

describe('hashedKeysOf', () => {
  it('Meta: phone digits with the country code, no plus; e-mail trimmed and lower-case with its dots', async () => {
    const tn = await makeTenant(t.db, 'Keys Meta', 'AE');
    const p = await person(rig(), tn, 'Asha Keys', { phone: VECTORS.phone, email: VECTORS.gmail });
    expect(await keys(tn.tenantId, p.id, 'meta')).toEqual({
      phoneSha256: VECTORS.metaPhoneHash,
      emailSha256: VECTORS.metaGmailHash,
    });
  });

  it("Meta's own two known answers (its documentation page): the e-mail and the phone", async () => {
    const tn = await makeTenant(t.db, 'Keys Meta Page', 'AE');
    const p = await person(rig(), tn, 'Meta Page', {
      phone: VECTORS.metaPagePhone,
      email: VECTORS.metaPageEmail,
    });
    expect(await keys(tn.tenantId, p.id, 'meta')).toEqual({
      phoneSha256: VECTORS.metaPagePhoneHash,
      emailSha256: VECTORS.metaPageEmailHash,
    });
  });

  it('Meta strips neither dots nor a plus part, also not for Gmail; Google strips both, only for gmail.com and googlemail.com', async () => {
    const tn = await makeTenant(t.db, 'Keys Gmail Rules', 'AE');
    const gmail = await person(rig(), tn, 'Gmail Rules', { email: VECTORS.googlePageEmail });
    const googlemail = await person(rig(), tn, 'Googlemail Rules', { email: VECTORS.googlemailPageEmail });
    const other = await person(rig(), tn, 'Other Rules', { email: VECTORS.otherDomainEmail });
    const emailOnly = { phone: false, email: true };
    expect(await keys(tn.tenantId, gmail.id, 'meta', emailOnly), 'Meta: nothing removed').toEqual({
      emailSha256: VECTORS.metaOfGooglePageEmailHash,
    });
    expect(await keys(tn.tenantId, gmail.id, 'google', emailOnly), 'Google, gmail.com').toEqual({
      emailSha256: VECTORS.googlePageEmailHash,
    });
    expect(await keys(tn.tenantId, googlemail.id, 'google', emailOnly), 'Google, googlemail.com').toEqual({
      emailSha256: VECTORS.googlemailPageEmailHash,
    });
    expect(
      await keys(tn.tenantId, other.id, 'google', emailOnly),
      'Google, another domain keeps dots and plus',
    ).toEqual({
      emailSha256: VECTORS.otherDomainEmailHash,
    });
    expect(await keys(tn.tenantId, other.id, 'meta', emailOnly)).toEqual({
      emailSha256: sha256(VECTORS.otherDomainEmail.toLowerCase()),
    });
  });

  it('phone: Google sends E.164 with the plus, Meta digits only; the two hashes of one number differ', async () => {
    const tn = await makeTenant(t.db, 'Keys Phone Forms', 'AE');
    const p = await person(rig(), tn, 'Phone Forms', { phone: VECTORS.metaPagePhone });
    const phoneOnly = { phone: true, email: false };
    expect(await keys(tn.tenantId, p.id, 'meta', phoneOnly)).toEqual({
      phoneSha256: VECTORS.metaPagePhoneHash,
    });
    expect(await keys(tn.tenantId, p.id, 'google', phoneOnly)).toEqual({
      phoneSha256: VECTORS.googlePagePhoneHash,
    });
    expect(VECTORS.googlePagePhoneHash).not.toBe(VECTORS.metaPagePhoneHash);
  });

  it('only the keys that are switched on; nothing for a key the person does not have', async () => {
    const tn = await makeTenant(t.db, 'Keys Want', 'AE');
    const p = await person(rig(), tn, 'Want Keys', { phone: VECTORS.phone, email: VECTORS.email });
    expect(await keys(tn.tenantId, p.id, 'meta', { phone: true, email: false })).toEqual({
      phoneSha256: VECTORS.metaPhoneHash,
    });
    expect(await keys(tn.tenantId, p.id, 'meta', { phone: false, email: false })).toEqual({});
    const none = await person(rig(), tn, 'No Keys');
    expect(await keys(tn.tenantId, none.id, 'meta')).toEqual({});
  });

  it('only the primary phone and the primary e-mail', async () => {
    const tn = await makeTenant(t.db, 'Keys Primary', 'AE');
    const p = await person(rig(), tn, 'Primary Keys', { phone: VECTORS.phone, email: VECTORS.email });
    await t.db.withTenant(tn.tenantId, async (tx) => {
      const c = ctxOf(rig(), tx);
      await addContactPoint(c, p.id, { kind: 'phone', value: '+971500880002', primary: true });
      await addContactPoint(c, p.id, { kind: 'email', value: 'second.mail@example.com' });
    });
    const got = await keys(tn.tenantId, p.id, 'meta');
    expect(got.phoneSha256, 'the number that was made primary').toBe(sha256('971500880002'));
    expect(got.emailSha256, 'the first e-mail stays the primary one').toBe(VECTORS.emailHash);
  });

  it('a number shared with another active person is returned; unless that person said no, then nothing; a "yes" or no answer changes nothing', async () => {
    const tn = await makeTenant(t.db, 'Keys Shared', 'AE');
    const shared = '+971500880321';
    const a = await person(rig(), tn, 'Shared A', { phone: shared });
    const friendly = await person(rig(), tn, 'Shared Friendly', { phone: shared });
    const silent = await person(rig(), tn, 'Shared Silent', { phone: shared });
    void silent;
    await say(rig(), tn, friendly.id, 'yes');
    expect(
      await keys(tn.tenantId, a.id, 'meta', { phone: true, email: false }),
      'families share a number',
    ).toEqual({
      phoneSha256: sha256('971500880321'),
    });
    const against = await person(rig(), tn, 'Shared Against', { phone: shared });
    await say(rig(), tn, against.id, 'no');
    expect(
      await keys(tn.tenantId, a.id, 'meta', { phone: true, email: false }),
      'one holder of the number said no: the number is not sent for anybody',
    ).toEqual({});
  });

  it('an e-mail shared with a person who said no is left out the same way, and the phone of the same person is not', async () => {
    const tn = await makeTenant(t.db, 'Keys Shared Mail', 'AE');
    const a = await person(rig(), tn, 'Mail A', {
      phone: '+971500880331',
      email: 'shared.family@example.com',
    });
    const against = await person(rig(), tn, 'Mail Against', { email: 'shared.family@example.com' });
    await say(rig(), tn, against.id, 'no');
    expect(await keys(tn.tenantId, a.id, 'meta')).toEqual({ phoneSha256: sha256('971500880331') });
  });

  it('every returned value is 64 lower-case hex characters and no plain value is in the answer', async () => {
    const tn = await makeTenant(t.db, 'Keys Hex', 'AE');
    const p = await person(rig(), tn, 'Hex Keys', { phone: VECTORS.phone, email: VECTORS.email });
    for (const platform of ['meta', 'google'] as const) {
      const got = await keys(tn.tenantId, p.id, platform);
      for (const v of Object.values(got)) expect(v).toMatch(HEX);
      const text = JSON.stringify(got).toLowerCase();
      for (const plain of [VECTORS.phone, VECTORS.phone.replace('+', ''), VECTORS.email])
        expect(text.includes(plain.toLowerCase())).toBe(false);
    }
  });

  it("another business's person answers like an unknown one: no keys", async () => {
    const a = await makeTenant(t.db, 'Keys Iso A', 'AE');
    const b = await makeTenant(t.db, 'Keys Iso B', 'AE');
    const mine = await person(rig(), a, 'Iso Mine', { phone: VECTORS.phone });
    const theirs = await person(rig(), b, 'Iso Theirs', { phone: '+971500880555' });
    expect(await keys(a.tenantId, mine.id, 'meta')).toEqual({ phoneSha256: VECTORS.metaPhoneHash });
    expect(await keys(a.tenantId, theirs.id, 'meta'), "tenant A cannot read tenant B's person").toEqual({});
    expect(await keys(b.tenantId, theirs.id, 'meta')).toEqual({ phoneSha256: sha256('971500880555') });
  });
});

describe('matchKeysPresent', () => {
  it('answers booleans only: which keys the person has', async () => {
    const tn = await makeTenant(t.db, 'Keys Present', 'AE');
    const both = await person(rig(), tn, 'Both Keys', { phone: VECTORS.phone, email: VECTORS.email });
    const onlyPhone = await person(rig(), tn, 'Only Phone', { phone: '+971500880601' });
    const none = await person(rig(), tn, 'Nothing');
    const present = (id: string) => t.db.withTenant(tn.tenantId, (tx) => matchKeysPresent(tx, id));
    expect(await present(both.id)).toEqual({ phone: true, email: true });
    expect(await present(onlyPhone.id)).toEqual({ phone: true, email: false });
    expect(await present(none.id)).toEqual({ phone: false, email: false });
  });
});

describe('nextPacificMidnight', () => {
  const next = (iso: string) => nextPacificMidnight(new Date(iso)).toISOString();
  it('a winter day (UTC-8): midnight in Los Angeles is 08:00 UTC', () => {
    expect(next('2034-01-15T10:00:00Z')).toBe('2034-01-16T08:00:00.000Z');
    expect(next('2034-01-15T07:59:59Z')).toBe('2034-01-15T08:00:00.000Z');
  });
  it('a summer day (UTC-7): midnight in Los Angeles is 07:00 UTC', () => {
    expect(next('2034-07-15T10:00:00Z')).toBe('2034-07-16T07:00:00.000Z');
  });
  it('both sides of the spring change (2034-03-12): the day of the change is 23 hours long', () => {
    expect(next('2034-03-11T20:00:00Z'), 'before: midnight at UTC-8').toBe('2034-03-12T08:00:00.000Z');
    expect(next('2034-03-12T09:00:00Z'), 'after: the next midnight is at UTC-7, 23 hours later').toBe(
      '2034-03-13T07:00:00.000Z',
    );
  });
  it('both sides of the autumn change (2034-11-05): the day of the change is 25 hours long', () => {
    expect(next('2034-11-04T20:00:00Z'), 'before: midnight at UTC-7').toBe('2034-11-05T07:00:00.000Z');
    expect(next('2034-11-05T09:00:00Z'), 'after: the next midnight is at UTC-8, 25 hours later').toBe(
      '2034-11-06T08:00:00.000Z',
    );
  });
  it('mutation: at exactly midnight the next one is a day later, never now', () => {
    expect(next('2034-01-16T08:00:00Z')).toBe('2034-01-17T08:00:00.000Z');
  });
  it('the platform clock decides: the same function twice with a moving test clock gives the new day', () => {
    const c = new TestClock('2034-01-15T10:00:00Z');
    const first = nextPacificMidnight(c.now());
    c.advance(24 * 3_600_000);
    expect(nextPacificMidnight(c.now()).getTime() - first.getTime()).toBe(24 * 3_600_000);
  });
});

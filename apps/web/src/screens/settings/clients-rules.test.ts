import { describe, expect, it } from 'vitest';
import {
  checkKey,
  clientRoles,
  grantsBody,
  isolate,
  keyState,
  lockedAfter,
  personRoles,
  type Role,
  rowsOfGrants,
  sameRows,
  unclearAnswer,
  widens,
} from './clients-rules';

const b64 = (c: string, n: number) => c.repeat(n);
const ec = { kty: 'EC', crv: 'P-256', x: b64('a', 43), y: b64('b', 43) };
const role = (name: string, over: Partial<Role> = {}): Role => ({
  id: name,
  name,
  permissions: [],
  member_count: 0,
  is_system: false,
  for_programs: false,
  client_allowed: false,
  ...over,
});

// the markers are built from parts, so no file of the repository holds a private-key block
const begin = (label: string) => ['-----', 'BEGIN ', label, ' PRIVATE', ' KEY', '-----'].join('');
const body = 'c3ludGhldGljLW1hcmtlcg==';
const pemPrivate = (label: string) => `${begin(label)}\n${body}\n`;

describe('the pasted key', () => {
  it('accepts one public key and sends only its required public members: no kid, alg, use or anything else', () => {
    expect(checkKey(JSON.stringify(ec))).toEqual({ ok: true, jwk: ec });
    expect(
      checkKey(JSON.stringify({ ...ec, kid: 'k1', alg: 'ES256', use: 'sig', note: 'dropped', ext: true })),
    ).toEqual({
      ok: true,
      jwk: ec,
    });
    const okp = { kty: 'OKP', crv: 'Ed25519', x: b64('a', 43) };
    expect(checkKey(JSON.stringify(okp))).toEqual({ ok: true, jwk: okp });
    const rsa = { kty: 'RSA', n: `_${b64('a', 341)}`, e: 'AQAB' }; // 2048 bits
    expect(checkKey(JSON.stringify({ ...rsa, kid: 'x' }))).toEqual({ ok: true, jwk: rsa });
  });
  it('refuses a member of the wrong size or alphabet, so that nothing else can leave the page in it', () => {
    const bad = (over: object) => checkKey(JSON.stringify({ ...ec, ...over }));
    expect(bad({ x: b64('a', 42) })).toEqual({ ok: false, why: 'json' });
    expect(bad({ y: b64('a', 200) })).toEqual({ ok: false, why: 'json' });
    expect(bad({ x: `${b64('a', 42)}=` })).toEqual({ ok: false, why: 'json' });
    expect(bad({ x: 'a secret sentence of the right length, 43 chars' })).toEqual({ ok: false, why: 'json' });
    expect(bad({ crv: 'P-384' })).toEqual({ ok: false, why: 'type' });
    const rsaWith = (n: string) => checkKey(JSON.stringify({ kty: 'RSA', n, e: 'AQAB' }));
    expect(rsaWith(b64('a', 341))).toEqual({ ok: false, why: 'size' }); // 2047 bits
    expect(rsaWith(b64('a', 100))).toEqual({ ok: false, why: 'size' });
    expect(rsaWith(b64('_', 1368))).toEqual({ ok: false, why: 'size' }); // over 8192 bits
    expect(rsaWith(`${b64('a', 10)}!`)).toEqual({ ok: false, why: 'json' });
    expect(checkKey(JSON.stringify({ kty: 'OKP', crv: 'Ed448', x: b64('a', 76) }))).toEqual({
      ok: false,
      why: 'type',
    });
  });
  it.each(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k', 'r', 't'])(
    'refuses a key with the private member %s',
    (m) => {
      expect(checkKey(JSON.stringify({ ...ec, [m]: 'x' }))).toEqual({ ok: false, why: 'private' });
    },
  );
  it.each(['RSA', 'EC', 'OPENSSH', 'ENCRYPTED', '', 'DSA', 'PGP'])(
    'refuses a private key block labelled "%s" and one hidden next to a public key',
    (label) => {
      expect(checkKey(pemPrivate(label))).toEqual({ ok: false, why: 'private' });
      expect(checkKey(`${JSON.stringify(ec)}\n${pemPrivate(label)}`)).toEqual({ ok: false, why: 'private' });
    },
  );
  it('accepts an RSA modulus of 8192 bits written with a leading zero byte (1367 characters), and the smallest one of 2048', () => {
    const n = `AA${b64('_', 1365)}`;
    expect(n).toHaveLength(1367);
    expect(checkKey(JSON.stringify({ kty: 'RSA', n, e: 'AQAB' }))).toEqual({
      ok: true,
      jwk: { kty: 'RSA', n, e: 'AQAB' },
    });
    expect(checkKey(JSON.stringify({ kty: 'RSA', n: `_${b64('a', 341)}`, e: 'AQAB' })).ok).toBe(true);
  });
  it('refuses a private member written with single quotes or none, in text that is not JSON', () => {
    const forms = [
      `{kty:'EC', crv:'P-256', x:'${b64('a', 43)}', y:'${b64('a', 43)}', d:'${b64('a', 43)}'}`,
      `{'kty':'EC', 'd': 'x'}`,
      `{kty: EC, d: x}`,
      `{"kty":"EC",\n  d : "x"}`,
      `x\td:1`,
    ];
    for (const text of forms) expect(checkKey(text), text).toEqual({ ok: false, why: 'private' });
    // names that merely end in a private letter are not private members
    expect(checkKey(JSON.stringify({ ...ec, kid: 'x', id: 'y' })).ok).toBe(true);
  });
  it('does not call a public key private because of what its kid says; the parsed key decides for valid JSON', () => {
    for (const kid of ['client-k:1', '2026-q:4', 'a d: b', 'p:q:r', '"d":1'])
      expect(checkKey(JSON.stringify({ ...ec, kid })), kid).toEqual({ ok: true, jwk: ec });
    expect(checkKey(`{"kty":"EC", d: 'x'}`)).toEqual({ ok: false, why: 'private' }); // not JSON: loose check
    expect(checkKey(`{"d":"x","d":null,"kty":"EC"}`)).toEqual({ ok: false, why: 'private' }); // repeated name
    expect(checkKey(`{"kty":"EC","d":"secret","d":null}`)).toEqual({ ok: false, why: 'private' });
    expect(checkKey(`{"kty":"EC","\\u0064":"x"}`)).toEqual({ ok: false, why: 'private' }); // escaped name
  });
  it('refuses odd spacing, SSH2, a lone END line and a partial paste', () => {
    const dashes = (n: number) => '-'.repeat(n);
    const forms = [
      `${dashes(5)}BEGIN  RSA  PRIVATE  KEY${dashes(5)}`,
      `${dashes(5)} BEGIN PRIVATE KEY ${dashes(5)}`,
      `${dashes(4)} BEGIN SSH2 ENCRYPTED PRIVATE KEY ${dashes(4)}\n${body}`,
      `${body}\n${dashes(5)}END RSA PRIVATE KEY${dashes(5)}`,
      `${dashes(5)}END OPENSSH PRIVATE KEY${dashes(5)}`,
      `${dashes(5)}BEGIN\tEC\tPRIVATE\tKEY${dashes(5)}`,
    ];
    for (const text of forms) expect(checkKey(text), text).toEqual({ ok: false, why: 'private' });
  });
  it('does not crash on absurd nesting: a private member at the bottom is found, anything else is not a key', () => {
    const deep = (inner: string) => '['.repeat(20000) + inner + ']'.repeat(20000);
    expect(checkKey(deep('{"x":1}')).ok).toBe(false);
    expect(checkKey(deep(`{"${'d'}":1}`))).toEqual({ ok: false, why: 'private' });
    expect(checkKey('['.repeat(2_000_000)).ok).toBe(false);
  });
  it('refuses a PuTTY private key file', () => {
    expect(checkKey(`PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n`)).toEqual({
      ok: false,
      why: 'private',
    });
  });
  it('refuses every way of putting a private key beside or inside a public one', () => {
    const priv = { ...ec, d: 'x' };
    const forms = [
      `${JSON.stringify(ec)}\n${JSON.stringify(priv)}`, // two keys, one private
      JSON.stringify([ec, priv]),
      JSON.stringify({ keys: [ec, priv] }),
      JSON.stringify({ ...ec, extra: { nested: { d: 'x' } } }), // nested in another member
      JSON.stringify({ ...ec, extra: [{ q: 'x' }] }),
      `${JSON.stringify(ec)} ${JSON.stringify(ec)} "d": "x"`, // not valid JSON, still names a private member
    ];
    for (const text of forms) expect(checkKey(text), text).toEqual({ ok: false, why: 'private' });
  });
  it('gives a public key in PEM form its own answer, and refuses the rest of what is not one key', () => {
    expect(checkKey(`${['-----', 'BEGIN PUBLIC', ' KEY', '-----'].join('')}\n${body}\n`)).toEqual({
      ok: false,
      why: 'pem',
    });
    expect(checkKey('  ')).toEqual({ ok: false, why: 'empty' });
    expect(checkKey('not json')).toEqual({ ok: false, why: 'json' });
    expect(checkKey('[1]')).toEqual({ ok: false, why: 'json' });
    expect(checkKey(JSON.stringify({ keys: [ec] }))).toEqual({ ok: false, why: 'list' });
    expect(checkKey(JSON.stringify({ kty: 'oct' }))).toEqual({ ok: false, why: 'type' });
    expect(checkKey(JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'aaaa' }))).toEqual({
      ok: false,
      why: 'json',
    });
  });
});

describe('the roles offered', () => {
  const all = [
    role('Doctor'),
    role('Reports', { client_allowed: true }),
    role('Partner program', { client_allowed: true, for_programs: true }),
  ];
  it('offers a client only the roles the API accepts, the program role first', () => {
    expect(clientRoles(all).map((r) => r.name)).toEqual(['Partner program', 'Reports']);
  });
  it('never offers the program role to a person', () => {
    expect(personRoles(all).map((r) => r.name)).toEqual(['Doctor', 'Reports']);
  });
});

describe('the key state', () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  const one = { public_key_thumbprint: 'a', previous_key_thumbprint: null, previous_key_expires_at: null };
  it('is one key, an overlap while the old key still works, and none without a key', () => {
    expect(keyState(one, now)).toBe('one');
    expect(keyState({ ...one, public_key_thumbprint: null }, now)).toBe('none');
    const old = { ...one, previous_key_thumbprint: 'b' };
    expect(keyState({ ...old, previous_key_expires_at: '2030-01-02T00:00:00Z' }, now)).toBe('overlap');
    expect(keyState({ ...old, previous_key_expires_at: '2029-12-31T00:00:00Z' }, now)).toBe('one');
  });
});

const grant = (role_id: string, scope_type: string, location_id: string | null = null) =>
  ({ role_id, role_name: role_id, scope_type, location_id, expires_at: null }) as Parameters<
    typeof rowsOfGrants
  >[0][number];

describe('the rows of Change roles', () => {
  it('reads a client’s roles into rows, and nothing it cannot read', () => {
    expect(rowsOfGrants([grant('a', 'tenant'), grant('b', 'location', 'L1')])).toEqual([
      { uid: 'saved-0', role: 'a', where: 'tenant' },
      { uid: 'saved-1', role: 'b', where: 'L1' },
    ]);
    expect(rowsOfGrants([grant('a', 'treating_doctor')])).toBeNull();
    expect(rowsOfGrants([grant('a', 'location')])).toBeNull();
  });
  it('sends the complete set, never a role without a place, never the same role twice, never a treating-doctor place', () => {
    const row = (role: string, where: string, uid = role + where) => ({ uid, role, where });
    expect(grantsBody([row('a', 'tenant'), row('b', 'L1')])).toEqual({
      body: [
        { role_id: 'a', scope_type: 'tenant' },
        { role_id: 'b', scope_type: 'location', location_id: 'L1' },
      ],
    });
    expect(grantsBody([])).toEqual({ body: [] });
    expect(grantsBody([row('a', '', 'x')])).toEqual({ problem: 'place', uid: 'x' });
    expect(grantsBody([row('a', 'L1', '1'), row('a', 'L1', '2')])).toEqual({ problem: 'twice' });
    expect(grantsBody([row('a', 'treating_doctor')])).toEqual({ problem: 'pick' });
  });
  it('says when the new set gives more than the client has', () => {
    const row = (role: string, where: string) => ({ uid: role + where, role, where });
    const limited = [row('a', 'L1')];
    expect(widens(limited, limited)).toBe(false);
    expect(widens(limited, [row('a', 'L1'), row('a', 'tenant')])).toBe(true);
    expect(widens(limited, [row('a', 'L1'), row('b', 'L2')])).toBe(true);
    expect(widens([row('a', 'tenant')], [row('a', 'tenant'), row('b', 'L2')])).toBe(true);
    expect(widens([], [row('a', 'L1')])).toBe(false);
    expect(widens([], [row('a', 'tenant')])).toBe(true);
    expect(widens(limited, [])).toBe(false);
  });
});

describe('a date in a sentence', () => {
  it('is isolated, so a right-to-left sentence keeps it in one piece', () => {
    expect(isolate('12 Mar')).toBe('\u206812 Mar\u2069');
  });
});

describe('the same roles in the same places', () => {
  const row = (role: string, where: string, uid = role + where) => ({ uid, role, where });
  it('ignores the order and the ids of the rows, and sees a role, a place or a count that differs', () => {
    expect(
      sameRows([row('a', 'L1', 'x'), row('b', 'tenant')], [row('b', 'tenant', 'y'), row('a', 'L1', 'z')]),
    ).toBe(true);
    expect(sameRows([row('a', 'L1')], [row('a', 'L2')])).toBe(false);
    expect(sameRows([row('a', 'L1')], [row('a', 'L1'), row('b', 'L1')])).toBe(false);
    expect(sameRows([], [])).toBe(true);
  });
});

describe('the lock after an unclear answer', () => {
  it('is lifted only by a clear answer: the start of a retry and a second unclear answer keep it', () => {
    expect(lockedAfter(false, 'start')).toBe(false);
    expect(lockedAfter(false, 'unclear')).toBe(true);
    expect(lockedAfter(true, 'start')).toBe(true); // a retry is under way: still locked
    expect(lockedAfter(true, 'unclear')).toBe(true); // and it ended unclear again
    expect(lockedAfter(true, 'clear')).toBe(false);
  });
  it('calls a server failure and "still being handled" unclear, and nothing else', () => {
    expect(unclearAnswer(500)).toBe(true);
    expect(unclearAnswer(503)).toBe(true);
    expect(unclearAnswer(409, 'request_in_progress')).toBe(true);
    expect(unclearAnswer(409, 'precondition_failed')).toBe(false);
    expect(unclearAnswer(400, 'validation_failed')).toBe(false);
    expect(unclearAnswer(201)).toBe(false);
  });
});

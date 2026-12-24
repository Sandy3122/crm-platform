// M16-05 part 05a (migration 000086): the rules the DATABASE enforces for lead sources, each tried with the wrong row on purpose
// and with the right one beside it (so no refusal is "the table was empty"). Real PostgreSQL 18; rows are written as the owner
// role (to see which check or key refuses) or as the application role (to see a grant). Written before the code from the plan
// ("CHANGES AFTER THE PLAN CHECK" M2, M3, M4 and migration steps 2 to 5). Synthetic data only.
//   M2  platform.webhook_key: at most one owner; a current key has an owner; a source key is v1 without a public key; one current
//       key per source; the endpoint bind needs no source, the source bind needs no endpoint.
//   M3  form_field_map and unmapped_answer: exactly one of three owners; for a source form_id is its id.
//   M4  inbound.inbox: a lead_webhook entry is never processed without an outcome (no exception for history rows).
// The tests of the outgoing webhooks (webhook-endpoints.test.ts, webhook-endpoint-rules.test.ts, proofs/a1-m12-webhooks.test.ts)
// stay as they are and must stay green: that is the proof that the endpoint side of the key table did not move.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addSource, insertText, keyText, outcome, publicId } from './support/lead-source.ts';
import { registerClient } from './support/service-client.ts';

const FAR = new Date('2026-12-25T09:00:00Z');
const AT = `'2026-12-24T09:00:00Z'`;
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let tenantId: string;
let loc: string;
let endpoint: string;
let hostedForm: string;
let seq = 0;

const source = async () => (await addSource(root, tenantId, loc, { tag: `r${++seq}`, status: 'paused' })).id;
const check = async (text: string) => expect((await outcome(root, text)).code, text).toBe('23514');
const fine = async (text: string) =>
  expect(await outcome(root, text), text).toEqual({ code: 'ok', constraint: '' });
const run = (text: string) => t.db.withTenant(tenantId, (tx) => sql.raw(text).execute(tx.db));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  const tenant = await makeTenant(t.db, 'Lead Source Rules One', 'AE');
  tenantId = tenant.tenantId;
  loc = tenant.locationIds[0] as string;
  const client = await registerClient(t.db, tenant);
  endpoint = uuidv7();
  await root.query(
    `insert into platform.webhook_endpoint
       (tenant_id, id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
     values ('${tenantId}', '${endpoint}', '${client.id}', 'n', 'https://a.example.com/', 'a.example.com', 'v2a', ${AT}, ${AT}, ${AT})`,
  );
  hostedForm = await t.db.withTenant(tenantId, (tx) =>
    createHostedForm(tx, { formKey: publicId('rulesform'), allowedOrigins: ['https://rules.example.com'] }),
  );
}, 120_000);
afterAll(async () => t?.dispose());

describe('M2: the keys table', () => {
  it('a key with two owners is refused; one owner is fine, whichever it is', async () => {
    const s = await source();
    await check(keyText(tenantId, { endpoint, source: s, scheme: 'v1', retireAt: FAR }));
    await check(keyText(tenantId, { endpoint, source: s, scheme: 'v1', retireAt: null }));
    await fine(keyText(tenantId, { endpoint, scheme: 'v2a', retireAt: FAR }));
    await fine(keyText(tenantId, { source: s, scheme: 'v1', retireAt: null }));
  });

  it('a current key without an owner is refused; a reserved key (no owner, an end time) is fine', async () => {
    await check(keyText(tenantId, { scheme: 'v1', retireAt: null }));
    await check(keyText(tenantId, { scheme: 'v2a', retireAt: null }));
    await fine(keyText(tenantId, { scheme: 'v1', retireAt: FAR }));
    await fine(keyText(tenantId, { scheme: 'v2a', retireAt: FAR }));
  });

  it('a key of a source is v1 and has no public key: a v2a key and a v1 key with a public key are refused', async () => {
    const s = await source();
    await check(keyText(tenantId, { source: s, scheme: 'v2a' }));
    await check(keyText(tenantId, { source: s, scheme: 'v2a', retireAt: FAR }));
    await check(keyText(tenantId, { source: s, scheme: 'v1', publicKey: `whpk_${'B'.repeat(43)}=` }));
    await fine(keyText(tenantId, { source: s, scheme: 'v1' }));
  });

  it('a source has one current key; a replaced key (an end time) may sit beside it; another source has its own', async () => {
    const s = await source();
    const other = await source();
    await fine(keyText(tenantId, { source: s }));
    expect((await outcome(root, keyText(tenantId, { source: s }))).code).toBe('23505');
    await fine(keyText(tenantId, { source: s, retireAt: FAR }));
    await fine(keyText(tenantId, { source: s, retireAt: FAR }));
    await fine(keyText(tenantId, { source: other }));
  });

  it('two binds of two reserved keys to the same source at the same moment: one wins, one is refused (23505), every time', async () => {
    for (let round = 0; round < 8; round++) {
      const s = await source();
      const [one, two] = [uuidv7(), uuidv7()];
      for (const id of [one, two]) await fine(keyText(tenantId, { id, scheme: 'v1', retireAt: FAR }));
      const bind = (id: string) =>
        t.db.withTenant(tenantId, async (tx) => {
          await sql
            .raw(
              `update platform.webhook_key set lead_source_id = '${s}', retire_at = null where id = '${id}'`,
            )
            .execute(tx.db);
          // hold the transaction open a moment so both really overlap
          await new Promise((r) => setTimeout(r, 40));
        });
      const results = await Promise.allSettled([bind(one), bind(two)]);
      expect(
        results.filter((r) => r.status === 'fulfilled'),
        `round ${round}`,
      ).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect((lost.reason as { code?: string }).code, `round ${round}`).toBe('23505');
      const current = await root.query(
        'select count(*)::int as n from platform.webhook_key where tenant_id = $1 and lead_source_id = $2 and retire_at is null',
        [tenantId, s],
      );
      expect(current.rows[0].n).toBe(1);
    }
  });

  it('the endpoint bind needs a key with no source, and the source bind a key with no endpoint (a key never gets a second owner by an update)', async () => {
    const s = await source();
    const forEndpoint = uuidv7();
    const forSource = uuidv7();
    await fine(keyText(tenantId, { id: forEndpoint, source: s, scheme: 'v1', retireAt: FAR }));
    await check(`update platform.webhook_key set endpoint_id = '${endpoint}' where id = '${forEndpoint}'`);
    await fine(keyText(tenantId, { id: forSource, endpoint, scheme: 'v2a', retireAt: FAR }));
    await check(
      `update platform.webhook_key set lead_source_id = '${s}', retire_at = null where id = '${forSource}'`,
    );
    // control: a reserved key (no owner) takes either one
    const reserved = uuidv7();
    await fine(keyText(tenantId, { id: reserved, scheme: 'v1', retireAt: FAR }));
    await fine(
      `update platform.webhook_key set lead_source_id = '${await source()}', retire_at = null where id = '${reserved}'`,
    );
  });
});

describe('M3: the field map and the unmapped answers of a source', () => {
  const map = (o: Record<string, unknown>) =>
    insertText('inbound.form_field_map', {
      tenant_id: tenantId,
      id: uuidv7(),
      field_key: 'email',
      kind: 'contact',
      target: { field: 'email' },
      ...o,
    });
  const entry = async (s: string) => {
    const id = uuidv7();
    await fine(
      insertText('inbound.inbox', {
        tenant_id: tenantId,
        id,
        lead_source_id: s,
        system: 'lead_webhook',
        vendor_event_id: `m3-${id}`,
        event_type: 'lead',
        source: 'webhook',
      }),
    );
    return id;
  };
  const answer = (o: Record<string, unknown>) =>
    insertText('inbound.unmapped_answer', {
      tenant_id: tenantId,
      id: uuidv7(),
      field_key: 'note',
      reason: 'no_mapping',
      ...o,
    });

  it('a map of a source has the source\u2019s id as its form_id; another form_id, no owner, or two owners are refused', async () => {
    const s = await source();
    const other = await source();
    await fine(map({ lead_source_id: s, form_id: s }));
    await check(map({ lead_source_id: s, form_id: other, field_key: 'phone' }));
    await check(map({ lead_source_id: s, form_id: 'form-a', field_key: 'phone' }));
    await check(map({ form_id: s, field_key: 'phone' }));
    await check(map({ lead_source_id: s, hosted_form_id: hostedForm, form_id: s, field_key: 'phone' }));
    // a map of a hosted form is as it was: any form_id, no source
    await fine(map({ hosted_form_id: hostedForm, form_id: 'form-a' }));
  });

  it('a map of a source can be of the new kind `visit`; one field of one source is one row', async () => {
    const s = await source();
    await fine(
      map({ lead_source_id: s, form_id: s, field_key: 'page.url', kind: 'visit', target: { to: 'page' } }),
    );
    expect(
      (await outcome(root, map({ lead_source_id: s, form_id: s, field_key: 'page.url', kind: 'ignore' })))
        .code,
    ).toBe('23505');
    await check(map({ lead_source_id: s, form_id: s, field_key: 'x', kind: 'nonsense' }));
  });

  it('an unmapped answer of a source: form_id is the source\u2019s id, exactly one owner', async () => {
    const s = await source();
    const other = await source();
    const e = await entry(s);
    await fine(answer({ lead_source_id: s, form_id: s, inbox_id: e }));
    await check(answer({ lead_source_id: s, form_id: other, inbox_id: e, field_key: 'b' }));
    await check(answer({ form_id: s, inbox_id: e, field_key: 'c' }));
    await check(
      answer({ lead_source_id: s, hosted_form_id: hostedForm, form_id: s, inbox_id: e, field_key: 'd' }),
    );
  });
});

describe('M4: an entry of a lead source is never processed without an outcome', () => {
  const entryText = (o: Record<string, unknown>) => {
    const id = (o.id as string | undefined) ?? uuidv7();
    return insertText('inbound.inbox', {
      tenant_id: tenantId,
      id,
      system: 'lead_webhook',
      vendor_event_id: `m4-${id}`,
      event_type: 'lead',
      source: 'webhook',
      ...o,
    });
  };
  const processed = { processed: true, processed_at: new Date('2026-12-24T09:00:00Z') };

  it('the entry has exactly one owner, and the owner and the system agree', async () => {
    const s = await source();
    await fine(entryText({ lead_source_id: s }));
    await check(entryText({})); // the system without its source
    await check(entryText({ lead_source_id: s, hosted_form_id: hostedForm }));
    // two owners that every older check lets through: only the new rule (exactly one of three) refuses it
    await check(
      entryText({
        lead_source_id: s,
        hosted_form_id: hostedForm,
        system: 'hosted_form',
        source: 'hosted_form',
      }),
    );
    await check(entryText({ lead_source_id: s, system: 'hosted_form', source: 'hosted_form' }));
    await check(entryText({ lead_source_id: s, system: 'meta_leadgen' }));
    await check(entryText({ hosted_form_id: hostedForm, system: 'lead_webhook', source: 'hosted_form' }));
    // the old shapes still work
    await fine(entryText({ hosted_form_id: hostedForm, system: 'hosted_form', source: 'hosted_form' }));
  });

  it('processed without an outcome is refused, whatever the way in: a new row, a history row, an update of an old worker', async () => {
    const s = await source();
    await check(entryText({ lead_source_id: s, ...processed }));
    await check(
      entryText({ lead_source_id: s, ...processed, event_type: 'history', vendor_event_id: 'history:x' }),
    );
    const open = uuidv7();
    await fine(entryText({ id: open, lead_source_id: s }));
    // the old worker: it marks the entry processed and sets no outcome (the application role, the columns it may write)
    await expect(
      run(`update inbound.inbox set processed = true, processed_at = now() where id = '${open}'`),
    ).rejects.toMatchObject({ code: '23514' });
    expect(
      (await root.query('select processed from inbound.inbox where id = $1', [open])).rows[0].processed,
    ).toBe(false);
    // the new worker: done and its outcome in one statement, each of the three outcomes
    for (const lead_outcome of ['created', 'erased', 'dismissed']) {
      const id = uuidv7();
      await fine(entryText({ id, lead_source_id: s }));
      await run(
        `update inbound.inbox set processed = true, processed_at = now(), lead_outcome = '${lead_outcome}' where id = '${id}'`,
      );
      expect(
        (await root.query('select processed, lead_outcome from inbound.inbox where id = $1', [id])).rows[0],
      ).toEqual({
        processed: true,
        lead_outcome,
      });
    }
    await check(entryText({ lead_source_id: s, ...processed, lead_outcome: 'maybe' }));
    await fine(entryText({ lead_source_id: s, ...processed, lead_outcome: 'dismissed' }));
  });

  it('the rule is for lead_webhook only: other systems still close an entry without an outcome (history rows, Meta entries of old rows)', async () => {
    await fine(
      entryText({
        hosted_form_id: hostedForm,
        system: 'hosted_form',
        source: 'hosted_form',
        ...processed,
      }),
    );
  });

  it('one entry per system and vendor id (the existing key): a repeat is refused (23505), another vendor id is another entry', async () => {
    const s = await source();
    const first = { lead_source_id: s, vendor_event_id: 'same-id' };
    await fine(entryText(first));
    expect((await outcome(root, entryText(first))).code).toBe('23505');
    await fine(entryText({ lead_source_id: s, vendor_event_id: 'other-id' }));
  });
});

describe('the answers of a delivery are stored byte for byte beside its entry (migration step 4)', () => {
  const entry = async () => {
    const id = uuidv7();
    await fine(
      insertText('inbound.inbox', {
        tenant_id: tenantId,
        id,
        lead_source_id: await source(),
        system: 'lead_webhook',
        vendor_event_id: `hs-${id}`,
        event_type: 'lead',
        source: 'webhook',
      }),
    );
    return id;
  };
  const body = (id: string, o: Record<string, unknown>) =>
    insertText('inbound.hosted_submission', { tenant_id: tenantId, inbox_id: id, ...o });

  it('exactly one of answers and raw_body; raw_body up to 65,536 bytes of any byte; a form submission is as it was', async () => {
    await fine(
      body(await entry(), { raw_body: Buffer.from([0, 255, 128, 10]), content_type: 'application/json' }),
    );
    await fine(body(await entry(), { raw_body: Buffer.alloc(65_536, 7), content_type: 'text/plain' }));
    await check(body(await entry(), { raw_body: Buffer.alloc(65_537, 7), content_type: 'text/plain' }));
    await check(body(await entry(), { content_type: 'application/json' })); // neither
    await check(
      body(await entry(), {
        answers: { a: 'b' },
        raw_body: Buffer.from('x'),
        content_type: 'application/json',
      }),
    ); // both
    await fine(body(await entry(), { answers: { a: 'b' } }));
  });
});

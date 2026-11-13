// M1 exit contract matrix (M1-21: "Contract tests include merged 301/409 and erased 410"). Fills the HTTP cells that
// no other API test asserted: a merged Contact answers 409 `record_merged` on every write that names it, an erased
// Contact answers 410 `record_erased` (PADR-013, 029), on the merge, hold, erasure, referrer, conversation-link,
// company-unlink routes and on the write routes of an erased Contact's own records (Inquiry attendee link, tasks,
// Deals). Every call asserts the exact status AND the problem code in the body, and the Problem schema of
// api/openapi.yaml. Each describe also runs the same call against a live Contact, so a refusal cannot be a route that
// is simply unreachable or a body that is simply wrong.
//
// Not covered here (other files): the GET 301 redirect (contact-merge-api, task-api, conversation-api and others), the
// 404 after the 35-day lag (every module's erasure-lag test), another tenant's records (isolation tests per module),
// GET /v1/contacts/{id}/companies and GET /v1/contacts/{id}/retention-holds.
//
// What breaks each cell (the mutation each describe is meant to catch): taking the erased / merged check out of the
// code path that reads the Contact (`getContact` and the `seen` / `visible` helpers of each module) lets the call
// through to a 2xx, a 404 or a 500 instead of the 409 / 410 asserted below.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  companyErasureHook,
  companyMergeMover,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../src/modules/company/index.ts';
import {
  contactErasureKind,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import {
  conversationErasureHook,
  conversationMergeMover,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import {
  dealErasureHook,
  dealMergeMover,
  registerDealPermissions,
  registerDealRoutes,
} from '../src/modules/deal/index.ts';
import {
  inquiryErasureHook,
  makeInquiryMergeMover,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import {
  registerTaskPermissions,
  registerTaskRoutes,
  taskErasureHook,
  taskMergeMover,
} from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { createReporting, createReportingRegistry, reportingImpls } from '../src/platform/reporting/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let manager: string;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerDealPermissions(
  registerTaskPermissions(
    registerConversationPermissions(
      registerInquiryPermissions(
        registerCompanyPermissions(registerContactPermissions(platformPermissions())),
      ),
    ),
  ),
);
const ALL = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'retention.manage',
  'retention_hold.view',
  'companies.view',
  'companies.manage',
  'inquiries.view',
  'inquiries.manage',
  'inquiry_settings.manage',
  'tasks.view',
  'tasks.manage',
  'conversations.view',
  'conversations.manage',
  'deals.view',
  'deals.manage',
];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validateProblem = (value: unknown) => {
  const v = ajv.compile({ ...spec.components.schemas.Problem, components: spec.components });
  if (!v(value)) throw new Error(`Problem: ${JSON.stringify(v.errors)}`);
};

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  const reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      // the same wiring as src/app/compose.ts: every module's routes, movers and erasure hooks
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerCompanyRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
      registerTaskRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerConversationRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerDealRoutes(server.app, server.pipeline, { clock, registry, permissions } as never);
      registerMergeRoutes(server.app, server.pipeline, {
        clock,
        registry,
        mergeMovers: [
          companyMergeMover,
          dealMergeMover,
          makeInquiryMergeMover({ bus, reporting }),
          taskMergeMover,
          conversationMergeMover,
        ],
      });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [
          companyErasureHook,
          inquiryErasureHook,
          taskErasureHook,
          conversationErasureHook,
          dealErasureHook,
        ],
        bus,
        reporting,
      } as never);
    },
  });
  A = await makeTenant(t.db, 'Exit Contract A', 'AE');
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- helpers -------------------------------------------------------------------------------------------------

const url = (path: string) => `${api.base}${path}`;
const send = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  fetch(url(path), {
    method,
    ...withSession(manager, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const post = (path: string, body: unknown = {}) => send('POST', path, body);
const patch = (path: string, body: unknown, version = 1) =>
  send('PATCH', path, body, { 'if-match': `"${version}"` });
const del = (path: string) => send('DELETE', path);

/** Asserts the exact status AND the problem code in the body, and the contract's Problem schema. */
async function refused(res: Response, status: number, code: string, label: string) {
  const text = await res.text();
  let body: { code?: string };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${label}: answered ${res.status} with a body that is not JSON: ${text.slice(0, 200)}`);
  }
  expect({ label, status: res.status, code: body.code }).toEqual({ label, status: status, code });
  validateProblem(body);
}
const MERGED = (res: Response, label: string) => refused(res, 409, 'record_merged', label);
const ERASED = (res: Response, label: string) => refused(res, 410, 'record_erased', label);

const contact = async (name: string) => {
  const res = await post('/v1/contacts', { name, location_id: A.locationIds[0] });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
/** Merges `loser` into `survivor` through the real propose and confirm routes. */
async function mergeInto(loser: string, survivor: string): Promise<void> {
  const prop = await post('/v1/contact-merges', { loser_id: loser, survivor_id: survivor });
  expect(prop.status).toBe(201);
  const id = (await prop.json()).id as string;
  expect((await post(`/v1/contact-merges/${id}/confirm`)).status).toBe(200);
}
/** A Contact merged into a fresh survivor; returns the old (loser) id. */
const mergedContact = async (name: string) => {
  const loser = await contact(`${name} Dup`);
  await mergeInto(loser, await contact(`${name} Keep`));
  return loser;
};
/** A Contact erased through the real erasure route. */
const erasedContact = async (name: string) => {
  const id = await contact(name);
  expect((await post(`/v1/contacts/${id}/erasure`)).status).toBe(202);
  return id;
};
const inquiryOf = async (contactId: string) => {
  const res = await post('/v1/inquiries', { contact_id: contactId, location_id: A.locationIds[0] });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const taskOf = async (contactId: string) => {
  const res = await post('/v1/tasks', { type_code: 'follow_up', contact_id: contactId });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const dealOf = async (inquiryId: string) => {
  const res = await post('/v1/deals', { inquiry_id: inquiryId, amount_minor: 300_000, currency: 'AED' });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const proposal = async (loser: string, survivor: string) => {
  const res = await post('/v1/contact-merges', { loser_id: loser, survivor_id: survivor });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};

// ---- 1. contact merges ---------------------------------------------------------------------------------------

describe('POST /v1/contact-merges and its confirm', () => {
  it('an erased loser answers 410 record_erased; an erased survivor 410 record_erased', async () => {
    // removing the erased check from the merge proposal lets a tombstone be proposed (201) or answers 404/500
    const live = await contact('Merge Live Keep');
    const gone = await erasedContact('Merge Erased Loser');
    await ERASED(await post('/v1/contact-merges', { loser_id: gone, survivor_id: live }), 'erased loser');
    const goneSurvivor = await erasedContact('Merge Erased Survivor');
    const dup = await contact('Merge Live Dup');
    await ERASED(
      await post('/v1/contact-merges', { loser_id: dup, survivor_id: goneSurvivor }),
      'erased survivor',
    );
    // control: the same live pair is accepted, so the 410 above comes from the erasure and not from the body
    expect((await post('/v1/contact-merges', { loser_id: dup, survivor_id: live })).status).toBe(201);
  });

  it('a merged loser answers 409 record_merged; a merged survivor 409 record_merged', async () => {
    // removing the merged check lets a merge be proposed on an id that already redirects (201 instead of 409)
    const oldId = await mergedContact('Merge Twice');
    const live = await contact('Merge Twice Live');
    await MERGED(await post('/v1/contact-merges', { loser_id: oldId, survivor_id: live }), 'merged loser');
    const other = await contact('Merge Twice Other');
    await MERGED(
      await post('/v1/contact-merges', { loser_id: other, survivor_id: oldId }),
      'merged survivor',
    );
    expect((await post('/v1/contact-merges', { loser_id: other, survivor_id: live })).status).toBe(201);
  });

  // The contract text for confirm says "409 record_merged or 410 when a Contact changed state since the proposal", but
  // through the routes that state is unreachable: erasing or merging a Contact closes every open proposal that names it
  // (status `superseded`), so confirm answers 409 `merge_not_open`. Asserted as it really is; reported as a finding.
  it('confirm after the loser was erased since the proposal answers 409 merge_not_open and the survivor stays live', async () => {
    // removing the "close open proposals" step of the erasure lets the confirm run on a tombstone or answer 410/500
    const loser = await contact('Confirm Loser Erased');
    const survivor = await contact('Confirm Loser Erased Keep');
    const id = await proposal(loser, survivor);
    expect((await post(`/v1/contacts/${loser}/erasure`)).status).toBe(202);
    await refused(
      await post(`/v1/contact-merges/${id}/confirm`),
      409,
      'merge_not_open',
      'confirm, loser erased',
    );
    expect((await send('GET', `/v1/contacts/${survivor}`)).status).toBe(200);
  });

  it('confirm after the survivor was erased since the proposal answers 409 merge_not_open and the loser stays live', async () => {
    const loser = await contact('Confirm Survivor Erased Dup');
    const survivor = await contact('Confirm Survivor Erased');
    const id = await proposal(loser, survivor);
    expect((await post(`/v1/contacts/${survivor}/erasure`)).status).toBe(202);
    await refused(
      await post(`/v1/contact-merges/${id}/confirm`),
      409,
      'merge_not_open',
      'confirm, survivor erased',
    );
    expect((await send('GET', `/v1/contacts/${loser}`)).status).toBe(200);
  });

  it('confirm after the survivor was merged elsewhere since the proposal answers 409 merge_not_open and the loser stays live', async () => {
    // (a loser merged elsewhere cannot be set up through the routes: a second proposal for the same loser is refused
    // with merge_already_proposed, and the only way to merge it is to confirm the first, which the existing
    // contact-merge-api test covers as the second confirm answering merge_not_open)
    const loser = await contact('Confirm Survivor Merged Dup');
    const survivor = await contact('Confirm Survivor Merged');
    const elsewhere = await contact('Confirm Survivor Merged Elsewhere');
    const id = await proposal(loser, survivor);
    await mergeInto(survivor, elsewhere);
    await refused(
      await post(`/v1/contact-merges/${id}/confirm`),
      409,
      'merge_not_open',
      'confirm, survivor merged elsewhere',
    );
    expect((await send('GET', `/v1/contacts/${loser}`)).status).toBe(200);
  });
});

// ---- 2. retention hold and release ---------------------------------------------------------------------------

describe('POST /v1/contacts/{id}/retention-hold and /release', () => {
  const HOLD = { reason: 'legal_request', review_on: '2027-06-01' };

  it('on a merged Contact both answer 409 record_merged', async () => {
    // removing the merged check from the hold commands places a hold on a redirected id (201 / 200)
    const oldId = await mergedContact('Hold Merged');
    await MERGED(await post(`/v1/contacts/${oldId}/retention-hold`, HOLD), 'hold on merged');
    await MERGED(
      await post(`/v1/contacts/${oldId}/retention-hold/release`, { reason: 'resolved' }),
      'release on merged',
    );
  });

  it('on an erased Contact both answer 410 record_erased', async () => {
    // removing the erased check places a hold on a tombstone, which would then block nothing and be listed forever
    const gone = await erasedContact('Hold Erased');
    await ERASED(await post(`/v1/contacts/${gone}/retention-hold`, HOLD), 'hold on erased');
    await ERASED(
      await post(`/v1/contacts/${gone}/retention-hold/release`, { reason: 'resolved' }),
      'release on erased',
    );
  });

  it('the hold history of an erased Contact answers 410 record_erased (GET)', async () => {
    // the list is keyed by a Contact like every other list: removing the check lists a tombstone's history (200)
    const gone = await erasedContact('Hold History Erased');
    await ERASED(await send('GET', `/v1/contacts/${gone}/retention-holds`), 'hold history of erased');
    const live = await contact('Hold History Live');
    expect((await send('GET', `/v1/contacts/${live}/retention-holds`)).status).toBe(200);
  });

  it('control: a live Contact takes a hold (201) and releases it (200)', async () => {
    const live = await contact('Hold Live');
    expect((await post(`/v1/contacts/${live}/retention-hold`, HOLD)).status).toBe(201);
    expect((await post(`/v1/contacts/${live}/retention-hold/release`, { reason: 'resolved' })).status).toBe(
      200,
    );
  });
});

// ---- 3. erasure of a merged Contact --------------------------------------------------------------------------

describe('POST /v1/contacts/{id}/erasure', () => {
  it('on a merged Contact answers 409 record_merged and erases nothing', async () => {
    // removing the merged check erases the old id (202) and leaves the survivor's data in doubt
    const oldId = await mergedContact('Erase Merged');
    await MERGED(await post(`/v1/contacts/${oldId}/erasure`), 'erasure of merged');
    expect((await send('GET', `/v1/contacts/${oldId}`)).status).toBe(301); // still a redirect, not a tombstone
  });
});

// ---- 4. referrers --------------------------------------------------------------------------------------------

describe('POST /v1/referrers', () => {
  it('a merged contact_id answers 409 record_merged; an erased one 410 record_erased; a live one 201', async () => {
    // removing the check makes a redirected or erased Contact a Referrer (201)
    await MERGED(
      await post('/v1/referrers', { contact_id: await mergedContact('Referrer Merged') }),
      'merged',
    );
    await ERASED(
      await post('/v1/referrers', { contact_id: await erasedContact('Referrer Erased') }),
      'erased',
    );
    expect((await post('/v1/referrers', { contact_id: await contact('Referrer Live') })).status).toBe(201);
  });
});

// ---- 5. conversation link ------------------------------------------------------------------------------------

describe('PATCH /v1/conversations/{id} linking a Contact', () => {
  const unlinked = async () => {
    const res = await post('/v1/conversations', { channel: 'sms', location_id: A.locationIds[0] });
    expect(res.status).toBe(201);
    return (await res.json()).id as string;
  };

  it('a merged contact_id answers 409 record_merged; an erased one 410 record_erased', async () => {
    // removing the check links a thread to a redirected or erased Contact (200)
    const conv = await unlinked();
    await MERGED(
      await patch(`/v1/conversations/${conv}`, { contact_id: await mergedContact('Link Merged') }),
      'link merged',
    );
    await ERASED(
      await patch(`/v1/conversations/${conv}`, { contact_id: await erasedContact('Link Erased') }),
      'link erased',
    );
    // neither refusal linked anything: a live Contact still links the same thread at version 1
    const live = await contact('Link Live');
    expect((await patch(`/v1/conversations/${conv}`, { contact_id: live })).status).toBe(200);
  });
});

// ---- 6. records of an erased Contact -------------------------------------------------------------------------

describe('write routes on the records of an erased Contact answer 410 record_erased', () => {
  it('POST /v1/inquiries/{id}/attendee-links', async () => {
    // removing the erased check on the Inquiry's Contact lets the call go on to the attendee lookup (404) or link it
    const body = { booking_attendee_id: uuidv7(), method: 'exact' };
    const live = await inquiryOf(await contact('Attendee Live'));
    const control = await post(`/v1/inquiries/${live}/attendee-links`, body);
    expect(control.status, 'a live Inquiry reaches the attendee lookup').not.toBe(410);
    const gone = await contact('Attendee Erased');
    const id = await inquiryOf(gone);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await ERASED(await post(`/v1/inquiries/${id}/attendee-links`, body), 'attendee link on erased');
  });

  it('PATCH /v1/tasks/{id} and POST /v1/tasks/{id}/complete, /reopen, /cancel', async () => {
    // removing the erased check lets an erased Contact's task be edited or moved (200)
    const live = await taskOf(await contact('Task Live'));
    expect((await patch(`/v1/tasks/${live}`, { title: 'Ring back' })).status).toBe(200);
    expect((await post(`/v1/tasks/${live}/complete`)).status).toBe(200);
    expect((await post(`/v1/tasks/${live}/reopen`)).status).toBe(200);
    expect((await post(`/v1/tasks/${live}/cancel`)).status).toBe(200);

    const gone = await contact('Task Erased');
    const id = await taskOf(gone);
    const done = await taskOf(gone); // one already done, so reopen has something to reopen
    expect((await post(`/v1/tasks/${done}/complete`)).status).toBe(200);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await ERASED(await patch(`/v1/tasks/${id}`, { title: 'Ring back' }), 'task patch');
    await ERASED(await post(`/v1/tasks/${id}/complete`), 'task complete');
    await ERASED(await post(`/v1/tasks/${done}/reopen`), 'task reopen');
    await ERASED(await post(`/v1/tasks/${id}/cancel`), 'task cancel');
  });

  // a Deal stays on the tombstone of an erased primary Contact (PADR-014 amendment E); a change to it is refused like
  // an Inquiry's. Removing the erased check lets the write through (200).
  const erasedDeal = async (name: string, close = false) => {
    const gone = await contact(name);
    const id = await dealOf(await inquiryOf(gone));
    if (close) expect((await post(`/v1/deals/${id}/close`, { outcome: 'won' })).status).toBe(200);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    return id;
  };

  it('PATCH /v1/deals/{id}', async () => {
    const live = await dealOf(await inquiryOf(await contact('Deal Patch Live')));
    expect((await patch(`/v1/deals/${live}`, { amount_minor: 310_000 })).status).toBe(200);
    await ERASED(
      await patch(`/v1/deals/${await erasedDeal('Deal Patch Erased')}`, { amount_minor: 310_000 }),
      'deal patch',
    );
  });

  it('POST /v1/deals/{id}/close', async () => {
    const live = await dealOf(await inquiryOf(await contact('Deal Close Live')));
    expect((await post(`/v1/deals/${live}/close`, { outcome: 'won' })).status).toBe(200);
    await ERASED(
      await post(`/v1/deals/${await erasedDeal('Deal Close Erased')}/close`, { outcome: 'won' }),
      'deal close',
    );
  });

  it('POST /v1/deals/{id}/reopen', async () => {
    const live = await dealOf(await inquiryOf(await contact('Deal Reopen Live')));
    expect((await post(`/v1/deals/${live}/close`, { outcome: 'won' })).status).toBe(200);
    expect((await post(`/v1/deals/${live}/reopen`)).status).toBe(200);
    await ERASED(
      await post(`/v1/deals/${await erasedDeal('Deal Reopen Erased', true)}/reopen`),
      'deal reopen',
    );
  });

  // Parties and subject links lock the Deal's primary Contact too: removing that lock (or its erased check) lets a
  // change through to the Deal of an erased person (200/201, or 404 subject_type_unknown from the validator lookup).
  it('POST and DELETE /v1/deals/{id}/parties: a party is added to a live Deal and refused on the Deal of an erased Contact', async () => {
    const other = await contact('Deal Party Other');
    const co = (await (await post('/v1/companies', { name: 'Deal Party Co' })).json()).id as string;
    const live = await dealOf(await inquiryOf(await contact('Deal Party Live')));
    const added = await post(`/v1/deals/${live}/parties`, { contact_id: other, role: 'guardian' });
    expect([200, 201]).toContain(added.status);
    const partyId = (await added.json()).id as string;

    const gone = await contact('Deal Party Erased');
    const dead = await dealOf(await inquiryOf(gone));
    const deadParty = await post(`/v1/deals/${dead}/parties`, { contact_id: other, role: 'guardian' });
    expect([200, 201]).toContain(deadParty.status);
    const deadPartyId = (await deadParty.json()).id as string;
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await ERASED(
      await post(`/v1/deals/${dead}/parties`, { contact_id: other, role: 'payer' }),
      'party add on a Deal of an erased Contact',
    );
    await ERASED(
      await post(`/v1/deals/${dead}/parties`, { company_id: co, role: 'payer' }),
      'company party add on a Deal of an erased Contact',
    );
    await ERASED(
      await del(`/v1/deals/${dead}/parties/${deadPartyId}`),
      'party remove on a Deal of an erased Contact',
    );
    // control: the live Deal removes its party
    expect([200, 204]).toContain((await del(`/v1/deals/${live}/parties/${partyId}`)).status);
  });

  it('POST and DELETE /v1/deals/{id}/subjects: refused on the Deal of an erased Contact (410), 404 on a live one', async () => {
    const body = { subject_type: 'appointment', subject_id: uuidv7(), role: 'booked' };
    const live = await dealOf(await inquiryOf(await contact('Deal Subject Live')));
    expect((await post(`/v1/deals/${live}/subjects`, body)).status).toBe(404); // no subject type is registered in M1
    expect((await del(`/v1/deals/${live}/subjects/${uuidv7()}`)).status).toBe(404);
    const dead = await erasedDeal('Deal Subject Erased');
    await ERASED(await post(`/v1/deals/${dead}/subjects`, body), 'subject link add on an erased Contact');
    await ERASED(
      await del(`/v1/deals/${dead}/subjects/${uuidv7()}`),
      'subject link remove on an erased Contact',
    );
  });
});

// ---- 7. company unlink ---------------------------------------------------------------------------------------

describe('DELETE /v1/companies/{id}/contacts/{contactId}', () => {
  it('a merged Contact answers 409 record_merged; an erased one 410 record_erased; a linked live one 200', async () => {
    // removing the check answers 404 (not linked) or removes a link through a redirected id
    const co = (await (await post('/v1/companies', { name: 'Exit Contract Co' })).json()).id as string;
    const oldId = await mergedContact('Unlink Merged');
    await MERGED(await del(`/v1/companies/${co}/contacts/${oldId}`), 'unlink merged');
    const gone = await contact('Unlink Erased');
    expect((await post(`/v1/companies/${co}/contacts`, { contact_id: gone })).status).toBe(201);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await ERASED(await del(`/v1/companies/${co}/contacts/${gone}`), 'unlink erased');
    const live = await contact('Unlink Live');
    expect((await post(`/v1/companies/${co}/contacts`, { contact_id: live })).status).toBe(201);
    expect((await del(`/v1/companies/${co}/contacts/${live}`)).status).toBe(200);
  });
});

// ---- 8. reads of the records of an erased Contact (M2-01, owner decision 2026-11-13) ----------------------------

// The single-record GET of an Inquiry, Task or Deal whose Contact was erased stays readable (200), like a Conversation:
// the record keeps its own business fields; the erased person's data is gone from the answer. Writes stay 410 (section 6).
describe('GET on the records of an erased Contact answers 200 with the person gone', () => {
  const NAME = 'Erased Reader Person';
  const PERSON = [NAME, 'Erased Reader'];
  const noPerson = (body: unknown) => {
    const text = JSON.stringify(body);
    for (const part of PERSON) expect(text, `the answer must not carry "${part}"`).not.toContain(part);
  };

  it('GET /v1/inquiries/{id}', async () => {
    const gone = await contact(NAME);
    const id = await inquiryOf(gone);
    expect((await send('GET', `/v1/inquiries/${id}`)).status, 'control: before the erasure').toBe(200);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    const res = await send('GET', `/v1/inquiries/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(id);
    noPerson(body);
  });

  it('GET /v1/tasks/{id}', async () => {
    const gone = await contact(NAME);
    const id = await taskOf(gone);
    expect((await send('GET', `/v1/tasks/${id}`)).status, 'control: before the erasure').toBe(200);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    const res = await send('GET', `/v1/tasks/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(id);
    noPerson(body);
  });

  it('GET /v1/deals/{id}', async () => {
    const gone = await contact(NAME);
    const id = await dealOf(await inquiryOf(gone));
    expect((await send('GET', `/v1/deals/${id}`)).status, 'control: before the erasure').toBe(200);
    expect((await post(`/v1/contacts/${gone}/erasure`)).status).toBe(202);
    const res = await send('GET', `/v1/deals/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(id);
    noPerson(body);
  });
});

// M16-10 repair: a lead filled from a linked WhatsApp chat gets its MAPPED FIELDS at once, by the same rule and the same writer as
// lead intake and "fill older leads" (`mappedFields` through resolveVisit, `fillEmptyFields`), in the transaction of the link. Found
// by test/m16-part-a-end-to-end.test.ts. Real PostgreSQL 18, the real composed server and routes (test/support/chat-join-rig.ts).
// Synthetic data only; time from the platform clock.
//
//   the field is set on link; a "field changed" event is NOT sent (origin parameter_change, as at the fill of older leads), and no
//     "new lead" event either; a value a person already wrote stays; linking again changes nothing
//   source rules are NOT applied: the first source is written once, at creation (PADR-014, 018, 101), and stays byte-identical
//   another business: its own lead takes nothing of this business's mapping, and its own link works
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  contactOfChat,
  EDITOR,
  eventsOfLead,
  type JoinRig,
  leadView,
  newLead,
  ORIGIN_SHOP,
  type Person,
  setUpLeads,
  startJoinRig,
  type Tenant,
  tapThenMessage,
} from './support/chat-join-rig.ts';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let B: Tenant;
let siteA: Awaited<ReturnType<JoinRig['site']>>;
let siteB: Awaited<ReturnType<JoinRig['site']>>;
let staffA: Person;
let staffB: Person;
const field: Record<string, { id: string; spring: string; summer: string }> = {};

/** a choice field "campaign group" with Spring and Summer, no right of its own (an integration may write it) */
async function campaignField(tn: Tenant) {
  const def = await rig.t.db.withTenant(tn.tenantId, (tx) =>
    createFieldDefinition(
      tx,
      rig.clock,
      rig.app.permissions,
      { actorType: 'system', actorId: null, correlationId: uuidv7() },
      {
        entityType: 'inquiry',
        key: 'campaign_group',
        label: 'Campaign group',
        type: 'choice',
        permission: null,
        filterable: true,
        options: [{ label: 'Spring' }, { label: 'Summer' }],
      } as never,
    ),
  );
  const opt = (label: string) => def.options.find((o) => o.label === label)?.id as string;
  return { id: def.id, spring: opt('Spring'), summer: opt('Summer') };
}

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  // "make leads from new WhatsApp chats" off (on by default since M15-S7-4): this file is about the join and the fill
  A = await rig.tenant('Chat Map A', 'AE', { chatLeads: false });
  B = await rig.tenant('Chat Map B', 'IN', { chatLeads: false });
  await setUpLeads(rig, A);
  await setUpLeads(rig, B);
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP] });
  siteB = await rig.site(B, { origins: [ORIGIN_SHOP] });
  staffA = await rig.member(A.tenantId, EDITOR);
  staffB = await rig.member(B.tenantId, EDITOR);
  field.A = await campaignField(A);
  field.B = await campaignField(B);
  // only business A maps its campaign values, and has a source rule that would say "Meta" for utm_source google
  const admin = await rig.member(A.tenantId, ['tracking.manage', 'inquiries.view']);
  const map = await rig.send('POST', admin, '/v1/tracking/value-maps', {
    url_name: 'utm_campaign',
    field_id: field.A.id,
    option_id: field.A.spring,
    match: 'starts_with',
    pattern: 'spring',
  });
  expect(map.status, await map.clone().text()).toBe(201);
  const rule = await rig.send('POST', admin, '/v1/tracking/source-rules', {
    url_name: 'utm_source',
    match: 'exact',
    pattern: 'google',
    category: 'meta_ads',
  });
  expect(rule.status, await rule.clone().text()).toBe(201);
}, 120_000);
afterAll(async () => rig?.stop());

const linked = async (who: Person, chat: string, lead: string | null) => {
  const r = await rig.link(who, chat, lead);
  expect(r.status, await r.clone().text()).toBe(200);
};
const customOf = async (lead: string) =>
  ((await pg.query('select custom_values from inquiry.inquiry where id = $1', [lead])).rows[0]
    ?.custom_values ?? {}) as Record<string, unknown>;
const fillAudits = async (lead: string) =>
  Number(
    (
      await pg.query(
        "select count(*)::int as n from platform.audit_log where entity_id = $1 and action = 'inquiry.fields_filled'",
        [lead],
      )
    ).rows[0]?.n,
  );

describe('a chat linked to a lead: the mapped field of its visit', () => {
  it('is set on link, by the fill of older leads; no "field changed" and no "new lead" event; the first source stays; linking again changes nothing', async () => {
    const r = await tapThenMessage(rig, A, siteA);
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat));
    const before = await leadView(pg, lead);
    const eventsBefore = await eventsOfLead(pg, lead);

    await linked(staffA, r.chat, lead);
    expect((await customOf(lead))[field.A?.id as string], 'the mapping of utm_campaign spring_*').toBe(
      field.A?.spring,
    );
    const after = await leadView(pg, lead);
    expect(after.firstTouch, 'source rules are not applied: the first source is byte-identical').toEqual(
      before.firstTouch,
    );
    expect(after.version, 'the visit, then the field: one version each').toBe(before.version + 2);
    expect(await fillAudits(lead)).toBe(1);
    const types = (await eventsOfLead(pg, lead)).slice(eventsBefore.length);
    expect(types).not.toContain('inquiry.created');
    expect(types, 'as at the fill of older leads: no event, so no automation').not.toContain(
      'inquiry.field_changed',
    );

    await linked(staffA, r.chat, null);
    await linked(staffA, r.chat, lead);
    expect(await leadView(pg, lead), 'linking again fills nothing').toEqual(after);
    expect(await fillAudits(lead)).toBe(1);
  });

  it('a value a person already wrote stays; the visit is still filled', async () => {
    const r = await tapThenMessage(rig, A, siteA);
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat));
    // the person's own choice, as stored
    await pg.query(
      'update inquiry.inquiry set custom_values = jsonb_build_object($2::text, $3::text) where id = $1',
      [lead, field.A?.id, field.A?.summer],
    );
    await linked(staffA, r.chat, lead);
    expect((await customOf(lead))[field.A?.id as string]).toBe(field.A?.summer);
    expect((await leadView(pg, lead)).touches.length, 'the visit itself is filled').toBeGreaterThan(0);
    expect(await fillAudits(lead)).toBe(0);
  });

  it("another business: its lead takes nothing of this business's mapping; its own link works", async () => {
    const r = await tapThenMessage(rig, B, siteB);
    const lead = await newLead(rig, B, await contactOfChat(pg, r.chat));
    await linked(staffB, r.chat, lead);
    expect((await leadView(pg, lead)).touches.length, 'the link worked: the visit is there').toBeGreaterThan(
      0,
    );
    expect((await customOf(lead))[field.B?.id as string] ?? null, 'B maps nothing').toBeNull();
    expect(await fillAudits(lead)).toBe(0);
  });
});

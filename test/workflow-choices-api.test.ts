// M16-08d, pull request B1, gaps G6 and G8: GET /v1/workflow-choices, the pickers of the automation builder for a person who has
// the workflow right and none of `members.manage` or `custom_fields.manage`; and the Setup limits it also answers. Over HTTP, on
// real PostgreSQL 18; written from the plan (G6, G8, the second point after the plan check: one shared rule built on
// `catalogueFor` / `canRead`, a sensitive or health field's options only for a caller who can read it, staff by id and name only)
// and from api/openapi.yaml, not from the code. Synthetic data only.
//
//   works for the right holder without the two other rights; refuses a caller without it   -> `who may ask`
//   the lists are the tenant's stages, Locations, sources, active staff; retired ones marked -> `what it lists`
//   a field with a right of its own or a sensitive one: its options only for a reader        -> `fields the caller may not read`
//   what the condition route would not offer is not offered here (Locations, lead facts)     -> `the same facts as the conditions`
//   tenant B sees its own and nothing of tenant A (and the reverse)                          -> `isolation`
//   the limits answered are the limits enforced                                              -> `limits`
//
// Not covered: the words of a label; the order of the choices; paging (the lists have none); the member list in the contract of
// the plan says "name only", but staff have no name of their own in this product, so what is proven is "id only, no e-mail".
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { grantPermissions, makeSession } from './support/api.ts';
import {
  BUILDER,
  bootHttp,
  call,
  errorsOf,
  type Http,
  type Json,
  sessionFor,
} from './support/workflow-http.ts';
import { step, type World, world } from './support/workflow-lead.ts';

let h: Http;
beforeAll(async () => {
  h = await bootHttp();
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

const CHOICES = '/v1/workflow-choices';
type Choice = { id: string; label: string | null; retired: boolean };
type Choices = {
  lists: { list: string; choices: Choice[] }[];
  fields: { field: string; choices: Choice[] }[];
  setup_limits: Record<string, number>;
};
const choicesOf = async (
  cookie: string,
  query = '',
): Promise<{ status: number; body: Choices; text: string }> => {
  const a = await call(h, cookie, 'GET', `${CHOICES}${query}`);
  return { status: a.status, body: a.body as unknown as Choices, text: a.text };
};
const listOf = (c: Choices, name: string) => c.lists.find((l) => l.list === name)?.choices;
const idsOf = (xs: { id: string }[] | undefined) => (xs ?? []).map((x) => x.id).sort();
const sorted = (xs: string[]) => [...xs].sort();

const OPTIONS = [{ label: 'Alphaquartz' }, { label: 'Betaquartz' }];
/** a choice field of leads; its options as the definition stored them (ids made by the platform) */
const choiceField = (w: World, key: string, o: Record<string, unknown> = {}) =>
  w.newField(key, { type: 'choice', options: OPTIONS, ...o } as never);
const fieldRef = (w: World, key: string) => `inquiry.cf_${w.field(key).id.replaceAll('-', '')}`;

/** a business with its staff: the builder, one without the lead right, and the ones that must be refused */
async function business(label: string) {
  const w = await world(h.lab, label);
  const removed = await w.member(['inquiries.view'], undefined, 'removed');
  return {
    w,
    removed,
    builder: await sessionFor(h, w, BUILDER),
    withoutLeads: await sessionFor(h, w, ['workflows.view', 'workflows.manage']),
    viewer: await sessionFor(h, w, ['workflows.view']),
    otherRights: await sessionFor(h, w, [
      'members.manage',
      'custom_fields.manage',
      'inquiries.view',
      'locations.view',
    ]),
    nobody: await sessionFor(h, w, []),
  };
}
const activeStaff = async (w: World) =>
  sorted(
    (
      await w.q<{ id: string }>(
        "select id from iam.membership where tenant_id = $1 and status = 'active' and kind = 'staff'",
      )
    ).map((r) => r.id),
  );

describe('who may ask', () => {
  it('a person with the workflow right gets the lists without `members.manage` or `custom_fields.manage`; a viewer, a person with only those two rights, and a person with no role are 403, all of them with the same answer', async () => {
    const b = await business('choices-who');
    await choiceField(b.w, 'tier');
    const ok = await choicesOf(b.builder);
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.lists.length, 'the control: there is something to see').toBeGreaterThan(0);
    expect(ok.body.fields.length).toBeGreaterThan(0);
    const refused = [];
    for (const [who, cookie] of [
      ['viewer', b.viewer],
      ['members and fields only', b.otherRights],
      ['no role', b.nobody],
    ] as const) {
      const r = await choicesOf(cookie);
      expect(r.status, `${who}: ${r.text}`).toBe(403);
      refused.push(r.text.replace(/"(instance|correlation_id|trace_id)":"[^"]*",?/g, ''));
      // a caller without the right learns nothing of the business: no id of it in the refusal
      expect(r.text).not.toContain([...b.w.stages.values()][0] as string);
    }
    expect(new Set(refused).size, 'a refusal never tells who is missing what').toBe(1);
    expect((await choicesOf(b.builder, '?list=no_such_list')).status, 'a list that is not there').toBe(404);
  });
});

describe('what it lists', () => {
  it("the tenant's stages, Locations and active staff (no removed person, no e-mail, nothing but the id), a field's options with a retired one marked, and `list` narrows the answer", async () => {
    const b = await business('choices-lists');
    const { w } = b;
    const tier = await choiceField(w, 'tier');
    await w.root.query(
      `update platform.field_definition
          set options = (select jsonb_agg(case when o->>'label' = 'Betaquartz' then o || '{"retired": true}'::jsonb else o end)
                           from jsonb_array_elements(options) o)
        where id = $1 and tenant_id = $2`,
      [tier.id, w.tenant.tenantId],
    );
    const staffBefore = await activeStaff(w);
    expect(staffBefore, 'the control: the removed person is not among them').not.toContain(b.removed.id);

    const all = await choicesOf(b.builder);
    expect(all.status, all.text).toBe(200);
    expect(idsOf(listOf(all.body, 'inquiry_stages'))).toEqual(sorted([...w.stages.values()]));
    expect(idsOf(listOf(all.body, 'locations'))).toEqual(sorted(w.tenant.locationIds.concat(w.loc2)));
    const people = listOf(all.body, 'memberships');
    expect(idsOf(people), 'active staff only').toEqual(staffBefore);
    for (const p of people ?? []) {
      expect(Object.keys(p).sort(), 'a person is an id, nothing else of them').toEqual([
        'id',
        'label',
        'retired',
      ]);
      expect(p.label, 'no e-mail, no name made up').toBeNull();
    }
    expect(all.text).not.toContain('example.invalid');
    expect(all.text).not.toMatch(/@/);

    const field = all.body.fields.find((f) => f.field === fieldRef(w, 'tier'));
    expect(field, 'the custom choice field and its options').toBeDefined();
    expect(field?.choices.map((c) => [c.label, c.retired]).sort()).toEqual([
      ['Alphaquartz', false],
      ['Betaquartz', true],
    ]);
    expect(idsOf(field?.choices)).toEqual(sorted(tier.options.map((o) => o.id as string)));

    const one = await choicesOf(b.builder, '?list=inquiry_stages');
    expect(one.body.lists.map((l) => l.list)).toEqual(['inquiry_stages']);
    expect(idsOf(listOf(one.body, 'inquiry_stages'))).toEqual(sorted([...w.stages.values()]));
    const onlyFields = await choicesOf(b.builder, '?list=field_definition');
    expect(onlyFields.body.lists).toEqual([]);
    expect(onlyFields.body.fields.map((f) => f.field)).toContain(fieldRef(w, 'tier'));
    const narrowed = await choicesOf(b.builder, `?field=${fieldRef(w, 'tier')}`);
    expect(narrowed.status, narrowed.text).toBe(200);
    expect(narrowed.body.fields.map((f) => f.field)).toEqual([fieldRef(w, 'tier')]);
  });

  it('a field that was archived is not offered, and asking for it by name is 404', async () => {
    const b = await business('choices-archived');
    const kept = await choiceField(b.w, 'kept_choice');
    const gone = await choiceField(b.w, 'gone_choice');
    await b.w.root.query("update platform.field_definition set status = 'archived' where id = $1", [gone.id]);
    const all = await choicesOf(b.builder);
    expect(all.body.fields.map((f) => f.field)).toContain(fieldRef(b.w, 'kept_choice'));
    expect(all.body.fields.map((f) => f.field)).not.toContain(fieldRef(b.w, 'gone_choice'));
    expect((await choicesOf(b.builder, `?field=${fieldRef(b.w, 'gone_choice')}`)).status).toBe(404);
    expect((await choicesOf(b.builder, `?field=${fieldRef(b.w, 'kept_choice')}`)).status).toBe(200);
    expect(kept.id).not.toBe(gone.id);
  });
});

describe('fields the caller may not read: their options are left out', () => {
  it('a sensitive choice field and a choice field with a right of its own are listed only for a caller who holds that right; by name they answer 404 like a field that is not there', async () => {
    const b = await business('choices-rights');
    const { w } = b;
    const sensitive = await choiceField(w, 'sens', {
      options: [{ label: 'Sensitivequartz' }],
      permission: 'sensitive_data.view',
      classification: 'sensitive',
    });
    const owned = await choiceField(w, 'owned', {
      options: [{ label: 'Ownedquartz' }],
      permission: 'contacts.view',
    });
    const open = await choiceField(w, 'open', { options: [{ label: 'Openquartz' }] });
    const both = await sessionFor(h, w, [...BUILDER, 'sensitive_data.view', 'contacts.view']);
    const onlySensitive = await sessionFor(h, w, [...BUILDER, 'sensitive_data.view']);

    const blind = await choicesOf(b.builder);
    expect(blind.status, blind.text).toBe(200);
    expect(
      blind.body.fields.map((f) => f.field),
      'the open field is there for everyone',
    ).toContain(fieldRef(w, 'open'));
    for (const [what, token, def] of [
      ['sensitive', 'Sensitivequartz', sensitive],
      ['own right', 'Ownedquartz', owned],
    ] as const) {
      expect(
        blind.body.fields.map((f) => f.field),
        what,
      ).not.toContain(fieldRef(w, what === 'sensitive' ? 'sens' : 'owned'));
      expect(blind.text, `${what}: no option label`).not.toContain(token);
      for (const o of def.options) expect(blind.text, `${what}: no option id`).not.toContain(o.id as string);
    }
    const seesAll = await choicesOf(both);
    expect(seesAll.body.fields.map((f) => f.field).sort()).toEqual(
      [fieldRef(w, 'sens'), fieldRef(w, 'owned'), fieldRef(w, 'open')].sort(),
    );
    expect(seesAll.text).toContain('Sensitivequartz');
    expect(seesAll.text).toContain('Ownedquartz');
    // each right opens its own field only
    const some = await choicesOf(onlySensitive);
    expect(some.body.fields.map((f) => f.field)).toContain(fieldRef(w, 'sens'));
    expect(some.body.fields.map((f) => f.field)).not.toContain(fieldRef(w, 'owned'));

    // by name: the same 404 as a field that is not there, so the answer never says it exists
    const unknown = `inquiry.cf_${'0123456789abcdef'.repeat(2)}`;
    const hidden = await choicesOf(b.builder, `?field=${fieldRef(w, 'sens')}`);
    const nothing = await choicesOf(b.builder, `?field=${unknown}`);
    expect(hidden.status).toBe(404);
    expect(nothing.status).toBe(404);
    const strip = (t: string) => t.replace(/"(instance|correlation_id|trace_id)":"[^"]*",?/g, '');
    expect(strip(hidden.text)).toBe(strip(nothing.text));
    expect((await choicesOf(both, `?field=${fieldRef(w, 'sens')}`)).status).toBe(200);
    expect(open.id).toBeDefined();
  });
});

describe('the same facts as the conditions', () => {
  /** the choice lists the condition route names for this caller */
  const offered = async (cookie: string) => {
    const fields = (await call(h, cookie, 'GET', '/v1/workflow-condition-fields')).body.condition_fields as {
      options_from: string | null;
    }[];
    return sorted([
      ...new Set(
        fields.map((f) => f.options_from).filter((x): x is string => x !== null && x !== 'field_definition'),
      ),
    ]);
  };

  it('a caller gets a list when the condition route would offer its fact, and no other: all lead lists with the lead right everywhere, none without it, and the same for a lead right held at one Location only (Locations are respected)', async () => {
    const b = await business('choices-facts');
    const { w } = b;
    const atOne = await (async () => {
      const m = await w.member(['workflows.view', 'workflows.manage']);
      await grantPermissions(h.lab.t.db, w.tenant.tenantId, m, ['inquiries.view', 'locations.view'], w.loc1);
      return makeSession(h.lab.t.db, w.tenant.tenantId, m.id, h.lab.clock.now(), []);
    })();
    const names = (c: Choices) => sorted(c.lists.map((l) => l.list));

    const full = await choicesOf(b.builder);
    expect(names(full.body), 'with the lead right everywhere').toEqual(await offered(b.builder));
    expect(names(full.body)).toEqual(
      expect.arrayContaining([
        'inquiry_stages',
        'inquiry_lost_reasons',
        'locations',
        'memberships',
        'inquiry_sources',
      ]),
    );

    const without = await choicesOf(b.withoutLeads);
    expect(without.status, without.text).toBe(200);
    expect(names(without.body), 'without the lead right').toEqual(await offered(b.withoutLeads));
    expect(names(without.body)).not.toContain('inquiry_stages');
    for (const id of w.stages.values()) expect(without.text, 'and none of the lead data').not.toContain(id);
    expect(
      (await choicesOf(b.withoutLeads, '?list=inquiry_stages')).status,
      'asked for by name: forbidden',
    ).toBe(403);

    const one = await choicesOf(atOne);
    expect(one.status, one.text).toBe(200);
    expect(names(one.body), 'a lead right at one Location is judged as the conditions judge it').toEqual(
      await offered(atOne),
    );
    // and never more than the whole business sees
    for (const l of one.body.lists)
      expect(idsOf(l.choices).every((id) => idsOf(listOf(full.body, l.list)).includes(id))).toBe(true);
  });
});

describe("a person's label", () => {
  /** a staff member with a known sign-in address, holding exactly these permissions (tenant-wide, or at one Location) */
  const staff = async (w: World, email: string, permissions: string[], locationId?: string) => {
    const m = await addStaffMember(h.lab.t.db, h.keys, { tenantId: w.tenant.tenantId, email });
    const actor = { kind: 'membership' as const, id: m.membershipId };
    await grantPermissions(h.lab.t.db, w.tenant.tenantId, actor, permissions, locationId);
    return actor;
  };
  const labels = (c: Choices) =>
    new Map((listOf(c, 'memberships') ?? []).map((p) => [p.id, p.label] as const));
  const session = (w: World, id: string) =>
    makeSession(h.lab.t.db, w.tenant.tenantId, id, h.lab.clock.now(), []);

  it("is the sign-in e-mail only for a caller who holds `members.manage` everywhere; for everybody else it is null (id only); a removed person and another business's people are never listed", async () => {
    const A = await business('choices-label-a');
    const B = await business('choices-label-b');
    const tag = uuidv7().slice(-8);
    const mailA = `ottoline.${tag}@example.invalid`;
    const mailB = `brackenridge.${tag}@example.invalid`;
    const mgr = await staff(A.w, `mgr.${tag}@example.invalid`, [...BUILDER, 'members.manage']);
    const one = await staff(A.w, `one.${tag}@example.invalid`, BUILDER);
    await grantPermissions(h.lab.t.db, A.w.tenant.tenantId, one, ['members.manage'], A.w.loc1);
    const target = await staff(A.w, mailA, ['inquiries.view']);
    const theirs = await staff(B.w, mailB, ['inquiries.view']);
    const mgrB = await staff(B.w, `mgrb.${tag}@example.invalid`, [...BUILDER, 'members.manage']);

    const seen = await choicesOf(await session(A.w, mgr.id));
    expect(seen.status, seen.text).toBe(200);
    const withMail = labels(seen.body);
    expect(withMail.get(target.id), 'a manager of members sees the sign-in e-mail').toBe(mailA);
    expect(withMail.get(mgr.id)).toBe(`mgr.${tag}@example.invalid`);
    expect(withMail.get(one.id), 'and of a person who manages members at one Location only').toBe(
      `one.${tag}@example.invalid`,
    );
    expect(withMail.has(A.removed.id), 'a removed person is not listed').toBe(false);
    expect(seen.text, 'nobody of the other business').not.toContain(theirs.id);
    expect(seen.text).not.toContain(mailB);

    // the same list for callers without the right everywhere: id only, and not one address anywhere in the answer
    for (const [who, cookie] of [
      ['no members.manage', A.builder],
      ['members.manage at one Location only', await session(A.w, one.id)],
    ] as const) {
      const r = await choicesOf(cookie);
      expect(r.status, `${who}: ${r.text}`).toBe(200);
      const l = labels(r.body);
      expect([...l.keys()].sort(), `${who}: the same people`).toEqual([...withMail.keys()].sort());
      expect(
        [...l.values()].every((x) => x === null),
        `${who}: label is null`,
      ).toBe(true);
      expect(r.text, who).not.toMatch(/@/);
    }

    // the other business, with the same right: its own people and addresses, none of A's
    const own = await choicesOf(await session(B.w, mgrB.id));
    expect(labels(own.body).get(theirs.id), 'B sees its own').toBe(mailB);
    expect(own.text).not.toContain(mailA);
    expect(own.text).not.toContain(target.id);
  });
});

describe('isolation', () => {
  it('tenant A gets its own stages, Locations, staff and field options and not one id of tenant B, and the reverse; a field of B by name is 404 for A and 200 for B', async () => {
    const A = await business('choices-iso-a');
    const B = await business('choices-iso-b');
    await choiceField(A.w, 'a_only', { options: [{ label: 'Aonlyquartz' }] });
    await choiceField(B.w, 'b_only', { options: [{ label: 'Bonlyquartz' }] });

    const universe = async (b: Awaited<ReturnType<typeof business>>) => [
      ...b.w.stages.values(),
      ...b.w.tenant.locationIds,
      b.w.loc2,
      ...(await activeStaff(b.w)),
    ];
    const [ua, ub] = [await universe(A), await universe(B)];
    const [ra, rb] = [await choicesOf(A.builder), await choicesOf(B.builder)];
    expect(ra.status, ra.text).toBe(200);
    expect(rb.status, rb.text).toBe(200);
    // each sees its own: the control that makes "sees nothing of the other" mean something
    for (const id of ua) expect(ra.text, `A sees its own ${id}`).toContain(id);
    for (const id of ub) expect(rb.text, `B sees its own ${id}`).toContain(id);
    expect(ra.text).toContain('Aonlyquartz');
    expect(rb.text).toContain('Bonlyquartz');
    for (const id of ub) expect(ra.text, `A does not see ${id} of B`).not.toContain(id);
    for (const id of ua) expect(rb.text, `B does not see ${id} of A`).not.toContain(id);
    expect(ra.text).not.toContain('Bonlyquartz');
    expect(rb.text).not.toContain('Aonlyquartz');

    const theirs = fieldRef(B.w, 'b_only');
    const foreign = await choicesOf(A.builder, `?field=${theirs}`);
    const unknown = await choicesOf(A.builder, `?field=inquiry.cf_${'0123456789abcdef'.repeat(2)}`);
    expect(foreign.status, foreign.text).toBe(404);
    expect(unknown.status).toBe(404);
    expect((await choicesOf(B.builder, `?field=${theirs}`)).status).toBe(200);
    expect((foreign.body as unknown as Json).code, 'the same answer as a field that is not there').toBe(
      (unknown.body as unknown as Json).code,
    );
  });
});

describe('limits: the Setup limits it answers are the ones the save enforces', () => {
  it('the answer says 10 Setups, 20 steps in one, 50 in all, 20 conditions and 80 characters of title; each is accepted at the number and refused one above', async () => {
    const b = await business('choices-limits');
    const limits = (await choicesOf(b.builder)).body.setup_limits;
    expect(limits).toEqual({
      setups: 10,
      steps_per_setup: 20,
      steps_in_all: 50,
      conditions_per_setup: 20,
      title_chars: 80,
    });
    const notify = (id: string) => step(id, 'notify_staff', { notice: 'new_enquiry' });
    const hours = (id: string) => ({ id, type: 'condition', kind: 'business_hours', when: 'open' });
    const one = (n: number, o: Partial<{ title: string; conditions: Json[]; steps: Json[] }> = {}): Json => ({
      id: `setup_${n}`,
      title: o.title ?? '',
      mode: (o.conditions?.length ?? 0) > 0 ? 'any' : 'none',
      conditions: o.conditions ?? [],
      steps: o.steps ?? [notify(`n${n}`)],
    });
    const post = (setups: Json[]) =>
      call(h, b.builder, 'POST', '/v1/workflows', {
        name: `limit ${uuidv7().slice(-8)}`,
        trigger_event: 'inquiry.created',
        definition: { setups },
      });
    const cases: [string, number, (n: number) => Json[]][] = [
      ['setups', limits.setups as number, (n) => Array.from({ length: n }, (_, i) => one(i + 1))],
      ['title_chars', limits.title_chars as number, (n) => [one(1, { title: 'x'.repeat(n) })]],
      [
        'conditions_per_setup',
        limits.conditions_per_setup as number,
        (n) => [one(1, { conditions: Array.from({ length: n }, (_, i) => hours(`h${i}`)) })],
      ],
      [
        'steps_per_setup',
        limits.steps_per_setup as number,
        (n) => [one(1, { steps: Array.from({ length: n }, (_, i) => notify(`m${i}`)) })],
      ],
    ];
    for (const [name, n, build] of cases) {
      const at = await post(build(n));
      expect(at.status, `${name} at ${n}: ${at.text}`).toBe(201);
      const over = await post(build(n + 1));
      expect(over.status, `${name} at ${n + 1}`).toBe(400);
    }
    // in all: three Setups of 20 steps are 60
    const wide = await post(
      [1, 2, 3].map((n) => one(n, { steps: Array.from({ length: 20 }, (_, i) => notify(`w${n}_${i}`)) })),
    );
    expect(wide.status).toBe(400);
    expect(errorsOf(wide)[0]).toMatchObject({ code: 'too_many_in_all' });
    const right = await post(
      [1, 2].map((n) => one(n, { steps: Array.from({ length: 20 }, (_, i) => notify(`w${n}_${i}`)) })),
    );
    expect(right.status, 'the control: 40 steps in all is fine').toBe(201);
  });
});

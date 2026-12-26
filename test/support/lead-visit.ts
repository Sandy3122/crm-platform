// Small helpers for tests that make a lead WITH a visit and judge it with an automation (M16-08d B6). Synthetic data only.
import { createContact } from '../../src/modules/contact/index.ts';
import { addUrlValue, createInquiry } from '../../src/modules/inquiry/index.ts';
import { OTHER_CLICK_IDS, STANDARD_URL_VALUES, type VisitInput } from '../../src/modules/inquiry/visit.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { type Json, type Lab, P, step, steps, type World, world } from './workflow-lead.ts';

export const cond = (id: string, fact: string, op: string, more: Json = {}): Json => ({
  id,
  type: 'condition',
  kind: 'fact',
  fact,
  op,
  ...more,
});
export const KEEP = new Set<string>([...STANDARD_URL_VALUES, ...OTHER_CLICK_IDS]);
export const visit = (o: Partial<VisitInput> = {}): VisitInput => ({
  visitorId: 'v_b6_0001',
  keep: KEEP,
  ...o,
});
export const utm = (values: Record<string, string>, at: Date) => ({ at, values });

export async function leadWith(
  w: World,
  s: { visit?: VisitInput; ctwa?: string } = {},
): Promise<{ id: string; contactId: string }> {
  return w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const c = await createContact(w.ctx(tx), {
      name: `Ottoline Brackenridge-Vasquez ${++w.seq}`,
      locationId: w.loc1,
    });
    const i = await createInquiry(w.ctx(tx), {
      contactId: c.id,
      locationId: w.loc1,
      ...(s.visit ? { visit: s.visit } : {}),
      ...(s.ctwa ? { identifiers: { ctwaClid: s.ctwa } } : {}),
    } as never);
    return { id: (i as { id: string }).id, contactId: c.id };
  });
}

/** a business that keeps the eleven click ids of other platforms */
export async function keepingWorld(lab: Lab, label: string): Promise<World> {
  const w = await world(lab, label);
  for (const n of OTHER_CLICK_IDS)
    await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      addUrlValue(
        {
          tx,
          clock: w.clock,
          actor: { actorType: 'membership', actorId: w.admin.id, correlationId: uuidv7() },
        } as never,
        { name: n, state: 'kept' },
      ),
    );
  return w;
}

/** the marker action: it writes `hit` into note_a, so "the run acted" is one plain read */
export const mark = (w: World) => step('mark', 'change_field', P.field(w.field('note_a'), 'hit'));
export const flow = (w: World, ...conditions: Json[]) => steps(...conditions, mark(w));
export const verdict = async (w: World, wf: string, id: string): Promise<string> =>
  (await w.runs(wf, id)).map((r) => `${r.state}/${r.reason ?? ''}`).join(',') || 'no run';
export const lastVerdict = async (w: World, wf: string, id: string): Promise<string> =>
  (await verdict(w, wf, id)).split(',').pop() ?? '';
export const emitCreated = (lab: Lab, w: World, leadId: string) =>
  w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    lab.worker.bus.emit(tx, {
      type: 'inquiry.created',
      origin: 'user',
      entityType: 'inquiry',
      entityId: leadId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );

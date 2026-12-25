// M16-11a (part 1): the new map kind `ad_sharing` on an incoming webhook (a lead source), through the real route, the real worker and
// the real lead processing (test/support/lead-webhook-rig.ts). Written from the plan (3.3) and the criteria.
//   * a path mapped as `ad_sharing` counts only when it is ticked (true, "yes", "on", 1, as for message consent); an unticked path
//     records nothing; the record's source is `webhook`
//   * a second delivery for the same person (unticked) adds nothing, and the person is not made twice
//   * isolation: the other business's source records for its own person; neither business sees the other's record
// Real PostgreSQL 18. Synthetic data only; secrets are made at run time.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adSharingState } from '../src/modules/contact/ad-sharing.ts';
import { findContactsByPoint } from '../src/modules/contact/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { consent, DAY, person, type Rig, say, unconfirmedOf } from './support/ad-sharing.ts';
import { insertText } from './support/lead-source.ts';
import {
  eventId,
  type Json,
  type LeadWebhookRig,
  phoneAE,
  type Source,
  startLeadWebhookRig,
  toolBody,
} from './support/lead-webhook-rig.ts';

let rig: LeadWebhookRig;
beforeAll(async () => {
  rig = await startLeadWebhookRig();
}, 120_000);
afterAll(async () => rig?.stop());

async function mapBox(s: Source, path: string, choice: 'yes' | 'no') {
  await (await rig.pg()).query(
    insertText('inbound.form_field_map', {
      tenant_id: s.tenant.tenantId,
      id: uuidv7(),
      lead_source_id: s.id,
      form_id: s.id,
      field_key: path,
      kind: 'ad_sharing',
      target: { choice },
    }),
  );
}
const contactOf = async (tenant: Source['tenant'], phone: string): Promise<string> => {
  const [id] = await rig.t.db.withTenant(tenant.tenantId, (tx) =>
    findContactsByPoint(tx, { kind: 'phone', value: phone }),
  );
  if (!id) throw new Error('no Contact for the delivery');
  return id;
};
const recordsOf = async (id: string) =>
  (
    await (
      await rig.pg()
    ).query(
      'select choice, source, tenant_id from contact.ad_sharing where contact_id = $1 order by recorded_at, choice',
      [id],
    )
  ).rows as { choice: string; source: string; tenant_id: string }[];
const state = (tenant: Source['tenant'], id: string) =>
  rig.t.db.withTenant(tenant.tenantId, (tx) => adSharingState(tx, id));
const deliverTicked = async (s: Source, phone: string, ticked: Json) => {
  const r = await rig.deliver(
    s,
    toolBody({ event: { id: eventId(), kind: 'form.completed' }, consent: { ads: ticked } }, phone),
  );
  expect(r.status, r.body).toBe(202);
  await rig.drain();
};

describe('a path mapped as ad_sharing', () => {
  it('records the mapped choice only when it is ticked (true, "yes", "on", 1); false, "no", "off", 0 and a missing path record nothing', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    await mapBox(s, 'consent.ads', 'no');
    for (const ticked of [true, 'yes', 'on', 1, 'TRUE']) {
      const phone = phoneAE();
      await deliverTicked(s, phone, ticked);
      const id = await contactOf(rig.A, phone);
      expect(
        (await recordsOf(id)).map((r) => [r.choice, r.source]),
        `ticked ${String(ticked)}`,
      ).toEqual([['no', 'webhook']]);
      expect(await state(rig.A, id)).toBe('no');
    }
    for (const unticked of [false, 'no', 'off', 0, '']) {
      const phone = phoneAE();
      await deliverTicked(s, phone, unticked);
      const id = await contactOf(rig.A, phone);
      expect(await recordsOf(id), `unticked ${String(unticked)}`).toEqual([]);
      expect(await state(rig.A, id)).toBe('none');
    }
    const phone = phoneAE();
    const r = await rig.deliver(s, toolBody({}, phone));
    expect(r.status, r.body).toBe(202);
    await rig.drain();
    expect(await recordsOf(await contactOf(rig.A, phone))).toEqual([]);
  });

  it('an existing person: a second delivery with the box unticked adds nothing, a third with it ticked adds nothing (the same "no"), and there is one person', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    await mapBox(s, 'consent.ads', 'no');
    const phone = phoneAE();
    await deliverTicked(s, phone, true);
    await deliverTicked(s, phone, false);
    const id = await contactOf(rig.A, phone);
    expect(await recordsOf(id)).toHaveLength(1);
    await deliverTicked(s, phone, true);
    expect(await recordsOf(id), 'a "no" equal to the newest counted choice writes no new row').toHaveLength(
      1,
    );
    expect(
      await rig.t.db.withTenant(rig.A.tenantId, (tx) =>
        findContactsByPoint(tx, { kind: 'phone', value: phone }),
      ),
    ).toEqual([id]);
  });

  it("isolation: B's source records for B's person, A's person has no record of B, and each business reads its own", async () => {
    const [sa, sb] = [
      await rig.addSource(rig.A, { status: 'active' }),
      await rig.addSource(rig.B, { status: 'active' }),
    ];
    await mapBox(sa, 'consent.ads', 'no');
    await mapBox(sb, 'consent.ads', 'yes');
    const phone = phoneAE(); // the same number in both businesses: two different people
    await deliverTicked(sa, phone, true);
    await deliverTicked(sb, phone, true);
    const [a, b] = [await contactOf(rig.A, phone), await contactOf(rig.B, phone)];
    expect(a).not.toBe(b);
    expect((await recordsOf(a)).map((r) => [r.choice, r.tenant_id])).toEqual([['no', rig.A.tenantId]]);
    expect((await recordsOf(b)).map((r) => [r.choice, r.tenant_id])).toEqual([['yes', rig.B.tenantId]]);
    expect(await state(rig.A, a)).toBe('no');
    expect(await state(rig.B, b)).toBe('yes');
    // A cannot see B's person through its own handle
    expect(await state(rig.A, b)).not.toBe('yes');
  });
});

describe('a stranger\'s delivery never undoes a person\'s "no"', () => {
  it('a person with a "no" of their own, or a STOP, and a delivery with the same phone and the box ticked as "yes": the state stays no, the "yes" is kept unconfirmed once, the lead is made', async () => {
    const s = await rig.addSource(rig.A, { status: 'active' });
    await mapBox(s, 'consent.ads', 'yes');
    const asRig = { t: rig.t, clock: rig.clock, registry: rig.runtime.registry } as Rig;
    const own = phoneAE();
    const stop = phoneAE();
    const ids: string[] = [];
    for (const [phone, how] of [
      [own, 'own'],
      [stop, 'stop'],
    ] as const) {
      const p = await person(asRig, rig.A, `Stranger Webhook ${how}`, { phone });
      ids.push(p.id);
      if (how === 'own') await say(asRig, rig.A, p.id, 'no', new Date(rig.clock.now().getTime() - DAY));
      else
        await consent(asRig, rig.A, {
          pointId: p.phoneId as string,
          contactId: p.id,
          channel: 'whatsapp',
          kind: 'opt_out',
        });
      expect(await state(rig.A, p.id), `planted: ${how}`).toBe('no');
    }
    const before = await Promise.all(ids.map(async (id) => (await recordsOf(id)).length));
    for (const phone of [own, stop]) {
      await deliverTicked(s, phone, true);
      await deliverTicked(s, phone, true); // a second delivery of the same stranger
    }
    for (const [i, phone] of [own, stop].entries()) {
      const id = ids[i] as string;
      expect(await state(rig.A, id)).toBe('no');
      expect((await recordsOf(id)).length, 'one more row, the unconfirmed "yes"').toBe(
        (before[i] as number) + 1,
      );
      const unsure = await unconfirmedOf(asRig, rig.A, id);
      expect(unsure).toHaveLength(1);
      expect((await recordsOf(id)).filter((r) => r.choice === 'yes' && r.source === 'webhook')).toHaveLength(
        1,
      );
      expect((await rig.leadsOf(rig.A, phone)).length, 'the lead is made each time').toBe(2);
    }
  });
});

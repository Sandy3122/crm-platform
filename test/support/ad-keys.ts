// M16-12a part 2b: a rig for leads that carry no click id but a phone or an e-mail (matched by their hashes), on top of the sender rig
// (ad-sender.ts). Synthetic values only: phones in the reserved +971 5008 range, addresses on example.invalid / example.com.
import { createHash } from 'node:crypto';
import { setAdResultSwitches } from '../../src/modules/adresult/index.ts';
import { addContactPoint, createContact } from '../../src/modules/contact/index.ts';
import type { AdPlatform } from '../../src/platform/adresults/index.ts';
import {
  actx,
  business,
  MINUTE,
  mode,
  newLead,
  rule,
  type SenderRig,
  settle,
  simOf,
  type World,
  word,
} from './ad-sender.ts';
import { ctxOf } from './ad-sharing.ts';

export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** Known vectors: the plain value is written out, the hash is its SHA-256 as computed outside the product. */
export const VECTORS = {
  phone: '+971500880001',
  /** Meta: digits with the country code, no plus */
  metaPhoneHash: '783ab0d8e2ddd537ad1445409fafbbecc25ea1573c124bcab6a35cbc91759ca5',
  /** Google: E.164 with the plus */
  googlePhoneHash: 'f0d4c3b5dceae9d26d9baeb76a5596edd61ab7d8f02f8929b0480815f94b0761',
  email: 'asha.test@example.com',
  emailHash: '89cec3ad1dc7746aa0fde9ac96ac0f9dffbb12a6769c5340af6a11a8e020291c',
  /** a Gmail-family address with a dot in its local part: Google removes the dot, Meta keeps it */
  gmail: 'test.user@googlemail.com',
  metaGmailHash: 'f60f8555710483f6d082157013ca06779173aa5454a6f0255dcf2258f007a834',
  googleGmailHash: '06bfc6aa38674253530e62f2b585d63e3786cbb759b81b73df34ae80894d8813',
  /** Meta's own two known answers (its Conversions API page): fixed expected values, never computed by the code under test */
  metaPageEmail: 'john_smith@gmail.com',
  metaPageEmailHash: '62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f',
  metaPagePhone: '+16505551212',
  metaPagePhoneHash: 'e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176',
  /** Google's own page example for a Gmail address: dots and the plus part are removed */
  googlePageEmail: 'cloudy.sanfrancisco+shopping@gmail.com',
  googlePageEmailHash: '223ebda6f6889b1494551ba902d9d381daf2f642bae055888e96343d53e9f9c4',
  /** the same address as Meta hashes it: nothing removed */
  metaOfGooglePageEmailHash: '8dd4a9bf850242873c14976125edabc35096192b784626a5641a7d2de56e3c1e',
  googlemailPageEmail: 'cloudy.sanfrancisco+shopping@googlemail.com',
  googlemailPageEmailHash: '332ed5427d17deb381928a719533e85046d68d7e45553abb805852b7d631fcb7',
  /** Google: another domain keeps its dots and its plus */
  otherDomainEmail: 'user.name+NYC@Example.com',
  otherDomainEmailHash: 'f109a2a632fbcea5fc82049f50beed3d8621bf9034399f437fb622222acccdac',
  googlePagePhoneHash: '1e231c66011e7a2d867a9cfae267a6aff103cf4913640b6e71a99850fc0ffbc8',
} as const;

export interface KeyedOptions {
  platform?: AdPlatform;
  /** a value to add as the primary phone / e-mail of the lead's person (true: the vector's value) */
  phone?: string | true;
  email?: string | true;
  /** the business's switches for sending the hashed phone and e-mail (off at first, as in the product) */
  switches?: { phone?: boolean; email?: boolean };
  /** the lead's click: none (default) or a platform id */
  click?: 'none' | 'meta' | 'google';
  /** the rule's waiting time in minutes (default 0) */
  waitMinutes?: number;
  /** more rules (other targets, the same event) made before the lead: the lead gets one row for each */
  extraRules?: number;
  /** another lead in the same business and the same rule */
  like?: Keyed;
}

export interface Keyed {
  w: World;
  platform: AdPlatform;
  leadId: string;
  contactId: string;
  /** the row the consumer made (absent when it made none) */
  rowId: string | undefined;
  target: string;
  ruleId: string;
  phone: string | undefined;
  email: string | undefined;
  eventId: string | undefined;
}

/**
 * A live business with one rule and one lead. The business's switches are set BEFORE the lead exists (so the consumer sees them);
 * the person's phone and e-mail are added right after the lead and before the consumer runs. No connection: the test connects.
 */
export async function keyed(r: SenderRig, label: string, o: KeyedOptions = {}): Promise<Keyed> {
  const platform = o.platform ?? o.like?.platform ?? 'meta';
  const w = o.like?.w ?? (await business(r, label));
  const tenantId = w.tn.tenantId;
  let ruleId = o.like?.ruleId as string;
  const target = o.like?.target ?? (platform === 'meta' ? `Lead${word()}` : `Conversion${word()}`);
  if (!o.like) {
    await mode(r, w, platform, 'live');
    r.clock.advance(MINUTE);
    await r.t.db.withTenant(tenantId, (tx) =>
      setAdResultSwitches(actx(r, tx), platform, {
        sendPhoneHash: o.switches?.phone ?? false,
        sendEmailHash: o.switches?.email ?? false,
      }),
    );
    ruleId = (
      await rule(r, w, { platform, event: 'lead_received', target, waitMinutes: o.waitMinutes ?? 0 } as never)
    ).id;
    for (let i = 0; i < (o.extraRules ?? 0); i++)
      await rule(r, w, {
        platform,
        event: 'lead_received',
        target: `${platform === 'meta' ? 'Lead' : 'Conversion'}${word()}`,
        waitMinutes: 0,
      } as never);
    r.clock.advance(MINUTE);
  }
  simOf(r, w, platform);
  const lead = await newLead(r, w, { click: o.click ?? 'none' });
  const phone = o.phone === true ? VECTORS.phone : o.phone;
  const email = o.email === true ? VECTORS.email : o.email;
  await r.t.db.withTenant(tenantId, async (tx) => {
    const c = ctxOf({ t: r.t, clock: r.clock, registry: r.runtime.registry }, tx);
    if (phone) await addContactPoint(c, lead.contactId, { kind: 'phone', value: phone, primary: true });
    if (email) await addContactPoint(c, lead.contactId, { kind: 'email', value: email, primary: true });
  });
  if (o.click === 'meta')
    await r.root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      lead.id,
      `2${String(Math.floor(Math.random() * 1e14)).padStart(15, '0')}`,
    ]);
  await settle(r);
  const row = (
    await r.root.query('select id, event_id from adresult.ad_result where inquiry_id = $1', [lead.id])
  ).rows[0] as { id: string; event_id: string | null } | undefined;
  r.clock.advance(MINUTE);
  return {
    w,
    platform,
    leadId: lead.id,
    contactId: lead.contactId,
    rowId: row?.id,
    target,
    ruleId,
    phone,
    email,
    eventId: row?.event_id ?? undefined,
  };
}

/** the sender of a business without the ability to match by hashed phone or e-mail (an adapter that has none) */
export function withoutMatchKeys(r: SenderRig, w: World, platform: AdPlatform): void {
  const sim = simOf(r, w, platform);
  const { matchKeys: _dropped, ...rest } = sim.sender as typeof sim.sender & { matchKeys?: unknown };
  r.sims.set(`${w.tn.tenantId}:${platform}`, { sender: rest as typeof sim.sender, controls: sim.controls });
}

/** a person whose phone and e-mail are their PRIMARY points (as every intake path of the product makes them) */
export async function primaryPerson(
  rig: { t: SenderRig['t']; clock: SenderRig['clock']; registry: SenderRig['runtime']['registry'] },
  tn: { tenantId: string; locationIds: string[] },
  name: string,
  o: { phone?: string; email?: string } = {},
): Promise<{ id: string }> {
  return rig.t.db.withTenant(tn.tenantId, async (tx) => {
    const c = ctxOf(rig, tx);
    const k = await createContact(c, { name, locationId: tn.locationIds[0] as string });
    if (o.phone) await addContactPoint(c, k.id, { kind: 'phone', value: o.phone, primary: true });
    if (o.email) await addContactPoint(c, k.id, { kind: 'email', value: o.email, primary: true });
    return { id: k.id };
  });
}

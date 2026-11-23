// Who a lead is, decided ONE way for the submit route and for processing (M5 isolation review M1): a lead is identified
// only by a phone the locale component accepts (in the country of its Location) or an e-mail that looks like one. A
// website form is refused at submit time by exactly the rule processing applies, so an accepted lead is never dropped
// later for a reason the sender was not told. Nothing here logs; the values are personal data.
import type { TenantTx } from '../db/index.ts';
import { normalizePhone } from '../locale/index.ts';
import type { FormIntake } from './form-mapping.ts';

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export interface LeadLocation {
  readonly id: string;
  readonly phoneCountry: string;
}

export interface LeadIdentity {
  /** E.164, or undefined when there is no phone or it is not one */
  readonly phone: string | undefined;
  /** lower case, or undefined */
  readonly email: string | undefined;
  /** the mapped Location when it exists in this tenant */
  readonly mapped: LeadLocation | undefined;
  /** the tenant's first Location (oldest, then id): the phone country when nothing is mapped */
  readonly first: LeadLocation | undefined;
}

async function locationOf(tx: TenantTx, id: string | null): Promise<LeadLocation | undefined> {
  if (id === null) return undefined;
  const r = await tx.db
    .selectFrom('platform.location')
    .select(['id', 'phone_country'])
    .where('id', '=', id)
    .executeTakeFirst();
  return r && { id: r.id, phoneCountry: r.phone_country };
}

async function firstLocation(tx: TenantTx): Promise<LeadLocation | undefined> {
  const r = await tx.db
    .selectFrom('platform.location')
    .select(['id', 'phone_country'])
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  return r && { id: r.id, phoneCountry: r.phone_country };
}

export const normalizeLeadEmail = (raw: string | null): string | undefined => {
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  return EMAIL.test(v) ? v : undefined;
};

/** The lead's identity under the tenant's Locations (RLS: a mapped id of another tenant is not found). */
export async function leadIdentity(tx: TenantTx, intake: FormIntake): Promise<LeadIdentity> {
  const mapped = await locationOf(tx, intake.locationId);
  const first = await firstLocation(tx);
  const country = (mapped ?? first)?.phoneCountry ?? '';
  const phone =
    intake.contact.phone === null ? undefined : normalizePhone(intake.contact.phone, country)?.e164;
  return { phone, email: normalizeLeadEmail(intake.contact.email), mapped, first };
}

export const isIdentified = (id: LeadIdentity): boolean => id.phone !== undefined || id.email !== undefined;

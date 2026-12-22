// Which Inquiry and Referrer change feed entries a caller may see (M12-11, PADR-043), for many ids at once: an Inquiry as
// `GET /v1/inquiries/{id}` decides; a Referrer as `GET /v1/referrers` does (there is no read of one).
import type { FeedRule } from '../../platform/feed/index.ts';
import { contactsHeldFrom, getContacts } from '../contact/index.ts';
import { visibleInquiryIds } from './commands.ts';

const inquiry: FeedRule = {
  permissions: ['inquiries.view'],
  readable: async (tx, { grants }, ids) => {
    const f = grants.locations('inquiries.view');
    if (f === 'none') return new Set();
    return new Set(
      await visibleInquiryIds(tx, { locations: f === 'all' ? 'all' : f.locationIds, ids }, grants),
    );
  },
};

const REFERRER = ['inquiries.view', 'inquiry_settings.manage'] as const;

/** A Company Referrer for every reader; a person only while active, in the caller's Contact scope and not held from them. */
const referrer: FeedRule = {
  permissions: REFERRER,
  readable: async (tx, { grants }, ids) => {
    if (!REFERRER.some((p) => grants.hasAny(p))) return new Set();
    const rows = await tx.db
      .selectFrom('inquiry.referrer')
      .select(['id', 'contact_id'])
      .where('id', 'in', ids)
      .execute();
    const people = (await getContacts(tx, [...new Set(rows.flatMap((r) => r.contact_id ?? []))])).filter(
      (c) => c.status === 'active' && grants.has('contacts.view', c.locationId ?? undefined),
    );
    const hidden = await contactsHeldFrom(
      tx,
      grants,
      people.map((c) => c.id),
    );
    const seen = new Set(people.filter((c) => !hidden.has(c.id)).map((c) => c.id));
    return new Set(rows.filter((r) => r.contact_id === null || seen.has(r.contact_id)).map((r) => r.id));
  },
};

export const inquiryFeedRules = { inquiry, referrer };

// Which change feed entries of the Contact module's types a caller may see (M12-11, PADR-043): the ids whose own GET would
// answer them now, many at once. `GET /v1/contacts/{id}` answers an active Contact the caller may read, and sends a merged
// one on to its survivor when they may read that too; an erased one answers 410, so it is not here.
// Break-glass does not count: it opens one named Contact, audited each time, and a feed is not that. A held Contact is
// hidden from everyone, holders of retention_hold.view included: every read of a held record is audited, and the feed writes
// no audit rows. `removed_from_scope` told the clients; the release of the hold writes `updated`.
import type { TenantTx } from '../../platform/db/index.ts';
import type { FeedCaller, FeedRule } from '../../platform/feed/index.ts';
import { ledgerEntry } from '../../platform/retention/index.ts';
import { readableAmong } from './reach.ts';

const VIEW = ['contacts.view'] as const;

const contactRows = (tx: TenantTx, ids: string[]) =>
  tx.db
    .selectFrom('contact.contact')
    .select(['id', 'location_id as locationId', 'status', 'merged_into as mergedInto'])
    .where('id', 'in', ids)
    .execute();

async function contactsAnswered(tx: TenantTx, caller: FeedCaller, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await contactRows(tx, ids);
  const known = new Set(rows.map((r) => r.id));
  const survivors = [...new Set(rows.flatMap((r) => (r.mergedInto ? [r.mergedInto] : [])))].filter(
    (id) => !known.has(id),
  );
  const all = survivors.length === 0 ? rows : [...rows, ...(await contactRows(tx, survivors))];
  const readable = await readableAmong(tx, caller.clock, caller.grants, caller.principal, all);
  return new Set(
    rows
      .filter(
        (r) =>
          readable.has(r.id) &&
          (r.status === 'active' ||
            (r.status === 'merged' && r.mergedInto !== null && readable.has(r.mergedInto))),
      )
      .map((r) => r.id),
  );
}

const contact: FeedRule = { permissions: VIEW, readable: contactsAnswered };

/** No route reads one consent record: it is as visible as the Contact it belongs to. */
const consent: FeedRule = {
  permissions: VIEW,
  readable: async (tx, caller, ids) => {
    const rows = await tx.db
      .selectFrom('contact.consent')
      .select(['id', 'contact_id'])
      .where('id', 'in', ids)
      .execute();
    const seen = await contactsAnswered(tx, caller, [
      ...new Set(rows.flatMap((r) => (r.contact_id ? [r.contact_id] : []))),
    ]);
    return new Set(rows.filter((r) => r.contact_id !== null && seen.has(r.contact_id)).map((r) => r.id));
  },
};

/** No route reads one relationship: it needs both of its Contacts. */
const relationship: FeedRule = {
  permissions: VIEW,
  readable: async (tx, caller, ids) => {
    const rows = await tx.db
      .selectFrom('contact.relationship')
      .select(['id', 'from_contact_id', 'to_contact_id'])
      .where('id', 'in', ids)
      .execute();
    const seen = await contactsAnswered(tx, caller, [
      ...new Set(rows.flatMap((r) => [r.from_contact_id, r.to_contact_id])),
    ]);
    return new Set(
      rows.filter((r) => seen.has(r.from_contact_id) && seen.has(r.to_contact_id)).map((r) => r.id),
    );
  },
};

/**
 * `GET /v1/contact-merges/{id}`: both Contacts in the caller's Locations, treating does not count; merged and erased ones
 * too, until the erasure ledger has let go of an erased side.
 */
const contactMerge: FeedRule = {
  permissions: VIEW,
  readable: async (tx, { clock, grants, principal }, ids) => {
    const rows = await tx.db
      .selectFrom('contact.merge_request')
      .select(['id', 'loser_id', 'survivor_id'])
      .where('id', 'in', ids)
      .execute();
    if (rows.length === 0) return new Set();
    const pairs = await contactRows(tx, [...new Set(rows.flatMap((r) => [r.loser_id, r.survivor_id]))]);
    const seen = await readableAmong(tx, clock, grants, principal, pairs, { treating: false });
    for (const c of pairs)
      if (c.status === 'erased' && !(await ledgerEntry(tx, clock, 'contact', c.id))) seen.delete(c.id);
    return new Set(rows.filter((r) => seen.has(r.loser_id) && seen.has(r.survivor_id)).map((r) => r.id));
  },
};

export const contactFeedRules = { contact, consent, relationship, contact_merge: contactMerge };

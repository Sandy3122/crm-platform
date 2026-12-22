// A new id for a tenant's change feed (M12-10). Every cursor carries the id of the feed that gave it, so after this each
// client gets 410 `cursor_expired` once and reads in full. Needed when the whole database was put back to an earlier point:
// the numbers then start again from an older value, and a client's position would silently skip the entries that reuse them.
// An operator runs it (tools/ops/renew-feed.ts). A tenant restore or move never needs it: a restore only adds entries with
// new numbers to the tenant's own feed, and a moved clinic has the new tenant's feed, with its own id.
import { audit } from '../audit/index.ts';
import { type Database, sql } from '../db/index.ts';

export interface RenewedFeed {
  tenantId: string;
  /** a short code when this tenant's feed was not renewed */
  error?: string;
}

/** Each tenant in its own transaction with its audit row; one that fails is reported and the others go on. */
export async function renewFeeds(
  db: Database,
  o: { tenantIds: readonly string[]; operator: string; ticket: string; correlationId: string },
): Promise<RenewedFeed[]> {
  const out: RenewedFeed[] = [];
  for (const tenantId of o.tenantIds) {
    try {
      await db.withTenant(tenantId, async (tx) => {
        const r = await sql`update platform.feed_state set feed_id = gen_random_uuid()`.execute(tx.db);
        if (r.numAffectedRows !== 1n) throw Object.assign(new Error('no feed row'), { code: 'no_feed' });
        await audit(tx, {
          actorType: 'operator',
          actorId: null,
          action: 'feed.renewed',
          entityType: 'tenant',
          entityId: tenantId,
          correlationId: o.correlationId,
          data: { operator: o.operator, ticket: o.ticket },
        });
      });
      out.push({ tenantId });
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      out.push({
        tenantId,
        error: typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : 'unknown',
      });
    }
  }
  return out;
}

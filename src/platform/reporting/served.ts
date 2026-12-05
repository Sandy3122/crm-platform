// Which definition version of a rollup kind a tenant's reports are SERVED from (M7-15; PADR-052: "old-version rows keep being
// served until the new version is complete"; A6 gap d). The code's `definitionVersion` is the version rows are WRITTEN under.
// Readers do not read it: they ask `servedVersion`, which is the tenant's pointer in `platform.rollup_served`. The pointer moves
// to the new version in the same transaction that ends a full rebuild (`markServed`), never earlier, so a report is never
// half old and half new and never empty because a kind's version was raised.
//
// A migration cannot backfill the pointer (it cannot see tenant data), so a missing pointer is read as: the highest version that
// has rows, or the code's own version when there are none. The first write under a higher version records the pointer first
// (`ensureServed`), so the answer cannot jump to a half-built version.
import { sql, type TenantTx } from '../db/index.ts';

interface KindRef {
  name: string;
  definitionVersion: number;
}

/** What the tenant's pointer says, before it is capped by this build's own version. */
async function recordedVersion(tx: TenantTx, kind: KindRef): Promise<number> {
  const r = await sql<{ v: number }>`
    select coalesce(
      (select served_version from platform.rollup_served where kind = ${kind.name}),
      (select max(definition_version) from platform.rollup where kind = ${kind.name}),
      ${kind.definitionVersion}) as v`.execute(tx.db);
  return r.rows[0]?.v ?? kind.definitionVersion;
}

/**
 * The version this tenant's reports of the kind read. Never higher than this build's own version: a build never reads rows
 * written by code newer than itself (a rolling deploy where the old build still runs, or a release reverted to a lower
 * version), whatever the pointer says.
 */
export async function servedVersion(tx: TenantTx, kind: KindRef): Promise<number> {
  return Math.min(await recordedVersion(tx, kind), kind.definitionVersion);
}

/**
 * Before rows are written under the code's version: when older rows exist and no pointer says what is served, record the
 * older version, so the rows about to be written are not served until the rebuild that completes them. Returns true when it
 * recorded one: the caller then queues the full rebuild that will switch the version.
 */
export async function ensureServed(tx: TenantTx, kind: KindRef, now: Date): Promise<boolean> {
  const r = await sql<{ served_version: number }>`
    insert into platform.rollup_served (kind, served_version, switched_at)
    select ${kind.name}, old.v, ${now}
    from (select max(definition_version) as v from platform.rollup
          where kind = ${kind.name} and definition_version < ${kind.definitionVersion}) old
    where old.v is not null
      and not exists (select 1 from platform.rollup_served where kind = ${kind.name})
    on conflict (tenant_id, kind) do nothing
    returning served_version`.execute(tx.db);
  return r.rows.length > 0;
}

/**
 * A full rebuild of the kind under the code's version is complete: serve exactly that version from now on. It is the code's
 * version, not "the highest seen": after a release is reverted to a lower version, the completed rebuild serves that one.
 */
export async function markServed(tx: TenantTx, kind: KindRef, now: Date): Promise<void> {
  await sql`
    insert into platform.rollup_served (kind, served_version, switched_at)
    values (${kind.name}, ${kind.definitionVersion}, ${now})
    on conflict (tenant_id, kind)
    do update set served_version = excluded.served_version, switched_at = excluded.switched_at
    where platform.rollup_served.served_version <> excluded.served_version`.execute(tx.db);
}

/**
 * True when what is recorded as served is not this build's version (older after a release that raised it, or newer after one
 * that was reverted): a full rebuild is due. While an old and a new build run side by side the two can ask in turn; that
 * lasts as long as the rolling deploy.
 */
export async function rebuildDue(tx: TenantTx, kind: KindRef): Promise<boolean> {
  return (await recordedVersion(tx, kind)) !== kind.definitionVersion;
}

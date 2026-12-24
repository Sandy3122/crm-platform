// The erasures of a moved clinic in its new tenant (M12-02f; PADR-029, 031, 042). A move leaves the old tenant's ledger behind, so
// it copies the entries and their fingerprints. Each copied fingerprint keeps the key that made it (`key_owner`, see
// `keyOwners` in index.ts): it cannot be made again, because nobody has the number any more.
//
// The two tenants are never read in one transaction: `erasuresOf` runs in the source, the other two in the target. What passes
// between them holds ids, dates and keyed hashes, never a number or an address. It is not a count of people: one person can have
// many fingerprints, and an erasure can have none.
import { sql, type TenantTx } from '../db/index.ts';
import { type FingerprintKeys, fingerprint, keyCheckValue } from './index.ts';

/** One erasure of the source, as JSON gives it (dates as text, so no digit is lost). */
export interface ErasureCopy {
  id: string;
  entity_type: string;
  record_id: string;
  related_ids: string[];
  erased_at: string;
  keep_until: string;
  prints: {
    kind: 'phone' | 'email';
    print: string;
    key_version: number;
    /** never empty here: the tenant whose key made it */
    key_owner: string;
    created_at: string;
  }[];
}

/** entries of one statement */
const PAGE = 200;

/** Every erasure of this transaction's tenant with its fingerprints. */
export async function erasuresOf(tx: TenantTx): Promise<ErasureCopy[]> {
  const out: ErasureCopy[] = [];
  for (let after: string | null = null; ; ) {
    const page: { e: ErasureCopy }[] = (
      await sql<{ e: ErasureCopy }>`
        select jsonb_build_object(
                 'id', l.id, 'entity_type', l.entity_type, 'record_id', l.record_id, 'related_ids', to_jsonb(l.related_ids),
                 'erased_at', l.erased_at, 'keep_until', l.keep_until,
                 'prints', coalesce((
                   select jsonb_agg(jsonb_build_object(
                            'kind', f.kind, 'print', encode(f.fingerprint, 'hex'), 'key_version', f.key_version,
                            'key_owner', coalesce(f.key_owner, f.tenant_id), 'created_at', f.created_at))
                     from platform.erasure_fingerprint f where f.ledger_id = l.id), '[]'::jsonb)) as e
          from platform.erasure_ledger l
         where ${after === null ? sql`true` : sql`l.id > ${after}::uuid`}
         order by l.id limit ${PAGE}`.execute(tx.db)
    ).rows;
    out.push(...page.map((r) => r.e));
    if (page.length < PAGE) return out;
    after = page.at(-1)?.e.id ?? null;
  }
}

export const pagesOf = (all: readonly ErasureCopy[]): ErasureCopy[][] =>
  Array.from({ length: Math.ceil(all.length / PAGE) }, (_, i) => all.slice(i * PAGE, (i + 1) * PAGE));

const printsOf = (page: readonly ErasureCopy[]): string =>
  JSON.stringify(
    page.flatMap((e) =>
      e.prints.map((p) => ({ ...p, entry: e.id, entity_type: e.entity_type, record_id: e.record_id })),
    ),
  );
const PRINT = sql`as p(entry uuid, entity_type text, record_id uuid, kind text, print text, key_version smallint, key_owner uuid, created_at timestamptz)`;

/**
 * Writes them into this transaction's tenant; what is here already stays as it is, so it can be repeated. Same ids, dates and related
 * ids; who erased is left empty (a person of the other tenant). A record that is in the ledger here under another entry keeps that
 * entry: the fingerprints go to it, with a new check row, because a check row names its entry (`keyCheckValue`).
 */
export async function addErasureCopies(
  tx: TenantTx,
  keys: FingerprintKeys | undefined,
  page: readonly ErasureCopy[],
): Promise<{ entries: number; prints: number }> {
  if (page.length === 0) return { entries: 0, prints: 0 };
  const entries = await sql`
    insert into platform.erasure_ledger (id, entity_type, record_id, related_ids, erased_by, erased_at, keep_until)
    select e.id, e.entity_type, e.record_id, e.related_ids, null, e.erased_at, e.keep_until
      from jsonb_to_recordset(${JSON.stringify(page.map(({ prints: _, ...e }) => e))}::jsonb)
        as e(id uuid, entity_type text, record_id uuid, related_ids uuid[], erased_at timestamptz, keep_until timestamptz)
    on conflict do nothing returning id`.execute(tx.db);
  const list = printsOf(page);
  const added = await sql`
    insert into platform.erasure_fingerprint (kind, fingerprint, key_version, ledger_id, created_at, key_owner)
    select p.kind, decode(p.print, 'hex'), p.key_version, l.id, p.created_at, nullif(p.key_owner, platform.current_tenant_id())
      from jsonb_to_recordset(${list}::jsonb) ${PRINT}
      join platform.erasure_ledger l on l.entity_type = p.entity_type and l.record_id = p.record_id
    on conflict do nothing returning ledger_id`.execute(tx.db);
  const other = await sql<{ ledger_id: string; key_version: number; key_owner: string }>`
    select distinct l.id as ledger_id, p.key_version, p.key_owner
      from jsonb_to_recordset(${list}::jsonb) ${PRINT}
      join platform.erasure_ledger l on l.entity_type = p.entity_type and l.record_id = p.record_id
     where l.id <> p.entry`.execute(tx.db);
  for (const o of other.rows) {
    if (!keys) throw new Error('no fingerprint key configured');
    await sql`
      insert into platform.erasure_fingerprint (kind, fingerprint, key_version, ledger_id, created_at, key_owner)
      select 'phone', ${fingerprint(keys.forTenant(o.key_owner, o.key_version), 'phone', keyCheckValue(o.ledger_id))},
             ${o.key_version}, l.id, l.erased_at, nullif(${o.key_owner}::uuid, platform.current_tenant_id())
        from platform.erasure_ledger l where l.id = ${o.ledger_id}
      on conflict do nothing`.execute(tx.db);
  }
  return { entries: entries.rows.length, prints: added.rows.length };
}

/** The erased records of `all` that this transaction's tenant does not know, or not with every fingerprint. */
export async function erasuresMissing(tx: TenantTx, all: readonly ErasureCopy[]): Promise<string[]> {
  const missing = new Set<string>();
  for (const page of pagesOf(all)) {
    const r = await sql<{ record_id: string }>`
      select e.record_id from jsonb_to_recordset(${JSON.stringify(page)}::jsonb) as e(entity_type text, record_id uuid)
       where not exists (select 1 from platform.erasure_ledger l
                          where l.entity_type = e.entity_type and l.record_id = e.record_id)
      union
      select p.record_id from jsonb_to_recordset(${printsOf(page)}::jsonb) ${PRINT}
       where not exists (select 1 from platform.erasure_fingerprint f
                          where f.kind = p.kind and f.key_version = p.key_version
                            and f.fingerprint = decode(p.print, 'hex'))`.execute(tx.db);
    for (const x of r.rows) missing.add(x.record_id);
  }
  return [...missing].sort();
}

// M16 C0: the secret store the connection tests watch, planted faults, and a scan for planted strings. Synthetic data only.
import type { Client } from 'pg';
import { InMemorySecretStore, type SecretRef } from '../../src/platform/secrets/index.ts';

/**
 * The real in-memory store with a hook before and after each call and the values it was given. A hook that throws plays a crash or a
 * store that is down at exactly that step.
 */
export class SpyStore extends InMemorySecretStore {
  readonly given = new Map<string, string>();
  before: Partial<Record<'putAt' | 'remove', (ref: string) => unknown>> = {};
  after: Partial<Record<'putAt' | 'remove', (ref: string) => unknown>> = {};
  /** how many times each call was made */
  readonly calls = { putAt: 0, remove: 0 };
  override async putAt(tenantId: string, ref: SecretRef, value: string): Promise<void> {
    this.calls.putAt++;
    await this.before.putAt?.(ref);
    await super.putAt(tenantId, ref, value);
    this.given.set(ref, value);
    await this.after.putAt?.(ref);
  }
  override async remove(ref: SecretRef): Promise<void> {
    this.calls.remove++;
    await this.before.remove?.(ref);
    await super.remove(ref);
    await this.after.remove?.(ref);
  }
  /** the store is whole again */
  heal(): void {
    this.before = {};
    this.after = {};
  }
  get live(): ReadonlySet<string> {
    return new Set(this.refs());
  }
}

/** A trigger that raises while it is armed (as the postgres role): a fault inside one statement of the application. */
export async function plantFault(
  pg: Client,
  o: { name: string; table: string; when: string; event?: 'insert' | 'update' | 'delete' },
): Promise<{ arm(): Promise<void>; disarm(): Promise<void>; remove(): Promise<void> }> {
  const flag = `public.fault_${o.name}`;
  await pg.query(`create table if not exists ${flag} (armed boolean not null)`);
  await pg.query(`truncate ${flag}`);
  await pg.query(`insert into ${flag} values (false)`);
  await pg.query(`grant select on ${flag} to public`);
  await pg.query(
    `create or replace function public.fault_fn_${o.name}() returns trigger language plpgsql security definer set search_path = pg_catalog, public as
     $f$ begin if (select armed from ${flag} limit 1) then raise exception 'planted fault' using errcode = 'P0001'; end if; return new; end $f$`,
  );
  await pg.query(`drop trigger if exists fault_${o.name} on ${o.table}`);
  await pg.query(
    `create trigger fault_${o.name} before ${o.event ?? 'update'} on ${o.table} for each row when (${o.when}) execute function public.fault_fn_${o.name}()`,
  );
  const set = (v: boolean) => pg.query(`update ${flag} set armed = ${v}`).then(() => undefined);
  return {
    arm: () => set(true),
    disarm: () => set(false),
    remove: async () => {
      await pg.query(`drop trigger if exists fault_${o.name} on ${o.table}`);
    },
  };
}

/**
 * The tables (every schema) whose rows hold any of the planted strings in any column, as text: a table name and a count. The tables in
 * `except` are left out (the one that is allowed to name a reference).
 */
export async function scanTables(
  pg: Client,
  needles: string[],
  except: string[] = [],
): Promise<Record<string, number>> {
  const tables = (
    await pg.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    if (except.includes(name)) continue;
    const r = await pg.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles
        .map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`)
        .join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

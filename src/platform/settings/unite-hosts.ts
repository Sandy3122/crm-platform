// The Unite API hosts, live (M15-S2; owner, 2026-12-30: "no setting may ever need a server restart"). Which host a Unite
// connection talks to is found, in this order:
//   1. the console: the value an owner set on Platform settings (platform.platform_setting, a text row);
//   2. the server: UNITE_SANDBOX_URL / UNITE_PRODUCTION_URL of the deployment (config.unite);
//   3. built in: the sandbox host only (docs/status/UNITE-CONTRACT-GAPS.md L1). Production has none: Unite gives it at go-live.
// The resolver reads the console values with a short in-process cache (30 s by default, never more than 60 s), so a change
// reaches the API and every worker without a restart. A change made on this process clears its cache at once.
//
// A console value can only ever name a Unite host (uniteuae.care, uniteemr.org or a subdomain of one), over https, with no user,
// port, path, query or fragment: a business's Unite keys are sent to that host, so it must never be a foreign one. The server
// value is the deployment's own setting and is not checked here (tests point it at a local fake).
//
// Reading never fails a poll: when the database read fails (for example on schema 106, which has no value_text column yet), the
// last values read are kept, or none, and the server or built-in host is used. Codes only are reported, never a value.
import type { Clock } from '../clock/index.ts';
import type { Database, PlatformTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';

export type UniteEnvironment = 'sandbox' | 'production';
export const UNITE_ENVIRONMENTS: readonly UniteEnvironment[] = ['sandbox', 'production'];

/** The sandbox host Unite's API Explorer uses (its tokens say environment TEST, which the client checks). */
export const UNITE_BUILT_IN_SANDBOX_URL = 'https://ucexternalapiprod.uniteuae.care';

/** The setting names, one per environment. */
export const UNITE_HOST_SETTING = {
  sandbox: 'unite_sandbox_url',
  production: 'unite_production_url',
} as const satisfies Record<UniteEnvironment, string>;

/** The domains a console value may name (the domain itself or any subdomain). */
export const UNITE_DOMAINS = ['uniteuae.care', 'uniteemr.org'] as const;

export type UniteHostProblem =
  | 'format'
  | 'not_https'
  | 'credentials'
  | 'port'
  | 'path'
  | 'query'
  | 'fragment'
  | 'host_not_allowed';

const HOST_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/**
 * A console value as typed: its https origin, or why it is refused. The empty value is not handled here (it clears the
 * setting; the caller decides that before calling).
 */
export function checkUniteHost(
  raw: string,
): { ok: true; origin: string } | { ok: false; problem: UniteHostProblem } {
  const v = raw.trim();
  if (v.length === 0 || v.length > 300 || /\s/.test(v)) return { ok: false, problem: 'format' };
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return { ok: false, problem: 'format' };
  }
  if (url.protocol !== 'https:') return { ok: false, problem: 'not_https' };
  if (url.username !== '' || url.password !== '' || v.includes('@'))
    return { ok: false, problem: 'credentials' };
  if (url.port !== '') return { ok: false, problem: 'port' };
  // URL drops an empty "?" or "#": the typed text is looked at too
  if (url.search !== '' || v.includes('?')) return { ok: false, problem: 'query' };
  if (url.hash !== '' || v.includes('#')) return { ok: false, problem: 'fragment' };
  if (url.pathname !== '/') return { ok: false, problem: 'path' };
  const host = url.hostname;
  if (!HOST_NAME.test(host) || host.length > 253) return { ok: false, problem: 'format' };
  if (!UNITE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`)))
    return { ok: false, problem: 'host_not_allowed' };
  return { ok: true, origin: `https://${host}` };
}

export type UniteHostSource = 'console' | 'server' | 'built_in' | 'none';

/** What the console shows for one environment: the host in force, where it comes from, and the values under it. */
export interface UniteHostView {
  value: string | null;
  source: UniteHostSource;
  consoleValue: string | null;
  serverValue: string | null;
  builtInValue: string | null;
  changedAt: string | null;
}

export interface UniteHostResolver {
  /** the host in force for an environment, or undefined when there is none (the polls then hold quietly) */
  hostFor(environment: UniteEnvironment): Promise<string | undefined>;
  /** both environments as the console shows them (read fresh) */
  view(): Promise<Record<UniteEnvironment, UniteHostView>>;
  /** forget the cached console values and any read in flight (after a change on this process) */
  invalidate(): void;
}

export interface UniteHostResolverOptions {
  db: Pick<Database, 'withPlatform'>;
  clock: Clock;
  /** the deployment's UNITE_SANDBOX_URL / UNITE_PRODUCTION_URL (config.unite) */
  server?: { sandboxUrl?: string | undefined; productionUrl?: string | undefined } | undefined;
  /** the built-in hosts; default: the sandbox host only. Tests may pass {} so nothing outside is ever named. */
  builtIn?: Partial<Record<UniteEnvironment, string>> | undefined;
  /** how long console values are kept; default 30 s, at most 60 s */
  cacheMs?: number | undefined;
  /** a failed read, as a code (the PostgreSQL code or 'read_failed'); never a value */
  onReadError?: ((code: string) => void) | undefined;
}

export const UNITE_HOST_CACHE_MS = 30_000;
const MAX_CACHE_MS = 60_000;

type ConsoleRows = Map<UniteEnvironment, { value: string; changedAt: Date }>;

async function readConsoleRows(tx: PlatformTx): Promise<ConsoleRows> {
  const rows = await tx.db
    .selectFrom('platform.platform_setting')
    .select(['name', 'value_text', 'changed_at'])
    .where('name', 'in', [UNITE_HOST_SETTING.sandbox, UNITE_HOST_SETTING.production])
    .execute();
  const out: ConsoleRows = new Map();
  for (const r of rows) {
    const env: UniteEnvironment = r.name === UNITE_HOST_SETTING.sandbox ? 'sandbox' : 'production';
    // a stored value is checked again: a row written around the code (by hand) can never send keys to a foreign host
    if (r.value_text && checkUniteHost(r.value_text).ok)
      out.set(env, { value: r.value_text, changedAt: r.changed_at });
  }
  return out;
}

export function uniteHostResolver(o: UniteHostResolverOptions): UniteHostResolver {
  const cacheMs = Math.min(Math.max(o.cacheMs ?? UNITE_HOST_CACHE_MS, 0), MAX_CACHE_MS);
  const builtIn = o.builtIn ?? { sandbox: UNITE_BUILT_IN_SANDBOX_URL };
  const server = (env: UniteEnvironment) =>
    (env === 'sandbox' ? o.server?.sandboxUrl : o.server?.productionUrl) || undefined;
  let cached: { at: number; rows: ConsoleRows } | undefined;
  let loading: Promise<ConsoleRows> | undefined;
  // raised by invalidate(): a read that started before it never fills the cache, so no old host is kept after a change
  let generation = 0;

  const load = (): Promise<ConsoleRows> => {
    if (loading) return loading;
    const gen = generation;
    const read: Promise<ConsoleRows> = o.db
      .withPlatform(readConsoleRows)
      .catch((e: unknown) => {
        const code = (e as { code?: unknown } | null)?.code;
        o.onReadError?.(typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'read_failed');
        // keep what was read last; the next read is tried after the cache window
        return cached?.rows ?? new Map();
      })
      .then((rows) => {
        if (gen === generation) cached = { at: o.clock.now().getTime(), rows };
        return rows;
      })
      .finally(() => {
        if (loading === read) loading = undefined;
      });
    loading = read;
    return read;
  };
  const forget = () => {
    generation += 1;
    cached = undefined;
    loading = undefined;
  };
  const rows = async (): Promise<ConsoleRows> =>
    cached && o.clock.now().getTime() - cached.at < cacheMs ? cached.rows : load();

  const viewOf = (env: UniteEnvironment, r: ConsoleRows): UniteHostView => {
    const c = r.get(env);
    const s = server(env) ?? null;
    const b = builtIn[env] ?? null;
    const [value, source]: [string | null, UniteHostSource] = c
      ? [c.value, 'console']
      : s
        ? [s, 'server']
        : b
          ? [b, 'built_in']
          : [null, 'none'];
    return {
      value,
      source,
      consoleValue: c?.value ?? null,
      serverValue: s,
      builtInValue: b,
      changedAt: c ? c.changedAt.toISOString() : null,
    };
  };

  return {
    async hostFor(env) {
      return viewOf(env, await rows()).value ?? undefined;
    },
    async view() {
      forget();
      const r = await load();
      return { sandbox: viewOf('sandbox', r), production: viewOf('production', r) };
    },
    invalidate() {
      forget();
    },
  };
}

/**
 * Sets (a checked https origin) or clears (null) the console value of one environment, inside the caller's platform
 * transaction (the console's activity-log row goes with it). Answers the console value before and after (null: none). A refused
 * value throws UniteHostRefused with its problem code.
 */
export async function setUniteHost(
  tx: PlatformTx,
  input: { environment: UniteEnvironment; value: string | null; operatorId: string; at: Date },
): Promise<{ before: string | null; after: string | null }> {
  if (!isUuid(input.operatorId)) throw new Error('operator id is not valid');
  const name = UNITE_HOST_SETTING[input.environment];
  if (!name) throw new Error('environment is not valid');
  // the console value before the change (the row is locked until this transaction ends), for the change's log line
  const before =
    (
      await tx.db
        .selectFrom('platform.platform_setting')
        .select('value_text')
        .where('name', '=', name)
        .forUpdate()
        .executeTakeFirst()
    )?.value_text ?? null;
  if (input.value === null) {
    await tx.db.deleteFrom('platform.platform_setting').where('name', '=', name).execute();
    return { before, after: null };
  }
  const checked = checkUniteHost(input.value);
  if (!checked.ok) throw new UniteHostRefused(checked.problem);
  await tx.db
    .insertInto('platform.platform_setting')
    .values({
      name,
      value_int: null,
      value_text: checked.origin,
      changed_at: input.at,
      changed_by: input.operatorId,
    })
    .onConflict((oc) =>
      oc.column('name').doUpdateSet({
        value_int: null,
        value_text: checked.origin,
        changed_at: input.at,
        changed_by: input.operatorId,
      }),
    )
    .execute();
  return { before, after: checked.origin };
}

/** A console value that is not an allowed Unite host. */
export class UniteHostRefused extends Error {
  readonly field = 'value';
  readonly problem: UniteHostProblem;
  constructor(problem: UniteHostProblem) {
    super(`value is not valid: ${problem}`);
    this.problem = problem;
  }
}

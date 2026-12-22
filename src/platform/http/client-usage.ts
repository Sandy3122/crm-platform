// Usage per service client (M12-16; PADR-044): how many calls a client made on a day, how many were answered from a
// stored Idempotency-Key, how many used a deprecated part, and how many ended in each stable error code.
//
// Counting is in memory and never touches the request's transaction: a call adds to a few numbers after its answer is
// made. A timer writes the sums in batches through the port. So a lost or slow write can never fail or slow a call.
// What that costs: a process that is killed loses at most the counts since its last write (one minute), and a write
// whose commit went through while the connection broke is counted twice. These are numbers for people, not a bill.
//
// Bounds. Only a client named by a token WE signed is counted (never the token endpoint, where a caller may write any
// client id), the measures are the three below plus the codes of PROBLEMS, and at most `maxClientDays` client-days are
// held; above that a new one is dropped and said. No path, id of a record, query or header value is ever kept.
//
// Several API processes each write their own sums; the port ADDS them to the stored row. Rows go in one fixed order, so
// two processes never lock the same rows in opposite order.
import type { FastifyRequest } from 'fastify';
import type { Clock } from '../clock/index.ts';
import type { BoundLogger } from '../log/index.ts';
import { PROBLEMS, type ProblemCode } from './problems.ts';

/** `error.<code>`: the prefix keeps a code from ever meaning one of the three totals. */
export type UsageMeasure = 'requests' | 'idempotency_replays' | 'deprecated_calls' | `error.${ProblemCode}`;

export interface UsageRow {
  /** the public client id of the token; the port finds the client's row by it, inside the tenant */
  clientId: string;
  /** UTC day of the call, yyyy-mm-dd (platform clock) */
  day: string;
  measure: UsageMeasure;
  count: number;
}

export interface UsageFlushPort {
  /**
   * Adds the counts in ONE short transaction of this tenant. Rows of a client or tenant that is gone are left out
   * silently; anything that throws is kept and tried again at the next write.
   */
  add(tenantId: string, rows: readonly UsageRow[]): Promise<void>;
}

export const USAGE_FLUSH_EVERY_MS = 60_000;
export const USAGE_MAX_CLIENT_DAYS = 10_000;
/** rows of one write: well below PostgreSQL's parameter limit, and a short transaction */
export const USAGE_ROWS_PER_WRITE = 500;
/** how long a stopping process waits for its last write */
export const USAGE_STOP_BUDGET_MS = 3_000;
const DAY_MS = 86_400_000;
/** PostgreSQL: statement timeout, lock timeout */
const WAITED_TOO_LONG: ReadonlySet<string> = new Set(['57014', '55P03']);

interface ClientDay {
  clientId: string;
  day: string;
  counts: Map<UsageMeasure, number>;
}
type Held = Map<string, Map<string, ClientDay>>;

export class ClientUsage {
  readonly #deps: { clock: Clock; port: UsageFlushPort; log: BoundLogger };
  readonly #maxClientDays: number;
  readonly #calls = new WeakMap<FastifyRequest, { tenantId: string; clientId: string; replayed: boolean }>();
  #held: Held = new Map();
  #size = 0;
  #dropped = 0;
  #running: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #giveUp = false;

  constructor(
    deps: { clock: Clock; port: UsageFlushPort; log: BoundLogger },
    opts: { maxClientDays?: number } = {},
  ) {
    this.#deps = deps;
    this.#maxClientDays = opts.maxClientDays ?? USAGE_MAX_CLIENT_DAYS;
  }

  /** client-days held in memory (tests) */
  get size(): number {
    return this.#size;
  }

  /** The pipeline, once the token's signature is verified: this call belongs to this client. */
  begin(req: FastifyRequest, tenantId: string, clientId: string): void {
    this.#calls.set(req, { tenantId, clientId, replayed: false });
  }

  /** The pipeline: the answer came from the stored Idempotency-Key. */
  replayed(req: FastifyRequest): void {
    const call = this.#calls.get(req);
    if (call) call.replayed = true;
  }

  /** The server's send hook, once per answer. Never throws; a call that is not a service client's is ignored. */
  finish(req: FastifyRequest, answer: { problemCode: () => unknown; deprecated: boolean }): void {
    const call = this.#calls.get(req);
    if (!call) return;
    this.#calls.delete(req); // an error while sending runs the hook again: still one call
    const measures: UsageMeasure[] = ['requests'];
    if (call.replayed) measures.push('idempotency_replays');
    if (answer.deprecated) measures.push('deprecated_calls');
    const code = answer.problemCode(); // read only here: most answers are not a service client's
    if (typeof code === 'string' && Object.hasOwn(PROBLEMS, code))
      measures.push(`error.${code as ProblemCode}`);
    const day = this.#deps.clock.now().toISOString().slice(0, 10);
    for (const measure of measures)
      this.#add(call.tenantId, { clientId: call.clientId, day, measure, count: 1 });
  }

  #add(tenantId: string, row: UsageRow): void {
    const key = `${row.day} ${row.clientId}`;
    let entry = this.#held.get(tenantId)?.get(key);
    if (!entry) {
      if (this.#size >= this.#maxClientDays) {
        this.#dropped += row.count;
        return;
      }
      entry = { clientId: row.clientId, day: row.day, counts: new Map() };
      const tenant = this.#held.get(tenantId) ?? new Map<string, ClientDay>();
      tenant.set(key, entry);
      this.#held.set(tenantId, tenant);
      this.#size += 1;
    }
    entry.counts.set(row.measure, (entry.counts.get(row.measure) ?? 0) + row.count);
  }

  /**
   * Kept for the next write. Counts older than yesterday are given up, so a tenant whose writes always fail cannot fill
   * the memory.
   */
  #putBack(tenantId: string, row: UsageRow, oldest: string): void {
    if (row.day >= oldest && !this.#giveUp) this.#add(tenantId, row);
    else this.#dropped += row.count;
  }

  /** Writes what is held. One write runs at a time, one tenant after another, so it uses one connection. Never rejects. */
  flush(): Promise<void> {
    this.#running ??= this.#flushOnce().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #flushOnce(): Promise<void> {
    const taken = this.#held;
    this.#held = new Map();
    this.#size = 0;
    const oldest = new Date(this.#deps.clock.now().getTime() - DAY_MS).toISOString().slice(0, 10);
    let failed = 0;
    let blocked: string | undefined; // the tenant whose write ended the round
    let errorCode = 'unknown';
    for (const [tenantId, clients] of taken) {
      if (blocked !== undefined) {
        for (const { clientId, day, counts } of clients.values())
          for (const [measure, count] of counts)
            this.#putBack(tenantId, { clientId, day, measure, count }, oldest);
        continue;
      }
      const rows = [...clients.values()]
        .flatMap(({ clientId, day, counts }) =>
          [...counts].map(([measure, count]): UsageRow => ({ clientId, day, measure, count })),
        )
        .sort((a, b) => order(a.clientId, b.clientId) || order(a.day, b.day) || order(a.measure, b.measure));
      for (let i = 0; i < rows.length; i += USAGE_ROWS_PER_WRITE) {
        try {
          if (this.#giveUp) throw new Error('stopping');
          await this.#deps.port.add(tenantId, rows.slice(i, i + USAGE_ROWS_PER_WRITE));
        } catch (e) {
          failed += 1;
          const code = (e as { code?: unknown } | null)?.code;
          if (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)) errorCode = code.toLowerCase();
          for (const row of rows.slice(i)) this.#putBack(tenantId, row, oldest);
          // a table that makes one write wait makes them all wait: end the round instead of waiting once per tenant
          if (typeof code === 'string' && WAITED_TOO_LONG.has(code)) blocked = tenantId;
          break;
        }
      }
    }
    // the tenant that waited goes last next time: if only its rows are locked, the others are still written
    const last = blocked === undefined ? undefined : this.#held.get(blocked);
    if (blocked !== undefined && last) {
      this.#held.delete(blocked);
      this.#held.set(blocked, last);
    }
    if (failed > 0)
      this.#deps.log.warn('client_usage.write_failed', { count: failed, error_code: errorCode });
    if (this.#dropped > 0) this.#deps.log.warn('client_usage.counts_dropped', { count: this.#dropped });
    this.#dropped = 0;
  }

  /** Starts the timer. Called when the server listens, never inside a request (a write opens its own transaction). */
  start(everyMs: number = USAGE_FLUSH_EVERY_MS): void {
    this.#timer ??= setInterval(() => void this.flush(), everyMs);
    this.#timer.unref();
  }

  /** After the last request and before the pools close: the last write, for a bounded time. */
  async stop(budgetMs: number = USAGE_STOP_BUDGET_MS): Promise<void> {
    clearInterval(this.#timer);
    this.#timer = undefined;
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.#giveUp = true;
        resolve();
      }, budgetMs);
    });
    // a write already running took its counts earlier: wait for it, then write what came after
    await Promise.race([(this.#running ?? Promise.resolve()).then(() => this.flush()), budget]);
    clearTimeout(timer);
  }
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The stable code of a problem answer, read from the answer itself: some routes send a problem without throwing it. */
export function problemCodeOf(contentType: unknown, payload: unknown): unknown {
  if (typeof contentType !== 'string' || !contentType.startsWith('application/problem+json'))
    return undefined;
  if (typeof payload !== 'string') return undefined;
  try {
    return (JSON.parse(payload) as { code?: unknown } | null)?.code;
  } catch {
    return undefined;
  }
}

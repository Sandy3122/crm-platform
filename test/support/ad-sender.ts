// M16-12a part 2a: a rig for the tests of the sender of ad results. It does what the worker does: the product's own work kinds
// (`ad_results.event`, `ad_results.notice`, `ad_results.send`) on a registry of their own, real worker pools claiming real work
// items on real PostgreSQL 18, and a SIMULATED ad platform per business and platform that the test controls. The kind is the
// product's (`adResultSendKind`); what the test supplies is only what a worker is given: `openSender`, the process rate, the
// operations hook and the check dependencies (the answer to sharing). Written from the plan (m16-12a2 outline, its two top blocks), not
// from the code of the turn. Synthetic data only; time from the TestClock; random fixed so the waits are exact.
import type { Client } from 'pg';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import {
  type AdPlatform,
  type AdResultOps,
  type AdResultOpsCode,
  adResultErasureHook,
  adResultEventKind,
  adResultNoticeKind,
  adResultSendKind,
  adResultWakeOf,
  type CheckDeps,
  connectAdPlatform,
  disconnectAdPlatform,
  type OpenAdSender,
} from '../../src/modules/adresult/index.ts';
import { type ContactCtx, eraseContact } from '../../src/modules/contact/index.ts';
import { inquiryErasureHook } from '../../src/modules/inquiry/index.ts';
import { adminAlertTasks } from '../../src/modules/task/index.ts';
import {
  type AdResultAnswer,
  type AdResultSender,
  type AdResultsSimulatorControls,
  type AdSendRate,
  createSimulatedAdResults,
} from '../../src/platform/adresults/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import type { TenantTx } from '../../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { Grants } from '../../src/platform/policy/index.ts';
import { fingerprintKeys } from '../../src/platform/retention/index.ts';
import {
  type ClaimedItem,
  type Pool,
  WorkerPool,
  type WorkerPoolOptions,
  WorkRegistry,
} from '../../src/platform/work/index.ts';
import { customerId, datasetId, letters } from './ad-connection.ts';
import { SpyStore } from './ad-connection-rig.ts';
import {
  actx,
  business,
  DAY,
  HOUR,
  MINUTE,
  rig as makeRig,
  mode,
  move,
  newLead,
  type Rig,
  rule,
  type World,
  word,
} from './ad-events.ts';
import { grantPermissions } from './api.ts';
import type { TestDb } from './db.ts';
import { OutboxMailer, testKeys } from './identity.ts';

export { DAY, HOUR, MINUTE, word };

export interface Sim {
  sender: AdResultSender;
  controls: AdResultsSimulatorControls;
}
export interface OpsRecord {
  tenantId: string;
  platform: AdPlatform;
  code: AdResultOpsCode;
}
export interface Claim {
  kind: string;
  tenantId: string;
  at: Date;
}

export interface SenderRig extends Rig {
  /** the registry the workers of this rig use: the product's three ad-result kinds */
  reg: WorkRegistry;
  sims: Map<string, Sim>;
  ops: OpsRecord[];
  claims: Claim[];
  mail: OutboxMailer;
  keys: IdentityKeys;
  secrets: SpyStore;
  /** the check dependencies the sender is given; a test sets `sharing` here (the same object is read at every turn) */
  check: CheckDeps;
  /** the platforms operations stopped for this process (config CRM_AD_RESULTS_STOPPED); the same array is read at every turn, so a
   * test can add one between T1 and T2 */
  stopped: AdPlatform[];
  /** the openSender calls (who the sender was opened for) */
  opened: { tenantId: string; platform: AdPlatform }[];
  /** also told every operations record (the test sets the product's own hook here, to look at what it writes) */
  opsSink?: AdResultOps | undefined;
  /** `false`: openSender answers undefined for everybody */
  senders: boolean;
  /** extra pool options (for a test of the pool's cap) */
  poolOptions: Partial<WorkerPoolOptions>;
}

export interface SenderRigOptions {
  requestMs?: number;
  rate?: AdSendRate;
  /** M16-14b part 2: the real senders (an adapter over a fake) instead of the simulators */
  openSender?: OpenAdSender;
}

export function senderRig(t: TestDb, root: Client, clock: TestClock, o: SenderRigOptions = {}): SenderRig {
  const base = makeRig(t, root, clock);
  const reg = new WorkRegistry();
  const sims = new Map<string, Sim>();
  const ops: OpsRecord[] = [];
  const opened: SenderRig['opened'] = [];
  const check: CheckDeps = {};
  const mail = new OutboxMailer();
  const keys = testKeys();
  const secrets = new SpyStore();
  const r: SenderRig = {
    ...base,
    reg,
    sims,
    ops,
    claims: [],
    mail,
    keys,
    secrets,
    check,
    opened,
    senders: true,
    poolOptions: {},
    stopped: [],
  };
  const onOps: AdResultOps = (x) => {
    ops.push({ tenantId: x.tenantId, platform: x.platform, code: x.code });
    r.opsSink?.(x);
  };
  reg.register(adResultEventKind({ clock, wake: adResultWakeOf(() => reg, clock) }));
  reg.register(
    adResultNoticeKind({
      clock,
      catalogue: buildPermissionCatalogue(),
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
      notifyAdmins: adminAlertTasks({ clock, registry: base.runtime.registry }),
    }),
  );
  reg.register(
    adResultSendKind({
      clock,
      registry: () => reg,
      openSender: ({ tenantId, platform }) => {
        opened.push({ tenantId, platform });
        if (!r.senders) return undefined;
        return o.openSender
          ? o.openSender({ tenantId, platform })
          : sims.get(`${tenantId}:${platform}`)?.sender;
      },
      ...(o.rate ? { rate: o.rate } : {}),
      ops: onOps,
      check,
      stopped: r.stopped,
      random: () => 0.5,
      ...(o.requestMs ? { requestMs: o.requestMs } : {}),
    }),
  );
  return r;
}

/** the simulated platform of a business (made on first use, then the same one) */
export function simOf(r: SenderRig, w: World, platform: AdPlatform): Sim {
  const key = `${w.tn.tenantId}:${platform}`;
  let s = r.sims.get(key);
  if (!s) {
    s = createSimulatedAdResults({ platform, clock: r.clock, env: { NODE_ENV: 'test' } });
    r.sims.set(key, s);
  }
  return s;
}

export const depsOf = (r: SenderRig, w: World) => ({
  tenantId: w.tn.tenantId,
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => r.t.db.withTenant(w.tn.tenantId, fn),
  secrets: r.secrets,
  clock: r.clock,
  actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
  wake: adResultWakeOf(() => r.reg, r.clock),
});

/** a connection that works: reserved, token kept, activated (the real order), and it wakes the sender */
export async function connect(
  r: SenderRig,
  w: World,
  platform: AdPlatform,
  purpose: 'results' | 'test' | 'whatsapp' = 'results',
): Promise<{ id: string; token: string; accountId: string }> {
  const token = `tok${letters(30)}`;
  const accountId = platform === 'meta' ? datasetId() : customerId();
  const c = await connectAdPlatform(
    depsOf(r, w),
    {
      platform,
      purpose,
      accountId,
      ...(purpose === 'whatsapp' ? { waAccountId: datasetId() } : {}),
    },
    token,
  );
  return { id: c.id, token, accountId };
}

/** Disconnect, as the product does it (remove, then forget the token) */
export const disconnect = (r: SenderRig, w: World, id: string) => disconnectAdPlatform(depsOf(r, w), id);

const POOLS: Pool[] = ['a', 'b', 'c', 'd', 'e'];
export const poolOf = (r: SenderRig, pool: Pool, workerId: string, concurrency = 4): WorkerPool =>
  new WorkerPool(r.t.db, r.reg, r.clock, {
    pool,
    workerId,
    concurrency,
    onClaim: (item: ClaimedItem) =>
      r.claims.push({ kind: item.kind, tenantId: item.tenantId, at: r.clock.now() }),
    ...r.poolOptions,
  });

/** every pool, until nothing is left that is due now (the clock does not move) */
export async function settle(r: SenderRig, workers = 1): Promise<number> {
  let total = 0;
  for (let round = 0; round < (Number(process.env.SETTLE_ROUNDS) || 80); round++) {
    let n = 0;
    for (const pool of POOLS)
      for (let k = 0; k < workers; k++)
        n += (await poolOf(r, pool, `ad-sender-${pool}-${k}`).runOnce()).length;
    total += n;
    if (n === 0) return total;
  }
  const tally = new Map<string, number>();
  for (const c of r.claims.slice(-200))
    tally.set(`${c.kind}@${c.tenantId.slice(-6)}`, (tally.get(`${c.kind}@${c.tenantId.slice(-6)}`) ?? 0) + 1);
  throw new Error(`the work queue did not settle (last claims: ${JSON.stringify([...tally])})`);
}

/** at most `rounds` rounds of every pool at the same moment; answers how many items were claimed (a loop shows as a big number) */
export async function settleBounded(r: SenderRig, rounds: number): Promise<number> {
  let total = 0;
  for (let round = 0; round < rounds; round++) {
    let n = 0;
    for (const pool of POOLS) n += (await poolOf(r, pool, `ad-sender-b-${pool}`).runOnce()).length;
    total += n;
    if (n === 0) break;
  }
  return total;
}

/** moves the clock, then settles */
export async function tick(r: SenderRig, ms: number): Promise<number> {
  r.clock.advance(ms);
  return settle(r);
}

/** settles; while `done` is false moves the clock one step and settles again (at most `max` steps) */
export async function until(
  r: SenderRig,
  done: () => Promise<boolean> | boolean,
  o: { stepMs?: number; max?: number } = {},
): Promise<void> {
  await settle(r);
  for (let i = 0; i < (o.max ?? 60); i++) {
    if (await done()) return;
    r.clock.advance(o.stepMs ?? 5_000);
    await settle(r);
  }
  if (!(await done())) throw new Error('the condition was not reached');
}

export interface Row {
  id: string;
  tenant_id: string;
  inquiry_id: string;
  platform: string;
  channel: string;
  state: string;
  reason: string | null;
  provider_code: string | null;
  event_id: string | null;
  attempts: number;
  turn: number;
  next_attempt_at: Date | null;
  lease_until: Date | null;
  first_attempt_at: Date | null;
  last_attempt_at: Date | null;
  finished_at: Date | null;
  request_id: string | null;
  target: string;
  value_sent: string | null;
  currency_sent: string | null;
}
export const rowOf = async (r: Rig, id: string): Promise<Row> =>
  (await r.root.query('select * from adresult.ad_result where id = $1', [id])).rows[0] as Row;
export const rowsOfTenant = async (r: Rig, tenantId: string): Promise<Row[]> =>
  (await r.root.query('select * from adresult.ad_result where tenant_id = $1 order by id', [tenantId]))
    .rows as Row[];

export interface Ready {
  w: World;
  platform: AdPlatform;
  leadId: string;
  contactId: string;
  rowId: string;
  ruleId: string;
  target: string;
  /** the id the platform counts the lead by */
  clickId: string;
  eventId: string;
}
let idSeq = Math.floor(Math.random() * 1_000_000);
export type Kind = 'meta' | 'whatsapp' | 'google';

/**
 * A business that is live, with one rule and one lead whose result is waiting and due. NO connection yet (the test connects, so it
 * decides when the sender can go). `kind` is the way the lead is counted: Meta lead id (repeat within 48 h), a WhatsApp ad click
 * (never repeated), a Google click (always repeatable).
 */
export async function ready(
  r: SenderRig,
  label: string,
  o: {
    kind?: Kind;
    event?: 'lead_received' | 'won';
    w?: World;
    like?: Ready;
    value?: number;
    target?: string;
  } = {},
): Promise<Ready> {
  const kind = o.kind ?? 'meta';
  const platform: AdPlatform = kind === 'google' ? 'google' : 'meta';
  const w = o.like?.w ?? o.w ?? (await business(r, label));
  if (!o.w && !o.like) {
    await mode(r, w, platform, 'live');
    r.clock.advance(MINUTE);
  }
  const target =
    o.target ?? o.like?.target ?? (platform === 'meta' ? `Lead${word()}` : `Conversion${word()}`);
  const ru = o.like
    ? { id: o.like.ruleId }
    : await rule(r, w, {
        platform,
        event: o.event ?? 'lead_received',
        target,
        waitMinutes: 0,
        ...(o.value
          ? {
              valueMode: 'fixed',
              valueAmount: String(o.value),
              currency: platform === 'meta' ? 'AED' : 'INR',
            }
          : {}),
      } as never);
  if (!o.like) r.clock.advance(MINUTE);
  simOf(r, w, platform);
  const l = await newLead(r, w, { click: platform === 'meta' ? 'meta' : 'google' });
  if (o.event === 'won') await move(r, w, l.id, 'won');
  await settle(r);
  const row = (
    await r.root.query('select id from adresult.ad_result where inquiry_id = $1 order by id limit 1', [l.id])
  ).rows[0] as { id: string } | undefined;
  if (!row) throw new Error('the fixture has no waiting row');
  if (kind === 'meta') {
    // a lead ads id is only digits (the port refuses anything else); a made-up one of 16 digits
    await r.root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      l.id,
      `1${String(++idSeq).padStart(15, '0')}`,
    ]);
  }
  if (kind === 'whatsapp') {
    // a click to WhatsApp: the id of that channel, no lead ads id
    await r.root.query(
      `update inquiry.first_touch_identifier set meta_lead_id = null, ctwa_clid = $2, wa_clicked_at = $3 where inquiry_id = $1`,
      [l.id, `ctwa${word()}${word()}`, r.clock.now()],
    );
    await r.root.query(`update adresult.ad_result set channel = 'whatsapp' where id = $1`, [row.id]);
  }
  const full = await rowOf(r, row.id);
  const ids = (
    await r.root.query(
      'select meta_lead_id, ctwa_clid, gclid from inquiry.first_touch_identifier where inquiry_id = $1',
      [l.id],
    )
  ).rows[0] as { meta_lead_id: string | null; ctwa_clid: string | null; gclid: string | null };
  r.clock.advance(MINUTE);
  return {
    w,
    platform,
    leadId: l.id,
    contactId: l.contactId,
    rowId: row.id,
    ruleId: ru.id,
    target,
    clickId: (ids.meta_lead_id ?? ids.ctwa_clid ?? ids.gclid) as string,
    eventId: full.event_id as string,
  };
}

/** how many open send items of this business and platform the queue holds (ready or claimed) */
export const senderItems = async (r: Rig, tenantId: string, platform: AdPlatform): Promise<number> =>
  Number(
    (
      await r.root.query(
        `select count(*)::int as n from platform.work_item
          where tenant_id = $1 and kind = 'ad_results.send' and ordering_key = $2 and state in ('ready', 'claimed')`,
        [tenantId, `ad_results:${platform}`],
      )
    ).rows[0].n,
  );

/** the count of requests that reached the simulator and the event counted by the platform */
export const counted = (s: Sim, x: Ready): number => s.controls.counted(x.target, x.eventId);

/**
 * Backends of the database that have sat in a transaction doing nothing for more than half a second: a call made inside a
 * transaction would show here. The queue's own polls and heartbeats open one for a few milliseconds; those do not count.
 */
export const idleInTransaction = async (r: Rig): Promise<number> =>
  Number(
    (
      await r.root.query(
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database() and state like 'idle in transaction%' and pid <> pg_backend_pid()
            and xact_start < clock_timestamp() - interval '500 milliseconds'`,
      )
    ).rows[0].n,
  );

let adminSeq = 0;
/** a staff member of the business who holds `ad_results.manage` (the notices go to them); answers the address */
export async function admin(r: SenderRig, w: World, label: string): Promise<string> {
  const email = `${label.toLowerCase().replace(/[^a-z]/g, '')}-admin-${++adminSeq}@example.invalid`;
  const m = await addStaffMember(r.t.db, r.keys, { tenantId: w.tn.tenantId, email });
  await grantPermissions(r.t.db, w.tn.tenantId, { kind: 'membership', id: m.membershipId }, [
    'ad_results.manage',
  ]);
  return email;
}

const ERASE_KEYS = fingerprintKeys(Buffer.alloc(32, 9));
const ERASE_GRANTS = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
/** the real erasure of a person: the Inquiry module's part (the result seeds go), then the ad-result part */
export const erase = (r: SenderRig, w: World, contactId: string) =>
  r.t.db.withTenant(w.tn.tenantId, (tx) =>
    eraseContact(
      {
        tx,
        clock: r.clock,
        registry: r.runtime.registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
      } as unknown as ContactCtx,
      contactId,
      { keys: ERASE_KEYS, grants: ERASE_GRANTS, hooks: [inquiryErasureHook, adResultErasureHook] },
    ),
  );

/** the business is in maintenance (or back to normal): the one thing `tenantOpenIn` reads */
export const maintenance = (r: Rig, w: World, on: boolean) =>
  r.root.query(
    on
      ? `update platform.tenant set mode = 'maintenance', maintenance_since = $2 where id = $1`
      : `update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`,
    on ? [w.tn.tenantId, r.clock.now()] : [w.tn.tenantId],
  );

export type { World };
export { actx, business, mode, move, newLead, rule };

export interface Held {
  /** resolves when the request is in the air (the sender called the platform) */
  entered: Promise<void>;
  /** the platform answers now */
  answer(a: AdResultAnswer): void;
}
export interface Holding {
  /** the next send (or the next check) waits for `answer` */
  hold(what?: 'send' | 'check'): Held;
  /** the options of every call that reached the platform, in order (what the sender gave the port) */
  options: Parameters<AdResultSender['send']>[1][];
}

/**
 * The simulated platform of a business, wrapped: a request can be held in the air and answered with any answer at a moment the test
 * chooses (a late `blocked`, a late `access_expired`), and every call's options are kept. Everything else is the simulator's.
 */
export function holdingSender(r: SenderRig, w: World, platform: AdPlatform): Holding {
  const sim = simOf(r, w, platform);
  const options: Holding['options'] = [];
  interface Internal extends Held {
    promise: Promise<AdResultAnswer>;
    enter(): void;
  }
  const held: { send: Internal[]; check: Internal[] } = { send: [], check: [] };
  const make = (): Internal => {
    let enter!: () => void;
    const entered = new Promise<void>((res) => {
      enter = res;
    });
    let answer!: (a: AdResultAnswer) => void;
    const promise = new Promise<AdResultAnswer>((res) => {
      answer = res;
    });
    return { entered, answer, promise, enter };
  };
  const check = sim.sender.check;
  const sender: AdResultSender = {
    platform: sim.sender.platform,
    limits: sim.sender.limits,
    send: async (m, o) => {
      options.push(o);
      const h = held.send.shift();
      if (!h) return sim.sender.send(m, o);
      h.enter();
      return h.promise;
    },
    ...(check
      ? {
          check: async (id: string, o: Parameters<AdResultSender['send']>[1]) => {
            options.push(o);
            const h = held.check.shift();
            if (!h) return check(id, o);
            h.enter();
            return h.promise;
          },
        }
      : {}),
  };
  r.sims.set(`${w.tn.tenantId}:${platform}`, { sender, controls: sim.controls });
  return {
    options,
    hold: (what = 'send') => {
      const h = make();
      held[what].push(h);
      return h;
    },
  };
}

/**
 * The sender of a business that the platform reached, and then fails on our side: the event arrives (counted by the platform), then
 * the call throws an ordinary error (as a broken library would). The next `times` sends do this; the rest are the simulator's.
 */
export function throwingAfterArrival(r: SenderRig, w: World, platform: AdPlatform, times = 1): void {
  const sim = simOf(r, w, platform);
  let left = times;
  const sender: AdResultSender = {
    ...sim.sender,
    send: async (m, o) => {
      if (left <= 0) return sim.sender.send(m, o);
      left -= 1;
      await sim.sender.send(m, o); // the platform got it and counted it (the simulator is told to lose the answer)
      throw new Error('synthetic failure after the platform took the event');
    },
  };
  r.sims.set(`${w.tn.tenantId}:${platform}`, { sender, controls: sim.controls });
}

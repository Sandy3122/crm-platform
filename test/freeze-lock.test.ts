// M12-02d, first part (PADR-021, 030): a freeze is complete. A write that is open when maintenance (or the offboarding) begins is
// finished first; a command never waits for it without an end; a load never runs beside an export of the same clinic; a clinic whose
// offboarding was requested is not moved. Real PostgreSQL 18, the real server and the real commands; synthetic data only.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { Database } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { SESSION_COOKIE } from '../src/platform/http/auth.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { restoreTenant } from '../src/platform/restore/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { LEASE_MARGIN_MS } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { OutboxMailer, post, testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';
import { type RestoreRig, restoreWorlds } from './support/restore-world.ts';

const clock = new TestClock('2026-12-23T09:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const keys = testKeys();
const mail = new OutboxMailer();
const rig = {} as RestoreRig;
const { world, emptyTarget, maintenance, drain, takeExport } = restoreWorlds(rig, {
  clock,
  registry,
  catalogue,
  keys,
  permissions: [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ],
});
const OPS = { operator: 'ops.handle', ticket: 'OPS-1224' };

let t: TestDb;
let root: pg.Client;
let api: ApiHarness;
let invites: ReturnType<typeof createInviteService>;
let dir: string;

/** a write request that has written and is not committed yet, until `go` */
interface Parked {
  written: Promise<void>;
  arrived: () => void;
  go: () => void;
  wait: Promise<void>;
}
const parked = new Map<string, Parked>();
function park(name: string): Parked {
  let arrived = () => {};
  let go = () => {};
  const written = new Promise<void>((r) => {
    arrived = r;
  });
  const wait = new Promise<void>((r) => {
    go = r;
  });
  const p = { written, arrived, go, wait };
  parked.set(name, p);
  return p;
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-freeze-lock-test-'));
  Object.assign(rig, { t, root, files: createFiles({ dir, encryptionKey: randomBytes(32) }) });
  registerTenantExport(registry, { db: t.db, clock, files: rig.files });
  registerRestoreRebuildKinds(registry);
  invites = createInviteService({
    db: t.db,
    clock,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions: catalogue,
    invites,
    configure: (s) => {
      s.app.post<{ Body: { name: string } }>('/v1/test/contact', async (req) =>
        s.pipeline.run(req, async ({ tx }) => {
          const c = await createContact(
            {
              tx,
              clock,
              registry,
              actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
              origin: 'user',
            },
            { name: req.body.name },
          );
          const p = parked.get(req.body.name);
          p?.arrived();
          await p?.wait;
          return { id: c.id };
        }),
      );
    },
  });
}, 90_000);
afterAll(async () => {
  for (const p of parked.values()) p.go();
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const LOCK = 'select pg_advisory_xact_lock_shared(hashtextextended($1, 0))';
const LOCK_ALONE = 'select pg_advisory_xact_lock(hashtextextended($1, 0))';
const lifecycleKey = (tenantId: string) => `tenant-lifecycle:${tenantId}`;
const input = (tenantId: string) => ({ tenantId, reason: 'upgrade', ...OPS, clock, registry });
/** the request `open` has written and waits; if it was answered instead, the test says with what */
const isWritten = (p: Parked, open: Promise<Response>): Promise<void> =>
  Promise.race([
    p.written,
    open.then(async (r) => {
      throw new Error(`answered ${r.status} before it was parked: ${await r.text()}`);
    }),
  ]);
const write = (cookie: string, name: string) =>
  post(api.base, '/v1/test/contact', { name }, { cookie: `${SESSION_COOKIE}=${cookie}` });
const tenantRow = async (id: string) =>
  (
    await root.query(
      'select state, mode, offboarding_step, move_source, moved_to from platform.tenant where id = $1',
      [id],
    )
  ).rows[0];
const contactsNamed = async (tenantId: string, name: string) =>
  (await root.query('select 1 from contact.contact where tenant_id = $1 and name = $2', [tenantId, name]))
    .rows.length;
const auditsOf = async (tenantId: string, action: string) =>
  (
    await root.query('select 1 from platform.audit_log where tenant_id = $1 and action = $2', [
      tenantId,
      action,
    ])
  ).rows.length;
const codeOf = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'not refused',
    (e: { code?: unknown }) => e.code ?? e,
  );

/** until some session waits for an advisory lock (`advisory`) or for a row (`transactionid`) */
async function someoneWaits(kind: 'advisory' | 'transactionid', sessions = 1): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const r = await root.query(
      `select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where not l.granted and l.locktype = $1 and a.datname = current_database()`,
      [kind],
    );
    if (r.rows.length >= sessions) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`nobody waits for ${kind}`);
}

const waiters = async (): Promise<number> =>
  (
    await root.query(
      `select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where not l.granted and l.locktype = 'advisory' and a.datname = current_database()`,
    )
  ).rows.length;

/** the database, with something done around one of its two transactions */
function around(
  method: 'withProvisioner' | 'withTenant',
  hooks: { before?: () => Promise<void>; beforeCommit?: () => Promise<void> },
): Database {
  return new Proxy(t.db, {
    get(target, p) {
      const v = Reflect.get(target, p, target) as unknown;
      if (typeof v !== 'function') return v;
      if (p !== method) return v.bind(target);
      return async (id: string, fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
        await hooks.before?.();
        return v.call(
          target,
          id,
          async (tx: unknown) => {
            const r = await fn(tx);
            await hooks.beforeCommit?.();
            return r;
          },
          ...rest,
        );
      };
    },
  });
}

// ====================================================================================================================
describe('a write that is open when maintenance begins', () => {
  it('start-maintenance waits for it, so it is there before the freeze; a later write is refused; another clinic writes on', async () => {
    const a = await world('open');
    const b = await world('open-other');
    const cookie = await makeSession(t.db, a.tenantId, a.membershipId, clock.now());
    const other = await makeSession(t.db, b.tenantId, b.membershipId, clock.now());
    const p = park('Written just before');
    const open = write(cookie, 'Written just before');
    await isWritten(p, open);
    let frozen = false;
    const start = startMaintenance(t.db, input(a.tenantId)).then(() => {
      frozen = true;
    });
    await someoneWaits('advisory');
    expect((await write(other, 'In the other clinic')).status).toBe(200);
    expect(frozen).toBe(false);
    expect((await tenantRow(a.tenantId)).mode).toBe('normal');
    // one sent while the command waits: it stands behind the command, and must see the mode the command wrote
    const between = write(cookie, 'Sent while it waits');
    await someoneWaits('advisory', 2);
    p.go();
    expect((await open).status).toBe(200);
    await start;
    const refused = await between;
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: 'tenant_maintenance' });
    expect(await contactsNamed(a.tenantId, 'Sent while it waits')).toBe(0);
    expect(await contactsNamed(a.tenantId, 'Written just before')).toBe(1);
    expect((await tenantRow(a.tenantId)).mode).toBe('maintenance');
    const late = await write(cookie, 'Written after');
    expect(late.status).toBe(503);
    expect(await late.json()).toMatchObject({ code: 'tenant_maintenance' });
    expect(await contactsNamed(a.tenantId, 'Written after')).toBe(0);
  });

  it('one that stays open: refused as waited_too_long, nothing changed, and the other writes of the clinic go on', async () => {
    const a = await world('stuck');
    const cookie = await makeSession(t.db, a.tenantId, a.membershipId, clock.now());
    const p = park('Stays open');
    const open = write(cookie, 'Stays open');
    await isWritten(p, open);
    const start = codeOf(startMaintenance(t.db, input(a.tenantId)));
    await someoneWaits('advisory');
    // behind the waiting command, and let through when its wait ends
    expect((await write(cookie, 'Behind it')).status).toBe(200);
    expect(await start).toBe('waited_too_long');
    expect((await tenantRow(a.tenantId)).mode).toBe('normal');
    expect(await auditsOf(a.tenantId, 'tenant.maintenance_started')).toBe(0);
    expect((await write(cookie, 'After it')).status).toBe(200);
    p.go();
    expect((await open).status).toBe(200);
    await startMaintenance(t.db, input(a.tenantId));
    expect((await tenantRow(a.tenantId)).mode).toBe('maintenance');
  });

  it('an invite link used while maintenance begins: refused, and the link is not spent', async () => {
    const a = await world('invite');
    const email = 'freeze-invitee@example.invalid';
    await invites.invite({
      tenantId: a.tenantId,
      email,
      invitedBy: a.membershipId,
      correlationId: uuidv7(),
    });
    const link = [...mail.invites].reverse().find((m) => m.to === email)?.link as string;
    const token = new URL(link).hash.slice(1);
    const command = await t.raw('postgres');
    await command.query('begin');
    await command.query(LOCK_ALONE, [lifecycleKey(a.tenantId)]);
    const used = post(api.base, '/v1/auth/invite', { token });
    await someoneWaits('advisory');
    await command.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = $2, state_changed_at = $2 where id = $1",
      [a.tenantId, clock.now()],
    );
    await command.query('commit');
    expect((await used).status).toBe(503);
    await endMaintenance(t.db, input(a.tenantId));
    expect((await post(api.base, '/v1/auth/invite', { token })).status).toBe(201);
  });
});

// ====================================================================================================================
describe('a command that waited too long', () => {
  it('a write that ends between the two tries costs the operator nothing: the second try succeeds', async () => {
    const a = await world('second-try');
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query(LOCK, [lifecycleKey(a.tenantId)]);
    const start = startMaintenance(t.db, input(a.tenantId));
    await someoneWaits('advisory');
    // the first try has given up after 2 s (nobody waits any more, and nothing is changed), the second begins after 3 s
    await expect.poll(() => waiters(), { timeout: 2800, interval: 20 }).toBe(0);
    expect((await tenantRow(a.tenantId)).mode).toBe('normal');
    await holder.query('rollback');
    await start;
    expect((await tenantRow(a.tenantId)).mode).toBe('maintenance');
  });

  it('end-maintenance, second half: it says that the opening has begun, and the same command finishes it', async () => {
    const a = await world('half');
    await startMaintenance(t.db, input(a.tenantId));
    const holder = await t.raw('postgres');
    const db = around('withProvisioner', {
      before: async () => {
        // the provisioning role also reads before the first half: hold the lock only once that half is written
        if ((await auditsOf(a.tenantId, 'tenant.reopening')) === 0) return;
        await holder.query('rollback');
        await holder.query('begin');
        await holder.query(LOCK, [lifecycleKey(a.tenantId)]);
      },
    });
    await expect(endMaintenance(db, input(a.tenantId))).rejects.toMatchObject({
      code: 'waited_too_long',
      openingBegun: true,
    });
    expect((await tenantRow(a.tenantId)).mode).toBe('maintenance');
    expect(await auditsOf(a.tenantId, 'tenant.reopening')).toBe(1);
    await holder.query('rollback');
    await endMaintenance(t.db, input(a.tenantId));
    expect((await tenantRow(a.tenantId)).mode).toBe('normal');
  });

  it('end-maintenance, second half, any other refusal: it says too that the opening has begun', async () => {
    const a = await world('half-lost');
    await startMaintenance(t.db, input(a.tenantId));
    const db = around('withProvisioner', {
      before: async () => {
        if ((await auditsOf(a.tenantId, 'tenant.reopening')) === 0) return;
        await root.query(
          "update platform.tenant set mode = 'normal', maintenance_since = null where id = $1",
          [a.tenantId],
        );
      },
    });
    await expect(endMaintenance(db, input(a.tenantId))).rejects.toMatchObject({
      code: 'illegal_transition',
      openingBegun: true,
    });
  });

  it('end-maintenance, first half, and the request of an offboarding: nothing changed', async () => {
    const a = await world('first-half');
    await startMaintenance(t.db, input(a.tenantId));
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query(LOCK, [lifecycleKey(a.tenantId)]);
    await expect(endMaintenance(t.db, input(a.tenantId))).rejects.toMatchObject({
      code: 'waited_too_long',
      openingBegun: false,
    });
    expect(await auditsOf(a.tenantId, 'tenant.reopening')).toBe(0);
    await holder.query('rollback');
    await endMaintenance(t.db, input(a.tenantId));

    await holder.query('begin');
    await holder.query(LOCK, [lifecycleKey(a.tenantId)]);
    await expect(requestOffboarding(t.db, { tenantId: a.tenantId, ...OPS, clock })).rejects.toMatchObject({
      name: 'OffboardingRefused',
      code: 'waited_too_long',
    });
    expect((await tenantRow(a.tenantId)).offboarding_step).toBeNull();
    await holder.query('rollback');
    expect((await requestOffboarding(t.db, { tenantId: a.tenantId, ...OPS, clock })).step).toBe(1);
  });
});

// ====================================================================================================================
describe('the freeze of an offboarding and a request that renews its session', () => {
  const stale = async (label: string) => {
    const a = await world(label);
    const cookie = await makeSession(
      t.db,
      a.tenantId,
      a.membershipId,
      new Date(clock.now().getTime() - 300_000),
    );
    await requestOffboarding(t.db, { tenantId: a.tenantId, ...OPS, clock });
    return { a, cookie, actor: { tenantId: a.tenantId, ...OPS, clock } };
  };

  it('the request first: the freeze waits for it, then ends the session', async () => {
    const { a, cookie, actor } = await stale('touch-first');
    const p = park('Renews first');
    const open = write(cookie, 'Renews first');
    await isWritten(p, open);
    const freeze = freezeTenant(t.db, actor);
    await someoneWaits('advisory');
    p.go();
    expect((await open).status).toBe(200);
    expect((await freeze).sessionsEnded).toBeGreaterThan(0);
    expect(await contactsNamed(a.tenantId, 'Renews first')).toBe(1);
    expect((await tenantRow(a.tenantId)).state).toBe('offboarding');
  });

  it('the freeze first: the request waits for the session row, then is refused; no deadlock', async () => {
    const { a, cookie, actor } = await stale('freeze-first');
    let ended = () => {};
    let go = () => {};
    const sessionsEnded = new Promise<void>((r) => {
      ended = r;
    });
    const gate = new Promise<void>((r) => {
      go = r;
    });
    let calls = 0;
    const db = around('withTenant', {
      beforeCommit: async () => {
        const open = await root.query(
          `select 1 from pg_locks l join pg_class c on c.oid = l.relation
            where c.relname = 'session' and l.mode = 'RowExclusiveLock' and l.granted
              and l.database = (select oid from pg_database where datname = current_database())`,
        );
        if (open.rows.length === 0 || calls++ > 0) return;
        ended();
        await gate;
      },
    });
    const freeze = freezeTenant(db, actor);
    await sessionsEnded;
    const late = write(cookie, 'Comes later');
    await someoneWaits('transactionid');
    go();
    await freeze;
    expect([401, 403]).toContain((await late).status);
    expect(await contactsNamed(a.tenantId, 'Comes later')).toBe(0);
  });
});

// ====================================================================================================================
describe('a load and an export of the same clinic', () => {
  const deps = (files: Files = rig.files) => ({ db: t.db, clock, registry, files });
  const queueExport = (w: { tenantId: string; membershipId: string }) =>
    t.db.withTenant(w.tenantId, (tx) =>
      requestExport(tx, { registry, clock }, { membershipId: w.membershipId, correlationId: uuidv7() }),
    );
  /** a worker took it just before maintenance, and works on it */
  const claimed = (exportId: string) =>
    root.query(
      `update platform.work_item set state = 'claimed', attempt = 1, claimed_at = $2, claimed_by = 'freeze-lock', lease_until = $3
        where ref_id = $1 and kind = 'tenant.export'`,
      [exportId, clock.now(), new Date(clock.now().getTime() + 1_800_000)],
    );
  const loadsBegun = (tenantId: string) => auditsOf(tenantId, 'tenant.restore_started');

  it('refused while the export runs, dry run too, and whatever another clinic does; a dead worker is not waited for for ever; an older export is taken', async () => {
    const a = await world('beside');
    const b = await world('beside-other');
    const { id: older } = await takeExport(a);
    const running = await queueExport(a);
    await claimed(running.id);
    await maintenance(a.tenantId);
    const before = await loadsBegun(a.tenantId);
    const load = (confirm: boolean) =>
      restoreTenant(deps(), { tenantId: a.tenantId, exportId: older, confirm, ...OPS });
    expect(await codeOf(load(false))).toBe('export_running');
    expect(await codeOf(load(true))).toBe('export_running');
    expect(await loadsBegun(a.tenantId)).toBe(before);

    // the worker is dead: its item is held until the lease and the margin are over
    clock.advance(1_800_000 + LEASE_MARGIN_MS - 1000);
    expect(await codeOf(load(false))).toBe('export_running');
    clock.advance(2000);
    await claimed((await queueExport(b)).id);
    expect((await load(true)).marked).toBe(true);
  });

  it('one that began after the first look is seen under the lock, before a row is written; one queued in maintenance waits and is no obstacle', async () => {
    const a = await world('between');
    const { id: older } = await takeExport(a);
    const waiting = await queueExport(a);
    await maintenance(a.tenantId);
    await drain();
    expect(
      (await root.query('select state from platform.work_item where ref_id = $1', [waiting.id])).rows[0]
        .state,
    ).toBe('ready');
    const before = await loadsBegun(a.tenantId);
    let taken = false;
    const files = new Proxy(rig.files, {
      get(target, p) {
        const v = Reflect.get(target, p, target) as unknown;
        if (typeof v !== 'function') return v;
        return async (...args: unknown[]) => {
          if (p === 'get' && !taken) {
            taken = true;
            await claimed(waiting.id);
          }
          return v.apply(target, args);
        };
      },
    });
    const again = { tenantId: a.tenantId, exportId: older, confirm: true, ...OPS };
    expect(await codeOf(restoreTenant(deps(files), again))).toBe('export_running');
    expect(taken).toBe(true);
    expect(await loadsBegun(a.tenantId)).toBe(before);
    await root.query(
      "update platform.work_item set state = 'ready', lease_until = null, claimed_by = null where ref_id = $1",
      [waiting.id],
    );
    expect((await restoreTenant(deps(), again)).marked).toBe(true);
  });
});

// ====================================================================================================================
describe('a move of a clinic whose offboarding was requested', () => {
  const move = (from: string, to: string, exportId: string, confirm: boolean, files: Files = rig.files) =>
    moveTenant(
      { db: t.db, clock, registry, files },
      { fromTenantId: from, toTenantId: to, exportId, confirm, acceptWaiting: true, ...OPS },
    );

  it('refused as offboarding_started, dry run too, before the target is claimed', async () => {
    const s = await world('leaving');
    const { id } = await takeExport(s);
    const to = (await emptyTarget('leaving')).tenantId;
    await maintenance(to);
    await requestOffboarding(t.db, { tenantId: s.tenantId, ...OPS, clock });
    // it cannot be put in maintenance any more, so "put it in maintenance" (source_live) would be no way out
    expect(await codeOf(startMaintenance(t.db, input(s.tenantId)))).toBe('illegal_transition');
    expect(await codeOf(move(s.tenantId, to, id, false))).toBe('offboarding_started');
    expect(await codeOf(move(s.tenantId, to, id, true))).toBe('offboarding_started');
    expect((await tenantRow(to)).move_source).toBeNull();
    expect((await tenantRow(s.tenantId)).moved_to).toBeNull();
  });

  it('requested after the first look: the same name, and the old clinic is not marked as moved', async () => {
    const s = await world('leaving-later');
    const { id } = await takeExport(s);
    const to = (await emptyTarget('leaving-later')).tenantId;
    await maintenance(s.tenantId);
    await maintenance(to);
    let asked = false;
    const files = new Proxy(rig.files, {
      get(target, p) {
        const v = Reflect.get(target, p, target) as unknown;
        if (typeof v !== 'function') return v;
        return async (...args: unknown[]) => {
          if (!asked) {
            asked = true;
            await endMaintenance(t.db, input(s.tenantId));
            await requestOffboarding(t.db, { tenantId: s.tenantId, ...OPS, clock });
          }
          return v.apply(target, args);
        };
      },
    });
    expect(await codeOf(move(s.tenantId, to, id, true, files))).toBe('offboarding_started');
    expect(asked).toBe(true);
    expect((await tenantRow(s.tenantId)).moved_to).toBeNull();
  });
});

// M12-19: tools/ops/create-sandbox.ts, run as a program the way an operator does, against this file's own database: the dry
// run, a repeat, two at once, a run that stopped half way, the next number after a reset, and a clinic that is never touched.
// Then what a sandbox never gets: a renewal reminder, a place on the decision list, a move. Synthetic data only.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { ensureEmailAdmin } from '../src/app/provision.ts';
import { createSandbox } from '../src/app/sandbox.ts';
import { registerTenantRestore } from '../src/app/tenant-export.ts';
import { audit } from '../src/platform/audit/index.ts';
import { ensureBillingRenewalSweep, listDecisionDue, recordBundle } from '../src/platform/billing/index.ts';
import { systemClock, TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { moveTenant } from '../src/platform/restore/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { sandboxTenantId } from '../src/platform/tenancy/sandbox-id.ts';
import { createTestDb, makeSandbox, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

const PARTNER_ADDRESS = 'partner.admin@example.invalid';
const OPS = { operator: 'ops.handle', ticket: 'OPS-1219' };
const env = {
  hmac: randomBytes(32).toString('base64'),
  enc: randomBytes(32).toString('base64'),
};
let t: TestDb;
let root: pg.Client;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

const run = (partner: string, more: string[] = [], o: { address?: string; ticket?: string } = {}) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const args = [
      '--operator',
      OPS.operator,
      '--ticket',
      o.ticket ?? OPS.ticket,
      '--partner',
      partner,
      '--country',
      'AE',
    ];
    const p = spawn(process.execPath, ['tools/ops/create-sandbox.ts', ...args, ...more], {
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        CRM_DB_HOST: t.config.host,
        CRM_DB_PORT: String(t.config.port),
        CRM_DB_NAME: t.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
        CRM_IDENTITY_HMAC_KEY: env.hmac,
        CRM_IDENTITY_ENCRYPTION_KEY: env.enc,
      },
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      out += d;
    });
    p.on('close', (code) => {
      expect(out).not.toContain(PARTNER_ADDRESS);
      resolve({ code, out });
    });
    p.stdin.end(`${o.address ?? PARTNER_ADDRESS}\n`);
  });
/** everything a run makes, counted as the superuser */
const made = async (id: string) =>
  (
    await root.query(
      `select (select kind || '/' || state from platform.tenant where id = $1) as tenant,
              (select count(*)::int from iam.membership where tenant_id = $1) as people,
              (select count(*)::int from iam.role_assignment where tenant_id = $1) as admins,
              (select count(*)::int from iam.role where tenant_id = $1 and name = 'Partner program') as partner_roles,
              (select count(*)::int from contact.contact where tenant_id = $1) as contacts,
              (select count(*)::int from platform.audit_log where tenant_id = $1 and action = 'tenant.provisioned') as rows`,
      [id],
    )
  ).rows[0];
const WHOLE = { tenant: 'sandbox/active', people: 1, admins: 1, partner_roles: 1, contacts: 6, rows: 1 };
const NOTHING = { tenant: null, people: 0, admins: 0, partner_roles: 0, contacts: 0, rows: 0 };

describe('ops:create-sandbox', () => {
  it('a dry run writes nothing; the run makes it whole; a repeat changes nothing; the next number is another tenant', async () => {
    const id = sandboxTenantId('partner-a', 1);
    expect((await run('partner-a')).code).toBe(0);
    expect(await made(id)).toEqual(NOTHING);
    const first = await run('partner-a', ['--yes']);
    expect(first.code, first.out).toBe(0);
    expect(first.out).toContain(id);
    expect(await made(id)).toEqual(WHOLE);
    const again = await run('partner-a', ['--yes']);
    expect(again.code).toBe(0);
    expect(again.out).toContain('already finished');
    expect(await made(id)).toEqual(WHOLE);

    // another address or ticket is refused, in the dry run too, and nothing changes
    for (const more of [[], ['--yes']])
      for (const [o, code] of [
        [{ address: 'someone.else@example.invalid' }, 'other_address'],
        [{ ticket: 'OPS-9999' }, 'other_ticket'],
      ] as const) {
        const r = await run('partner-a', more, o);
        expect(r.code, r.out).toBe(2);
        expect(r.out).toContain(code);
      }
    expect(await made(id)).toEqual(WHOLE);
    const row = await root.query(
      `select data::text as d from platform.audit_log where tenant_id = $1 and action = 'tenant.provisioned'`,
      [id],
    );
    // the ticket, the operator and nothing about the person: this row goes to the partner in a full export
    expect(JSON.parse(row.rows[0].d)).toEqual(OPS);

    // a reset: the old one is offboarded (and refused from then on), the partner gets the next number
    const actor = { tenantId: id, ...OPS };
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    const ended = await run('partner-a', ['--yes']);
    expect(ended.code).toBe(2);
    expect(ended.out).toContain('sandbox_ended');
    expect((await run('partner-a', ['--number', '2', '--yes'])).code).toBe(0);
    expect(await made(sandboxTenantId('partner-a', 2))).toEqual(WHOLE);
  }, 120_000);

  it('two runs at once make one sandbox', async () => {
    const both = await Promise.all([run('partner-b', ['--yes']), run('partner-b', ['--yes'])]);
    // the slower one may stop as incomplete and say "run it again"; it never makes a second one
    expect(
      both.some((r) => r.code === 0),
      both.map((r) => r.out).join(),
    ).toBe(true);
    for (const r of both) expect([0, 3], r.out).toContain(r.code);
    expect((await run('partner-b', ['--yes'])).code).toBe(0);
    expect(await made(sandboxTenantId('partner-b', 1))).toEqual(WHOLE);
  }, 120_000);

  it('two runs at once for two addresses: one admin, and the other run is refused', async () => {
    const both = await Promise.all([
      run('partner-e', ['--yes']),
      run('partner-e', ['--yes'], { address: 'someone.else@example.invalid' }),
    ]);
    expect(both.map((r) => r.code).sort(), both.map((r) => r.out).join()).toEqual([0, 2]);
    expect(await made(sandboxTenantId('partner-e', 1))).toEqual(WHOLE);
  }, 120_000);

  // M12-26. The two-at-once test above failed twice on GitHub with both runs saying Done. The cause: a run read "this sandbox has
  // an admin" after it had checked the address, and used that admin without comparing the address again. Here the window is held
  // open by the lock every run takes before it writes (not by waiting): the second run is stopped there, the first address is
  // made admin meanwhile, then the lock is let go.
  it('a run that finds another address as admin after its check is refused, and the address of the admin is kept', async () => {
    const id = sandboxTenantId('partner-f', 1);
    const keys = { hmacKey: Buffer.from(env.hmac, 'base64'), encryptionKey: Buffer.from(env.enc, 'base64') };
    const by = { ...OPS, correlationId: uuidv7() };
    const input = (adminEmail: string) => ({
      partner: 'partner-f',
      number: 1,
      country: 'AE' as const,
      adminEmail,
      by,
    });
    await provisionTenant(t.db, {
      tenantId: id,
      name: 'Sandbox partner-f 1',
      countryCode: 'AE',
      kind: 'sandbox',
      locations: [{ name: 'Sample Clinic', countryCode: 'AE' }],
    });
    await t.db.withTenant(id, (tx) =>
      audit(tx, {
        actorType: 'operator',
        actorId: null,
        action: 'tenant.provisioned',
        entityType: 'tenant',
        entityId: id,
        correlationId: id,
        data: OPS,
      }),
    );
    let release = () => {};
    let held = () => {};
    const holding = new Promise<void>((r) => {
      held = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const lock = t.db.withTenant(id, async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`sandbox-made:${id}`}, 0))`.execute(tx.db);
      held();
      await gate;
    });
    await holding;
    const second = createSandbox(t.db, keys, input('someone.else@example.invalid'), systemClock);
    const settled = second.then(
      () => 'done',
      (e: { code?: string }) => e.code ?? 'error',
    );
    // it has checked the address (no admin yet) and now waits for the lock
    for (;;) {
      const waiting = await root.query(
        `select count(*)::int n from pg_locks l join pg_database d on d.oid = l.database
          where l.locktype = 'advisory' and not l.granted and d.datname = $1`,
        [t.name],
      );
      if (waiting.rows[0].n > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await ensureEmailAdmin(t.db, keys, { tenantId: id, adminEmail: PARTNER_ADDRESS }, systemClock);
    release();
    await lock;
    expect(await settled).toBe('other_address');
    // nobody else was added, and the first address finishes the sandbox
    expect((await made(id)).people).toBe(1);
    expect((await createSandbox(t.db, keys, input(PARTNER_ADDRESS), systemClock)).made).toBe(true);
    expect(await made(id)).toEqual(WHOLE);
  }, 120_000);

  it('finishes a sandbox whose run stopped right after the tenant was made', async () => {
    const id = sandboxTenantId('partner-c', 1);
    await provisionTenant(t.db, {
      tenantId: id,
      name: 'Sandbox partner-c 1',
      countryCode: 'AE',
      kind: 'sandbox',
      locations: [{ name: 'Sample Clinic', countryCode: 'AE' }],
    });
    // stopped after its audit row, before any admin: nobody has access yet, so the ticket alone decides
    await t.db.withTenant(id, (tx) =>
      audit(tx, {
        actorType: 'operator',
        actorId: null,
        action: 'tenant.provisioned',
        entityType: 'tenant',
        entityId: id,
        correlationId: id,
        data: OPS,
      }),
    );
    const other = await run('partner-c', ['--yes'], { ticket: 'OPS-999' });
    expect(other.code, other.out).toBe(2);
    expect(other.out).toContain('other_ticket');
    expect((await made(id)).people).toBe(0);
    const r = await run('partner-c', ['--yes']);
    expect(r.code, r.out).toBe(0);
    expect(await made(id)).toEqual(WHOLE);
  }, 60_000);

  it('never touches a clinic that has the id', async () => {
    const id = sandboxTenantId('partner-d', 1);
    await provisionTenant(t.db, {
      tenantId: id,
      name: 'A clinic',
      countryCode: 'AE',
      locations: [{ name: 'Main', countryCode: 'AE' }],
    });
    const before = await made(id);
    const r = await run('partner-d', ['--yes']);
    expect(r.code).toBe(2);
    expect(r.out).toContain('not_a_sandbox');
    expect(await made(id)).toEqual(before);
  }, 60_000);
});

describe('what a sandbox never gets', () => {
  const clock = new TestClock('2026-12-23T08:00:00Z');

  it('a move, on either side: refused before the export is looked at, and nothing is written', async () => {
    const [a, b] = [
      (await makeTenant(t.db, 'Move clinic A')).tenantId,
      (await makeTenant(t.db, 'Move clinic B')).tenantId,
    ];
    const s = (await makeSandbox(t.db, 'Move sandbox')).tenantId;
    registerTenantRestore();
    const rows = async () =>
      (await root.query('select * from platform.tenant where id = any($1) order by id', [[a, b, s]])).rows;
    const before = await rows();
    const move = (from: string, to: string) =>
      moveTenant(
        { db: t.db, clock, registry: composeRuntime(t.db, clock).registry, files: undefined as never },
        { fromTenantId: from, exportId: uuidv7(), toTenantId: to, confirm: true, ...OPS },
      );
    for (const [from, to, code] of [
      [s, a, 'sandbox_tenant'],
      [a, s, 'sandbox_tenant'],
      [a, b, 'not_in_maintenance'], // control: two clinics get past this rule
    ] as const)
      await expect(move(from, to)).rejects.toMatchObject({ code });
    expect(await rows()).toEqual(before);
  });

  it('a renewal reminder or a place on the payment list, where a clinic with the same bundle gets both', async () => {
    const { registry } = composeRuntime(t.db, clock);
    const c = (await makeTenant(t.db, 'Bundle clinic')).tenantId;
    const s = (await makeSandbox(t.db, 'Bundle sandbox')).tenantId;
    for (const tenantId of [c, s])
      await recordBundle(t.db, {
        tenantId,
        termMonths: 3,
        startsOn: '2026-10-01',
        amountMinor: 1000,
        currency: 'AED',
        paid: true,
        actor: OPS,
        confirm: true,
        clock,
      } as Parameters<typeof recordBundle>[1]);
    const armed = (id: string) =>
      t.db.withTenant(id, (tx) => ensureBillingRenewalSweep(tx, registry, clock, uuidv7()));
    expect(await armed(c)).toBe(true);
    expect(await armed(s)).toBe(false);
    const later = new TestClock('2027-02-01T08:00:00Z');
    const due = (await listDecisionDue(t.db, later)).map((r) => r.tenantId);
    expect(due).toContain(c);
    expect(due).not.toContain(s);
  });
});

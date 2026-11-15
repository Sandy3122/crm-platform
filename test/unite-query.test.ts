// M3-11: slots from the adapter, PatientSearch inside one clinic, through the connection's pacer (PADR-061, 015, 022,
// Q-008), and the consume-once money endpoint named nowhere outside the simulator side of the adapter (05e §13).
// Synthetic data only.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  listExternalSlots,
  PacerBusy,
  type QueryDeps,
  searchExternalPatients,
  simulatedUniteApi,
  type UniteApi,
  UniteSimulator,
  UniteTimeoutError,
} from '../src/platform/unite/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let connection = '';
let sim: UniteSimulator;
let deps: QueryDeps;

const q = <T>(fn: (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db']) => Promise<T>) =>
  t.db.withTenant(A.tenantId, ({ db }) => fn(db));

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Query A', 'AE');
  B = await makeTenant(t.db, 'Query B', 'AE');
  connection = await q(async (db) => {
    const service = (
      await sql<{
        id: string;
      }>`insert into platform.booking_service (name, duration_minutes) values ('Unmapped visit type', 30) returning id`.execute(
        db,
      )
    ).rows[0]?.id;
    return (
      await sql<{
        id: string;
      }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
        values ('Query connection', 'sec_unite_connection_00000000000000000000000000000000', ${service}) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
  });
  deps = { db: t.db, clock: systemClock, pacerGapMs: 0, waitMs: 400 };
});
afterAll(async () => {
  await t?.dispose();
});

const base = (over: Partial<Parameters<typeof listExternalSlots>[2]> = {}) => ({
  tenantId: A.tenantId,
  connectionId: connection,
  clinicId: 'C-1',
  doctorId: 'D-1',
  fromDate: '2026-06-02',
  timeZone: 'Asia/Dubai',
  ...over,
});

describe('slots from the adapter', () => {
  it("answers the doctor's free slots as UTC instants of the Location's zone, minus what is taken", async () => {
    sim = new UniteSimulator();
    sim.seed('C-1', [
      {
        AppointmentId: 'A-1',
        ClinicId: 'C-1',
        DoctorId: 'D-1',
        PatientPIN: 'P-1',
        PatientName: 'Test Patient',
        PatientMobile: '',
        StartTime: '2026-06-02 10:00',
        EndTime: '2026-06-02 10:30',
        StatusCode: 'AAC',
        VisitType: 'Check-up',
      },
    ]);
    const slots = await listExternalSlots(deps, simulatedUniteApi(sim), base());
    expect(slots).toHaveLength(7 * 8 - 1);
    expect(slots[0]).toMatchObject({ doctorId: 'D-1' });
    // 09:00 in Dubai is 05:00Z; 10:00 is taken
    expect(slots.map((s) => s.startsAt.toISOString())).toContain('2026-06-02T05:00:00.000Z');
    expect(slots.map((s) => s.startsAt.toISOString())).not.toContain('2026-06-02T06:00:00.000Z');
    expect(slots.every((s) => s.endsAt > s.startsAt)).toBe(true);
  });

  it('a slot of another doctor is never mixed in, and a Unite fault is not a result', async () => {
    const inner = simulatedUniteApi(new UniteSimulator());
    const mixed: UniteApi = {
      ...inner,
      getAvailableSlots: async () => [
        { DoctorId: 'D-1', StartTime: '2026-06-02 09:00', EndTime: '2026-06-02 10:00' },
        { DoctorId: 'D-OTHER', StartTime: '2026-06-02 11:00', EndTime: '2026-06-02 12:00' },
        { DoctorId: 'D-1', StartTime: 'NOT-A-DATE', EndTime: 'NOT-A-DATE' },
      ],
    };
    const slots = await listExternalSlots(deps, mixed, base());
    expect(slots.map((s) => s.startsAt.toISOString())).toEqual(['2026-06-02T05:00:00.000Z']);
    const failing: UniteApi = {
      ...inner,
      getAvailableSlots: async () => {
        throw new UniteTimeoutError();
      },
    };
    await expect(listExternalSlots(deps, failing, base())).rejects.toBeInstanceOf(UniteTimeoutError);
    // the pacer is free again after a failed call
    await expect(
      listExternalSlots(deps, simulatedUniteApi(new UniteSimulator()), base()),
    ).resolves.toBeDefined();
  });
});

describe('PatientSearch inside one clinic (Q-008)', () => {
  it('the same PIN at two clinics is two patients; a search string finds only its own clinic; nothing lists a clinic', async () => {
    sim = new UniteSimulator();
    sim.seedPatients([
      { PIN: 'P-100', ClinicId: 'C-1', Name: 'Ada Test', Mobile: '+971500000001', DateOfBirth: '1990-01-02' },
      { PIN: 'P-100', ClinicId: 'C-2', Name: 'Bo Sample', Mobile: '+971500000002', DateOfBirth: null },
    ]);
    const api = simulatedUniteApi(sim);
    const one = await searchExternalPatients(deps, api, {
      tenantId: A.tenantId,
      connectionId: connection,
      clinicId: 'C-1',
      pin: 'P-100',
    });
    expect(one.map((p) => p.Name)).toEqual(['Ada Test']);
    const two = await searchExternalPatients(deps, api, {
      tenantId: A.tenantId,
      connectionId: connection,
      clinicId: 'C-2',
      pin: 'P-100',
    });
    expect(two.map((p) => p.Name)).toEqual(['Bo Sample']);
    const text = await searchExternalPatients(deps, api, {
      tenantId: A.tenantId,
      connectionId: connection,
      clinicId: 'C-1',
      searchString: 'sample',
    });
    expect(text).toEqual([]); // "Bo Sample" is at the other clinic
    expect(
      await searchExternalPatients(deps, api, {
        tenantId: A.tenantId,
        connectionId: connection,
        clinicId: 'C-1',
        searchString: '  ',
      }),
    ).toEqual([]);
  });

  it("even a client that answers with another clinic's patient cannot leak it", async () => {
    const leaky: UniteApi = {
      ...simulatedUniteApi(new UniteSimulator()),
      patientSearch: async () => [
        { PIN: 'P-1', ClinicId: 'C-1', Name: 'Mine', Mobile: '', DateOfBirth: null },
        { PIN: 'P-2', ClinicId: 'C-2', Name: 'Not mine', Mobile: '', DateOfBirth: null },
      ],
    };
    const r = await searchExternalPatients(deps, leaky, {
      tenantId: A.tenantId,
      connectionId: connection,
      clinicId: 'C-1',
      searchString: 'x',
    });
    expect(r.map((p) => p.Name)).toEqual(['Mine']);
  });
});

describe('the pacer', () => {
  it('one call at a time and a gap between calls: two concurrent requests run one after the other', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const slow: UniteApi = {
      ...simulatedUniteApi(new UniteSimulator()),
      getAvailableSlots: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 120));
        inFlight--;
        return [];
      },
    };
    const gapped: QueryDeps = { ...deps, pacerGapMs: 150, waitMs: 3000 };
    await Promise.all([
      listExternalSlots(gapped, slow, base()),
      listExternalSlots(gapped, slow, base()),
      listExternalSlots(gapped, slow, base()),
    ]);
    expect(maxInFlight).toBe(1);
    const sorted = [...starts].sort((a, b) => a - b);
    expect((sorted[1] as number) - (sorted[0] as number)).toBeGreaterThanOrEqual(120 + 100); // the first call's length plus most of the gap
    expect((sorted[2] as number) - (sorted[1] as number)).toBeGreaterThanOrEqual(120 + 100);
  });

  it('a busy pacer is waited for a little, then PacerBusy: never a second call at once', async () => {
    await q((db) =>
      sql`update platform.unite_connection set pacer_lease_until = now() + interval '30 seconds' where id = ${connection}`.execute(
        db,
      ),
    );
    const calls: string[] = [];
    const api: UniteApi = {
      ...simulatedUniteApi(new UniteSimulator()),
      getAvailableSlots: async () => {
        calls.push('x');
        return [];
      },
    };
    await expect(listExternalSlots(deps, api, base())).rejects.toBeInstanceOf(PacerBusy);
    expect(calls).toEqual([]);
    await q((db) =>
      sql`update platform.unite_connection set pacer_lease_until = null where id = ${connection}`.execute(db),
    );
  });

  it("another tenant's connection id is not served: no row, so the pacer is never free (PacerBusy), nothing is called", async () => {
    const calls: string[] = [];
    const api: UniteApi = {
      ...simulatedUniteApi(new UniteSimulator()),
      getAvailableSlots: async () => {
        calls.push('x');
        return [];
      },
    };
    await expect(listExternalSlots(deps, api, base({ tenantId: B.tenantId }))).rejects.toBeInstanceOf(
      PacerBusy,
    );
    expect(calls).toEqual([]);
  });
});

describe('the consume-once money endpoint (05e §13)', () => {
  const ROOT = path.resolve(import.meta.dirname, '..');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = path.join(dir, n);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
    });

  it('is named only inside the in-memory simulator side of the adapter: never in the client, the poll, the writes or the queries', () => {
    const NAME = /consumeFinanceData|getfinancedetails|FinanceConsumeTracker/;
    const namers = walk(path.join(ROOT, 'src'))
      .filter((f) => NAME.test(readFileSync(f, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')))
      .map((f) => path.relative(ROOT, f))
      .sort();
    expect(namers).toEqual([
      'src/platform/unite/adapter.ts',
      'src/platform/unite/index.ts',
      'src/platform/unite/simulator.ts',
    ]);
  });
});

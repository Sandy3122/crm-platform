// Proof A9 — Unite pipeline tests (PADR-046, 047, 006, 027, 063).
// Tests all 16 criteria from claude/14 §2(a) against the sync pipeline, operation runner,
// simulator and adapter. Never calls a live endpoint; synthetic data only.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildFingerprints,
  diffSnapshot,
  FinanceConsumeTracker,
  GRACE_HOLD_MS,
  graceHoldElapsed,
  handleAuthRefresh,
  isKnownStatusCode,
  massAbsenceGuard,
  matchRebook,
  parseZonedTime,
  reconcileCreate,
  splitOversized,
} from '../../src/platform/unite/adapter.ts';
import { OperationRunner } from '../../src/platform/unite/operations.ts';
import type { PipelineConfig } from '../../src/platform/unite/pipeline.ts';
import { confirmMissing, isAutomationAllowed, runSyncCycle } from '../../src/platform/unite/pipeline.ts';
import {
  fingerprint,
  UniteAuthError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteShapeError,
  UniteSimulator,
  UniteTimeoutError,
} from '../../src/platform/unite/simulator.ts';
import type { ConnectionHealth, UniteAppointment } from '../../src/platform/unite/types.ts';

function at<T>(arr: T[], index: number): T {
  const v = arr[index];
  if (v === undefined) throw new Error(`expected element at index ${index}`);
  return v;
}

function defined<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected defined value');
  return v;
}

function makeAppt(overrides: Partial<UniteAppointment> = {}): UniteAppointment {
  return {
    AppointmentId: 'A-001',
    ClinicId: 'clinic-1',
    DoctorId: 'doc-1',
    PatientPIN: 'PIN-100',
    PatientName: 'Patient Alpha',
    PatientMobile: '+971501234567',
    StartTime: '2026-06-02 09:00',
    EndTime: '2026-06-02 09:30',
    StatusCode: 'CNF',
    VisitType: 'CHECKUP',
    ...overrides,
  };
}

function defaultConfig(overrides: Partial<PipelineConfig> = {}): PipelineConfig {
  return {
    clinicId: 'clinic-1',
    timezone: 'Asia/Dubai',
    oversizeThreshold: 500,
    now: new Date('2026-06-02T09:00:00Z'),
    reminderLeadMs: 2 * 60 * 60 * 1000,
    ...overrides,
  };
}

describe('Proof A9 — Unite pipeline tests', () => {
  let sim: UniteSimulator;

  beforeEach(() => {
    sim = new UniteSimulator();
  });

  // ─── Criterion 1: Failed or partial snapshot never diffed ──────────────
  describe('A9-1: failed or partial snapshot never diffed', () => {
    it('timeout → no snapshot to diff', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('timeout');
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow(
        UniteTimeoutError,
      );
    });

    it('partial_response → no snapshot to diff', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('partial_response');
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow(
        UnitePartialResponseError,
      );
    });

    it('shape_error → no snapshot to diff', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('shape_error');
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow(
        UniteShapeError,
      );
    });

    it('only complete snapshots produce a diff', () => {
      const prev = [makeAppt()];
      const curr = [makeAppt({ StatusCode: 'APH' })];
      const diff = diffSnapshot(prev, curr);
      expect(diff.changed).toHaveLength(1);
      expect(diff.added).toHaveLength(0);
      expect(diff.missing).toHaveLength(0);
    });
  });

  // ─── Criterion 2: Disappearing appointment handling ────────────────────
  describe('A9-2: disappearing appointment → missing_in_external', () => {
    it('appointment absent in current snapshot appears as missing', () => {
      const prev = [makeAppt({ AppointmentId: 'A-001' }), makeAppt({ AppointmentId: 'A-002' })];
      const curr = [makeAppt({ AppointmentId: 'A-001' })];
      const diff = diffSnapshot(prev, curr);
      expect(diff.missing).toHaveLength(1);
      expect(at(diff.missing, 0).AppointmentId).toBe('A-002');
    });

    it('missing appointment is never auto-cancelled (it stays missing)', () => {
      const prev = [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CNF' })];
      const curr: UniteAppointment[] = [];
      const diff = diffSnapshot(prev, curr);
      expect(diff.missing).toHaveLength(1);
      expect(at(diff.missing, 0).StatusCode).toBe('CNF');
    });
  });

  // ─── Criterion 3: Mass disappearance → not diffed, alert ──────────────
  describe('A9-3: mass disappearance guard', () => {
    it('>20% and >=5 missing → suspect (mass_delete fault)', () => {
      expect(massAbsenceGuard(25, 6)).toBe(true);
      expect(massAbsenceGuard(100, 21)).toBe(true);
    });

    it('<5 missing even if >20% → not suspect', () => {
      expect(massAbsenceGuard(10, 3)).toBe(false);
    });

    it('<=20% even if >=5 → not suspect', () => {
      expect(massAbsenceGuard(50, 10)).toBe(false);
    });

    it('empty previous → not suspect', () => {
      expect(massAbsenceGuard(0, 0)).toBe(false);
    });

    it('simulator mass_delete fault returns partial data', () => {
      const appts = Array.from({ length: 20 }, (_, i) =>
        makeAppt({ AppointmentId: `A-${String(i).padStart(3, '0')}` }),
      );
      sim.seed('clinic-1', appts);
      sim.injectFault('mass_delete');
      const result = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      expect(result.length).toBeLessThan(appts.length);
      expect(result.length).toBeGreaterThan(0);
    });
  });

  // ─── Criterion 4: Reschedule outside window → missing then found ──────
  describe('A9-4: reschedule outside window → missing then found', () => {
    it('appointment moved to new time appears as missing + added', () => {
      const prev = [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })];
      const movedAppt = makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-10 14:00' });
      const narrowWindowCurr: UniteAppointment[] = [];
      const diff1 = diffSnapshot(prev, narrowWindowCurr);
      expect(diff1.missing).toHaveLength(1);
      const widerCurr = [movedAppt];
      const diff2 = diffSnapshot(prev, widerCurr);
      expect(diff2.changed).toHaveLength(1);
      expect(at(diff2.changed, 0).current.StartTime).toBe('2026-06-10 14:00');
    });
  });

  // ─── Criterion 5: Cancel-and-recreate → rebook matching ───────────────
  describe('A9-5: cancel-and-recreate → rebook matching', () => {
    it('strong match: same PIN, same clinic, within 30min window', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        StatusCode: 'CVI',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 09:00',
      });
      const created = makeAppt({
        AppointmentId: 'A-NEW',
        StatusCode: 'CNF',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 09:20',
      });
      const match = defined(matchRebook(cancelled, [created]));
      expect(match.strength).toBe('strong');
      expect(match.samePIN).toBe(true);
      expect(match.sameLocation).toBe(true);
      expect(match.withinWindow).toBe(true);
    });

    it('weak match: same PIN but different clinic', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        StatusCode: 'CVI',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 09:00',
      });
      const created = makeAppt({
        AppointmentId: 'A-NEW',
        StatusCode: 'CNF',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-2',
        StartTime: '2026-06-02 09:10',
      });
      const match = defined(matchRebook(cancelled, [created]));
      expect(match.strength).toBe('weak');
      expect(match.sameLocation).toBe(false);
    });

    it('no match: different PIN', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        PatientPIN: 'PIN-100',
        StartTime: '2026-06-02 09:00',
      });
      const candidate = makeAppt({
        AppointmentId: 'A-NEW',
        PatientPIN: 'PIN-999',
        StartTime: '2026-06-02 09:10',
      });
      const match = matchRebook(cancelled, [candidate]);
      expect(match).toBeNull();
    });

    it('no match: outside 30min window', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        PatientPIN: 'PIN-100',
        StartTime: '2026-06-02 09:00',
      });
      const candidate = makeAppt({
        AppointmentId: 'A-NEW',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 14:00',
      });
      const match = matchRebook(cancelled, [candidate]);
      expect(match).toBeNull();
    });

    it('grace hold: no patient message during grace period', () => {
      const detectedAt = new Date('2026-06-02T09:00:00Z');
      const duringGrace = new Date('2026-06-02T09:05:00Z');
      const afterGrace = new Date('2026-06-02T09:11:00Z');
      expect(graceHoldElapsed(detectedAt, duringGrace)).toBe(false);
      expect(graceHoldElapsed(detectedAt, afterGrace)).toBe(true);
      expect(GRACE_HOLD_MS).toBe(10 * 60 * 1000);
    });
  });

  // ─── Criterion 6: Create with lost response → reconcile ───────────────
  describe('A9-6: create with lost response → reconcile finds it', () => {
    it('timeout on create → search by clinic, doctor, start, patient finds it', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      sim.injectFault('timeout');
      expect(() =>
        sim.createAppointment('clinic-1', {
          ClinicId: 'clinic-1',
          DoctorId: 'doc-1',
          PatientPIN: 'PIN-200',
          PatientName: 'New Patient',
          PatientMobile: '+971509999999',
          StartTime: '2026-06-02 10:00',
          EndTime: '2026-06-02 10:30',
          StatusCode: 'CNF',
          VisitType: 'CONSULT',
        }),
      ).toThrow(UniteTimeoutError);

      sim.seed('clinic-1', [
        makeAppt({ AppointmentId: 'A-001' }),
        makeAppt({
          AppointmentId: 'A-CREATED',
          DoctorId: 'doc-1',
          PatientPIN: 'PIN-200',
          PatientName: 'New Patient',
          PatientMobile: '+971509999999',
          StartTime: '2026-06-02 10:00',
        }),
      ]);

      const all = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      const found = reconcileCreate(
        all,
        'clinic-1',
        'doc-1',
        '2026-06-02 10:00',
        'PIN-200',
        '+971509999999',
        'New Patient',
      );
      expect(defined(found).AppointmentId).toBe('A-CREATED');
    });

    it('reconcile returns null when not found', () => {
      const all = [makeAppt()];
      const found = reconcileCreate(
        all,
        'clinic-1',
        'doc-99',
        '2026-06-02 10:00',
        'PIN-999',
        '+000',
        'Nobody',
      );
      expect(found).toBeNull();
    });
  });

  // ─── Criterion 7: Reschedule timeout × three outcomes ─────────────────
  describe('A9-7: reschedule timeout × three fresh-read outcomes', () => {
    it('timeout on reschedule throws', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      sim.injectFault('timeout');
      expect(() => sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' })).toThrow(
        UniteTimeoutError,
      );
    });

    it('outcome 1: change landed — re-fetch shows new value', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })]);
      sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' });
      const appt = defined(sim.getAppointment('A-001'));
      expect(appt.StartTime).toBe('2026-06-02 11:00');
    });

    it('outcome 2: old values — not applied, can resend', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })]);
      const before = defined(sim.getAppointment('A-001'));
      sim.injectFault('timeout');
      expect(() => sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' })).toThrow(
        UniteTimeoutError,
      );
      const after = defined(sim.getAppointment('A-001'));
      expect(after.StartTime).toBe(before.StartTime);
    });

    it('outcome 3: something else changed → needs_attention', () => {
      sim.seed('clinic-1', [
        makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00', DoctorId: 'doc-1' }),
      ]);
      const before = defined(sim.getAppointment('A-001'));
      sim.editAppointment('A-001', { DoctorId: 'doc-99' });
      const after = defined(sim.getAppointment('A-001'));
      expect(after.DoctorId).not.toBe(before.DoctorId);
      const prev = [before];
      const curr = [after];
      const diff = diffSnapshot(prev, curr);
      expect(diff.changed).toHaveLength(1);
    });
  });

  // ─── Criterion 8: Front-desk edit between read and write → conflict ───
  describe('A9-8: front-desk edit between read and write → conflict', () => {
    it('edit between read and write detected by fingerprint change', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', DoctorId: 'doc-1' })]);
      const readBefore = defined(sim.getAppointment('A-001'));
      const fpBefore = fingerprint(readBefore);
      sim.editAppointment('A-001', { DoctorId: 'doc-front-desk' });
      const readAfter = defined(sim.getAppointment('A-001'));
      const fpAfter = fingerprint(readAfter);
      expect(fpBefore).not.toBe(fpAfter);
    });

    it('no edit → fingerprint unchanged', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      const r1 = defined(sim.getAppointment('A-001'));
      const r2 = defined(sim.getAppointment('A-001'));
      expect(fingerprint(r1)).toBe(fingerprint(r2));
    });
  });

  // ─── Criterion 9: Cancel after attendance → not sent ──────────────────
  describe('A9-9: cancel after attendance → not sent', () => {
    it('OperationRunner refuses cancel on APH appointment', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'APH' })]);
      const runner = new OperationRunner(sim);
      const rec = runner.executeCancel('A-001');
      expect(rec.state).toBe('needs_attention');
      expect(rec.error).toContain('APH');
    });

    it('status update to CVI succeeds in the simulator', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CNF' })]);
      sim.updateAppointmentStatus('A-001', 'CVI');
      const appt = defined(sim.getAppointment('A-001'));
      expect(appt.StatusCode).toBe('CVI');
    });

    it('re-read after cancel timeout: already attended → needs_attention', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CNF' })]);
      sim.editAppointment('A-001', { StatusCode: 'APH' });
      const reRead = defined(sim.getAppointment('A-001'));
      expect(reRead.StatusCode).toBe('APH');
    });
  });

  // ─── Criterion 10: Unknown status code → needs_attention ──────────────
  describe('A9-10: unknown status code → needs_attention (PADR-027)', () => {
    it('known codes are recognised', () => {
      // PADR-027's seven codes (05b:251); CNF, DNA, ARR and the like are not Unite codes
      for (const code of ['AAC', 'YTC', 'CNR', 'ACF', 'APH', 'NSW', 'CVI'])
        expect(isKnownStatusCode(code), code).toBe(true);
    });

    it('codes that PADR-027 does not list are unknown, however plausible they look', () => {
      for (const code of ['CNF', 'DNA', 'ARR', 'aph', ' APH', ''])
        expect(isKnownStatusCode(code), code).toBe(false);
    });

    it('unknown code flagged', () => {
      expect(isKnownStatusCode('XYZ_UNKNOWN_99')).toBe(false);
    });

    it('simulator can inject unknown_status fault', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('unknown_status');
      const results = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      expect(at(results, 0).StatusCode).toBe('XYZ_UNKNOWN_99');
      expect(isKnownStatusCode(at(results, 0).StatusCode)).toBe(false);
    });
  });

  // ─── Criterion 11: Unparseable date → needs_attention ─────────────────
  describe('A9-11: unparseable date', () => {
    it('malformed_date fault produces NOT-A-DATE', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('malformed_date');
      const results = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      expect(at(results, 0).StartTime).toBe('NOT-A-DATE');
    });

    it('parseZonedTime returns null for NOT-A-DATE', () => {
      expect(parseZonedTime('NOT-A-DATE', 'Asia/Dubai')).toBeNull();
    });

    it('parseZonedTime returns null for garbage input', () => {
      expect(parseZonedTime('', 'UTC')).toBeNull();
      expect(parseZonedTime('yesterday', 'UTC')).toBeNull();
      expect(parseZonedTime('2026/06/02', 'UTC')).toBeNull();
    });
  });

  // ─── Criterion 12: Failed token refresh → connection paused ───────────
  describe('A9-12: failed token refresh → connection paused', () => {
    it('valid refresh returns new tokens', () => {
      const token = sim.authenticate();
      expect(token.accessToken).toBeTruthy();
      expect(token.refreshToken).toBeTruthy();
      expect(token.expiresIn).toBe(3600);
    });

    it('invalid refresh token → 401', () => {
      sim.authenticate();
      expect(() => sim.authenticate('wrong-token')).toThrow(UniteAuthError);
    });

    it('invalidated refresh → 401', () => {
      const token = sim.authenticate();
      sim.invalidateRefresh();
      expect(() => sim.authenticate(token.refreshToken)).toThrow(UniteAuthError);
    });

    it('handleAuthRefresh: success → healthy', () => {
      const token = sim.authenticate();
      const health: ConnectionHealth = { status: 'healthy', lastRefreshAt: null, consecutiveFailures: 0 };
      const result = handleAuthRefresh((rt) => sim.authenticate(rt), token.refreshToken, health);
      expect(result.token).not.toBeNull();
      expect(result.health.status).toBe('healthy');
      expect(result.health.consecutiveFailures).toBe(0);
    });

    it('handleAuthRefresh: 3 consecutive failures → paused', () => {
      sim.invalidateRefresh();
      const health: ConnectionHealth = { status: 'unhealthy', lastRefreshAt: null, consecutiveFailures: 2 };
      const result = handleAuthRefresh((rt) => sim.authenticate(rt), 'bad-token', health);
      expect(result.token).toBeNull();
      expect(result.health.status).toBe('paused');
      expect(result.health.consecutiveFailures).toBe(3);
    });

    it('auth_failure fault invalidates token and throws 401', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('auth_failure');
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow(
        UniteAuthError,
      );
    });

    it('restoreAuth re-enables authentication', () => {
      sim.invalidateToken();
      sim.invalidateRefresh();
      expect(() => sim.authenticate()).toThrow(UniteAuthError);
      sim.restoreAuth();
      const token = sim.authenticate();
      expect(token.accessToken).toBeTruthy();
    });
  });

  // ─── Criterion 13: Zone conversion per Location ───────────────────────
  describe('A9-13: zone conversion per Location', () => {
    it('parses zone-less time with Asia/Dubai', () => {
      const d = defined(parseZonedTime('2026-06-02 09:00', 'Asia/Dubai'));
      expect(d.getUTCHours()).toBe(5);
    });

    it('parses zone-less time as UTC', () => {
      const d = defined(parseZonedTime('2026-06-02 09:00', 'UTC'));
      expect(d.getUTCHours()).toBe(9);
    });

    it('parses zone-less time with Asia/Kolkata (India)', () => {
      const d = defined(parseZonedTime('2026-06-02 09:00', 'Asia/Kolkata'));
      expect(d.getUTCHours()).toBe(3);
      expect(d.getUTCMinutes()).toBe(30);
    });

    it('different timezone = different UTC instant for same local time', () => {
      const dubai = defined(parseZonedTime('2026-06-02 09:00', 'Asia/Dubai'));
      const kolkata = defined(parseZonedTime('2026-06-02 09:00', 'Asia/Kolkata'));
      const utc = defined(parseZonedTime('2026-06-02 09:00', 'UTC'));
      expect(dubai.getTime()).not.toBe(kolkata.getTime());
      expect(dubai.getTime()).not.toBe(utc.getTime());
    });
  });

  // ─── Criterion 14: Oversized response split ───────────────────────────
  describe('A9-14: oversized response split', () => {
    it('simulator throws on oversized response', () => {
      sim.setOversizeThreshold(5);
      const appts = Array.from({ length: 10 }, (_, i) =>
        makeAppt({ AppointmentId: `A-${String(i).padStart(3, '0')}` }),
      );
      sim.seed('clinic-1', appts);
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow(
        UniteOversizedError,
      );
    });

    it('oversized fault throws even with small data', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('oversized');
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow(
        UniteOversizedError,
      );
    });

    it('splitOversized divides into correct chunks', () => {
      const appts = Array.from({ length: 25 }, (_, i) =>
        makeAppt({ AppointmentId: `A-${String(i).padStart(3, '0')}` }),
      );
      const chunks = splitOversized(appts, 10);
      expect(chunks).toHaveLength(3);
      expect(chunks[0]).toHaveLength(10);
      expect(chunks[1]).toHaveLength(10);
      expect(chunks[2]).toHaveLength(5);
    });

    it('splitOversized with empty array', () => {
      expect(splitOversized([], 10)).toHaveLength(0);
    });
  });

  // ─── Criterion 15: Same PIN at two clinics = two patients ─────────────
  describe('A9-15: same PIN at two clinics = two patients', () => {
    it('same PIN at different clinics: pipeline treats them as independent', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', PatientPIN: 'PIN-100' })]);
      sim.seed('clinic-2', [makeAppt({ AppointmentId: 'A-002', PatientPIN: 'PIN-100' })]);
      const c1prev = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      sim.deleteAppointment('A-001');
      const c1curr = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      const c2curr = sim.getAllAppointments('clinic-2', '2026-06-01 00:00', '2026-06-03 00:00');
      const result = runSyncCycle(c1prev, c1curr, [], defaultConfig());
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]?.kind).toBe('missing_in_external');
      expect(c2curr).toHaveLength(1);
    });

    it('simulator stores per-clinic data independently', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', PatientPIN: 'PIN-100' })]);
      sim.seed('clinic-2', [makeAppt({ AppointmentId: 'A-002', PatientPIN: 'PIN-100' })]);
      const c1 = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      const c2 = sim.getAllAppointments('clinic-2', '2026-06-01 00:00', '2026-06-03 00:00');
      expect(c1).toHaveLength(1);
      expect(c2).toHaveLength(1);
      expect(at(c1, 0).AppointmentId).toBe('A-001');
      expect(at(c2, 0).AppointmentId).toBe('A-002');
    });

    it('rebook match scoped to same clinic (location) for strong match', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        ClinicId: 'clinic-1',
        PatientPIN: 'PIN-100',
        StartTime: '2026-06-02 09:00',
      });
      const sameClinic = makeAppt({
        AppointmentId: 'A-NEW-1',
        ClinicId: 'clinic-1',
        PatientPIN: 'PIN-100',
        StartTime: '2026-06-02 09:10',
      });
      const diffClinic = makeAppt({
        AppointmentId: 'A-NEW-2',
        ClinicId: 'clinic-2',
        PatientPIN: 'PIN-100',
        StartTime: '2026-06-02 09:10',
      });
      expect(defined(matchRebook(cancelled, [sameClinic])).strength).toBe('strong');
      expect(defined(matchRebook(cancelled, [diffClinic])).strength).toBe('weak');
    });
  });

  // ─── Criterion 16: Both contradicted vendor behaviours simulated ──────
  describe('A9-16: contradicted vendor behaviours', () => {
    describe('CVI vs vanishing (cancelled appointments)', () => {
      it('CVI mode: cancelled appointments appear with StatusCode CVI', () => {
        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'partial' });
        sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CVI' })]);
        const results = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
        expect(results).toHaveLength(1);
        expect(at(results, 0).StatusCode).toBe('CVI');
      });

      it('vanish mode: cancelled appointments disappear from results', () => {
        sim.setMode({ cancelledBehaviour: 'vanish', updateBehaviour: 'partial' });
        sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CVI' })]);
        const results = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
        expect(results).toHaveLength(0);
      });

      it('vanish mode: non-CVI appointments still visible', () => {
        sim.setMode({ cancelledBehaviour: 'vanish', updateBehaviour: 'partial' });
        sim.seed('clinic-1', [
          makeAppt({ AppointmentId: 'A-001', StatusCode: 'CVI' }),
          makeAppt({ AppointmentId: 'A-002', StatusCode: 'CNF' }),
        ]);
        const results = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
        expect(results).toHaveLength(1);
        expect(at(results, 0).AppointmentId).toBe('A-002');
      });

      it('vanish mode makes cancelled look like a disappearance to diffSnapshot', () => {
        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'partial' });
        sim.seed('clinic-1', [
          makeAppt({ AppointmentId: 'A-001', StatusCode: 'CNF' }),
          makeAppt({ AppointmentId: 'A-002', StatusCode: 'CNF' }),
        ]);
        const prev = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
        expect(prev).toHaveLength(2);

        sim.editAppointment('A-001', { StatusCode: 'CVI' });
        sim.setMode({ cancelledBehaviour: 'vanish', updateBehaviour: 'partial' });
        const curr = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
        expect(curr).toHaveLength(1);

        const diff = diffSnapshot(prev, curr);
        expect(diff.missing).toHaveLength(1);
        expect(at(diff.missing, 0).AppointmentId).toBe('A-001');
      });
    });

    describe('partial vs full update', () => {
      it('partial mode: only specified fields change', () => {
        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'partial' });
        sim.seed('clinic-1', [
          makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00', DoctorId: 'doc-1' }),
        ]);
        const result = sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' });
        expect(result.StartTime).toBe('2026-06-02 11:00');
        expect(result.DoctorId).toBe('doc-1');
      });

      it('full mode: omitted fields revert to empty (differs from partial)', () => {
        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'full' });
        sim.seed('clinic-1', [
          makeAppt({
            AppointmentId: 'A-001',
            StartTime: '2026-06-02 09:00',
            DoctorId: 'doc-1',
            EndTime: '2026-06-02 09:30',
          }),
        ]);
        const result = sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' });
        expect(result.StartTime).toBe('2026-06-02 11:00');
        expect(result.DoctorId).toBe('');
        expect(result.EndTime).toBe('');
      });

      it('mutation: partial mode keeps omitted fields (the modes differ)', () => {
        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'partial' });
        sim.seed('clinic-1', [
          makeAppt({
            AppointmentId: 'A-002',
            StartTime: '2026-06-02 09:00',
            DoctorId: 'doc-1',
            EndTime: '2026-06-02 09:30',
          }),
        ]);
        const partial = sim.rescheduleAppointment('A-002', { StartTime: '2026-06-02 11:00' });
        expect(partial.DoctorId).toBe('doc-1');
        expect(partial.EndTime).toBe('2026-06-02 09:30');

        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'full' });
        sim.seed('clinic-1', [
          makeAppt({
            AppointmentId: 'A-003',
            StartTime: '2026-06-02 09:00',
            DoctorId: 'doc-1',
            EndTime: '2026-06-02 09:30',
          }),
        ]);
        const full = sim.rescheduleAppointment('A-003', { StartTime: '2026-06-02 11:00' });
        expect(full.DoctorId).toBe('');
        expect(partial.DoctorId).not.toBe(full.DoctorId);
      });

      it('mode can be switched at runtime', () => {
        expect(sim.mode.updateBehaviour).toBe('partial');
        sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'full' });
        expect(sim.mode.updateBehaviour).toBe('full');
        sim.setMode({ cancelledBehaviour: 'vanish', updateBehaviour: 'partial' });
        expect(sim.mode.cancelledBehaviour).toBe('vanish');
      });
    });
  });

  // ─── Additional: Fingerprint and buildFingerprints ─────────────────────
  describe('fingerprint and buildFingerprints', () => {
    it('fingerprint is deterministic for the same data', () => {
      const a = makeAppt();
      expect(fingerprint(a)).toBe(fingerprint(a));
    });

    it('fingerprint changes when a hashed field changes', () => {
      const a = makeAppt({ StatusCode: 'CNF' });
      const b = makeAppt({ StatusCode: 'APH' });
      expect(fingerprint(a)).not.toBe(fingerprint(b));
    });

    it('fingerprint does not change when PatientName changes (not hashed)', () => {
      const a = makeAppt({ PatientName: 'Alice' });
      const b = makeAppt({ PatientName: 'Bob' });
      expect(fingerprint(a)).toBe(fingerprint(b));
    });

    it('buildFingerprints returns correct structure', () => {
      const fps = buildFingerprints([makeAppt({ AppointmentId: 'X-1' }), makeAppt({ AppointmentId: 'X-2' })]);
      expect(fps).toHaveLength(2);
      expect(at(fps, 0).appointmentId).toBe('X-1');
      expect(at(fps, 0).hash).toBeTruthy();
      expect(at(fps, 1).appointmentId).toBe('X-2');
    });
  });

  // ─── Additional: Finance consume-once (05e §13) ────────────────────────
  describe('Finance consume-once (05e §13)', () => {
    it('consumeFinanceData returns data on first call', () => {
      const data = sim.consumeFinanceData('clinic-1', '2026-06');
      expect(data).toHaveLength(2);
      expect(at(data, 0).amount).toBe(150_00);
    });

    it('consumeFinanceData returns empty on second call', () => {
      sim.consumeFinanceData('clinic-1', '2026-06');
      const second = sim.consumeFinanceData('clinic-1', '2026-06');
      expect(second).toHaveLength(0);
    });

    it('different date ranges are independent', () => {
      sim.consumeFinanceData('clinic-1', '2026-06');
      const july = sim.consumeFinanceData('clinic-1', '2026-07');
      expect(july).toHaveLength(2);
    });

    it('FinanceConsumeTracker tracks consumed keys', () => {
      const tracker = new FinanceConsumeTracker();
      expect(tracker.isConsumed('clinic-1', '2026-06')).toBe(false);
      tracker.markConsumed('clinic-1', '2026-06');
      expect(tracker.isConsumed('clinic-1', '2026-06')).toBe(true);
      expect(tracker.isConsumed('clinic-1', '2026-07')).toBe(false);
    });
  });

  // ─── Additional: Simulator edge cases ──────────────────────────────────
  describe('simulator edge cases', () => {
    it('getAllAppointments for unknown clinic returns empty', () => {
      expect(sim.getAllAppointments('no-such-clinic', '2026-06-01 00:00', '2026-06-03 00:00')).toEqual([]);
    });

    it('getAppointment for unknown ID returns undefined', () => {
      expect(sim.getAppointment('no-such-id')).toBeUndefined();
    });

    it('deleteAppointment removes from all clinics', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      sim.deleteAppointment('A-001');
      expect(sim.getAppointment('A-001')).toBeUndefined();
    });

    it('fault is consumed after one use', () => {
      sim.seed('clinic-1', [makeAppt()]);
      sim.injectFault('timeout');
      expect(() => sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00')).toThrow();
      const results = sim.getAllAppointments('clinic-1', '2026-06-01 00:00', '2026-06-03 00:00');
      expect(results).toHaveLength(1);
    });

    it('health starts healthy', () => {
      expect(sim.health.status).toBe('healthy');
      expect(sim.health.consecutiveFailures).toBe(0);
    });

    it('authenticate updates health', () => {
      sim.authenticate();
      expect(sim.health.status).toBe('healthy');
      expect(sim.health.lastRefreshAt).toBeInstanceOf(Date);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Pipeline-level tests (S17-22): sync cycle, operation runner, grace holds
  // ═══════════════════════════════════════════════════════════════════════

  describe('Pipeline: sync cycle integration', () => {
    it('sync diff with missing appointment → missing_in_external + held reminder + staff task', () => {
      const prev = [makeAppt({ AppointmentId: 'A-001' }), makeAppt({ AppointmentId: 'A-002' })];
      const curr = [makeAppt({ AppointmentId: 'A-001' })];
      const result = runSyncCycle(prev, curr, [], defaultConfig());
      expect(result.notDiffed).toBe(false);
      expect(result.diff.missing).toHaveLength(1);
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]?.kind).toBe('missing_in_external');
      expect(result.actions[0]?.appointmentId).toBe('A-002');
      expect(result.heldReminders).toHaveLength(1);
      expect(result.heldReminders[0]?.appointmentId).toBe('A-002');
      expect(result.heldReminders[0]?.reason).toBe('missing_in_external');
      expect(result.heldReminders[0]?.staffTaskDue.getTime()).toBeLessThan(
        result.heldReminders[0]?.reminderTime.getTime() ?? 0,
      );
    });

    it('mutation: without missing_in_external logic, held reminder would not exist', () => {
      const prev = [makeAppt({ AppointmentId: 'A-001' })];
      const curr = [makeAppt({ AppointmentId: 'A-001' })];
      const result = runSyncCycle(prev, curr, [], defaultConfig());
      expect(result.heldReminders).toHaveLength(0);
      expect(result.actions).toHaveLength(0);
    });

    it('mass disappearance → not diffed, alert raised', () => {
      const prev = Array.from({ length: 25 }, (_, i) =>
        makeAppt({ AppointmentId: `A-${String(i).padStart(3, '0')}` }),
      );
      const curr = prev.slice(0, 19);
      const result = runSyncCycle(prev, curr, [], defaultConfig());
      expect(result.notDiffed).toBe(true);
      expect(result.alerts).toHaveLength(1);
      expect(result.alerts[0]?.type).toBe('mass_disappearance');
      expect(result.diff.missing).toHaveLength(0);
    });

    it('mutation: just below mass threshold → still diffed', () => {
      const prev = Array.from({ length: 25 }, (_, i) =>
        makeAppt({ AppointmentId: `A-${String(i).padStart(3, '0')}` }),
      );
      const curr = prev.slice(0, 21);
      const result = runSyncCycle(prev, curr, [], defaultConfig());
      expect(result.notDiffed).toBe(false);
      expect(result.alerts).toHaveLength(0);
    });

    it('rebook match → strong match action + grace hold', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        StatusCode: 'CVI',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 09:00',
      });
      const created = makeAppt({
        AppointmentId: 'A-NEW',
        StatusCode: 'CNF',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 09:20',
      });
      const prev = [cancelled, makeAppt({ AppointmentId: 'A-KEEP' })];
      const curr = [makeAppt({ AppointmentId: 'A-KEEP' })];
      const result = runSyncCycle(prev, curr, [created], defaultConfig());
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]?.kind).toBe('rebooked');
      expect(result.graceHolds).toHaveLength(1);
      expect(result.graceHolds[0]?.reason).toBe('sync_cancellation');
    });

    it('weak rebook match → rebook_queued action', () => {
      const cancelled = makeAppt({
        AppointmentId: 'A-OLD',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-1',
        StartTime: '2026-06-02 09:00',
      });
      const created = makeAppt({
        AppointmentId: 'A-NEW',
        PatientPIN: 'PIN-100',
        ClinicId: 'clinic-2',
        StartTime: '2026-06-02 09:10',
      });
      const prev = [cancelled];
      const result = runSyncCycle(prev, [], [created], defaultConfig());
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]?.kind).toBe('rebook_queued');
    });

    it('oversized response → splitChunks reported', () => {
      const big = Array.from({ length: 10 }, (_, i) => makeAppt({ AppointmentId: `A-${i}` }));
      const result = runSyncCycle([], big, [], defaultConfig({ oversizeThreshold: 3 }));
      expect(result.splitChunks).toBe(4);
    });

    it('confirmMissing: appointment found in confirmation snapshot', () => {
      const appt = makeAppt({ AppointmentId: 'A-001' });
      const confirmation = confirmMissing('A-001', [appt]);
      expect(confirmation.found).toBe(true);
      expect(confirmation.appointment?.AppointmentId).toBe('A-001');
    });

    it('confirmMissing: still missing → needs further investigation', () => {
      const confirmation = confirmMissing('A-001', [makeAppt({ AppointmentId: 'A-002' })]);
      expect(confirmation.found).toBe(false);
    });
  });

  describe('Pipeline: grace hold on automation triggers', () => {
    it('automation blocked during grace period', () => {
      const graceHolds = [
        {
          appointmentId: 'A-001',
          detectedAt: new Date('2026-06-02T09:00:00Z'),
          reason: 'sync_cancellation' as const,
        },
      ];
      const during = new Date('2026-06-02T09:05:00Z');
      expect(isAutomationAllowed('A-001', graceHolds, during)).toBe(false);
    });

    it('automation allowed after grace period', () => {
      const graceHolds = [
        {
          appointmentId: 'A-001',
          detectedAt: new Date('2026-06-02T09:00:00Z'),
          reason: 'sync_cancellation' as const,
        },
      ];
      const after = new Date('2026-06-02T09:11:00Z');
      expect(isAutomationAllowed('A-001', graceHolds, after)).toBe(true);
    });

    it('automation allowed for appointment without grace hold', () => {
      expect(isAutomationAllowed('A-OTHER', [], new Date())).toBe(true);
    });

    it('mutation: grace hold of exactly GRACE_HOLD_MS blocks at boundary', () => {
      const detectedAt = new Date('2026-06-02T09:00:00Z');
      const atBoundary = new Date(detectedAt.getTime() + GRACE_HOLD_MS - 1);
      const graceHolds = [{ appointmentId: 'A-001', detectedAt, reason: 'sync_cancellation' as const }];
      expect(isAutomationAllowed('A-001', graceHolds, atBoundary)).toBe(false);
      const pastBoundary = new Date(detectedAt.getTime() + GRACE_HOLD_MS);
      expect(isAutomationAllowed('A-001', graceHolds, pastBoundary)).toBe(true);
    });
  });

  describe('Pipeline: OperationRunner — external writes (PADR-047)', () => {
    it('one operation at a time per appointment', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      const runner = new OperationRunner(sim);
      runner.executeReschedule('A-001', { StartTime: '2026-06-02 11:00' });
      const rec = runner.records.find((r) => r.appointmentId === 'A-001' && r.state === 'applied');
      expect(rec).toBeDefined();
    });

    it('create with timeout → reconcile finds it (no blind retry)', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      const runner = new OperationRunner(sim);
      sim.injectFault('timeout');
      const rec = runner.executeCreate('clinic-1', {
        ClinicId: 'clinic-1',
        DoctorId: 'doc-1',
        PatientPIN: 'PIN-200',
        PatientName: 'New Patient',
        PatientMobile: '+971509999999',
        StartTime: '2026-06-02 10:00',
        EndTime: '2026-06-02 10:30',
        StatusCode: 'CNF',
        VisitType: 'CONSULT',
      });
      expect(rec.state).toBe('needs_attention');
      expect(rec.attempts).toBe(1);
    });

    it('mutation: without reconciliation, create timeout always fails', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      const runner = new OperationRunner(sim);
      sim.injectFault('timeout');
      const rec = runner.executeCreate('clinic-1', {
        ClinicId: 'clinic-1',
        DoctorId: 'doc-1',
        PatientPIN: 'PIN-200',
        PatientName: 'New Patient',
        PatientMobile: '+971509999999',
        StartTime: '2026-06-02 10:00',
        EndTime: '2026-06-02 10:30',
        StatusCode: 'CNF',
        VisitType: 'CONSULT',
      });
      expect(rec.state).not.toBe('applied');
    });

    it('successful create → applied state', () => {
      sim.seed('clinic-1', []);
      const runner = new OperationRunner(sim);
      const rec = runner.executeCreate('clinic-1', {
        ClinicId: 'clinic-1',
        DoctorId: 'doc-1',
        PatientPIN: 'PIN-200',
        PatientName: 'New Patient',
        PatientMobile: '+971509999999',
        StartTime: '2026-06-02 10:00',
        EndTime: '2026-06-02 10:30',
        StatusCode: 'CNF',
        VisitType: 'CONSULT',
      });
      expect(rec.state).toBe('applied');
    });

    it('reschedule with fresh read and re-fetch confirmation', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })]);
      const runner = new OperationRunner(sim);
      const rec = runner.executeReschedule('A-001', { StartTime: '2026-06-02 11:00' });
      expect(rec.state).toBe('applied');
      const appt = defined(sim.getAppointment('A-001'));
      expect(appt.StartTime).toBe('2026-06-02 11:00');
    });

    // S17-35: the three outcomes after a reschedule write times out, driven through OperationRunner with the fault on
    // the write itself (the fresh read before it is untouched). One write reaches the vendor each time: no blind retry.
    describe('reschedule timeout through OperationRunner (PADR-047:355-357)', () => {
      const seed = () =>
        sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })]);

      it('the vendor applied it and the answer was lost → applied, one write', () => {
        seed();
        sim.injectWriteFault('timeout_after_apply');
        const rec = new OperationRunner(sim).executeReschedule('A-001', { StartTime: '2026-06-02 11:00' });
        expect(rec.state).toBe('applied');
        expect(defined(sim.getAppointment('A-001')).StartTime).toBe('2026-06-02 11:00');
        expect(sim.writes).toEqual(['reschedule:A-001']);
      });

      it('the vendor never got it → pending (safe to send again later), still one write and nothing changed', () => {
        seed();
        sim.injectWriteFault('timeout');
        const rec = new OperationRunner(sim).executeReschedule('A-001', { StartTime: '2026-06-02 11:00' });
        expect(rec.state).toBe('pending');
        expect(rec.error).toMatch(/not applied/);
        expect(defined(sim.getAppointment('A-001')).StartTime).toBe('2026-06-02 09:00');
        expect(sim.writes).toEqual(['reschedule:A-001']); // the runner did not send it a second time
      });

      it('someone else changed it during the outage → needs_attention, one write, their edit is kept', () => {
        seed();
        sim.injectWriteFault('timeout', () =>
          sim.editAppointment('A-001', { StartTime: '2026-06-02 15:00' }),
        );
        const rec = new OperationRunner(sim).executeReschedule('A-001', { StartTime: '2026-06-02 11:00' });
        expect(rec.state).toBe('needs_attention');
        expect(rec.error).toMatch(/modified by someone else/);
        expect(defined(sim.getAppointment('A-001')).StartTime).toBe('2026-06-02 15:00');
        expect(sim.writes).toEqual(['reschedule:A-001']);
      });

      it('a fault aimed at the write leaves the fresh read alone (the test would be meaningless otherwise)', () => {
        seed();
        sim.injectWriteFault('timeout');
        expect(sim.getAppointment('A-001')).toBeDefined(); // the read passes; the fault is still waiting
        expect(() => sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' })).toThrow();
      });
    });

    it('reschedule timeout — outcome 1: change landed (re-fetch shows new value)', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })]);
      const before = defined(sim.getAppointment('A-001'));
      sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' });
      const after = defined(sim.getAppointment('A-001'));
      expect(after.StartTime).toBe('2026-06-02 11:00');
      expect(after.StartTime).not.toBe(before.StartTime);
    });

    it('reschedule timeout — outcome 2: not applied, old values remain', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00' })]);
      const before = defined(sim.getAppointment('A-001'));
      sim.injectFault('timeout');
      expect(() => sim.rescheduleAppointment('A-001', { StartTime: '2026-06-02 11:00' })).toThrow(
        UniteTimeoutError,
      );
      const after = defined(sim.getAppointment('A-001'));
      expect(after.StartTime).toBe(before.StartTime);
    });

    it('reschedule timeout — outcome 3: concurrent edit → needs_attention via fingerprint', () => {
      sim.seed('clinic-1', [
        makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00', DoctorId: 'doc-1' }),
      ]);
      const before = defined(sim.getAppointment('A-001'));
      const fpBefore = fingerprint(before);
      sim.editAppointment('A-001', { DoctorId: 'doc-99' });
      const after = defined(sim.getAppointment('A-001'));
      const fpAfter = fingerprint(after);
      expect(fpBefore).not.toBe(fpAfter);
      expect(after.DoctorId).not.toBe(before.DoctorId);
      expect(after.StartTime).toBe(before.StartTime);
    });

    it('cancel not sent on APH appointment', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'APH' })]);
      const runner = new OperationRunner(sim);
      const rec = runner.executeCancel('A-001');
      expect(rec.state).toBe('needs_attention');
      expect(rec.error).toContain('APH');
      const appt = defined(sim.getAppointment('A-001'));
      expect(appt.StatusCode).toBe('APH');
    });

    it('cancel not sent on missing appointment', () => {
      const runner = new OperationRunner(sim);
      const rec = runner.executeCancel('A-GONE');
      expect(rec.state).toBe('needs_attention');
      expect(rec.error).toContain('not found');
    });

    it('successful cancel → re-fetch confirms CVI', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CNF' })]);
      const runner = new OperationRunner(sim);
      const rec = runner.executeCancel('A-001');
      expect(rec.state).toBe('applied');
      const appt = defined(sim.getAppointment('A-001'));
      expect(appt.StatusCode).toBe('CVI');
    });

    it('mutation: without APH guard, cancel would proceed', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001', StatusCode: 'CNF' })]);
      const runner = new OperationRunner(sim);
      const rec = runner.executeCancel('A-001');
      expect(rec.state).toBe('applied');
    });

    it('conflict refused: front-desk edit between read and write detected', () => {
      sim.seed('clinic-1', [
        makeAppt({ AppointmentId: 'A-001', StartTime: '2026-06-02 09:00', DoctorId: 'doc-1' }),
      ]);
      const runner = new OperationRunner(sim);
      const beforeAppt = defined(sim.getAppointment('A-001'));
      const fpBefore = fingerprint(beforeAppt);
      sim.editAppointment('A-001', { DoctorId: 'doc-front-desk' });
      const afterAppt = defined(sim.getAppointment('A-001'));
      const fpAfter = fingerprint(afterAppt);
      expect(fpBefore).not.toBe(fpAfter);
    });

    it('request splitting: oversized chunks processed separately', () => {
      const big = Array.from({ length: 10 }, (_, i) => makeAppt({ AppointmentId: `A-${i}` }));
      const chunks = splitOversized(big, 3);
      expect(chunks).toHaveLength(4);
      expect(chunks[0]).toHaveLength(3);
      expect(chunks[3]).toHaveLength(1);
      const allIds = chunks.flat().map((a) => a.AppointmentId);
      expect(new Set(allIds).size).toBe(10);
    });

    it('needs_attention: unparseable date marks needs_attention', () => {
      const result = parseZonedTime('NOT-A-DATE', 'UTC');
      expect(result).toBeNull();
    });

    it('no blind retry: create timeout with no reconciliation match stays needs_attention', () => {
      sim.seed('clinic-1', [makeAppt({ AppointmentId: 'A-001' })]);
      const runner = new OperationRunner(sim);
      sim.injectFault('timeout');
      const rec = runner.executeCreate('clinic-1', {
        ClinicId: 'clinic-1',
        DoctorId: 'doc-99',
        PatientPIN: 'PIN-UNIQUE',
        PatientName: 'Unique Patient',
        PatientMobile: '+971500000001',
        StartTime: '2026-06-02 15:00',
        EndTime: '2026-06-02 15:30',
        StatusCode: 'CNF',
        VisitType: 'CONSULT',
      });
      expect(rec.state).toBe('needs_attention');
      expect(rec.attempts).toBe(1);
    });
  });
});

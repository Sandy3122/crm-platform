// M3-02: the Unite status map (PADR-027) and the simulator behind the one async interface (PADR-079).
// Pure: no database. Synthetic data only.
import { describe, expect, it } from 'vitest';
import {
  mapUniteStatus,
  simulatedUniteApi,
  UNITE_STATUS_CODES,
  UniteAuthError,
  UniteSimulator,
  UniteTimeoutError,
} from '../src/platform/unite/index.ts';

describe('PADR-027 status map', () => {
  it('maps every code the decision lists', () => {
    const m = (c: string) => {
      const r = mapUniteStatus(c);
      if (!r.known) throw new Error(`${c} should be known`);
      return r.mapped;
    };
    expect(m('AAC')).toEqual({ attendee: 'booked', booking: 'booked', confirmationAttempt: false });
    expect(m('YTC')).toEqual({ attendee: 'booked', booking: 'booked', confirmationAttempt: false });
    expect(m('CNR')).toEqual({ attendee: 'booked', booking: 'booked', confirmationAttempt: true });
    expect(m('ACF')).toEqual({ attendee: 'confirmed', booking: 'booked', confirmationAttempt: false });
    expect(m('APH')).toEqual({ attendee: 'attended', booking: 'booked', confirmationAttempt: false });
    expect(m('NSW')).toEqual({ attendee: 'no_show', booking: 'booked', confirmationAttempt: false });
    expect(m('CVI')).toEqual({ attendee: 'cancelled', booking: 'cancelled', confirmationAttempt: false });
    expect(UNITE_STATUS_CODES).toHaveLength(7);
  });

  it('only a cancellation cancels the booking, and only CNR opens a confirmation attempt', () => {
    for (const code of UNITE_STATUS_CODES) {
      const r = mapUniteStatus(code);
      if (!r.known) throw new Error('known');
      expect(r.mapped.booking === 'cancelled').toBe(code === 'CVI');
      expect(r.mapped.confirmationAttempt).toBe(code === 'CNR');
    }
  });

  it('an unknown code keeps the last status and needs a person (never guessed)', () => {
    for (const code of ['XYZ_UNKNOWN_99', 'CNF', 'aph', '', '__proto__', 'constructor']) {
      const r = mapUniteStatus(code);
      expect(r, code).toEqual({ known: false, code, keepLast: true, needsAttention: true });
    }
  });
});

const appt = (id: string, clinic: string, doctor: string, start: string, pin = 'PIN-1') => ({
  AppointmentId: id,
  ClinicId: clinic,
  DoctorId: doctor,
  PatientPIN: pin,
  PatientName: 'Test Patient',
  PatientMobile: '+971500000000',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: 'Check-up',
});

describe('the simulator behind UniteApi', () => {
  it('answers clinics, doctors, slots and patients through promises', async () => {
    const sim = new UniteSimulator();
    sim.seedClinics([
      { ClinicId: 'C-1', Name: 'Test Clinic One' },
      { ClinicId: 'C-2', Name: 'Test Clinic Two' },
    ]);
    sim.seedDoctors([
      { DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr Test One' },
      { DoctorId: 'D-9', ClinicId: 'C-2', Name: 'Dr Test Nine' },
    ]);
    const api = simulatedUniteApi(sim);
    expect((await api.getClinics()).map((c) => c.ClinicId)).toEqual(['C-1', 'C-2']);
    expect((await api.getDoctors('C-1')).map((d) => d.DoctorId)).toEqual(['D-1']);
    expect(await api.getDoctors('C-404')).toEqual([]);
  });

  it('slots skip the hour an active appointment of that doctor starts in, and a cancelled one frees it', async () => {
    const sim = new UniteSimulator();
    sim.seed('C-1', [
      appt('A-1', 'C-1', 'D-1', '2026-06-02 10:00'),
      appt('A-2', 'C-1', 'D-1', '2026-06-02 11:00'),
    ]);
    sim.updateAppointmentStatus('A-2', 'CVI');
    const api = simulatedUniteApi(sim);
    const slots = await api.getAvailableSlots('C-1', 'D-1', '2026-06-02');
    expect(slots).toHaveLength(7 * 8 - 1);
    const starts = slots.map((s) => s.StartTime);
    expect(starts).not.toContain('2026-06-02 10:00');
    expect(starts).toContain('2026-06-02 11:00');
    // another doctor's day is untouched
    expect(await api.getAvailableSlots('C-1', 'D-2', '2026-06-02')).toHaveLength(7 * 8);
  });

  it('PatientSearch stays inside one clinic: the same PIN at two clinics is two patients', async () => {
    const sim = new UniteSimulator();
    sim.seedPatients([
      { PIN: 'P-100', ClinicId: 'C-1', Name: 'Ada Test', Mobile: '+971500000001', DateOfBirth: '1990-01-02' },
      { PIN: 'P-100', ClinicId: 'C-2', Name: 'Bo Sample', Mobile: '+971500000002', DateOfBirth: null },
    ]);
    const api = simulatedUniteApi(sim);
    expect((await api.patientSearch({ clinicId: 'C-1', pin: 'P-100' })).map((p) => p.Name)).toEqual([
      'Ada Test',
    ]);
    expect((await api.patientSearch({ clinicId: 'C-2', pin: 'P-100' })).map((p) => p.Name)).toEqual([
      'Bo Sample',
    ]);
    expect(await api.patientSearch({ clinicId: 'C-3', pin: 'P-100' })).toEqual([]);
    expect((await api.patientSearch({ clinicId: 'C-1', searchString: 'ada' })).map((p) => p.PIN)).toEqual([
      'P-100',
    ]);
    // an empty search string finds nothing (never "everyone": PatientSearch cannot list a clinic)
    expect(await api.patientSearch({ clinicId: 'C-1', searchString: '  ' })).toEqual([]);
  });

  it('faults reach the caller as the same typed errors on the async path', async () => {
    const sim = new UniteSimulator();
    const api = simulatedUniteApi(sim);
    sim.injectFault('timeout');
    await expect(api.getClinics()).rejects.toBeInstanceOf(UniteTimeoutError);
    sim.injectFault('auth_failure');
    await expect(api.getDoctors('C-1')).rejects.toBeInstanceOf(UniteAuthError);
    sim.restoreAuth();
    expect((await api.authenticate()).accessToken).toMatch(/^tok-/);
  });

  it('writes go through the same promises; a lost answer after the write applied shows in the write log', async () => {
    const sim = new UniteSimulator();
    const api = simulatedUniteApi(sim);
    const id = await api.createAppointment('C-1', {
      ClinicId: 'C-1',
      DoctorId: 'D-1',
      PatientPIN: 'P-1',
      PatientName: 'Test Patient',
      PatientMobile: '+971500000000',
      StartTime: '2026-06-02 09:00',
      EndTime: '2026-06-02 09:30',
      StatusCode: 'AAC',
      VisitType: 'Check-up',
    });
    await api.updateAppointmentStatus(id, 'ACF');
    expect((await api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00'))[0]?.StatusCode).toBe(
      'ACF',
    );
    sim.injectWriteFault('timeout_after_apply');
    await expect(api.rescheduleAppointment(id, { StartTime: '2026-06-02 10:00' })).rejects.toBeInstanceOf(
      UniteTimeoutError,
    );
    expect(sim.writes.filter((w) => w.startsWith('reschedule'))).toHaveLength(1);
    expect((await api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00'))[0]?.StartTime).toBe(
      '2026-06-02 10:00',
    );
  });
});

// The simulator behind the one Unite interface (PADR-079). Every call goes through a promise, like the HTTP client,
// so product code written against `UniteApi` never learns which one it has. Faults are injected on the simulator.
import type { UniteApi } from './api.ts';
import type { UniteSimulator } from './simulator.ts';

export function simulatedUniteApi(sim: UniteSimulator): UniteApi {
  return {
    authenticate: async (refreshToken) => sim.authenticate(refreshToken),
    getClinics: async () => sim.getClinics(),
    getDoctors: async (clinicId) => sim.getDoctors(clinicId),
    // one list per call, like the vendor: `{}` is the live list, `{ cancelled: true }` the cancelled one
    getAllAppointments: async (clinicId, from, to, opts) =>
      sim.getAllAppointments(clinicId, from, to, opts ?? {}),
    getAvailableSlots: async (clinicId, doctorId, fromDate) =>
      sim.getAvailableSlots(clinicId, doctorId, fromDate),
    patientSearch: async (query) => sim.patientSearch(query),
    // the real create carries no PIN: the simulator finds the patient by name and mobile, or makes a new one
    createAppointment: async (clinicId, appt) => sim.createAppointment(clinicId, { ...appt, PatientPIN: '' }),
    rescheduleAppointment: async (id, changes) => {
      sim.rescheduleAppointment(id, changes);
    },
    updateAppointmentStatus: async (id, statusCode) => sim.updateAppointmentStatus(id, statusCode),
  };
}

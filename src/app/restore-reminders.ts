// The parts of the reminders step before a restored or moved clinic opens (M12-02c), put together for the restore tool: who can be
// reminded and the opt-outs (Contact module), and the send action's own choice of the template and the Location's zone. It gets nothing that can send.
import {
  optOutsInForce,
  reminderContacts,
  type StoredOptOut,
  takeOverOptOuts,
} from '../modules/contact/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import type { ReminderPorts, SetUpRemindersDeps } from '../platform/restore/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { stepTemplate, visitPlace } from './workflow-messaging.ts';

const ports: ReminderPorts<StoredOptOut> = {
  contacts: reminderContacts,
  optOuts: optOutsInForce,
  takeOverOptOuts: (c, rows) =>
    takeOverOptOuts(
      {
        ...c,
        origin: 'restore',
        actor: { actorType: 'operator', actorId: null, correlationId: c.correlationId },
      },
      rows,
    ),
  templateProblem: async (tx, locationId, params) => {
    const t = await stepTemplate(tx, locationId, params);
    if (!('template' in t)) return t.code;
    return (await visitPlace(tx, locationId)) ? null : 'no_location_locale';
  },
};

export const setUpRemindersDeps = (o: {
  db: Database;
  clock: Clock;
  registry: WorkRegistry;
}): SetUpRemindersDeps => ({ db: o.db, clock: o.clock, registry: o.registry, ports });

// The ad-result module (M16-11b part 2, PADR-101) joined to the event bus, the Task module's admin alerts and the mailer. The API
// registers the same kinds and the subscription so its commands queue the work; only the worker passes a mailer. Sending is
// M16-12a: until then waiting results wait, and nothing here calls out.
import { adResultEventKind, adResultNoticeKind, subscribeAdResults } from '../modules/adresult/index.ts';
import { adminAlertTasks } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

export function registerAdResults(
  runtime: { registry: WorkRegistry; bus: EventBus },
  deps: {
    clock: Clock;
    catalogue: PermissionCatalogue;
    /** absent where the notice is only queued (the API) */
    mailer?: Mailer | undefined;
    keys?: IdentityKeys | undefined;
    /** the staff web app's origin (the notice links to it); never reached without a mailer */
    appOrigin?: string | undefined;
  },
): void {
  const { registry, bus } = runtime;
  const { clock } = deps;
  registry.register(adResultEventKind({ clock }));
  registry.register(
    adResultNoticeKind({
      clock,
      catalogue: deps.catalogue,
      mailer: deps.mailer,
      keys: deps.keys,
      appOrigin: deps.appOrigin ?? 'https://app.example.invalid',
      notifyAdmins: adminAlertTasks({ clock, registry }),
    }),
  );
  subscribeAdResults(bus);
}

// The renewal reminders (M11-06, PADR-097 point 5) joined to the Task module and the mailer: the composition root's one
// place for them, used by the API (which only enqueues: no mailer) and the worker (which sends). Registers the two
// billing work kinds; the admin_alert Task comes from the Task module's sink, like the usage notices.
import { adminAlertTasks } from '../modules/task/index.ts';
import { billingKinds } from '../platform/billing/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import type { Runtime } from '../platform/runtime/index.ts';

export function registerBillingNotices(
  runtime: Runtime,
  deps: {
    clock: Clock;
    /** absent in the API process: it only enqueues; a mail item that ran there would end dead `mail_not_configured` */
    mailer?: Mailer | undefined;
    keys?: IdentityKeys | undefined;
    /** the staff web app's origin (the reminder links to it); never reached without a mailer */
    appOrigin?: string | undefined;
  },
): void {
  const { registry } = runtime;
  for (const kind of billingKinds({
    clock: deps.clock,
    registry: () => registry,
    mailer: deps.mailer,
    keys: deps.keys,
    appOrigin: deps.appOrigin ?? 'https://app.example.invalid',
    notifyAdmins: adminAlertTasks({ clock: deps.clock, registry }),
  }))
    registry.register(kind);
}

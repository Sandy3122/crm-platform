// The tenant lifecycle notices (M11-08, PADR-031) joined to the Task module and the mailer: the composition root's one
// place for them, used by the API and the operator tool (which only enqueue: no mailer) and the worker (which sends).
// Registers the lifecycle notice kind; the admin_alert Task comes from the Task module's sink, like the usage notices.
import { countOpenConversations } from '../modules/conversation/index.ts';
import { adminAlertTasks } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import { type ImpactPorts, lifecycleKinds } from '../platform/tenancy/lifecycle.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

export function registerLifecycleNotices(
  registry: WorkRegistry,
  deps: {
    clock: Clock;
    /** absent where it only enqueues; a mail item that ran there would end dead `mail_not_configured` */
    mailer?: Mailer | undefined;
    keys?: IdentityKeys | undefined;
    /** the staff web app's origin (the notice links to it); never reached without a mailer */
    appOrigin?: string | undefined;
  },
): void {
  for (const kind of lifecycleKinds({
    clock: deps.clock,
    registry: () => registry,
    mailer: deps.mailer,
    keys: deps.keys,
    appOrigin: deps.appOrigin ?? 'https://app.example.invalid',
    notifyAdmins: adminAlertTasks({ clock: deps.clock, registry }),
  }))
    registry.register(kind);
}

/** What the impact preview reads from modules the platform cannot import (the open Conversations, a count only). */
export const lifecycleImpactPorts: ImpactPorts = { openConversations: countOpenConversations };

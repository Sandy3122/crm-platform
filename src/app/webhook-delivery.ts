// Webhook delivery (M12-13, PADR-050) joined to the modules: who may see which entry (feed-rules.ts), the permission
// catalogue, the Task module's admin alerts and the mailer. The API registers the same four kinds so it can queue them; only the
// worker passes a sender, a mailer and an alert.
import { adminAlertTasks } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';
import {
  type WebhookDeliveryAlert,
  type WebhookSender,
  webhookDeliverKind,
  webhookFanOutKind,
  webhookNoticeKind,
  webhookPurgeKind,
} from '../platform/webhooks/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { feedRules } from './feed-rules.ts';

export function registerWebhookDelivery(
  registry: WorkRegistry,
  deps: {
    clock: Clock;
    catalogue: PermissionCatalogue;
    sender?: WebhookSender | undefined;
    alert?: WebhookDeliveryAlert | undefined;
    mailer?: Mailer | undefined;
    keys?: IdentityKeys | undefined;
    /** the staff web app's origin (the notice links to it); never reached without a mailer */
    appOrigin?: string | undefined;
  },
): void {
  const { clock, catalogue, sender, alert, mailer, keys } = deps;
  registry.register(
    webhookDeliverKind({ clock, catalogue, rules: feedRules, registry: () => registry, sender, alert }),
  );
  registry.register(webhookFanOutKind({ clock, registry: () => registry, alert }));
  registry.register(webhookPurgeKind({ clock, registry: () => registry, alert }));
  registry.register(
    webhookNoticeKind({
      clock,
      catalogue,
      mailer,
      keys,
      appOrigin: deps.appOrigin ?? 'https://app.example.invalid',
      notifyAdmins: adminAlertTasks({ clock, registry }),
    }),
  );
}

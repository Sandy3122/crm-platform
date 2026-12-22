// The usage notices (M11-04, PADR-022) joined to the Task module and the mailer: the composition root's one place for
// them, used by the API (which only enqueues: no mailer) and the worker (which sends). Registers the two usage work
// kinds and points the engine's allowance crossing at `enqueueUsageLevelMail`, so the e-mail notice is queued in the
// action's own transaction.
import { adminAlertTasks } from '../modules/task/index.ts';
import { enqueueUsageLevelMail, usageNoticeKinds } from '../platform/automation/usage-notice.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import { LIMITS, type LimitName } from '../platform/limits/index.ts';
import { createLogger } from '../platform/log/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import type { Runtime } from '../platform/runtime/index.ts';

const isLimit = (name: string): name is LimitName => Object.hasOwn(LIMITS, name);

export function registerUsageNotices(
  runtime: Runtime,
  deps: {
    clock: Clock;
    /** absent in the API process: it only enqueues; a mail item that ran there would end dead `mail_not_configured` */
    mailer?: Mailer | undefined;
    keys?: IdentityKeys | undefined;
    /** the staff web app's origin (the notice links to it); never reached without a mailer */
    appOrigin?: string | undefined;
  },
): void {
  const { registry } = runtime;
  for (const kind of usageNoticeKinds({
    clock: deps.clock,
    registry: () => registry,
    mailer: deps.mailer,
    keys: deps.keys,
    appOrigin: deps.appOrigin ?? 'https://app.example.invalid',
    notifyAdmins: adminAlertTasks({ clock: deps.clock, registry }),
  }))
    registry.register(kind);
  runtime.notices.usageCrossed = async (tx, c) => {
    // only a limit of the catalogue has a notice; anything else is a bug upstream, never a guess at a limit. Said on
    // the log (an event code, no personal data) and skipped: a notice bug must not roll back the business step whose
    // transaction this is (isolation-auditor, M11-04 LOW 3)
    if (!isLimit(c.limit)) {
      createLogger({ clock: deps.clock })
        .with({ tenantId: 'platform', correlationId: c.correlationId })
        .warn('usage.notice_unknown_limit', { reason_code: 'unknown_limit' });
      return;
    }
    await enqueueUsageLevelMail(tx, registry, deps.clock, {
      level: c.level,
      correlationId: c.correlationId,
      limit: c.limit,
    });
  };
}

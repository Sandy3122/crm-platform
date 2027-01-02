// Process entry for the worker: runs the work-queue pools, stops cleanly on SIGTERM or SIGINT. Lives in src/app
// (the composition root) because it joins the platform and the feature modules (the platform never imports one).

import { randomUUID } from 'node:crypto';
import {
  cleanUpAdConnections,
  ensureAdResultRuleNotices,
  ensureAdResultSenders,
  finishGooglePicks,
  noneAcceptedCheck,
} from '../modules/adresult/index.ts';
import { ensureCompanySearchCurrent, registerCompanyKinds } from '../modules/company/index.ts';
import {
  ensureContactSearchCurrent,
  registerContactGuards,
  registerContactKinds,
} from '../modules/contact/index.ts';
import {
  autoAssignAlert,
  chatClickIdPurgeAlert,
  ensureAiLogPurge,
  ensureChatClickIdPurge,
  registerConversationKinds,
} from '../modules/conversation/index.ts';
import {
  clickIdPurgeAlert,
  ensureClickIdPurge,
  ensureInactivitySweep,
  ensureInquirySearchCurrent,
  ensureTrackingSetup,
  ensureWorkingSourceSetup,
  registerInquiryKinds,
} from '../modules/inquiry/index.ts';
import { registerUniteKinds } from '../modules/integration/index.ts';
import {
  adminAlertTasks,
  engineNoticeTasks,
  ensureTaskOverdueSweep,
  registerTaskAutomation,
  registerTaskKinds,
} from '../modules/task/index.ts';
import { createAiService } from '../platform/ai/index.ts';
import { assertActionPools } from '../platform/automation/registry.ts';
import { ensureUsageDailyNotice } from '../platform/automation/usage-notice.ts';
import { ensureBillingRenewalSweep, listDecisionDue } from '../platform/billing/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import { assertWorkerProductionConfig, loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { createMediaDownloader, createWebhookEgress } from '../platform/egress/index.ts';
import { ensureExportFilesExpiry } from '../platform/export/index.ts';
import { ensureFeedPurge, feedPurgeAlert, registerFeedPurge } from '../platform/feed/index.ts';
import { fieldIndexBackfillAlert } from '../platform/fields/backfill.ts';
import type { Files } from '../platform/files/index.ts';
import {
  clientUsagePurgeAlert,
  ensureClientUsagePurge,
  registerClientUsagePurge,
} from '../platform/http/client-usage-store.ts';
import { checkReadiness } from '../platform/http/index.ts';
import { passkeySite } from '../platform/http/server.ts';
import { uuidv7 } from '../platform/ids.ts';
import { purgeAlert, registerHostedAnswersPurge } from '../platform/inbound/hosted-purge.ts';
import { inboxDeadLetterAlert } from '../platform/inbound/lead-attention.ts';
import { leadAlreadyHereNote } from '../platform/inbound/lead-processing.ts';
import { registerLeadSourceTestValuesKind } from '../platform/inbound/lead-source-test-kind.ts';
import {
  ensureRawMessagePurge,
  rawPurgeAlert,
  registerRawMessagePurge,
} from '../platform/inbound/raw-purge.ts';
import { sweepAlert } from '../platform/inbound/sweep.ts';
import {
  ensureWhatsAppTapPurge,
  registerWhatsAppTapPurge,
  tapPurgeAlert,
} from '../platform/inbound/tap-purge.ts';
import {
  createSweepStart,
  notConnectedResolver,
  pageDefaultLocation,
  questionAlert,
  registerLeadSweep,
} from '../platform/leadads/index.ts';
import type { Logger } from '../platform/log/index.ts';
import { createLogger, MetricsRegistry } from '../platform/log/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import {
  assertConnectionRequestKindRegistered,
  assertMessagingKindsRegistered,
  createSilenceAlert,
  ensureMessagingChecks,
  mediaLinkKey,
  registerMessagingKinds,
} from '../platform/messaging/index.ts';
import { armNoticeMails, registerNoticeMail } from '../platform/notices/index.ts';
import { type DecisionDueMailDeps, sendDecisionDueMail } from '../platform/ops/decision-due-mail.ts';
import { sweepOperatorViews } from '../platform/ops/index.ts';
import { createAccess, type PermissionCatalogue, topUpTenantAdminRoles } from '../platform/policy/index.ts';
import { type FingerprintKeys, fingerprintKeys } from '../platform/retention/index.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import { buildRuntime, startWorkers } from '../platform/runtime/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { ensureSecretOrphanSweep, secretOrphansKind } from '../platform/secrets/orphans.ts';
import { uniteHostResolver } from '../platform/settings/index.ts';
import { offboardingTenantIds, runnableTenantIds } from '../platform/tenancy/index.ts';
import { createUniteAlerts, ensureUniteWatches, quietWithoutWatch } from '../platform/unite/index.ts';
import {
  ensureWebhookKeySweep,
  ensureWebhookPurge,
  ensureWebhookSenders,
  registerWebhookKeySweep,
  webhookDeliveryAlert,
  webhookKeySweepAlert,
} from '../platform/webhooks/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { adResultOps, registerAdResults } from './ad-results.ts';
import { registerBillingNotices } from './billing-notices.ts';
import { createBookingReplyWiring } from './booking-reply.ts';
import { buildPermissionCatalogue } from './compose.ts';
import { checkErasureKey, erasureKeyStartCheck } from './erasure-key-check.ts';
import { registerFieldIndexBackfill } from './field-index.ts';
import { workerAdSenders } from './google-ad-senders.ts';
import { createInboundIdentity } from './inbound-identity.ts';
import { inactivity } from './inquiry-config.ts';
import { createLeadIntake } from './lead-intake.ts';
import { registerLeadAdsPagePorts } from './leadads-ports.ts';
import { registerLifecycleNotices } from './lifecycle-notices.ts';
import { configuredRecordedMailer } from './mailer.ts';
import { senderErasedAt } from './message-erasure.ts';
import { remindNew } from './restore-reminders.ts';
import { secretReferenceCensus } from './secret-references.ts';
import { registerSendPath, sendRecipientKey } from './send-ports.ts';
import { filesFromConfig, secretDeploymentRefusal, secretStoreFromConfig } from './stores.ts';
import { messagingConfigWarnings, registerMessagingCheckPorts } from './template-ports.ts';
import { registerTenantExport } from './tenant-export.ts';
import { registerUsageNotices } from './usage-notices.ts';
import { registerWebhookDelivery } from './webhook-delivery.ts';
import { registerWorkflowAssign } from './workflow-assign.ts';
import { registerWorkflowFacts } from './workflow-facts.ts';
import { registerWorkflowLead } from './workflow-lead.ts';
import { registerWorkflowMessaging } from './workflow-messaging.ts';
import { registerWorkflowPeople } from './workflow-people.ts';
import { registerWorkflowTags } from './workflow-tags.ts';
import { registerWorkflowTriggers } from './workflow-triggers.ts';
import { registerWorkflowVisits } from './workflow-visits.ts';

/** What the worker process is built from; tests pass their own (a test clock, a test database, a dev secret store). */
export interface WorkerDeps {
  readonly config: Config;
  readonly db: Database;
  readonly clock: Clock;
  readonly logger: Logger;
  /** the credential store (the same one the API uses); absent = connections cannot reach the provider here */
  readonly secrets?: SecretStore;
  /** a Gallabox base address for tests (the local fake); production always talks to Gallabox itself */
  readonly gallaboxBaseUrl?: string;
  /** M11-04: the mail sender of the usage notices (the process passes the configured one); absent = they end dead */
  readonly mailer?: Mailer;
}

/**
 * The worker's runtime with every work kind registered and asserted, exactly as the process runs it (M4 review M6:
 * exported so a test can boot the API and the worker compositions together). Starts nothing.
 */
export function composeWorkerRuntime(d: WorkerDeps): Runtime {
  const { config, db, clock } = d;
  const rootLogger = d.logger;
  const log = rootLogger.with({ tenantId: 'platform', correlationId: 'worker-process' });
  const secrets = d.secrets;
  const runtime = buildRuntime(clock);
  // M15-IX group C (PADR-110): the one AI gateway of this process (the business's keys, settings and the operator's switches)
  const ai = createAiService({ db, clock, secrets, logger: rootLogger });
  // the inbox processor's identity port: the contact and conversation modules, joined here (the API sets the same one)
  // M15-S7: a new chat makes a lead through the same lead intake (late-bound: the lead wiring is set below)
  runtime.inbound.port = createInboundIdentity({
    clock,
    bus: runtime.bus,
    reporting: runtime.reporting,
    intake: () => runtime.inbound.leads?.intake,
  });
  // confirm by reply (M6-13): the send path's recipient match and the Task the staff side needs
  runtime.inbound.bookingReply = createBookingReplyWiring({
    clock,
    sendPath: () => runtime.messaging.send,
  });
  // module guards the workflow engine checks before an action (A4 (a)); the API registers the same set
  registerContactGuards(runtime.automation);
  // M6-22: the same four triggers as the API process, so the engine subscribes to their events here too
  registerWorkflowTriggers(runtime.automation);
  // module actions and guards the engine runs (the API registers the same set to publish workflows naming them)
  registerTaskAutomation(runtime.automation, { clock, registry: runtime.registry });
  // M6-04f: the sweep that raises `task.overdue` once per Task per due time
  registerTaskKinds(runtime.registry, { clock, bus: runtime.bus });
  // the same notice sink as the API process (M6-07): a trip seen by the worker tells the tenant admin too
  runtime.notices.notify = engineNoticeTasks({ clock, registry: runtime.registry });
  // M11-04: the usage notices: the daily 100 % sweep and the e-mail items, sent here (addresses read at send time)
  registerUsageNotices(runtime, {
    clock,
    mailer: d.mailer,
    keys: config.identity,
    appOrigin: passkeySite(config.webauthn, config.production).origin,
  });
  // M11-06: the renewal reminders: the daily sweep and the e-mail items, sent here (addresses read at send time)
  registerBillingNotices(runtime, {
    clock,
    mailer: d.mailer,
    keys: config.identity,
    appOrigin: passkeySite(config.webauthn, config.production).origin,
    // M17-12/13: the provider calls, the callbacks' recording and the failed-charge mail run here
    online: { db, secrets },
  });
  // M17-22: the e-mail of a platform notice to a business's admins, sent here (addresses read at send time)
  registerNoticeMail(runtime.registry, {
    clock,
    mailer: d.mailer,
    keys: config.identity,
    appOrigin: passkeySite(config.webauthn, config.production).origin,
  });
  // M11-08: the lifecycle notices (suspended, reactivated, maintenance started and ended), sent here
  registerLifecycleNotices(runtime.registry, {
    clock,
    mailer: d.mailer,
    keys: config.identity,
    appOrigin: passkeySite(config.webauthn, config.production).origin,
  });
  // the workflow send_message action (M6-10): through the one send path (set just below by registerSendPath)
  registerWorkflowAssign(runtime.automation, { clock, registry: runtime.registry });
  // M16-08c: set a lead's field, stage and Location (the same declarations as the API process)
  registerWorkflowLead(runtime.automation, {
    clock,
    registry: runtime.registry,
    bus: runtime.bus,
    reporting: runtime.reporting,
    permissions: buildPermissionCatalogue(),
    notify: (tx, notice) => runtime.notices.notify?.(tx, notice) ?? Promise.resolve(),
  });
  // the workflow tag_or_list action (M6-10 slice 3): the same declaration and implementation as the API process
  registerWorkflowTags(runtime.automation, { clock, registry: runtime.registry });
  // the workflow `visit` condition (M6-04b): the same port as the API process, so a run's condition can be judged
  registerWorkflowVisits(runtime.automation);
  // the workflow `fact` condition (M16-08b): the same port as the API process, so a lead's condition can be judged
  registerWorkflowFacts(runtime.automation, buildPermissionCatalogue());
  // M16-08b: the same erasure check before every condition as the API process
  registerWorkflowPeople(runtime.automation);
  // M16-08b: a blocked automation run is logged by the worker, not only audited (codes and ids only)
  runtime.notices.log = log;
  registerWorkflowMessaging(runtime.automation, {
    clock,
    registry: runtime.registry,
    sendPath: () => runtime.messaging.send,
  });
  // module work kinds (the API registers the same set to enqueue them)
  registerContactKinds(runtime.registry, db);
  registerCompanyKinds(runtime.registry);
  // the hourly lead sweep (M5-03) with a real alert; the resolver is the lead wiring's (the Page connection, below)
  registerLeadSweep(runtime.registry, {
    clock,
    // one resolver for the sweep and for processing: whatever the lead wiring holds (M5-04 sets the real one there)
    resolve: (r) => (runtime.inbound.leads?.resolve ?? notConnectedResolver)(r),
    start: createSweepStart(db),
    alert: sweepAlert(log, new MetricsRegistry()),
    questionAlert: questionAlert(rootLogger, new MetricsRegistry()),
  });
  // M5 gap 6: website answers that never became a Contact are deleted after 30 days, warned from day 23, said out loud
  // (the API registers the same kind to arm it)
  registerHostedAnswersPurge(runtime.registry, {
    clock,
    db,
    // the root logger: each line is written with the purged tenant's id
    alert: purgeAlert(rootLogger, new MetricsRegistry()),
  });
  // M16-05: the values of a lead source's last test are deleted 24 hours after it came (the API registers it to arm it)
  registerLeadSourceTestValuesKind(runtime.registry, { clock });
  // M12-21: raw WhatsApp messages are cleared 30 days after they arrived; one never processed stays and is said
  registerRawMessagePurge(runtime.registry, {
    clock,
    alert: rawPurgeAlert(rootLogger, new MetricsRegistry()),
  });
  // M16-06: unused WhatsApp codes are deleted 7 days after the tap, a thread's click ids 90 days after the click
  registerWhatsAppTapPurge(runtime.registry, {
    clock,
    alert: tapPurgeAlert(rootLogger, new MetricsRegistry()),
  });
  registerConversationKinds(runtime.registry, {
    clock,
    clickIdAlert: chatClickIdPurgeAlert(rootLogger, new MetricsRegistry()),
    // M15-S111: incoming WhatsApp photos, voice notes and files are saved through the one files helper
    media: { files: filesFromConfig(config), download: createMediaDownloader() },
    // M15-IX: the automatic sharing of new chats asks the one permission point who may see a Location
    permissions: buildPermissionCatalogue(),
    autoAssignAlert: autoAssignAlert(rootLogger, new MetricsRegistry()),
    // M15-IX group C: the AI's automatic reply, through the one AI gateway and the ONE send path (set below)
    ai: () => ai,
    sendPath: () => runtime.messaging.send,
    logger: rootLogger,
  });
  // M12-21: a message sent before its sender was erased and handled afterwards is blanked, never processed
  // without the key: one that may be from before an erasure waits (M12-02f)
  const erasureRoot = config.retention.fingerprintRootKey;
  runtime.inbound.erasedAt = senderErasedAt(erasureRoot ? fingerprintKeys(erasureRoot) : undefined);
  // M15-S7: a website's own visitor id in a message is matched by its keyed fingerprint; without the key, never
  runtime.inbound.siteVisitKeys = erasureRoot ? fingerprintKeys(erasureRoot) : undefined;
  // never in production: the worker does not start there without the key (assertWorkerProductionConfig, M12-20-F2)
  if (!erasureRoot) log.warn('inbound.erasure_check_disabled', { reason_code: 'fingerprint_key_missing' });
  // M12-10: feed entries older than 30 days are deleted; a client still behind them gets 410 and reads in full
  registerFeedPurge(runtime.registry, {
    clock,
    alert: feedPurgeAlert(rootLogger, new MetricsRegistry()),
  });
  // M12-16: the usage counts of service clients older than 90 days are deleted
  registerClientUsagePurge(runtime.registry, {
    clock,
    alert: clientUsagePurgeAlert(rootLogger, new MetricsRegistry()),
  });
  // M12-12b: a webhook key whose time is over leaves the secret store, then the database
  registerWebhookKeySweep(runtime.registry, {
    clock,
    secrets,
    alert: webhookKeySweepAlert(rootLogger, new MetricsRegistry()),
  });
  // M12-13: webhooks leave here, through the one way out (src/platform/egress), and their notices are mailed from here
  registerWebhookDelivery(runtime.registry, {
    clock,
    catalogue: buildPermissionCatalogue(),
    sender: {
      egress: createWebhookEgress({ clock, localReceivers: config.webhookLocalReceivers ?? [] }),
      secrets,
    },
    alert: webhookDeliveryAlert(rootLogger, new MetricsRegistry()),
    mailer: d.mailer,
    keys: config.identity,
    appOrigin: passkeySite(config.webauthn, config.production).origin,
  });
  // M16-11b: lead and visit events fill the ad-result record, and its notices are mailed from here (the API queues the same).
  // M16-12a: the sender runs here; outside production against the simulator only. M16-13a/14b part 2: in production Meta and Google,
  // one per business (no secret store: no sender, results wait); never outside production.
  registerAdResults(runtime, {
    clock,
    catalogue: buildPermissionCatalogue(),
    mailer: d.mailer,
    keys: config.identity,
    appOrigin: passkeySite(config.webauthn, config.production).origin,
    simulator: config.adResultsSimulator,
    // M16-14b part 2: Google when `googleSendingOn` (production, a secret store, the sign-in client): the same condition the page
    // asks for "sending available" (compose.ts)
    senders: workerAdSenders({ config, db, secrets, clock }),
    stopped: config.adResultsStopped,
    ops: adResultOps(rootLogger, new MetricsRegistry()),
    secrets,
  });
  // M7-12b: the rebuild of a custom field's index rows after `filterable` is switched on (the API enqueues it)
  registerFieldIndexBackfill(runtime.registry, {
    // a dead backfill leaves its field's readers blocked: said on the tenant's line (ids and codes only)
    alert: fieldIndexBackfillAlert(rootLogger, new MetricsRegistry()),
  });
  // M11-11 (PADR-030): the tenant export, written through the one files helper (the API registers the same kind to
  // queue it); no files helper configured = the item ends dead with files_unavailable (the API already answers 503)
  registerTenantExport(runtime.registry, { db, clock, files: filesFromConfig(config) });
  // M15 C1 review: the daily REPORT of secrets a failed or interrupted `put` left (never deletes; only a store that lists its own)
  if (secrets?.listOwn)
    runtime.registry.register(
      secretOrphansKind({ secrets, census: secretReferenceCensus, logger: rootLogger }),
    );
  // every inbox entry (lead, website submission, WhatsApp message) that ends in the dead letters is said: an event code
  // on the tenant's log line, the work item id and a counter (also when its retries ran out)
  runtime.inbound.deadLetter = inboxDeadLetterAlert(rootLogger, new MetricsRegistry());
  // M11-07: the holding reply's outcome code (ids only)
  runtime.inbound.logger = rootLogger;
  // M5-04: the Page requests run here, and the resolver opens a Page's channel from its stored token (when the Meta app
  // and a secret store are configured; else every Page answers "not connected")
  const pages = registerLeadAdsPagePorts(runtime.registry, {
    db,
    clock,
    logger: rootLogger,
    meta: config.meta,
    secrets,
  });
  // M5-06: Meta leads become Contacts and Inquiries here (the API only stores them); erased people are refused
  runtime.inbound.leads = {
    // the Page's default Location for its leads (M5-04; M5 exit demo D1)
    defaultLocation: pageDefaultLocation,
    resolve: pages.resolve,
    alreadyHere: leadAlreadyHereNote(rootLogger, new MetricsRegistry()),
    intake: createLeadIntake({
      clock,
      bus: runtime.bus,
      permissions: buildPermissionCatalogue(),
      // M16-03a: a visit that could not be used: the lead is made without it; ids and codes only
      onVisitFault: (f) =>
        rootLogger
          .with({ tenantId: f.tenantId, correlationId: f.correlationId })
          .warn('inquiry.visit_fault', { reason_code: f.step, error_code: f.errorCode }),
      ...(config.retention.fingerprintRootKey
        ? { keys: fingerprintKeys(config.retention.fingerprintRootKey) }
        : {}),
    }),
  };
  // messaging: the silent-connection check (the API registers the same kind to enqueue it); a real alert: an event code, the id and a counter
  registerMessagingKinds(runtime.registry, {
    clock,
    alert: createSilenceAlert({ logger: log, metrics: new MetricsRegistry() }),
  });
  // the one outbound send path (M4-07): the API registers the same kind and ports; the worker makes the provider call
  const sendRecipient = sendRecipientKey(config.retention.fingerprintRootKey);
  registerSendPath(runtime, {
    db,
    clock,
    logger: rootLogger,
    metrics: new MetricsRegistry(),
    ...(secrets ? { secrets } : {}),
    ...(sendRecipient ? { recipientKey: sendRecipient } : {}),
    ...(d.gallaboxBaseUrl ? { gallaboxBaseUrl: d.gallaboxBaseUrl } : {}),
    // M15-IX group B (PADR-111): a staff file is sent as a short-lived link on this public address
    ...(config.http.publicBaseUrl ? { publicBaseUrl: config.http.publicBaseUrl } : {}),
    // its links are tagged with the key the API's media link route checks (both from the files encryption key)
    ...(config.files ? { mediaLinkKey: mediaLinkKey(config.files.encryptionKey) } : {}),
  });
  // the connection checks (M4-06): template sync, health, reconcile and the webhook rotation, with real alerts (the API
  // registers the same kinds); the rotation builds the webhook address from the public base URL
  registerMessagingCheckPorts(runtime, {
    db,
    clock,
    logger: rootLogger,
    metrics: new MetricsRegistry(),
    ...(secrets ? { secrets } : {}),
    ...(config.http.publicBaseUrl ? { publicBaseUrl: config.http.publicBaseUrl } : {}),
    ...(d.gallaboxBaseUrl ? { gallaboxBaseUrl: d.gallaboxBaseUrl } : {}),
  });
  // a missing messaging kind would leave connections without their checks: a loud failure at start
  assertMessagingKindsRegistered(runtime.registry);
  assertConnectionRequestKindRegistered(runtime.registry);
  // A4 (g): every external workflow action names a registered work kind of pool a, or the worker does not start
  assertActionPools(runtime.automation, runtime.registry);
  // a worker that cannot reach the provider for a connection is visible at start (M4 review M5)
  for (const code of messagingConfigWarnings({
    publicBaseUrl: config.http.publicBaseUrl,
    webhookParkKey: config.http.webhookParkKey,
    secrets: secrets !== undefined,
  }))
    log.warn('messaging.config_incomplete', { reason_code: code });
  // no erasure key: the Unite sync makes no new patient in a clinic that erased somebody (M12-02f); development only, as above
  if (!config.retention.fingerprintRootKey)
    log.warn('unite.erasure_check_disabled', { reason_code: 'fingerprint_key_missing' });
  // the Unite poll (the API registers the same kind to enqueue it)
  registerUniteKinds(runtime.registry, {
    clock,
    bus: runtime.bus,
    secrets,
    // M15-S2: the hosts are read live (console -> server -> built in), so a change in the operator console reaches the
    // polls within the cache window, without a restart
    hosts: uniteHostResolver({
      db,
      clock,
      server: config.unite,
      onReadError: (code) => log.warn('unite.hosts_read_failed', { error_code: code }),
    }),
    followBooking: runtime.workflow.followBooking,
    remindNew: remindNew({ clock, registry: runtime.registry, handOn: runtime.workflow.handOn }),
    // an erased person is not brought back by an unmatched appointment (PADR-042); no root key: it is held
    ...(config.retention.fingerprintRootKey
      ? { keys: fingerprintKeys(config.retention.fingerprintRootKey) }
      : {}),
    // operations alerts: an event code and ids in the log, and a counter (PADR-059): never a name, a PIN or a URL
    alerts: createUniteAlerts({ logger: rootLogger, metrics: new MetricsRegistry() }),
  });
  // the same inactivity config the API uses (src/app/inquiry-config.ts)
  registerInquiryKinds(runtime.registry, {
    clock,
    reporting: runtime.reporting,
    bus: runtime.bus,
    inactivity,
    // M16-02: the 90-day deletion of click ids says what it did (counts and ids only)
    clickIdAlert: clickIdPurgeAlert(rootLogger, new MetricsRegistry()),
    // M16-08c: a business with no room for "Working source" is told so
    notifyAdmins: adminAlertTasks({ clock, registry: runtime.registry }),
  });
  return runtime;
}

/**
 * Whether a worker must refuse to start against this database, and why (migration-reviewer, 2026-12-05).
 *
 * The worker had no schema check at all, unlike the API's readiness probe. A worker that starts before the
 * migration of its own release has run writes columns that do not exist yet: every `enqueue` and every `deliverIn`
 * fails on an unknown column, their handlers retry and the items end `dead`, with nothing in the queue saying why.
 * Until now the deploy order alone ("migrate first, then the rolling deploy", `.gmrc`) stood between that and
 * production.
 *
 * It asks the same question the API asks, through the same helper, so there is one definition of "this build can
 * run against this database": the schema version must be at or above `SUPPORTED_SCHEMA.min`. A database that
 * cannot be reached at all also blocks the start — a worker with no database has nothing to do.
 *
 * Returns the readiness code to refuse with, or null to start.
 */
export async function schemaBlockingStart(db: Database, timeoutMs: number): Promise<string | null> {
  const readiness = await checkReadiness(db, timeoutMs);
  return readiness.ready ? null : readiness.code;
}

/**
 * M10-12 (review HIGH-4): every runnable tenant's locked "Tenant admin" role gains the catalogue permissions it lacks,
 * so an upgrade that adds a permission needs no human step. Run by the process below at start and every hour (after
 * the schema check). Only adds, never removes, creates or assigns (topUpTenantAdminRoles). A tenant that fails is
 * logged with its tenant id and an error code only, and is tried again next hour.
 */
export async function keepAdminRolesCurrent(
  db: Database,
  catalogue: PermissionCatalogue,
  log: Logger,
): Promise<void> {
  // listed as the dispatcher role: the application role sees no tenant without a tenant context (test/tenant-listing)
  const tenantIds = await runnableTenantIds(db);
  const results = await topUpTenantAdminRoles(db, { tenantIds, catalogue });
  for (const r of results) {
    if (r.error)
      log
        .with({ tenantId: r.tenantId, correlationId: uuidv7() })
        .warn('access.admin_role_topup_failed', { error_code: r.error });
    // a runnable tenant with no system admin role has nobody who can manage it: say so, never create one here
    else if (r.skipped === 'no_admin_role')
      log.with({ tenantId: r.tenantId, correlationId: uuidv7() }).info('access.admin_role_missing');
  }
}

/** M12-21: a tenant with a raw WhatsApp message older than 30 days gets its clearing, once a day. Never throws. */
async function armRawMessagePurge(
  db: Database,
  registry: WorkRegistry,
  tenantId: string,
  correlationId: string,
  log: Logger,
): Promise<void> {
  try {
    await db.withTenant(tenantId, (tx) => ensureRawMessagePurge(tx, registry, systemClock, correlationId));
  } catch (e) {
    const c = (e as { code?: unknown }).code;
    log.with({ tenantId, correlationId }).warn('inbound.raw_message_purge_arm_failed', {
      error_code: typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown',
    });
  }
}

/** M16-02: a tenant with a click id 90 days past its click gets the deletion, once a day. Never throws. */
async function armClickIdPurge(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  tenantId: string,
  correlationId: string,
  log: Logger,
): Promise<void> {
  try {
    await db.withTenant(tenantId, (tx) => ensureClickIdPurge(tx, registry, clock, correlationId));
  } catch (e) {
    const c = (e as { code?: unknown }).code;
    log.with({ tenantId, correlationId }).warn('inquiry.click_id_purge_arm_failed', {
      error_code: typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown',
    });
  }
}

/**
 * M16-06: a thread's click ids 90 days past their click (once a day) and the unused WhatsApp codes past their 7 days (every
 * hour) get their deletion. Never throws.
 */
async function armChatClickDeletions(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  tenantId: string,
  correlationId: string,
  log: Logger,
): Promise<void> {
  const arms = [
    ['conversation.click_id_purge_arm_failed', ensureChatClickIdPurge],
    ['inbound.whatsapp_tap_purge_arm_failed', ensureWhatsAppTapPurge],
    // M15-IX group C: the AI log past its 13 months
    ['conversation.ai_log_purge_arm_failed', ensureAiLogPurge],
  ] as const;
  for (const [event, ensure] of arms)
    try {
      await db.withTenant(tenantId, (tx) => ensure(tx, registry, clock, correlationId));
    } catch (e) {
      const c = (e as { code?: unknown }).code;
      log.with({ tenantId, correlationId }).warn(event, {
        error_code: typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown',
      });
    }
}

export interface HourlySweeps {
  db: Database;
  registry: WorkRegistry;
  catalogue: PermissionCatalogue;
  clock: Clock;
  /** the process's own log line, and the logger the lines of one tenant are made from */
  log: ReturnType<Logger['with']>;
  baseLog: Logger;
  /** M16 C0: the secret store, for the tokens of ad connections nobody uses any more (absent: they wait, and it is said) */
  secrets?: SecretStore | undefined;
  /** M12-20-F4: the files helper; when there is one, export files past their end date get their removal */
  files?: Files | undefined;
  /** M12-20-F2 (review M3): the erasure keys, checked against each business's erasures (absent: development, not checked) */
  erasureKeys?: FingerprintKeys | undefined;
  /**
   * M17-09: the daily "Needs a decision" mail to our active owners (src/platform/ops/decision-due-mail.ts). Absent (no mailer,
   * no identity keys or no operator console address): not sent; the daily log line stays.
   */
  opsMail?: Omit<DecisionDueMailDeps, 'db' | 'clock'> | undefined;
}

/** The checks the worker makes at its start and every hour. Answers the timer, for the stop of the process. */
export function startHourlySweeps(o: HourlySweeps): NodeJS.Timeout {
  // Every tenant gets its daily inactivity sweep: armed due-now once a day (never parked in the future, where it would
  // hold a backlog close of the same ordering key back). Checked every hour. Each tenant on its own: one that fails is
  // logged (event code, tenant id and an error code only) and the others still get theirs; it is retried next hour.
  const { db, registry, catalogue, clock, log, baseLog, secrets, files, erasureKeys, opsMail } = o;
  const uniteAlerts = createUniteAlerts({ logger: baseLog, metrics: new MetricsRegistry() });
  const errorCode = (e: unknown): string => {
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
  };
  let decisionDueLoggedOn = '';
  const armSweeps = async () => {
    // first: the locked admin role of every tenant gets the permissions this build added (M10-12); never throws per tenant
    await keepAdminRolesCurrent(db, catalogue, baseLog).catch((e) =>
      log.warn('access.admin_role_topup_failed', { error_code: errorCode(e) }),
    );
    // listed as the dispatcher role: the application role sees no tenant without a tenant context (test/tenant-listing)
    const tenants = (await runnableTenantIds(db)).map((id) => ({ id }));
    let adResultsWithoutSender = 0;
    for (const t of tenants) {
      const correlationId = uuidv7();
      try {
        await db.withTenant(t.id, (tx) => ensureInactivitySweep(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('inquiry.inactivity_arm_failed', { error_code: errorCode(e) });
      }
      // the overdue sweep re-arms itself; this restarts it for a new tenant or after it went dead (M6-04f)
      try {
        await db.withTenant(t.id, (tx) => ensureTaskOverdueSweep(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('task.overdue_arm_failed', { error_code: errorCode(e) });
      }
      // M17-22: a running platform notice that asks for the admins' e-mail is queued once per business (claimed first)
      try {
        await db.withTenant(t.id, (tx) => armNoticeMails(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('notice.mail_arm_failed', { error_code: errorCode(e) });
      }
      // M11-04: a tenant with an allowance at 100 % gets its notice of the day (armed only when one is due)
      try {
        await db.withTenant(t.id, (tx) => ensureUsageDailyNotice(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('usage.daily_notice_arm_failed', { error_code: errorCode(e) });
      }
      // M11-06: a tenant whose last bundle ends in 30, 7 or 1 days gets its renewal reminder (armed only when due)
      try {
        await db.withTenant(t.id, (tx) => ensureBillingRenewalSweep(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('billing.renewal_arm_failed', { error_code: errorCode(e) });
      }
      await armRawMessagePurge(db, registry, t.id, correlationId, baseLog);
      // M15 C1 review: once a day, the secrets of the tenant that no row names (only a store that can list its own)
      if (secrets?.listOwn)
        try {
          await db.withTenant(t.id, (tx) => ensureSecretOrphanSweep(tx, registry, clock, correlationId));
        } catch (e) {
          baseLog
            .with({ tenantId: t.id, correlationId })
            .warn('secrets.orphan_sweep_arm_failed', { error_code: errorCode(e) });
        }
      // M12-20-F4: the files of an export past their end date get their removal (only where files are stored)
      if (files)
        try {
          await db.withTenant(t.id, (tx) => ensureExportFilesExpiry(tx, registry, clock, correlationId));
        } catch (e) {
          baseLog
            .with({ tenantId: t.id, correlationId })
            .warn('export.files_expiry_arm_failed', { error_code: errorCode(e) });
        }
      // M12-10: a tenant whose oldest feed entry is past 30 days gets its purge, once a day
      try {
        await db.withTenant(t.id, (tx) => ensureFeedPurge(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('feed.purge_arm_failed', { error_code: errorCode(e) });
      }
      // M16-02: a tenant with a click id 90 days past its click gets the deletion, once a day
      await armClickIdPurge(db, registry, clock, t.id, correlationId, baseLog);
      // M16-06: and the thread's click ids, and the unused WhatsApp codes
      await armChatClickDeletions(db, registry, clock, t.id, correlationId, baseLog);
      // M16-03a: a tenant made before M16 gets its starting URL values and source rules, once
      try {
        await db.withTenant(t.id, (tx) => ensureTrackingSetup(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('inquiry.tracking_setup_arm_failed', { error_code: errorCode(e) });
      }
      // M16-08c: a tenant made before gets the ready-made field "Working source", once
      try {
        await db.withTenant(t.id, (tx) => ensureWorkingSourceSetup(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('inquiry.working_source_arm_failed', { error_code: errorCode(e) });
      }
      // M12-16: a tenant with usage counts older than 90 days gets their purge
      try {
        await db.withTenant(t.id, (tx) => ensureClientUsagePurge(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('client_usage.purge_arm_failed', { error_code: errorCode(e) });
      }
      // M12-12b: a webhook key that is over and that no run has taken (its item died)
      try {
        await db.withTenant(t.id, (tx) => ensureWebhookKeySweep(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('webhook.key_sweep_arm_failed', { error_code: errorCode(e) });
      }
      // M12-22: a Unite connection whose watch died gets it back (the watch is what notices a silent Unite)
      try {
        const armed = await db.withTenant(t.id, (tx) => ensureUniteWatches(tx, registry, clock));
        if (armed > 0)
          baseLog.with({ tenantId: t.id, correlationId }).warn('unite.watch_rearmed', { count: armed });
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('unite.watch_arm_failed', { error_code: errorCode(e) });
      }
      // M12-02c: after a restore or a move, a Location that waits for its first Unite read and has no working connection
      try {
        const quiet = await db.withTenant(t.id, (tx) => quietWithoutWatch(tx, clock.now()));
        for (const q of quiet) uniteAlerts.quietTooLong({ tenantId: t.id, ...q });
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('unite.quiet_check_failed', { error_code: errorCode(e) });
      }
      // M12-13: an endpoint with webhook deliveries and no sender (its item died) gets one
      try {
        await db.withTenant(t.id, (tx) => ensureWebhookSenders(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('webhook.senders_arm_failed', { error_code: errorCode(e) });
      }
      // M12-14: webhook deliveries older than the feed window, and rows of deleted endpoints that nothing names any more
      try {
        await db.withTenant(t.id, (tx) => ensureWebhookPurge(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('webhook.purge_arm_failed', { error_code: errorCode(e) });
      }
      // M16 C0: the tokens of ad connections that are not used (a connection removed, swapped or never finished): secret first
      try {
        await cleanUpAdConnections({ run: (fn) => db.withTenant(t.id, fn), clock, secrets });
        // M16-14c: a Google pick past its 30 minutes that its own work item missed (secret first, then the row)
        if (secrets) await finishGooglePicks({ run: (fn) => db.withTenant(t.id, fn), clock, secrets });
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('ad_results.connection_cleanup_failed', { error_code: errorCode(e) });
      }
      // M16-11b: an ad-result rule that is on but names a retired stage or a removed value field is told about, once per version
      try {
        await db.withTenant(t.id, (tx) => ensureAdResultRuleNotices(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('ad_results.rule_check_failed', { error_code: errorCode(e) });
      }
      // M16-12a: a sender of ad results that died or was lost is woken again; waiting results too old for the platform end
      try {
        await db.withTenant(t.id, (tx) =>
          ensureAdResultSenders(tx, registry, clock, correlationId, {
            noSender: () => adResultsWithoutSender++,
          }),
        );
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('ad_results.sender_check_failed', { error_code: errorCode(e) });
      }
      // M16-12a part 2b: a live platform that accepted nothing for a day although results were sent is told, once per dry spell
      try {
        await db.withTenant(t.id, (tx) => noneAcceptedCheck(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('ad_results.none_accepted_check_failed', { error_code: errorCode(e) });
      }
      // search rows of an older pack or engine version are rewritten in the background (M8-04)
      try {
        await db.withTenant(t.id, (tx) => ensureContactSearchCurrent(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('contact.search_rebuild_arm_failed', { error_code: errorCode(e) });
      }
      // the same for Companies and Leads (M8-09); a Lead's row is also stale when its Contact changed after it
      try {
        await db.withTenant(t.id, (tx) => ensureCompanySearchCurrent(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('company.search_rebuild_arm_failed', { error_code: errorCode(e) });
      }
      try {
        await db.withTenant(t.id, (tx) => ensureInquirySearchCurrent(tx, registry, clock, correlationId));
      } catch (e) {
        baseLog
          .with({ tenantId: t.id, correlationId })
          .warn('inquiry.search_rebuild_arm_failed', { error_code: errorCode(e) });
      }
      // M12-20-F2 (review M3): the erasure key still recognises this business's erasures; an unfit one is an alarm, and other
      // work goes on (src/app/erasure-key-check.ts)
      if (erasureKeys)
        try {
          await checkErasureKey(db, erasureKeys, t.id, baseLog);
        } catch (e) {
          baseLog
            .with({ tenantId: t.id, correlationId })
            .warn('retention.erasure_key_check_failed', { error_code: errorCode(e) });
        }
    }
    // M16-12a: businesses with ad results waiting while this process has no sender (production until M16-13a): one count an hour
    if (adResultsWithoutSender > 0) log.warn('ad_results.no_sender', { count: adResultsWithoutSender });
    // M12-07: a clinic that was moved out still owes the 30-day clearing while it is being offboarded
    for (const id of await offboardingTenantIds(db)) {
      await armRawMessagePurge(db, registry, id, uuidv7(), baseLog);
      // M16-02: and the 90-day deletion of click ids
      await armClickIdPurge(db, registry, clock, id, uuidv7(), baseLog);
      await armChatClickDeletions(db, registry, clock, id, uuidv7(), baseLog);
    }
    // M11-06 (PADR-097 point 6): once a day, the operator alert for the decision-due list: a count only (the ids come
    // from `npm run ops:decision-due`). Nothing changes any tenant's state; suspension stays the operator command.
    const today = clock.now().toISOString().slice(0, 10);
    if (decisionDueLoggedOn !== today) {
      try {
        const due = await listDecisionDue(db, clock);
        decisionDueLoggedOn = today;
        if (due.length > 0) log.warn('billing.decision_due', { count: due.length });
      } catch (e) {
        log.warn('billing.decision_due_failed', { error_code: errorCode(e) });
      }
    }
    // M17-09: the same list to our active owners by e-mail, once a day whatever the number of worker copies (counts only)
    if (opsMail)
      try {
        const sent = await sendDecisionDueMail({ db, clock, ...opsMail });
        if (sent.status === 'sent') log.info('ops.decision_due_mailed', { count: sent.recipients });
      } catch (e) {
        log.warn('ops.decision_due_mail_failed', { error_code: errorCode(e) });
      }
    // M17-16/17: founder looks whose time is over get their end row in our log; unused codes and idle view sessions end
    try {
      await sweepOperatorViews(db, clock);
    } catch (e) {
      log.warn('ops.view_sweep_failed', { error_code: errorCode(e) });
    }
    // every live messaging connection has its three check chains (a new one, or one whose item died, is armed again)
    await ensureMessagingChecks(db, registry, clock, (tenantId, e) =>
      baseLog
        .with({ tenantId, correlationId: uuidv7() })
        .warn('messaging.checks_arm_failed', { error_code: errorCode(e) }),
    );
  };
  const armAll = () =>
    void armSweeps().catch((e) => log.warn('inquiry.inactivity_arm_failed', { error_code: errorCode(e) }));
  armAll();
  const timer = setInterval(armAll, 3_600_000);
  timer.unref();
  return timer;
}

// ---- the process (only when this file is the entry point, not when a test imports it) ----------------------------
if (import.meta.main) {
  // M12-20-F2: production does not start without the erasure key (the warnings below are for development only)
  assertWorkerProductionConfig();
  const config = loadConfig();
  const rootLogger = createLogger({ clock: systemClock });
  const log = rootLogger.with({
    tenantId: 'platform',
    correlationId: 'worker-process',
  });
  const db = new Database(config.db);
  // the credential store is the same one the API uses (src/app/stores.ts)
  const secrets = secretStoreFromConfig(config);
  // M17-21: every send noted for the operator console's delivery counts (never the address); flushed on shutdown
  const recorded = configuredRecordedMailer(config, db, systemClock, (code) =>
    log.error('mail.delivery_record_failed', { error_code: code }),
  );
  const runtime = composeWorkerRuntime({
    config,
    db,
    clock: systemClock,
    logger: rootLogger,
    ...(secrets ? { secrets } : {}),
    // M17-21: every send noted for the operator console's delivery counts (never the address)
    mailer: recorded.mailer,
  });
  // PADR-074 Decision 3, the permission half: the delivery fence asks the ONE enforcement point whether the person
  // who started a work item still holds the permission its kind declares. Built here, at the composition root,
  // because only here is this deployment's permission catalogue known; the work queue itself never reads grants.
  const fencePermissions = buildPermissionCatalogue();
  // Refuse to start on a schema this build cannot use (see schemaBlockingStart). Exiting non-zero rather than
  // waiting: the platform restarts the process, so a worker that came up a moment too early starts by itself once
  // the migration has run, and one pointed at the wrong database keeps failing visibly instead of eating items.
  const blocked = await schemaBlockingStart(db, config.http.readinessTimeoutMs);
  if (blocked) {
    log.error('worker.schema_not_usable', { error_code: blocked });
    await db.close().catch(() => undefined);
    process.exit(1);
  }
  // M15: the secrets in use must carry this deployment's id (src/app/secret-store-check.ts)
  const deploymentRefusal = await secretDeploymentRefusal(config, db, rootLogger);
  if (deploymentRefusal) {
    log.error('secrets.deployment_wrong', { reason_code: 'deployment_id_mismatch' });
    await db.close().catch(() => undefined);
    throw new Error(deploymentRefusal);
  }
  // M12-20-F2 (review M3): in production a key that fits no business, or a dropped key version, stops the start
  // (src/app/erasure-key-check.ts); the rolling deployment keeps the old copies running
  if (config.retention.fingerprintRootKey) {
    const key = await erasureKeyStartCheck(
      db,
      fingerprintKeys(config.retention.fingerprintRootKey),
      rootLogger,
    );
    if (key.refuse && config.production) {
      await db.close().catch(() => undefined);
      throw new Error(key.refuse);
    }
    if (key.refuse) log.warn('retention.erasure_key_unfit', { reason_code: 'fingerprint_key_wrong' });
  }
  const workers = startWorkers(db, runtime, systemClock, {
    workerId: randomUUID(),
    log,
    stopGraceMs: config.worker.stopGraceMs,
    holdsPermission: (tx, membershipId, permission, locationId) =>
      createAccess({
        tx,
        catalogue: fencePermissions,
        actor: { kind: 'membership', id: membershipId },
        clock: systemClock,
      }).can(permission, locationId ?? undefined),
    // M15 C4: CRM_WORKER_POOLS (absent = every pool)
    pools: config.workerPools,
  });
  // M15 C4: the pools this process runs, and whether it carries the scheduler (pool letters only)
  log.info('worker.started', {
    pool: workers.pools.join(','),
    reason_code: workers.scheduler ? 'scheduler_here' : 'scheduler_elsewhere',
  });

  // M15 C4: the hourly checks are the scheduler's (see SCHEDULER_POOL); a process without it has said so above
  const sweepTimer = workers.scheduler
    ? startHourlySweeps({
        db,
        registry: runtime.registry,
        catalogue: fencePermissions,
        clock: systemClock,
        log,
        baseLog: createLogger({ clock: systemClock }),
        secrets,
        files: filesFromConfig(config),
        ...(config.identity && config.http.opsHost
          ? {
              opsMail: {
                mailer: recorded.mailer,
                keys: config.identity,
                consoleOrigin: `https://${config.http.opsHost}`,
              },
            }
          : {}),
        ...(config.retention.fingerprintRootKey
          ? { erasureKeys: fingerprintKeys(config.retention.fingerprintRootKey) }
          : {}),
      })
    : undefined;

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      clearInterval(sweepTimer);
      workers.stop().then(
        // the mail delivery notes still held are written before the database closes; never rejects
        () =>
          recorded
            .flush()
            .catch(() => undefined)
            .then(() => db.close())
            .then(() => process.exit(0)),
        () => process.exit(1),
      );
    });
  }
}

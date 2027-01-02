// Composition of the API: the one place that joins the platform and the feature modules (the platform never imports
// a module). `main.ts` starts it; tests and the dev seed call the same functions, so what they run is what the API runs.

import {
  adResultErasureHook,
  adResultHealthSource,
  adResultWakeOf,
  registerAdResultRoutes,
} from '../modules/adresult/index.ts';
import {
  companyErasureHook,
  companyMergeMover,
  companySearchEntity,
  registerCompanyKinds,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../modules/company/index.ts';
import {
  type ErasureHook,
  getContact,
  type MergeMover,
  registerBreakGlassRoutes,
  registerContactGuards,
  registerContactHeldSearchRoutes,
  registerContactKinds,
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
  registerContactSuggestRoutes,
  registerContactTagRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../modules/contact/index.ts';
import {
  conversationErasureHook,
  conversationMergeMover,
  INBOX_FOLDERS,
  registerConversationKinds,
  registerConversationPermissions,
  registerConversationRoutes,
  releaseChatsOf,
  siteVisitorIdsOfContacts,
  unresolvedIdentityQueue,
} from '../modules/conversation/index.ts';
import {
  dealErasureHook,
  dealMergeMover,
  registerDealPermissions,
  registerDealRoutes,
  registerProductRoutes,
} from '../modules/deal/index.ts';
import {
  inquiryContactChangeHook,
  inquiryErasureHook,
  inquirySearchEntity,
  keptTrackingNames,
  LEAD_EXAMPLES,
  loadTracking,
  makeInquiryMergeMover,
  readableReferrerNames,
  registerCampaignCostRoutes,
  registerInquiryKinds,
  registerInquiryPermissions,
  registerInquiryRoutes,
  registerTrackingRoutes,
  siteVisitorIdsOfLeads,
} from '../modules/inquiry/index.ts';
import {
  registerFormSettingsRoutes,
  registerFormSubmissionRoute,
  registerIntegrationPermissions,
  registerIntegrationRoutes,
  registerLeadLogRoutes,
  registerLeadSourceRoutes,
  registerMetaPageRoutes,
  registerPublicFormRoutes,
  registerPublicLeadSourceRoutes,
  registerPublicWebsiteRoutes,
  registerUniteKinds,
  registerWhatsAppSettingsRoutes,
  type UniteKindOptions,
} from '../modules/integration/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../modules/scheduling/index.ts';
import {
  adminAlertTasks,
  engineNoticeTasks,
  registerTaskAutomation,
  registerTaskKinds,
  registerTaskPermissions,
  registerTaskRoutes,
  taskErasureHook,
  taskMergeMover,
} from '../modules/task/index.ts';
import { checkMetaToken } from '../platform/adresults/index.ts';
import { createAiService } from '../platform/ai/index.ts';
import { assertActionPools } from '../platform/automation/registry.ts';
import { registerWorkflowRoutes } from '../platform/automation/routes.ts';
import { scrubBookingTextOfContacts } from '../platform/booking/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type Config, isProductionEnv } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import { createWebhookEgress } from '../platform/egress/index.ts';
import { registerFeedPurge } from '../platform/feed/index.ts';
import { clientUsageWriter, registerClientUsagePurge } from '../platform/http/client-usage-store.ts';
import { createJoseVerifier } from '../platform/http/identity.ts';
import { RateLimiter } from '../platform/http/rate-limit.ts';
import { registerAiSettingsRoutes } from '../platform/http/routes/ai-settings.ts';
import { registerFieldDeletionRoutes } from '../platform/http/routes/field-deletion.ts';
import { registerLocationDeletionRoutes } from '../platform/http/routes/location-deletion.ts';
import { registerSettingDeletionRoutes } from '../platform/http/routes/setting-deletion.ts';
import { type ApiServer, buildServer, passkeySite } from '../platform/http/server.ts';
import type { IdentityProvider } from '../platform/identity/index.ts';
import { createInviteService, type InviteService } from '../platform/identity/invite.ts';
import type { SignupService } from '../platform/identity/signup.ts';
import { deleteUnmappedOfContacts, moveUnmappedToSurvivor } from '../platform/inbound/form-map-store.ts';
import { registerHostedAnswersPurge } from '../platform/inbound/hosted-purge.ts';
import { createIntakeCounter } from '../platform/inbound/intake-count.ts';
import {
  clearLeadSourceTestValues,
  registerLeadSourceTestValuesKind,
} from '../platform/inbound/lead-source-test-kind.ts';
import { registerRawMessagePurge } from '../platform/inbound/raw-purge.ts';
import { registerWhatsAppTapPurge } from '../platform/inbound/tap-purge.ts';
import { deleteSiteVisitsOfIds } from '../platform/inbound/whatsapp-site-visits.ts';
import {
  createSweepStart,
  notConnectedResolver,
  pageDefaultLocation,
  registerLeadSweep,
  tenantHasActivePage,
} from '../platform/leadads/index.ts';
import { type BoundLogger, createLogger, type Logger, MetricsRegistry } from '../platform/log/index.ts';
import { type Mailer, unconfiguredMailer } from '../platform/mail/index.ts';
import {
  assertConnectionRequestKindRegistered,
  assertMessagingKindsRegistered,
  deleteContactTimePreferences,
  mediaLinkKey,
  moveContactTimePreference,
  registerMessagingKinds,
} from '../platform/messaging/index.ts';
import { registerNoticeMail } from '../platform/notices/index.ts';
import { registerNotificationRoutes } from '../platform/notifications/routes.ts';
import type { OpsBusinessPorts } from '../platform/ops/business-ports.ts';
import {
  breakGlassAlert,
  type PermissionCatalogue,
  platformPermissions,
  scrubBreakGlassGrantsOfContacts,
} from '../platform/policy/index.ts';
import { deleteServiceRelationshipsOfContacts } from '../platform/relationship/index.ts';
import { createAdNameLookup } from '../platform/reporting/index.ts';
import { erasureKeyMissing, type FingerprintKeys, fingerprintKeys } from '../platform/retention/index.ts';
import { buildRuntime, type Runtime } from '../platform/runtime/index.ts';
import { searchTelemetry } from '../platform/search/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { platformKeySet } from '../platform/security/jwt.ts';
import { uniteHostResolver } from '../platform/settings/index.ts';
import { registerSavedViewRoutes, type SavedViewSchemas } from '../platform/views/index.ts';
import { registerWebhookKeySweep } from '../platform/webhooks/index.ts';
import { googleOAuthClientOf, registerAdResults } from './ad-results.ts';
import { registerBillingNotices } from './billing-notices.ts';
import { createBookingReplyWiring } from './booking-reply.ts';
import { locationDeletable } from './deletion.ts';
import { FIELD_OWNERS, NAMED_IN_TEXT, settingDeletionRoutes } from './deletion-settings.ts';
import { feedRules } from './feed-rules.ts';
import { registerFieldIndexBackfill } from './field-index.ts';
import { googleSendingOn } from './google-ad-senders.ts';
import { googleListsOf } from './google-lists.ts';
import { createInboundIdentity } from './inbound-identity.ts';
import { inactivity } from './inquiry-config.ts';
import { createLeadIntake } from './lead-intake.ts';
import { registerLeadAdsPagePorts } from './leadads-ports.ts';
import { registerLifecycleNotices } from './lifecycle-notices.ts';
import { createMessageErasure } from './message-erasure.ts';
import { opsActionPorts } from './ops-business-actions.ts';
import { opsPlatformDepsOf, opsPlatformRoutes } from './ops-platform-routes.ts';
import { publisherRemovedNotices } from './publisher-removed.ts';
import { remindNew } from './restore-reminders.ts';
import { registerSendPath, sendRecipientKey } from './send-ports.ts';
import { filesFromConfig } from './stores.ts';
import { registerMessagingCheckPorts } from './template-ports.ts';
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
import { inquiryTryPort } from './workflow-try.ts';
import { registerWorkflowVisits } from './workflow-visits.ts';

// The one place that knows every module's view permission and built-in list-filter keys (platform never
// imports a module, so `platform/views` cannot build this itself). A key's value is 'id' (a UUID) or a fixed
// list of codes -- never free text (PADR-053:300). Company, Task and Deal have no built-in list filters yet, only the
// `field_id` custom-field path every entity type gets. Exported for the inbox saved-view test (M15-IX-6).
export const SAVED_VIEW_SCHEMAS: SavedViewSchemas = {
  // the tag filter (PADR-086 point 8): a "list" of people IS a saved view filtered by a tag, so these two keys are
  // what makes a list. Ids only, as every built-in key here: a label never goes in a saved filter or a URL.
  contact: { viewPermission: 'contacts.view', keys: { tag: 'id', without_tag: 'id' } },
  company: { viewPermission: 'companies.view', keys: {} },
  inquiry: {
    viewPermission: 'inquiries.view',
    keys: {
      contact_id: 'id',
      stage_id: 'id',
      referrer_id: 'id',
      outcome: ['open', 'won', 'lost'],
      source_category: [
        'meta_ads',
        'whatsapp_ad',
        'google_ads',
        'website',
        'referral',
        'walk_in',
        'phone',
        'organic_social',
        'other',
        'unknown',
      ],
    },
  },
  task: { viewPermission: 'tasks.view', keys: {} },
  deal: { viewPermission: 'deals.view', keys: {} },
  // M15-IX-6: an inbox view is the list route's own query (ids and fixed words): a folder, a team, a chat tag, a status and
  // the list's tab filters ("true" only), so running one is calling GET /v1/conversations with exactly these values
  conversation: {
    viewPermission: 'conversations.view',
    keys: {
      folder: INBOX_FOLDERS,
      team_id: 'id',
      tag_id: 'id',
      status: ['open', 'closed'],
      mine: ['true'],
      unassigned: ['true'],
      held: ['true'],
      needs_reply: ['true'],
    },
  },
};

/**
 * M15-S7: erasure of a Contact also deletes the unused website visits of the visitor ids their chats and leads carried (kept
 * under a keyed fingerprint for at most 7 days, inbound.whatsapp_site_visit). Runs before the modules delete the identifier
 * rows those ids are read from. Without the key nothing was stored (and no erasure runs without it). Counts only.
 */
const siteVisitErasureHook =
  (keys: FingerprintKeys | undefined): ErasureHook =>
  async (c, e) => {
    if (!keys || e.erasedIds.length === 0) return { website_visits: 0 };
    const ids = [
      ...(await siteVisitorIdsOfContacts(c.tx, e.erasedIds)),
      ...(await siteVisitorIdsOfLeads(c.tx, e.erasedIds)),
    ];
    return { website_visits: await deleteSiteVisitsOfIds(c.tx, keys, ids) };
  };

/**
 * Erasure of a Contact also removes who-treats-them (M2-08, PADR-033): the projection holds a Contact id per doctor, so
 * the erased person must leave it. The platform owns the table; this hook is the composition root's glue.
 */
const serviceRelationshipErasureHook =
  (keys: FingerprintKeys | undefined): ErasureHook =>
  async (c, e) => {
    // M2 audit F2: the free text staff typed about the person's visits (seat, cancel and slot reasons) goes with them.
    // FIRST: it locks the person's Bookings, and the booking commands take the Booking before the relationship lock
    // below, so the two run in the same order (no deadlock).
    const bookingText = await scrubBookingTextOfContacts(
      c.tx,
      e.erasedIds,
      async (ids) => {
        const erased = new Set<string>();
        for (const id of ids) if ((await getContact(c.tx, id))?.status === 'erased') erased.add(id);
        return erased;
      },
      keys,
    );
    return {
      service_relationships: await deleteServiceRelationshipsOfContacts(c.tx, e.erasedIds),
      // M2-09: the note of a break-glass grant is free text about the person; it goes with them, the grants end
      break_glass_grants: await scrubBreakGlassGrantsOfContacts(c.tx, e.erasedIds, c.clock),
      ...bookingText,
    };
  };

/**
 * M4-10 (review M1): erasing a Contact overwrites it in place (it keeps its id), so its contact-time preference (a
 * platform row keyed by the Contact's id) is deleted here; a merge moves the loser's preference to the survivor when
 * the survivor has none, then deletes the loser's row.
 */
export const contactTimeErasureHook: ErasureHook = async (c, e) => ({
  contact_time_preferences: await deleteContactTimePreferences(c.tx, e.erasedIds),
});
export const contactTimeMergeMover: MergeMover = async (c, m) => ({
  contact_time_preferences: await moveContactTimePreference(c.tx, c.clock, m.loserId, m.survivorId),
});

/**
 * M5-05: the answers of a lead form no map covered are kept raw for re-mapping (personal data). They go with an erased
 * Contact and move to the survivor of a merge.
 */
export const unmappedAnswerErasureHook: ErasureHook = async (c, e) => ({
  unmapped_form_answers: await deleteUnmappedOfContacts(c.tx, e.erasedIds),
});
/**
 * M16-05 (privacy review of 05a): the values of a lead source's last test name no Contact, so an erasure cannot tell whose they
 * are: every source's test values of the business go with any erasure, in its transaction (the field names stay).
 */
export const leadSourceTestErasureHook: ErasureHook = async (c) => ({
  lead_source_test_values: await clearLeadSourceTestValues(c.tx),
});
export const unmappedAnswerMergeMover: MergeMover = async (c, m) => ({
  unmapped_form_answers: await moveUnmappedToSurvivor(c.tx, m.loserId, m.survivorId),
});

/** The platform's permissions plus every module's: the one catalogue the API, the seed and the tests share. */
export function buildPermissionCatalogue(): PermissionCatalogue {
  return registerIntegrationPermissions(
    registerSchedulingPermissions(
      registerDealPermissions(
        registerConversationPermissions(
          registerTaskPermissions(
            registerInquiryPermissions(
              registerCompanyPermissions(registerContactPermissions(platformPermissions())),
            ),
          ),
        ),
      ),
    ),
  );
}

/**
 * The work registry, event bus and automation the API runs with, with every module's work kinds, guards and actions
 * registered. The dev seed calls it too, so its commands enqueue and emit exactly as the API's do.
 */
export function composeRuntime(
  db: Database,
  clock: Clock,
  unite?: Pick<UniteKindOptions, 'secrets' | 'hosts' | 'fetch'>,
  send?: { secrets?: SecretStore; recipientKey?: string; logger?: Logger; publicBaseUrl?: string },
): Runtime {
  const runtime = buildRuntime(clock);
  const { registry, automation, bus, reporting } = runtime;
  // the inbox processor's identity port (contact and conversation modules); the worker sets the same one
  // M15-S7: a new chat makes a lead through the same lead intake (late-bound: set below, and again by composeApi)
  runtime.inbound.port = createInboundIdentity({
    clock,
    bus,
    reporting,
    intake: () => runtime.inbound.leads?.intake,
  });
  // confirm by reply (M6-13): the send path's recipient match and the Task the staff side needs
  runtime.inbound.bookingReply = createBookingReplyWiring({
    clock,
    sendPath: () => runtime.messaging.send,
  });
  // messaging kinds: the API only enqueues them (the worker runs them with a real alert), so the alert here is never called
  registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  // the one outbound send path (M4-07): the API enqueues sends through it, the worker makes the call; same ports
  registerSendPath(runtime, {
    db,
    clock,
    logger: send?.logger ?? createLogger({ clock }),
    metrics: new MetricsRegistry(),
    ...(send?.secrets ? { secrets: send.secrets } : {}),
    ...(send?.recipientKey ? { recipientKey: send.recipientKey } : {}),
    // M15-IX group B (PADR-111): the start of the media links (the API only queues; the worker mints them)
    ...(send?.publicBaseUrl ? { publicBaseUrl: send.publicBaseUrl } : {}),
  });
  // the connection checks (M4-06): template sync, health, reconcile and the webhook rotation; the API enqueues them (a
  // new connection, a Template.Status event), the worker runs them with the same ports
  registerMessagingCheckPorts(runtime, {
    db,
    clock,
    logger: send?.logger ?? createLogger({ clock }),
    metrics: new MetricsRegistry(),
    ...(send?.secrets ? { secrets: send.secrets } : {}),
    ...(send?.publicBaseUrl ? { publicBaseUrl: send.publicBaseUrl } : {}),
  });
  // a missing messaging kind would leave connections without their checks: a loud failure at start
  assertMessagingKindsRegistered(registry);
  assertConnectionRequestKindRegistered(registry);
  // module work kinds: the API enqueues them, the worker runs them
  registerContactKinds(registry, db);
  registerCompanyKinds(registry);
  // the Unite poll: the API enqueues it when a Location is bound, the worker runs it
  registerUniteKinds(registry, {
    clock,
    bus,
    followBooking: runtime.workflow.followBooking,
    remindNew: remindNew({ clock, registry, handOn: runtime.workflow.handOn }),
    ...unite,
  });
  // the hourly lead sweep (M5-03): the API enqueues it when a Page is connected (M5-04), the worker runs it
  // one resolver for the sweep and for processing: whatever the lead wiring holds (M5-04 sets the real one there)
  registerLeadSweep(registry, {
    clock,
    resolve: (r) => (runtime.inbound.leads?.resolve ?? notConnectedResolver)(r),
    start: createSweepStart(db),
  });
  // M5-06: a Meta lead becomes a Contact and an Inquiry; every Page answers "not connected" (the lead waits, hourly)
  // here; composeApi sets the Page resolver (M5-04) and adds the erasure fingerprint keys.
  runtime.inbound.leads = {
    // the Page's default Location for its leads (M5-04; M5 exit demo D1)
    defaultLocation: pageDefaultLocation,
    resolve: notConnectedResolver,
    intake: createLeadIntake({ clock, bus, permissions: buildPermissionCatalogue() }),
  };
  // M5 gap 6: the answers purge of website submissions that never became a Contact; the API only arms it when it
  // stores answers (no alert here), the worker runs it with the real alert
  registerHostedAnswersPurge(registry, { clock, db });
  // M16-05: the values of a lead source's last test go after 24 hours; the API arms it with a test, the worker runs it
  registerLeadSourceTestValuesKind(registry, { clock });
  // M12-21: the 30-day clearing of raw WhatsApp messages; the worker arms and runs it, with the real alert
  registerRawMessagePurge(registry, { clock });
  // M16-06: unused WhatsApp codes go 7 days after the tap, a thread's click ids 90 days after the click; the worker arms and
  // runs both, with the real alert
  registerWhatsAppTapPurge(registry, { clock });
  registerConversationKinds(registry, { clock });
  // M12-10: the feed keeps entries for 30 days; the worker arms and runs the purge, with the real alert
  registerFeedPurge(registry, { clock });
  // M12-16: the usage counts of service clients are kept for 90 days; the worker arms and runs the purge
  registerClientUsagePurge(registry, { clock });
  // M12-12b: webhook keys whose time is over; the API queues their removal, the worker does it
  registerWebhookKeySweep(registry, { clock });
  // M12-13: webhook deliveries and their notices; the API only queues them, the worker sends
  registerWebhookDelivery(registry, { clock, catalogue: buildPermissionCatalogue() });
  // M16-11b: lead and visit events fill the ad-result record; the API queues the consumer and the notices, the worker runs them
  registerAdResults(runtime, { clock, catalogue: buildPermissionCatalogue() });
  // M7-12b: switching a custom field's `filterable` on enqueues the rebuild of its index rows; the worker runs it
  registerFieldIndexBackfill(registry);
  // ONE inactivity config (src/app/inquiry-config.ts) for the routes, the work kinds and the setup seeding
  registerInquiryKinds(registry, {
    clock,
    reporting,
    bus,
    inactivity,
    // M16-08c: a business with no room for "Working source" is told so (the worker does the same)
    notifyAdmins: adminAlertTasks({ clock, registry }),
  });
  // module guards a workflow may name when it is published (A4 (a)); the worker registers the same set
  registerContactGuards(automation);
  // M6-22: the first real triggers, so a published workflow can run on a deployed copy, not only in tests
  registerWorkflowTriggers(automation);
  // module actions and their guards: the declaration (a workflow may name it at publish), the implementation and the
  // guards contact_not_held and contact_marketing_allowed; the worker does the same
  registerTaskAutomation(automation, { clock, registry });
  // M6-04f: the overdue sweep that raises `task.overdue` (registered here too, like every kind the worker runs)
  registerTaskKinds(registry, { clock, bus });
  // M6-07: the engine's notices (a breaker warning or trip, the allowance warnings) become admin-alert Tasks, so a
  // runaway or throttled workflow is something a person is actually told about
  runtime.notices.notify = engineNoticeTasks({ clock, registry });
  // M6-08: and the member route's own notice, for the automations a removed publisher leaves running. The same one hook,
  // in the removal's transaction, gives the person's open chats back to their team's queue (PADR-108 point 8, M15-IX)
  const publisherNotices = publisherRemovedNotices({ clock, registry });
  runtime.notices.publisherRemoved = async (tx, a) => {
    await publisherNotices(tx, a);
    await releaseChatsOf(
      {
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: a.correlationId },
        origin: 'system',
      },
      a.membershipId,
    );
  };
  // M11-04: the usage notices; the API only queues them (the engine's crossing, the daily sweep), the worker sends
  registerUsageNotices(runtime, { clock });
  // M11-06: the renewal reminders; the API only registers them (the worker arms and sends)
  registerBillingNotices(runtime, { clock, online: { db, secrets: send?.secrets } });
  // M11-08: the lifecycle notices; the operator tool queues them, the worker sends
  registerLifecycleNotices(registry, { clock });
  // M17-22: the e-mail of a platform notice to a business's admins (queued here, sent by the worker)
  registerNoticeMail(registry, { clock });
  // the workflow send_message action (M6-10): through the one send path; the worker registers the same declaration
  registerWorkflowMessaging(automation, { clock, registry, sendPath: () => runtime.messaging.send });
  // the workflow assign action (M6-10): round-robin within a role and Location; the worker registers the same
  registerWorkflowAssign(automation, { clock, registry });
  // M16-08c: set a lead's field, stage and Location; the worker registers the same declarations and implementations
  registerWorkflowLead(automation, {
    clock,
    registry,
    bus,
    reporting,
    permissions: buildPermissionCatalogue(),
    notify: (tx, notice) => runtime.notices.notify?.(tx, notice) ?? Promise.resolve(),
  });
  // the workflow tag_or_list action (M6-10 slice 3, PADR-086): a Contact tag from the tenant's closed list
  registerWorkflowTags(automation, { clock, registry });
  // the workflow `visit` condition (M6-04b): a person's visits, read from platform.rv_contact_visit; the worker the same
  registerWorkflowVisits(automation);
  // the workflow `fact` condition (M16-08b): what a lead's facts say; the worker the same
  registerWorkflowFacts(automation, buildPermissionCatalogue());
  // M16-08d B6: the starting examples a business may copy into a new automation (the API only)
  automation.registerExamples(LEAD_EXAMPLES);
  // M16-08e: who may try a lead automation with which lead ("try it"); the API only, the worker never tries
  automation.registerRecordTry(inquiryTryPort());
  // M16-08b: which Contacts a run is about, for the erasure check before every condition; the worker the same
  registerWorkflowPeople(automation);
  // A4 (g): every external action names a registered work kind of pool a, or the process does not start
  assertActionPools(automation, registry);
  return runtime;
}

export interface ComposedApi {
  server: ApiServer;
  runtime: Runtime;
  permissions: PermissionCatalogue;
}

export function composeApi(deps: {
  db: Database;
  config: Config;
  log: BoundLogger;
  /** the root logger: break-glass alerts are written with the REQUEST's tenant and correlation id (default: stdout) */
  logger?: Logger;
  clock: Clock;
  /** person sign-in; the /v1/auth routes exist only when a provider is given */
  identity?: IdentityProvider;
  /**
   * where integration credentials are kept (PADR-079 decision 10); absent = adding a Unite connection or rotating its
   * credential answers 503 (main.ts passes the development file store only outside production)
   */
  secrets?: SecretStore;
  /**
   * M10-04: the mail sender of the second factor's change notice (the sign-in one); absent = no notice is sent.
   * M10-13a: also the invite mail; staff invites are served only with the identity keys and a mailer.
   */
  mailer?: Mailer;
  /**
   * M11-15: self-serve signup (/v1/signup/*), built by main.ts (`createSignupService`: it provisions through provision.ts,
   * which itself uses this file, so it cannot be built here); absent = the routes are not served.
   */
  signup?: SignupService;
  /** M17-21: on shutdown, after the requests are done and before the database closes (the mail delivery notes) */
  onDrained?: () => Promise<void>;
  /**
   * M17-07: the operator console's "New business" and "New test business" (src/app/ops-businesses.ts), built by main.ts for
   * the same reason as signup (they provision through provision.ts); given the staff invite service built here.
   */
  opsBusinesses?: (invites: InviteService) => OpsBusinessPorts;
}): ComposedApi {
  const { db, config, log, clock } = deps;
  // M10-13a (review HIGH-1): production refuses to start without staff invites rather than answer 404 to every invite
  // or swallow every mail; the loud-failing mailer counts as no mailer. Names what is missing, never a value.
  if (config.production) {
    if (!config.identity)
      throw new Error(
        'CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY must be set in production: staff sign-in and invites need them',
      );
    if (!deps.mailer || deps.mailer === unconfiguredMailer)
      throw new Error(
        'a mail sender (CRM_SMTP_*) is required in production: invites and sign-in codes are e-mailed',
      );
  }
  // staff invites (PADR-039): the link's origin is the staff web app's, through the one resolver (passkeySite); a failed
  // mail is logged as an event code only, never the address
  const invites =
    config.identity && deps.mailer
      ? createInviteService({
          db,
          clock,
          mailer: deps.mailer,
          keys: config.identity,
          appOrigin: passkeySite(config.webauthn, config.production).origin,
          onMailFailure: (mailCode) =>
            log.error('invite.mail_failed', { error_code: 'mail_failed', cause_code: mailCode }),
        })
      : undefined;
  const recipientKey = sendRecipientKey(config.retention.fingerprintRootKey);
  // M15-S2: the Unite hosts, live (console -> server -> built in); the same resolver serves the console's settings page, so a
  // change made there applies on this process at once and on the workers within the cache window
  const uniteHosts = uniteHostResolver({
    db,
    clock,
    server: config.unite,
    onReadError: (code) => log.warn('unite.hosts_read_failed', { error_code: code }),
  });
  // M15-IX group C (PADR-110): the one AI gateway of this process, over the business's keys (the secret store), its settings
  // (the database) and the operator's switches (read live; the console's change applies here at once)
  const ai = createAiService({
    db,
    clock,
    secrets: deps.secrets,
    logger: deps.logger ?? createLogger({ clock }),
  });
  const runtime = composeRuntime(
    db,
    clock,
    { secrets: deps.secrets, hosts: uniteHosts },
    {
      ...(deps.secrets ? { secrets: deps.secrets } : {}),
      ...(recipientKey ? { recipientKey } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
      ...(config.http.publicBaseUrl ? { publicBaseUrl: config.http.publicBaseUrl } : {}),
    },
  );
  const { registry, bus, reporting, automation } = runtime;
  // M5-04: the Page requests the routes below enqueue, and the resolver the sweep and lead processing use (the Graph
  // client over the stored Page token when the Meta app and a secret store are configured; else "not connected")
  const pages = registerLeadAdsPagePorts(registry, {
    db,
    clock,
    logger: deps.logger ?? createLogger({ clock }),
    meta: config.meta,
    secrets: deps.secrets,
  });
  const permissions = buildPermissionCatalogue();
  // M11-11 (PADR-030): the one files helper; the API queues exports and streams their files back, the worker writes them
  const files = filesFromConfig(config);
  registerTenantExport(registry, { db, clock, files });
  // M10-05 (PADR-092 Decision 1): service clients get 15-minute tokens from POST /v1/oauth/token, signed by the platform
  // key; the one bearer verifier trusts the platform's current and previous public keys (a local JWKS), with the same
  // issuer and audience, and checks expiry against the platform clock. Without the key there is neither (every bearer
  // call is 401); production refuses to start without it (assertApiProductionConfig).
  const tokens = config.serviceTokens;
  const server = buildServer({
    db,
    config: config.http,
    log,
    clock,
    registry,
    permissions,
    feedRules,
    ...(files ? { files } : {}),
    // M15-IX group B: the media links' key, from the files encryption key (the worker derives the same one)
    ...(config.files ? { mediaLinkKey: mediaLinkKey(config.files.encryptionKey) } : {}),
    webhookEndpoints: {
      egress: createWebhookEgress({ clock, localReceivers: config.webhookLocalReceivers ?? [] }),
      secrets: deps.secrets,
    },
    // M12-16: calls per service client, counted in memory and written once a minute
    clientUsage: clientUsageWriter(db, clock),
    ...(deps.onDrained ? { onDrained: deps.onDrained } : {}),
    // M17-12 (PADR-097 amendment 1 point 7): the Razorpay and Stripe callbacks, on this public address; signing secrets in the store
    ...(deps.secrets ? { paymentHooks: { secrets: deps.secrets } } : {}),
    ...(tokens
      ? {
          serviceTokens: tokens,
          bearer: createJoseVerifier({
            issuer: tokens.issuer,
            audience: tokens.audience,
            key: platformKeySet(tokens),
            now: () => clock.now(),
          }),
        }
      : {}),
    // the queues the modules own (the platform's own are built in)
    reports: {
      queueSources: [unresolvedIdentityQueue],
      // M7-CLOSE item 7: a referrer's name only for a viewer the Contact module lets read that Contact
      referrerNames: async (p, ids) =>
        readableReferrerNames(p.tx, clock, await p.access.grants(), p.principal, ids),
      // M7-15: ad names from Meta at read time, through the tenant's own Page connection; never stored
      ...(pages.tenantAdChannel
        ? {
            adNames: createAdNameLookup({
              sourceFor: pages.tenantAdChannel,
              connected: tenantHasActivePage,
              clock,
            }),
          }
        : {}),
    },
    // M6-08: removing a Membership leaves the automations that person published running, and tells the tenant's
    // administrators so, because the publish escalation rule is checked again at every resume
    publisherRemoved: runtime.notices.publisherRemoved,
    ...(deps.identity ? { identity: deps.identity } : {}),
    ...(invites ? { invites } : {}),
    ...(deps.signup ? { signup: deps.signup } : {}),
    // M10-04 (PADR-091): TOTP secrets under their own key; wrong codes counted under the identity HMAC key; the change
    // notice through the sign-in mailer (an event code when it fails, never the address)
    secondFactor: {
      ...(config.secondFactorKey ? { sealKey: config.secondFactorKey } : {}),
      ...(config.identity ? { attemptKey: config.identity.hmacKey } : {}),
      ...(config.identity && deps.mailer
        ? {
            notices: {
              addressKeys: config.identity,
              mailer: deps.mailer,
              onMailFailure: (mailCode) =>
                log.error('second_factor.mail_failed', { error_code: 'mail_failed', cause_code: mailCode }),
            },
          }
        : {}),
    },
    // M17-03/04 (PADR-102): the operator console's API on its own address (CRM_OPS_HOST), with the identity keys and the mailer
    ...(config.identity && deps.mailer && config.http.opsHost
      ? {
          ops: {
            host: config.http.opsHost,
            identityKeys: config.identity,
            mailer: deps.mailer,
            // M17-20/21: the Platform pages (settings, maintenance, e-mail)
            routes: [
              opsPlatformRoutes(
                opsPlatformDepsOf(config, deps.secrets, permissions, uniteHosts, ai.switches),
              ),
            ],
            // M17-07: "New business" and "New test business" call the commands' functions, then send the admin's invite
            ...(invites && deps.opsBusinesses ? { businesses: deps.opsBusinesses(invites) } : {}),
            // M17-09/10: State and Close account call the commands' functions with the commands' pieces
            actions: opsActionPorts({
              db,
              clock,
              config,
              runtime,
              secrets: deps.secrets,
              permissions: buildPermissionCatalogue(),
            }),
            // M17-11 to M17-13: provider keys go into the secret store; production refuses test-mode keys
            billing: {
              ...(deps.secrets ? { secrets: deps.secrets } : {}),
              production: config.production ?? isProductionEnv(),
            },
            // M17-19: system health; the adresult module counts its own ad connections
            health: { sources: [adResultHealthSource] },
          },
        }
      : {}),
    // M10-04c (PADR-091): the one platform-wide passkey site; absent outside production = the development one
    ...(config.webauthn ? { webauthn: config.webauthn } : {}),
    // the Meta lead ads receiver (M5-03) exists only when the platform's Meta app is configured
    ...(config.meta
      ? { webhooks: { appSecret: config.meta.appSecret, verifyToken: config.meta.verifyToken } }
      : {}),
    // the Gallabox webhook receiver exists only with a park key: without it no provider can reach this platform
    // a status event of one of our own sends is applied through the runtime's one send path (M4 review M1)
    ...(config.http.webhookParkKey
      ? {
          gallabox: {
            parkKey: config.http.webhookParkKey,
            ...(runtime.messaging.send ? { delivery: runtime.messaging.send } : {}),
          },
        }
      : {}),
  });
  // break-glass: the one alert (a log event and a counter, ids and codes only) is shared by its routes and the Contact read
  const metrics = new MetricsRegistry();
  const breakGlass = breakGlassAlert(deps.logger ?? createLogger({ clock }), metrics);
  registerContactRoutes(server.app, server.pipeline, {
    clock,
    registry,
    permissions,
    bus,
    breakGlassAlert: breakGlass,
    // a rename or Location change rewrites the Contact's Lead search rows in the same transaction (M8 gap 2)
    changeHooks: [inquiryContactChangeHook],
  });
  registerBreakGlassRoutes(server.app, server.pipeline, { clock, alert: breakGlass });
  // the tenant's closed list of Contact tags and the tags on one Contact (M6-10, PADR-086)
  registerContactTagRoutes(server.app, server.pipeline, { clock, registry, bus });
  // the workflow API (M6-15): the builder UI and a server-side client read and publish workflows through it
  registerWorkflowRoutes(server.app, server.pipeline, {
    clock,
    registry,
    automation,
    // M16-08e: "try it" spends from the server's one rate limiter
    limiter: server.limiter,
    ...(config.identity ? { identityKeys: config.identity } : {}),
  });
  // M15-DEL1 (PADR-107): what uses a Location, delete it, or move everything to another one and delete it
  registerLocationDeletionRoutes(server.app, server.pipeline, { clock, registry, kind: locationDeletable() });
  // M15-DEL2 (PADR-107): stages, lost reasons, sources, Referrers, products and contact tags: usage, delete, move and delete
  registerSettingDeletionRoutes(server.app, server.pipeline, { clock, registry }, settingDeletionRoutes());
  // custom fields and options: purge when unused, move the values, or archive (PADR-004 lifecycle)
  registerFieldDeletionRoutes(server.app, server.pipeline, {
    clock,
    registry,
    owners: FIELD_OWNERS,
    namedIn: NAMED_IN_TEXT,
  });
  // the notification types and their cutover controls (M6-12): protected system workflows, changed only here
  registerNotificationRoutes(server.app, server.pipeline, { clock, registry });
  // POST /v1/search (M3-01): Contacts first, through the one search layer. M8-08: the autocomplete; both spend from the
  // server's one rate limiter (60 searches a minute per user) and share one search telemetry (no search text)
  const searchMetrics = searchTelemetry(metrics, clock);
  registerContactSearchRoutes(server.app, server.pipeline, {
    clock,
    permissions,
    limiter: server.limiter,
    telemetry: searchMetrics,
    // M8-09: Companies and Leads through the same route and the same search layer
    entities: [companySearchEntity, inquirySearchEntity],
  });
  registerContactSuggestRoutes(server.app, server.pipeline, {
    clock,
    limiter: server.limiter,
    telemetry: searchMetrics,
  });
  // POST /v1/search/held (M8-07): held Contacts, only for retention_hold.view, audited per use
  registerContactHeldSearchRoutes(server.app, server.pipeline, {
    clock,
    limiter: server.limiter,
    telemetry: searchMetrics,
    // M8 gap 3: a held Contact's Leads, through the Inquiry module's presenter
    entities: [inquirySearchEntity],
  });
  // later modules (notes) add their merge movers here
  registerCompanyRoutes(server.app, server.pipeline, { clock, registry, permissions });
  // Inquiry commands emit business events (reporting, automations) and mark old rollup keys when an Inquiry moves
  registerInquiryRoutes(server.app, server.pipeline, {
    clock,
    registry,
    permissions,
    bus,
    reporting,
    inactivity,
  });
  // The tracking settings (M16-03b): websites, URL values, names seen, mappings and source rules, under tracking.manage
  registerTrackingRoutes(server.app, server.pipeline, { clock, registry, limiter: server.limiter });
  // The campaign costs a business types (M16-16): read under reports.view at every Location, typed under tracking.manage
  registerCampaignCostRoutes(server.app, server.pipeline, { clock });
  registerTaskRoutes(server.app, server.pipeline, { clock, registry, permissions, bus });
  // Conversations and the shared inbox (M4-08): a reply goes through the runtime's one send path (the same instance
  // registerSendPath set above, so the API's attempts are the kind the worker runs)
  registerConversationRoutes(server.app, server.pipeline, {
    clock,
    registry,
    permissions,
    bus,
    reporting,
    ...(runtime.messaging.send ? { sendPath: runtime.messaging.send } : {}),
    // M15-S111: a message's saved photo, voice note or file
    files,
    // M15-IX: the names the "Assign to…" picker shows (the staff's sign-in addresses, the identity helper's one read)
    ...(invites ? { staffEmails: (tenantId, ids) => invites.signInEmails(tenantId, ids) } : {}),
    // M15-IX-5: the inbox search spends from the same search bucket and shares the search telemetry (no words)
    limiter: server.limiter,
    searchTelemetry: searchMetrics,
    // M15-IX group C: the inbox's AI actions (summary, reply draft, assist)
    ai,
  });
  // M15-IX group C: the business's AI set-up (keys, the model of each job, the automatic replies)
  registerAiSettingsRoutes(server.app, { pipeline: server.pipeline, clock, ai, limiter: server.limiter });
  // Deals: no business events in M1 (no consumer yet). No subject validator is registered: no vertical owns a subject
  // type yet (dental v1 has none, 05a:424), so subject links answer 404 subject_type_unknown until one does.
  registerDealRoutes(server.app, server.pipeline, { clock, registry, permissions });
  // The tenant's product list (M9-11): Deal module configuration, under the Deal permissions (no new keys)
  registerProductRoutes(server.app, server.pipeline, { clock, registry });
  const keys = config.retention.fingerprintRootKey
    ? fingerprintKeys(config.retention.fingerprintRootKey)
    : undefined;
  // M15-S7: the inbox matches a website's own visitor id by its keyed fingerprint (the worker sets the same)
  runtime.inbound.siteVisitKeys = keys;
  // Scheduling configuration (M2-03): services, resources, hours, closures, time off, booking rules. Booking routes: M2-06.
  // Without the erasure key new visits of unknown customers wait (M12-02f): the list of bookings of such a Location says so
  registerSchedulingRoutes(server.app, server.pipeline, {
    clock,
    registry,
    permissions,
    bus,
    newBookingsHeld: (tx) => erasureKeyMissing(tx, keys),
  });
  // Unite connections (M3-05): add, bind Locations, visit-type map, health; credentials only in the secret store
  registerIntegrationRoutes(server.app, server.pipeline, { clock, registry, secrets: deps.secrets, bus });
  // M16-12b: the ad platforms, what is sent to them, the log and "Send again"
  // the worker sends (outside production against the simulator; M16-13a part 2: in production Meta, Google from M16-14b): the
  // same configuration here. Meta's token check of a Connect runs in production only (never a real call from development or tests)
  const production = deps.config.production === true && deps.secrets !== undefined;
  const simulated = deps.config.adResultsSimulator !== undefined;
  const adSender = production || simulated;
  // M16-14a part 2: THE Google sign-in client (config `googleOAuth` and the public address); M16-14b part 2: "sending available"
  // asks the same condition the worker uses (google-ad-senders.ts), so the page and the worker never differ
  const googleOAuth = googleOAuthClientOf(config, clock);
  registerAdResultRoutes(server.app, server.pipeline, {
    clock,
    secrets: deps.secrets,
    sendingAvailable: (platform) =>
      simulated ||
      (production && platform === 'meta') ||
      (platform === 'google' && googleSendingOn({ production, secrets: deps.secrets, oauth: googleOAuth })),
    wake: adSender ? adResultWakeOf(() => registry, clock) : undefined,
    checkMetaToken: production ? (o) => checkMetaToken({ ...o, clock }) : undefined,
    // M16-14a part 2: Google sign-in only with the OAuth client AND the public address (the return address is registered at
    // Google exactly). Its token call reaches Google's real host from production only (google-oauth.ts)
    google: googleOAuth,
    // M16-14c: "Pick from a list", only once Google approved the wider access (config googleAdsLists)
    googleLists: googleListsOf(config, clock, registry),
  });
  // WhatsApp settings (M4-10): connections, the asynchronous admin requests, checklist, Location map, templates and the
  // contact-time windows; a connect's key pair only in the secret store, the webhook address from the public base URL
  registerWhatsAppSettingsRoutes(server.app, server.pipeline, {
    clock,
    registry,
    secrets: deps.secrets,
    publicBaseUrl: config.http.publicBaseUrl,
    // the webhook address must answer: the receiver is mounted above only with a park key
    webhookReceiver: Boolean(config.http.webhookParkKey),
  });
  // Hosted forms, form maps and unmapped answers (M5-05, M5-07 settings); website servers send form entries through
  // service clients (M5-08): the inbox and the processing are the inbound pipeline's, with the runtime's registry
  registerFormSettingsRoutes(server.app, server.pipeline, { clock });
  // the incoming webhooks' settings (M16-05 part 05c): sources, their secrets (only in the secret store), the last test, the
  // field map, and the webhook leads that could not be made ("Try again", "Dismiss")
  registerLeadSourceRoutes(server.app, server.pipeline, { db, log, clock, registry, secrets: deps.secrets });
  // M15-L3/L4 (PADR-106): the lead log, its detail, send again and dismiss
  registerLeadLogRoutes(server.app, server.pipeline, { clock, registry, limiter: server.limiter });
  // Meta lead ads Pages (M5-04): connect, pause, resume, reconnect, remove as asynchronous requests; the Page token only
  // in the secret store
  registerMetaPageRoutes(server.app, server.pipeline, {
    clock,
    registry,
    secrets: deps.secrets,
    metaReady: pages.metaReady,
  });
  // M16-04: a visit that comes with a form and is left out (broken, too large, no room) is counted, by a code only
  registerFormSubmissionRoute(server.app, server.pipeline, { clock, registry, metrics });
  // the public hosted form (M5-07): no token, the key and the Origin; the tenant from the key's form (router read).
  // Its own rate limiter (as the webhook receivers): rotating sources there cannot evict sign-in or pipeline buckets.
  // The platform's metrics count drops per form id and reason.
  // M15-L2 (PADR-106): refused and dropped lead attempts, counted in memory and written every 30 seconds; written once more on close
  const intake = createIntakeCounter({
    db,
    clock,
    registry,
    onError: (tenantId) =>
      log.warn('inbound.intake_count_failed', {
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'write_failed',
      }),
  });
  server.app.addHook('onClose', async () => intake.close());
  registerPublicFormRoutes(server.app, {
    db,
    log,
    clock,
    registry,
    limiter: new RateLimiter(clock, config.http.rateLimit),
    metrics,
    intake,
  });
  // the tracking script's settings (M16-04): no token, the website key and the Origin; the tenant from the key's website.
  // Its own rate limiter: a flood of page views cannot evict the forms', sign-in or pipeline buckets.
  // the incoming webhook (M16-05): no token, the public id selects the source and its secret proves the sender; the tenant
  // from the source (router read). Its own rate limiter: strangers and busy tools cannot evict other buckets.
  registerPublicLeadSourceRoutes(server.app, {
    db,
    log,
    clock,
    registry,
    limiter: new RateLimiter(clock, config.http.rateLimit),
    metrics,
    secrets: deps.secrets,
    intake,
  });
  registerPublicWebsiteRoutes(server.app, {
    db,
    log,
    clock,
    limiter: new RateLimiter(clock, config.http.rateLimit),
    trackingNames: async (tx) => keptTrackingNames(await loadTracking(tx)),
    // M15-S7: a website's own visitor id is kept only as a keyed fingerprint
    fingerprintKeys: keys,
  });
  registerMergeRoutes(server.app, server.pipeline, {
    clock,
    registry,
    // the Inquiry mover marks the referral report's old and new keys when credit moves, and emits the event
    // the Deal mover runs BEFORE the Inquiry mover: the Inquiry's move re-points each Deal's primary Contact through
    // the ON UPDATE CASCADE key, and the Deal mover bumps those Deals' versions (ETag, feed) while it can still find them
    mergeMovers: [
      companyMergeMover,
      dealMergeMover,
      makeInquiryMergeMover({ reporting, bus }),
      taskMergeMover,
      conversationMergeMover,
      contactTimeMergeMover,
      unmappedAnswerMergeMover,
    ],
  });
  registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
  // Saved views: a name and a filter spec only, run against each module's own list route at read time, so a
  // shared view always applies the viewer's own permissions and field visibility, never a cached result
  registerSavedViewRoutes(server.app, server.pipeline, {
    clock,
    permissions,
    schemas: SAVED_VIEW_SCHEMAS,
  });
  // a lead of an erased person creates nothing (PADR-042): the intake compares with the erasure fingerprints
  runtime.inbound.leads = {
    // the Page's default Location for its leads (M5-04; M5 exit demo D1)
    defaultLocation: pageDefaultLocation,
    resolve: pages.resolve,
    intake: createLeadIntake({ clock, bus, permissions, ...(keys ? { keys } : {}) }),
  };
  registerErasureRoutes(server.app, server.pipeline, {
    clock,
    registry,
    keys,
    hooks: [
      // M15-S7: first, while the leads and threads still hold the ids the unused website visits are found by
      siteVisitErasureHook(keys),
      companyErasureHook,
      inquiryErasureHook,
      // M16-11b: after the Inquiry module's part (it deletes the result seeds); waiting results stop, their ids go
      adResultErasureHook,
      taskErasureHook,
      conversationErasureHook,
      dealErasureHook,
      serviceRelationshipErasureHook(keys),
      contactTimeErasureHook,
      unmappedAnswerErasureHook,
      leadSourceTestErasureHook,
    ],
    messages: createMessageErasure(keys),
  });
  return { server, runtime, permissions };
}

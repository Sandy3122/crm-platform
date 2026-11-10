// Composition root for the API process: the one place that joins the platform and the feature modules (the
// platform never imports a module). Start, then stop cleanly on SIGTERM or SIGINT (rolling deploys send SIGTERM).

import {
  companyErasureHook,
  companyMergeMover,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../modules/company/index.ts';
import {
  registerContactGuards,
  registerContactKinds,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../modules/contact/index.ts';
import {
  conversationErasureHook,
  conversationMergeMover,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../modules/conversation/index.ts';
import {
  dealErasureHook,
  dealMergeMover,
  registerDealPermissions,
  registerDealRoutes,
} from '../modules/deal/index.ts';
import {
  inquiryErasureHook,
  makeInquiryMergeMover,
  registerInquiryKinds,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../modules/inquiry/index.ts';
import {
  registerTaskAutomation,
  registerTaskPermissions,
  registerTaskRoutes,
  taskErasureHook,
  taskMergeMover,
} from '../modules/task/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import { loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { buildServer } from '../platform/http/server.ts';
import { createLogger } from '../platform/log/index.ts';
import { platformPermissions } from '../platform/policy/index.ts';
import { fingerprintKeys } from '../platform/retention/index.ts';
import { buildRuntime } from '../platform/runtime/index.ts';
import { registerSavedViewRoutes, type SavedViewSchemas } from '../platform/views/index.ts';
import { inactivity } from './inquiry-config.ts';

// The one place that knows every module's view permission and built-in list-filter keys (platform never
// imports a module, so `platform/views` cannot build this itself). A key's value is 'id' (a UUID) or a fixed
// list of codes -- never free text (PADR-053:300). Contact, Company, Task, Deal and Conversation have no
// built-in list filters yet, only the `field_id` custom-field path every entity type gets.
const SAVED_VIEW_SCHEMAS: SavedViewSchemas = {
  contact: { viewPermission: 'contacts.view', keys: {} },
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
  conversation: { viewPermission: 'conversations.view', keys: {} },
};

const config = loadConfig();
const log = createLogger({ clock: systemClock }).with({ tenantId: 'platform', correlationId: 'api-process' });
const { registry, automation, bus, reporting } = buildRuntime(systemClock);
const db = new Database(config.db);
// module work kinds: the API enqueues them, the worker runs them
registerContactKinds(registry, db);
// ONE inactivity config (src/app/inquiry-config.ts) for the routes, the work kinds and the setup seeding
registerInquiryKinds(registry, { clock: systemClock, reporting, bus, inactivity });
// module guards a workflow may name when it is published (A4 (a)); the worker registers the same set
registerContactGuards(automation);
// module actions and their guards: the declaration (a workflow may name it at publish), the implementation and the
// guards contact_not_held and contact_marketing_allowed; the worker does the same
registerTaskAutomation(automation, { clock: systemClock, registry });
const permissions = registerDealPermissions(
  registerConversationPermissions(
    registerTaskPermissions(
      registerInquiryPermissions(
        registerCompanyPermissions(registerContactPermissions(platformPermissions())),
      ),
    ),
  ),
);
const server = buildServer({ db, config: config.http, log, registry, permissions });
registerContactRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
// later modules (notes) add their merge movers here
registerCompanyRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
// Inquiry commands emit business events (reporting, automations) and mark old rollup keys when an Inquiry moves
registerInquiryRoutes(server.app, server.pipeline, {
  clock: systemClock,
  registry,
  permissions,
  bus,
  reporting,
  inactivity,
});
registerTaskRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
// Conversations: no business events in M1 (no consumer yet); M4 wires the bus here with the channel logic
registerConversationRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
// Deals: no business events in M1 (no consumer yet). No subject validator is registered: no vertical owns a subject
// type yet (dental v1 has none, 05a:424), so subject links answer 404 subject_type_unknown until one does.
registerDealRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
registerMergeRoutes(server.app, server.pipeline, {
  clock: systemClock,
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
  ],
});
registerRetentionRoutes(server.app, server.pipeline, { clock: systemClock, registry });
// Saved views: a name and a filter spec only, run against each module's own list route at read time, so a
// shared view always applies the viewer's own permissions and field visibility, never a cached result
registerSavedViewRoutes(server.app, server.pipeline, {
  clock: systemClock,
  permissions,
  schemas: SAVED_VIEW_SCHEMAS,
});
const keys = config.retention.fingerprintRootKey
  ? fingerprintKeys(config.retention.fingerprintRootKey)
  : undefined;
registerErasureRoutes(server.app, server.pipeline, {
  clock: systemClock,
  registry,
  keys,
  hooks: [companyErasureHook, inquiryErasureHook, taskErasureHook, conversationErasureHook, dealErasureHook],
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
await server.listen();

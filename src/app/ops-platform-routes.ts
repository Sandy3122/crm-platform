// The operator console's Platform pages (M17-20 Settings and Maintenance, M17-21 E-mail; PADR-102). Contract:
// api/ops-openapi.yaml. Every route goes through the ops router's one permission point (src/platform/ops/policy.ts) and writes its
// activity-log row through src/platform/ops/activity.ts; the jobs are the SAME functions the terminal commands call
// (src/app/ops-maintenance.ts and the shared functions it names). Rules here:
//  * a platform app key is put into the secret store and never comes back: the answers carry "set / not set" and a date only;
//  * a preview (dry run) is logged as 'preview', a run as 'attempted' then its result; a refusal (unknown business, bad input)
//    is logged with its code;
//  * the e-mail lookup takes ONE whole address in the body (never in the URL), and the log row never holds it.
// Lives in src/app (the composition layer) because two jobs belong to modules (ad results, inquiries) that the platform may not
// import.
import type { FastifyRequest } from 'fastify';
import { AD_RESULT_STOP_REASONS, type AdResultStopReason } from '../modules/adresult/index.ts';
import {
  AI_AUTO_REPLY_PER_MINUTE_SETTING,
  AI_PLATFORM_SETTING,
  AI_PROVIDERS,
  type AiPlatformSwitches,
  type AiPlatformSwitchName,
  DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
  setAiPlatformSwitch,
} from '../platform/ai/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database, PlatformTx } from '../platform/db/index.ts';
import { OpsProblem, type OpsRoutes } from '../platform/http/ops/router.ts';
import { ProblemError } from '../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../platform/ids.ts';
import { deliveryCounts, lookupDeliveries, MailLookupRefused } from '../platform/mail/delivery.ts';
import { isPlainAddress, isSystemMailKind, SYSTEM_MAILS, systemMailText } from '../platform/mail/index.ts';
import {
  type OpsActor,
  recordOpsPreview,
  recordOpsRefusal,
  runLoggedAction,
  runPlatformAction,
} from '../platform/ops/index.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';
import { RestoreRefused } from '../platform/restore/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { clearIpAllowlistAsOperator } from '../platform/security/index.ts';
import { checkClientKey, InvalidJwkError } from '../platform/security/jwt.ts';
import {
  checkPlatformKeyValue,
  DEFAULT_INBOX_SEARCH_MIN_CHARS,
  DEFAULT_INBOX_SEARCH_WINDOW_DAYS,
  DEFAULT_MEDIA_LINK_FETCHES,
  DEFAULT_MEDIA_LINK_MINUTES,
  DEFAULT_SIGNUP_DAILY_CAP,
  inboxSearchLimits,
  isPlatformKeyName,
  PLATFORM_SETTINGS,
  type PlatformKeyName,
  platformKeyStates,
  readPlatformSetting,
  savePlatformKey,
  setPlatformSetting,
  setUniteHost,
  UNITE_ENVIRONMENTS,
  type UniteEnvironment,
  UniteHostRefused,
  type UniteHostResolver,
  uniteHostResolver,
} from '../platform/settings/index.ts';
import {
  adResultsStopRun,
  backfillRoleTemplatesRun,
  businessSwitches,
  clearErasedMessages,
  leadCheck,
  MaintenanceRefused,
  opsConfigView,
  renewFeedRun,
} from './ops-maintenance.ts';
import { OrphanRemovalStopped, secretOrphans } from './secret-orphans.ts';

export interface OpsPlatformDeps {
  /** the secret store; absent: keys cannot be saved and secret orphans not listed (503) */
  secrets?: SecretStore | undefined;
  catalogue: PermissionCatalogue;
  /** the identity HMAC key: the e-mail lookup hashes the typed address with it, as the delivery record does */
  hmacKey?: Buffer | undefined;
  fingerprintRootKey?: Buffer | undefined;
  /** the deployment's CRM_SIGNUP_DAILY_CAP (used while no owner has set one) */
  signupDailyCap: number;
  /** whether the deployment has its own setting for a platform key */
  keyInDeployment: (name: PlatformKeyName) => boolean;
  /** the non-secret deployment settings (src/app/ops-maintenance.ts opsConfigView) */
  configView: () => { name: string; value: string }[];
  /** the mail sender as an owner may see it: the From address, the server and its TLS mode; never the user or password */
  sender: { from: string; server: string; tls: string } | null;
  /**
   * M15-S2: the live Unite hosts (the API's own resolver, so a change applies on this process at once). Absent: one is made
   * here from `uniteServer`.
   */
  uniteHosts?: UniteHostResolver | undefined;
  /** the deployment's UNITE_SANDBOX_URL / UNITE_PRODUCTION_URL (config.unite) */
  uniteServer?: { sandboxUrl?: string | undefined; productionUrl?: string | undefined } | undefined;
  /**
   * M15-IX group C (PADR-110 points 2 and 8): the API's own AI switches, so a change applies on this process at once (the
   * workers read it again within 30 seconds). Absent: nothing to forget here.
   */
  aiSwitches?: AiPlatformSwitches | undefined;
}

/** The AI switch names of the console: the platform-wide one, then one per provider. */
const AI_SWITCH_NAMES: readonly AiPlatformSwitchName[] = ['platform', ...AI_PROVIDERS];

const reasonProps = {
  reason: { type: 'string', maxLength: 64 },
  ticket: { type: 'string', maxLength: 24 },
} as const;
const uuidParam = {
  type: 'object',
  required: ['businessId'],
  properties: { businessId: { type: 'string', maxLength: 64 } },
} as const;
const mode = { type: 'string', enum: ['preview', 'run'] } as const;

/** The short operator code the audit rows inside a business carry (never a name): `ops:` and the operator id. */
const operatorCode = (actor: OpsActor) => `ops:${actor.operatorId}`;
/** The ticket for those rows: the ticket when given, else the reason code (both are short codes). */
const ticketOf = (reason: string | null, ticket: string | null) => ticket ?? reason ?? 'none';

/**
 * A thrown job refusal becomes the console's 4xx: an unknown business 404, any other refusal 409 with the job's own code (logged
 * as a refusal by the activity helper, through the problem's refusal code).
 */
function toProblem(e: unknown): unknown {
  if (e instanceof MaintenanceRefused)
    return e.code === 'no_such_business'
      ? new OpsProblem('not_found')
      : new OpsProblem('conflict', { errors: [{ field: 'job', code: e.code }] });
  return e;
}

/** A job's answer that lists businesses, one of which failed (a `failed` flag or the outcome 'failed'). */
function someBusinessFailed(out: unknown): boolean {
  const list = (out as { businesses?: unknown } | null)?.businesses;
  return (
    Array.isArray(list) &&
    list.some(
      (b: { failed?: unknown; outcome?: unknown } | null) => b?.failed === true || b?.outcome === 'failed',
    )
  );
}

async function businessExists(db: Database, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  // the dispatcher role reads the tenant list (ids and states only), as existingTenantIds does
  const row = await db.withDispatcher(({ db: tx }) =>
    tx
      .selectFrom('platform.tenant')
      .select('id')
      .where('id', '=', id)
      .where('state', '!=', 'deleted')
      .executeTakeFirst(),
  );
  return row !== undefined;
}

/** The inbox search's bounds in force (M15-IX-5) with the built-in values and when an owner last changed them. */
async function inboxSearchView(tx: Parameters<typeof inboxSearchLimits>[0]) {
  const limits = await inboxSearchLimits(tx);
  const changed = await tx
    .selectFrom('platform.platform_setting')
    .select((eb) => eb.fn.max('changed_at').as('at'))
    .where('name', 'in', ['inbox_search_window_days', 'inbox_search_min_chars'])
    .executeTakeFirst();
  return {
    windowDays: limits.windowDays,
    minChars: limits.minChars,
    defaultWindowDays: DEFAULT_INBOX_SEARCH_WINDOW_DAYS,
    defaultMinChars: DEFAULT_INBOX_SEARCH_MIN_CHARS,
    changedAt: changed?.at ? new Date(changed.at).toISOString() : null,
  };
}

export function opsPlatformRoutes(p: OpsPlatformDeps): OpsRoutes {
  return (router) => {
    const { db, clock } = router.deps;
    /** a read of one business: unknown (or not a uuid) is 404 */
    const businessOf = async (req: FastifyRequest): Promise<string> => {
      const { businessId: id } = req.params as { businessId: string };
      if (!(await businessExists(db, id))) throw new OpsProblem('not_found');
      return id;
    };
    /** a job on one business: a malformed id is 404 before any log row; an unknown one is refused inside the job (logged) */
    const idOf = (req: FastifyRequest): string => {
      const { businessId: id } = req.params as { businessId: string };
      if (!isUuid(id)) throw new OpsProblem('not_found');
      return id;
    };
    const known = async (id: string): Promise<void> => {
      if (!(await businessExists(db, id))) throw new MaintenanceRefused('no_such_business');
    };
    /** a preview: computed, then one 'preview' row; a refusal while computing gets its refusal row instead */
    const preview = async <T>(
      actor: OpsActor,
      meta: Parameters<typeof recordOpsPreview>[3],
      fn: () => Promise<T>,
    ) => {
      let out: T;
      try {
        out = await fn();
      } catch (e) {
        const problem = toProblem(e);
        if (problem instanceof OpsProblem && problem.refusalCode)
          await recordOpsRefusal(db, clock, actor, meta, problem.refusalCode);
        throw problem;
      }
      await recordOpsPreview(db, clock, actor, meta);
      return out;
    };
    /**
     * a run: 'attempted', the job (its own transactions), then its result row; a job where some businesses failed is logged
     * 'failed' / 'incomplete'
     */
    const run = <T>(actor: OpsActor, meta: Parameters<typeof recordOpsPreview>[3], fn: () => Promise<T>) =>
      runLoggedAction(
        db,
        clock,
        actor,
        meta,
        () =>
          fn().catch((e: unknown) => {
            throw toProblem(e);
          }),
        someBusinessFailed,
      );

    // ---------------- M17-20 Settings ----------------

    const unite = p.uniteHosts ?? uniteHostResolver({ db, clock, server: p.uniteServer });

    /** the media link settings in force (no row = PADR-111's defaults) and when an owner last changed them */
    const mediaLinkView = async (tx: PlatformTx) => {
      const rows = await tx.db
        .selectFrom('platform.platform_setting')
        .select(['name', 'value_int', 'changed_at'])
        .where('name', 'in', ['media_link_minutes', 'media_link_fetches'])
        .execute();
      const of = (n: string) => rows.find((r) => r.name === n);
      const minutes = of('media_link_minutes');
      const fetches = of('media_link_fetches');
      const changed = [minutes?.changed_at, fetches?.changed_at].filter((d): d is Date => d instanceof Date);
      return {
        minutes: minutes?.value_int ?? DEFAULT_MEDIA_LINK_MINUTES,
        fetches: fetches?.value_int ?? DEFAULT_MEDIA_LINK_FETCHES,
        defaultMinutes: DEFAULT_MEDIA_LINK_MINUTES,
        defaultFetches: DEFAULT_MEDIA_LINK_FETCHES,
        changedAt:
          changed.length > 0 ? new Date(Math.max(...changed.map((d) => d.getTime()))).toISOString() : null,
      };
    };

    router.route('GET', '/platform/settings', 'settings.read', {}, async (_req, reply) => {
      // its own read (no nested transaction); a schema without the text column shows the server and built-in hosts
      const uniteHosts = await unite.view();
      const out = await db.withPlatform(async (tx) => {
        const row = await tx.db
          .selectFrom('platform.platform_setting')
          .select(['value_int', 'changed_at'])
          .where('name', '=', 'signup_daily_cap')
          .executeTakeFirst();
        return {
          signupDailyLimit: {
            value: row?.value_int ?? p.signupDailyCap,
            deploymentValue: p.signupDailyCap,
            changedAt: row ? row.changed_at.toISOString() : null,
          },
          keys: await platformKeyStates(tx, p.keyInDeployment),
          secretStore: p.secrets !== undefined,
          mediaLinks: await mediaLinkView(tx),
          inboxSearch: await inboxSearchView(tx.db),
        };
      });
      return reply.send({ ...out, uniteHosts });
    });

    // M15-IX group B (PADR-111 point 3): how long the one-time link a provider fetches a staff photo or file through lives, and
    // how many fetches it answers. Live: the next link minted uses it (no restart). Both values are written together.
    router.route<{ minutes: number; fetches: number; reason: string; ticket?: string }>(
      'PUT',
      '/platform/settings/media-links',
      'settings.change',
      {
        schema: {
          body: {
            type: 'object',
            required: ['minutes', 'fetches', 'reason'],
            additionalProperties: false,
            properties: {
              minutes: {
                type: 'integer',
                minimum: PLATFORM_SETTINGS.media_link_minutes.min,
                maximum: PLATFORM_SETTINGS.media_link_minutes.max,
              },
              fetches: {
                type: 'integer',
                minimum: PLATFORM_SETTINGS.media_link_fetches.min,
                maximum: PLATFORM_SETTINGS.media_link_fetches.max,
              },
              ...reasonProps,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const at = clock.now();
        await runPlatformAction(
          db,
          clock,
          ctx.actor,
          { action: 'settings.media_links', reasonCode: ctx.reason, ticket: ctx.ticket },
          async (tx) => {
            const operatorId = ctx.actor.operatorId;
            await setPlatformSetting(tx, {
              name: 'media_link_minutes',
              value: req.body.minutes,
              operatorId,
              at,
            });
            await setPlatformSetting(tx, {
              name: 'media_link_fetches',
              value: req.body.fetches,
              operatorId,
              at,
            });
          },
        );
        return reply.send(await db.withPlatform((tx) => mediaLinkView(tx)));
      },
    );

    // M15-IX-5 (PADR-109 point 6): the inbox search's message-text window and minimum length, live: the next search reads them
    router.route<{ windowDays: number; minChars: number; reason: string; ticket?: string }>(
      'PUT',
      '/platform/settings/inbox-search',
      'settings.change',
      {
        schema: {
          body: {
            type: 'object',
            required: ['windowDays', 'minChars', 'reason'],
            additionalProperties: false,
            properties: {
              windowDays: {
                type: 'integer',
                minimum: PLATFORM_SETTINGS.inbox_search_window_days.min,
                maximum: PLATFORM_SETTINGS.inbox_search_window_days.max,
              },
              minChars: {
                type: 'integer',
                minimum: PLATFORM_SETTINGS.inbox_search_min_chars.min,
                maximum: PLATFORM_SETTINGS.inbox_search_min_chars.max,
              },
              ...reasonProps,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const at = clock.now();
        await runPlatformAction(
          db,
          clock,
          ctx.actor,
          { action: 'settings.inbox_search', reasonCode: ctx.reason, ticket: ctx.ticket },
          async (tx) => {
            const operatorId = ctx.actor.operatorId;
            await setPlatformSetting(tx, {
              name: 'inbox_search_window_days',
              value: req.body.windowDays,
              operatorId,
              at,
            });
            await setPlatformSetting(tx, {
              name: 'inbox_search_min_chars',
              value: req.body.minChars,
              operatorId,
              at,
            });
          },
        );
        return reply.send(await db.withPlatform(({ db: tx }) => inboxSearchView(tx)));
      },
    );

    // M15-IX group C (PADR-110 points 2 and 8): the platform-wide AI kill switch and the switch of each provider, from
    // platform.platform_setting (no row = off). Applied live: this process forgets its cached value at once, the workers read it
    // again within 30 seconds, so a switch turned off stops AI calls and queued automatic replies within the minute.
    const aiView = async (tx: PlatformTx) => {
      const rows = await tx.db
        .selectFrom('platform.platform_setting')
        .select(['name', 'value_int', 'changed_at'])
        .where('name', 'in', [...Object.values(AI_PLATFORM_SETTING), AI_AUTO_REPLY_PER_MINUTE_SETTING])
        .execute();
      const of = (n: AiPlatformSwitchName) => rows.find((r) => r.name === AI_PLATFORM_SETTING[n]);
      const at = (n: AiPlatformSwitchName) => of(n)?.changed_at?.toISOString() ?? null;
      const perMinute = rows.find((r) => r.name === AI_AUTO_REPLY_PER_MINUTE_SETTING);
      return {
        autoReplyPerMinute: {
          value: perMinute?.value_int ?? DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
          defaultValue: DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
          min: PLATFORM_SETTINGS.ai_auto_reply_per_minute.min,
          max: PLATFORM_SETTINGS.ai_auto_reply_per_minute.max,
          changedAt: perMinute?.changed_at?.toISOString() ?? null,
        },
        platformEnabled: of('platform')?.value_int === 1,
        platformChangedAt: at('platform'),
        providers: AI_PROVIDERS.map((provider) => ({
          provider,
          enabled: of(provider)?.value_int === 1,
          changedAt: at(provider),
        })),
      };
    };

    router.route('GET', '/platform/ai', 'settings.read', {}, async (_req, reply) =>
      reply.send(await db.withPlatform((tx) => aiView(tx))),
    );

    router.route<{ on: boolean; reason: string; ticket?: string }>(
      'PUT',
      '/platform/ai/switches/:name',
      'settings.change',
      {
        schema: {
          params: {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string', maxLength: 32 } },
          },
          body: {
            type: 'object',
            required: ['on', 'reason'],
            additionalProperties: false,
            properties: { on: { type: 'boolean' }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const { name } = req.params as { name: string };
        if (!(AI_SWITCH_NAMES as readonly string[]).includes(name)) throw new OpsProblem('not_found');
        const at = clock.now();
        await runPlatformAction(
          db,
          clock,
          ctx.actor,
          { action: `settings.ai_${name}`, reasonCode: ctx.reason, ticket: ctx.ticket },
          (tx) =>
            setAiPlatformSwitch(tx, {
              name: name as AiPlatformSwitchName,
              on: req.body.on,
              operatorId: ctx.actor.operatorId,
              at,
            }),
        );
        p.aiSwitches?.invalidate();
        return reply.send(await db.withPlatform((tx) => aiView(tx)));
      },
    );

    // PADR-110 point 10: the automatic replies' vendor calls one business may make in a minute. Over it, a chat is handed to
    // staff with no model call. Applied live like the switches.
    router.route<{ value: number; reason: string; ticket?: string }>(
      'PUT',
      '/platform/ai/auto-reply-limit',
      'settings.change',
      {
        schema: {
          body: {
            type: 'object',
            required: ['value', 'reason'],
            additionalProperties: false,
            properties: {
              value: {
                type: 'integer',
                minimum: PLATFORM_SETTINGS.ai_auto_reply_per_minute.min,
                maximum: PLATFORM_SETTINGS.ai_auto_reply_per_minute.max,
              },
              ...reasonProps,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const at = clock.now();
        await runPlatformAction(
          db,
          clock,
          ctx.actor,
          { action: 'settings.ai_auto_reply_limit', reasonCode: ctx.reason, ticket: ctx.ticket },
          (tx) =>
            setPlatformSetting(tx, {
              name: 'ai_auto_reply_per_minute',
              value: req.body.value,
              operatorId: ctx.actor.operatorId,
              at,
            }),
        );
        p.aiSwitches?.invalidate();
        return reply.send(await db.withPlatform((tx) => aiView(tx)));
      },
    );

    // M15-S2: the Unite API host of one environment, live. An empty value clears the console value (the server setting, then
    // the built-in host, is used again). Only a Unite host over https is taken: a business's Unite keys are sent to it.
    router.route<{ value: string; reason: string; ticket?: string }>(
      'PUT',
      '/platform/settings/unite-hosts/:environment',
      'settings.change',
      {
        schema: {
          params: {
            type: 'object',
            required: ['environment'],
            properties: { environment: { type: 'string', maxLength: 16 } },
          },
          body: {
            type: 'object',
            required: ['value', 'reason'],
            additionalProperties: false,
            properties: { value: { type: 'string', maxLength: 300 }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const { environment } = req.params as { environment: string };
        if (!(UNITE_ENVIRONMENTS as readonly string[]).includes(environment))
          throw new OpsProblem('not_found');
        const env = environment as UniteEnvironment;
        const typed = req.body.value.trim();
        const at = clock.now();
        // one correlation id for the activity row and the log line, so an incident can join them
        const actor = { ...ctx.actor, correlationId: ctx.actor.correlationId ?? uuidv7() };
        const change = await runPlatformAction(
          db,
          clock,
          actor,
          { action: `settings.unite_${env}_url`, reasonCode: ctx.reason, ticket: ctx.ticket },
          async (tx) => {
            try {
              return await setUniteHost(tx, {
                environment: env,
                value: typed === '' ? null : typed,
                operatorId: ctx.actor.operatorId,
                at,
              });
            } catch (e) {
              // a refused host is logged as a refusal with the problem's code; the typed value is never logged
              if (e instanceof UniteHostRefused)
                throw new OpsProblem('validation_failed', { errors: [{ field: 'value', code: e.problem }] });
              throw e;
            }
          },
        );
        // after the commit: which host had the businesses' Unite keys, and from when (origins only, never personal data)
        router.deps.log.info('ops.unite_host_changed', {
          unite_environment: env,
          unite_old_origin: change.before ?? 'none',
          unite_new_origin: change.after ?? 'cleared',
          operator_id: actor.operatorId,
          ops_action_id: actor.correlationId,
        });
        unite.invalidate();
        return reply.send((await unite.view())[env]);
      },
    );

    router.route<{ value: number; reason: string }>(
      'PUT',
      '/platform/settings/signup-limit',
      'settings.change',
      {
        schema: {
          body: {
            type: 'object',
            required: ['value', 'reason'],
            additionalProperties: false,
            properties: { value: { type: 'integer', minimum: 0, maximum: 100000 }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const at = clock.now();
        await runPlatformAction(
          db,
          clock,
          ctx.actor,
          { action: 'settings.signup_limit', reasonCode: ctx.reason, ticket: ctx.ticket },
          (tx) =>
            setPlatformSetting(tx, {
              name: 'signup_daily_cap',
              value: req.body.value,
              operatorId: ctx.actor.operatorId,
              at,
            }),
        );
        const value = await db.withPlatform(({ db: tx }) => readPlatformSetting(tx, 'signup_daily_cap'));
        return reply.send({ value, deploymentValue: p.signupDailyCap, changedAt: at.toISOString() });
      },
    );

    router.route<{ value: string; reason: string }>(
      'PUT',
      '/platform/keys/:name',
      'platform_key.set',
      {
        schema: {
          params: {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string', maxLength: 64 } },
          },
          body: {
            type: 'object',
            required: ['value', 'reason'],
            additionalProperties: false,
            properties: { value: { type: 'string', maxLength: 4096 }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const { name } = req.params as { name: string };
        const meta = { action: 'platform_key.set', reasonCode: ctx.reason, ticket: ctx.ticket };
        const refuse = async (problem: OpsProblem): Promise<never> => {
          await runPlatformAction(db, clock, ctx.actor, meta, async () => {
            throw problem;
          }).catch(() => undefined);
          throw problem;
        };
        if (!isPlatformKeyName(name)) return refuse(new OpsProblem('not_found'));
        if (!checkPlatformKeyValue(name, req.body.value))
          return refuse(
            new OpsProblem('validation_failed', { errors: [{ field: 'value', code: 'format' }] }),
          );
        const store = p.secrets;
        if (!store) return refuse(new OpsProblem('unavailable', { retryAfterSeconds: 60 }));
        // the value goes to the store and nowhere else: the answer is the state only. The store is written after the row's
        // own transaction (savePlatformKey), so the log is 'attempted' then its result
        const state = await runLoggedAction(db, clock, ctx.actor, meta, () =>
          savePlatformKey(db, store, {
            name,
            value: req.body.value,
            operatorId: ctx.actor.operatorId,
            at: clock.now(),
          }),
        );
        return reply.send(state);
      },
    );

    router.route(
      'GET',
      '/businesses/:businessId/switches',
      'business.read',
      { schema: { params: uuidParam } },
      async (req, reply) => {
        const id = await businessOf(req);
        return reply.send(await businessSwitches(db, clock, id));
      },
    );

    // ---------------- M17-20 Maintenance ----------------

    router.route('GET', '/platform/config', 'maintenance.read', {}, async (_req, reply) =>
      reply.send({ settings: p.configView() }),
    );

    type Who = { mode: 'preview' | 'run'; reason: string; ticket?: string };
    const whoBody = (extra: Record<string, unknown> = {}, required: string[] = []) => ({
      type: 'object',
      required: ['mode', 'reason', ...required],
      additionalProperties: false,
      properties: { mode, ...reasonProps, ...extra },
    });

    router.route<Who & { businessId: string; deleteCount?: number }>(
      'POST',
      '/platform/maintenance/secret-orphans',
      'maintenance.run',
      {
        schema: {
          body: whoBody(
            {
              businessId: { type: 'string', maxLength: 64 },
              deleteCount: { type: 'integer', minimum: 0, maximum: 100000 },
            },
            ['businessId'],
          ),
        },
      },
      async (req, reply, ctx) => {
        const businessId = req.body.businessId;
        const meta = {
          action: 'maintenance.secret_orphans',
          businessId: isUuid(businessId) ? businessId : null,
          reasonCode: ctx.reason,
          ticket: ctx.ticket,
        };
        const store = p.secrets;
        const job = async () => {
          if (!(await businessExists(db, businessId))) throw new MaintenanceRefused('no_such_business');
          if (!store) throw new MaintenanceRefused('no_secret_store');
          if (req.body.mode === 'run' && req.body.deleteCount === undefined)
            throw new OpsProblem('validation_failed', {
              errors: [{ field: 'deleteCount', code: 'required' }],
            });
          let r: Awaited<ReturnType<typeof secretOrphans>>;
          try {
            r = await secretOrphans(
              { db, secrets: store, clock },
              {
                tenantId: businessId,
                operator: operatorCode(ctx.actor),
                ticket: ticketOf(ctx.reason, ctx.ticket),
                correlationId: ctx.actor.correlationId ?? businessId,
                ...(req.body.mode === 'run' ? { deleteCount: req.body.deleteCount } : {}),
              },
            );
          } catch (e) {
            if (e instanceof OrphanRemovalStopped) throw new MaintenanceRefused('stopped_half_way');
            throw e;
          }
          if (r.outcome === 'refused') throw new MaintenanceRefused(r.reason);
          return {
            outcome: r.outcome,
            removable: r.removable.map((o) => ({ purpose: o.purpose, createdAt: o.createdAt.toISOString() })),
            unknownPurpose: r.unknownPurpose,
            keptUnknownDay: r.keptUnknownDay,
            deleted: r.deleted,
          };
        };
        return reply.send(
          req.body.mode === 'run' ? await run(ctx.actor, meta, job) : await preview(ctx.actor, meta, job),
        );
      },
    );

    router.route<Who>(
      'POST',
      '/platform/maintenance/clear-erased-messages',
      'maintenance.run',
      { schema: { body: whoBody() } },
      async (req, reply, ctx) => {
        const meta = {
          action: 'maintenance.clear_erased_messages',
          reasonCode: ctx.reason,
          ticket: ctx.ticket,
        };
        const job = async () => {
          const results = await clearErasedMessages(
            { db, clock, fingerprintRootKey: p.fingerprintRootKey },
            {
              dryRun: req.body.mode === 'preview',
              operator: operatorCode(ctx.actor),
              ticket: ticketOf(ctx.reason, ctx.ticket),
              correlationId: ctx.actor.correlationId ?? uuidv7(),
            },
          );
          return {
            businesses: results.map((r) => ({
              businessId: r.tenantId,
              rawMessages: r.rawMessages,
              queuedMessages: r.queuedMessages,
              failed: r.error !== undefined,
            })),
          };
        };
        return reply.send(
          req.body.mode === 'run' ? await run(ctx.actor, meta, job) : await preview(ctx.actor, meta, job),
        );
      },
    );

    router.route<Who>(
      'POST',
      '/platform/maintenance/backfill-role-templates',
      'maintenance.run',
      { schema: { body: whoBody() } },
      async (req, reply, ctx) => {
        const meta = {
          action: 'maintenance.backfill_role_templates',
          reasonCode: ctx.reason,
          ticket: ctx.ticket,
        };
        const job = async () => {
          const results = await backfillRoleTemplatesRun(db, p.catalogue, {
            dryRun: req.body.mode === 'preview',
            operator: operatorCode(ctx.actor),
            ticket: ticketOf(ctx.reason, ctx.ticket),
            correlationId: ctx.actor.correlationId ?? uuidv7(),
          });
          return {
            businesses: results.map((r) => ({
              businessId: r.tenantId,
              created: r.created.length,
              toppedUp: r.toppedUp.length,
              differs: r.differs.length,
              skipped: r.skipped === 'in_maintenance',
              failed: r.error !== undefined,
            })),
          };
        };
        return reply.send(
          req.body.mode === 'run' ? await run(ctx.actor, meta, job) : await preview(ctx.actor, meta, job),
        );
      },
    );

    const renewFeed = async (
      ctx: { actor: OpsActor; reason: string | null; ticket: string | null },
      m: Who['mode'],
      tenantId?: string,
    ) => {
      const meta = {
        action: 'maintenance.renew_feed',
        businessId: tenantId ?? null,
        reasonCode: ctx.reason,
        ticket: ctx.ticket,
      };
      const job = async () => {
        if (tenantId) await known(tenantId);
        const r = await renewFeedRun(db, {
          ...(tenantId ? { tenantId } : {}),
          dryRun: m === 'preview',
          operator: operatorCode(ctx.actor),
          ticket: ticketOf(ctx.reason, ctx.ticket),
          correlationId: ctx.actor.correlationId ?? uuidv7(),
        });
        return {
          count: r.count,
          businesses: r.results.map((x) => ({ businessId: x.tenantId, failed: x.error !== undefined })),
        };
      };
      return m === 'run' ? run(ctx.actor, meta, job) : preview(ctx.actor, meta, job);
    };
    router.route<Who>(
      'POST',
      '/platform/maintenance/renew-feed',
      'maintenance.run',
      { schema: { body: whoBody() } },
      async (req, reply, ctx) => reply.send(await renewFeed(ctx, req.body.mode)),
    );
    router.route<Who>(
      'POST',
      '/businesses/:businessId/maintenance/renew-feed',
      'business.connections',
      { schema: { params: uuidParam, body: whoBody() } },
      async (req, reply, ctx) => reply.send(await renewFeed(ctx, req.body.mode, idOf(req))),
    );

    type StopBody = {
      mode: 'preview' | 'stop' | 'resume';
      platform: 'meta' | 'google';
      stopReason: AdResultStopReason;
      reason: string;
      ticket?: string;
    };
    const stopBody = {
      type: 'object',
      required: ['mode', 'platform', 'stopReason', 'reason'],
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['preview', 'stop', 'resume'] },
        platform: { type: 'string', enum: ['meta', 'google'] },
        stopReason: { type: 'string', enum: [...AD_RESULT_STOP_REASONS] },
        ...reasonProps,
      },
    };
    const adResults = async (
      ctx: { actor: OpsActor; reason: string | null; ticket: string | null },
      b: StopBody,
      tenantId?: string,
    ) => {
      const meta = {
        action: 'maintenance.ad_results_stop',
        businessId: tenantId ?? null,
        reasonCode: ctx.reason,
        ticket: ctx.ticket,
      };
      const job = async () => ({
        businesses: await (tenantId ? known(tenantId) : Promise.resolve()).then(() =>
          adResultsStopRun(db, clock, {
            platform: b.platform,
            reason: b.stopReason,
            operator: operatorCode(ctx.actor),
            correlationId: ctx.actor.correlationId ?? uuidv7(),
            ...(tenantId ? { tenantId } : {}),
            mode: b.mode,
          }),
        ),
      });
      return b.mode === 'preview' ? preview(ctx.actor, meta, job) : run(ctx.actor, meta, job);
    };
    router.route<StopBody>(
      'POST',
      '/platform/maintenance/ad-results-stop',
      'maintenance.run',
      { schema: { body: stopBody } },
      async (req, reply, ctx) => reply.send(await adResults(ctx, req.body)),
    );
    router.route<StopBody>(
      'POST',
      '/businesses/:businessId/maintenance/ad-results-stop',
      'business.connections',
      { schema: { params: uuidParam, body: stopBody } },
      async (req, reply, ctx) => reply.send(await adResults(ctx, req.body, idOf(req))),
    );

    router.route<{ reason: string; ticket?: string }>(
      'POST',
      '/businesses/:businessId/maintenance/lead-check',
      'business.connections',
      {
        schema: {
          params: uuidParam,
          body: {
            type: 'object',
            required: ['reason'],
            additionalProperties: false,
            properties: reasonProps,
          },
        },
      },
      async (req, reply, ctx) => {
        const id = idOf(req);
        const meta = {
          action: 'maintenance.lead_check',
          businessId: id,
          reasonCode: ctx.reason,
          ticket: ctx.ticket,
        };
        const out = await preview(ctx.actor, meta, async () => {
          await known(id);
          const r = await leadCheck(db, id).catch((e: unknown) => {
            if (e instanceof RestoreRefused) throw new MaintenanceRefused(e.code);
            throw e;
          });
          return {
            moved: r.notHere !== null,
            openedAt: r.notHere?.openedAt.toISOString() ?? null,
            pagesWaiting: r.notHere?.waiting.length ?? 0,
            missing: (r.notHere?.missing ?? []).map((l) => ({
              id: l.id,
              receivedAt: l.receivedAt.toISOString(),
            })),
            openBefore: r.openUntil?.openBefore.toISOString() ?? null,
          };
        });
        return reply.send(out);
      },
    );

    router.route<Who>(
      'POST',
      '/businesses/:businessId/maintenance/clear-ip-allowlist',
      'staff.ip_allowlist_clear',
      { schema: { params: uuidParam, body: whoBody() } },
      async (req, reply, ctx) => {
        const id = idOf(req);
        const meta = {
          action: 'maintenance.clear_ip_allowlist',
          businessId: id,
          reasonCode: ctx.reason,
          ticket: ctx.ticket,
        };
        const job = async () => {
          const r = await clearIpAllowlistAsOperator(db, {
            tenantId: id,
            operator: operatorCode(ctx.actor),
            ticket: ticketOf(ctx.reason, ctx.ticket),
            correlationId: ctx.actor.correlationId ?? uuidv7(),
            dryRun: req.body.mode === 'preview',
          });
          if (!r.tenantFound) throw new MaintenanceRefused('no_such_business');
          return { entries: r.entries, removed: r.removed, state: r.state };
        };
        return reply.send(
          req.body.mode === 'run' ? await run(ctx.actor, meta, job) : await preview(ctx.actor, meta, job),
        );
      },
    );

    // register-client: the console checks a partner's public key with the same server check the client registration uses;
    // registering it stays the business administrator's own step (M12-18: their sign-in and second factor, PADR-023)
    router.route<{ publicJwk: Record<string, unknown>; reason: string; ticket?: string }>(
      'POST',
      '/platform/maintenance/partner-key-check',
      'partner_key.check',
      {
        schema: {
          body: {
            type: 'object',
            required: ['publicJwk', 'reason'],
            additionalProperties: false,
            properties: { publicJwk: { type: 'object', maxProperties: 20 }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const meta = { action: 'maintenance.partner_key_check', reasonCode: ctx.reason, ticket: ctx.ticket };
        const out = await preview(ctx.actor, meta, async () => {
          try {
            const k = await checkClientKey(req.body.publicJwk);
            return { usable: true, algorithm: k.alg, thumbprint: k.thumbprint };
          } catch (e) {
            if (e instanceof InvalidJwkError) return { usable: false, algorithm: null, thumbprint: null };
            throw e;
          }
        });
        return reply.send(out);
      },
    );

    // ---------------- M17-21 E-mail ----------------

    router.route('GET', '/platform/email', 'email.read', {}, async (_req, reply) =>
      reply.send({
        sender: p.sender,
        mails: SYSTEM_MAILS.map((m) => ({ kind: m.kind, group: m.group })),
      }),
    );

    router.route(
      'GET',
      '/platform/email/mails/:kind',
      'email.read',
      {
        schema: {
          params: {
            type: 'object',
            required: ['kind'],
            properties: { kind: { type: 'string', maxLength: 64 } },
          },
        },
      },
      async (req, reply) => {
        const { kind } = req.params as { kind: string };
        const entry = isSystemMailKind(kind) ? SYSTEM_MAILS.find((m) => m.kind === kind) : undefined;
        if (!entry) throw new OpsProblem('not_found');
        // made-up sample values only (code 123456, example.test links): never a real person's mail
        const { subject, text } = systemMailText(entry.sample);
        return reply.send({ kind, group: entry.group, subject, text });
      },
    );

    router.route<{ to: string; reason: string; ticket?: string }>(
      'POST',
      '/platform/email/test-send',
      'email.test_send',
      {
        schema: {
          body: {
            type: 'object',
            required: ['to', 'reason'],
            additionalProperties: false,
            properties: { to: { type: 'string', maxLength: 254 }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const to = req.body.to.normalize('NFKC').trim().toLowerCase();
        // the log row never holds the address: codes and ids only
        const meta = { action: 'email.test_send', reasonCode: ctx.reason, ticket: ctx.ticket };
        await runLoggedAction(db, clock, ctx.actor, meta, async () => {
          if (!isPlainAddress(to))
            throw new OpsProblem('validation_failed', { errors: [{ field: 'to', code: 'format' }] });
          try {
            await router.deps.mailer.sendTestMessage({ to, at: clock.now() });
          } catch {
            throw new OpsProblem('unavailable', { retryAfterSeconds: 60 });
          }
        });
        return reply.code(202).send({ sent: true });
      },
    );

    router.route(
      'GET',
      '/platform/email/deliveries',
      'email.read',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: { days: { type: 'integer', minimum: 1, maximum: 90 } },
          },
        },
      },
      async (req, reply) => {
        const days = (req.query as { days?: number }).days ?? 7;
        return reply.send(await db.withPlatform((tx) => deliveryCounts(tx, { now: clock.now(), days })));
      },
    );

    router.route<{ address: string; reason: string; ticket?: string }>(
      'POST',
      '/platform/email/lookup',
      'email.lookup',
      {
        schema: {
          body: {
            type: 'object',
            required: ['address', 'reason'],
            additionalProperties: false,
            properties: { address: { type: 'string', maxLength: 254 }, ...reasonProps },
          },
        },
      },
      async (req, reply, ctx) => {
        const key = p.hmacKey;
        // the log row never holds the address
        const meta = { action: 'email.lookup', reasonCode: ctx.reason, ticket: ctx.ticket };
        const deliveries = await runLoggedAction(db, clock, ctx.actor, meta, async () => {
          if (!key) throw new OpsProblem('unavailable', { retryAfterSeconds: 60 });
          // a small budget per operator (logged as a refusal when spent)
          try {
            router.deps.limiter.opsMailLookup(ctx.actor.operatorId);
          } catch (e) {
            if (e instanceof ProblemError && e.code === 'rate_limited')
              throw new OpsProblem('rate_limited', { retryAfterSeconds: e.retryAfterSeconds ?? 60 });
            throw e;
          }
          try {
            return await db.withPlatform((tx) => lookupDeliveries(tx, key, req.body.address));
          } catch (e) {
            if (e instanceof MailLookupRefused)
              throw new OpsProblem('validation_failed', {
                errors: [{ field: 'address', code: 'whole_address' }],
              });
            throw e;
          }
        });
        return reply.send({ deliveries });
      },
    );
  };
}

/** The Platform pages' dependencies from this deployment's configuration (the composition root and the tests use it). */
export function opsPlatformDepsOf(
  config: Config,
  secrets: SecretStore | undefined,
  catalogue: PermissionCatalogue,
  uniteHosts?: UniteHostResolver,
  aiSwitches?: AiPlatformSwitches,
): OpsPlatformDeps {
  const inDeployment: Record<PlatformKeyName, boolean> = {
    meta_app_secret: config.meta !== undefined,
    meta_verify_token: config.meta !== undefined,
    google_oauth_client_secret: config.googleOAuth !== undefined,
    webhook_park_key: config.http.webhookParkKey !== undefined,
    smtp_password: config.smtp !== undefined,
  };
  return {
    secrets,
    catalogue,
    hmacKey: config.identity?.hmacKey,
    fingerprintRootKey: config.retention.fingerprintRootKey,
    signupDailyCap: config.signup?.dailyCap ?? DEFAULT_SIGNUP_DAILY_CAP,
    keyInDeployment: (name) => inDeployment[name],
    configView: () => opsConfigView(config),
    sender: config.smtp
      ? { from: config.smtp.from, server: `${config.smtp.host}:${config.smtp.port}`, tls: config.smtp.tls }
      : null,
    uniteServer: config.unite,
    ...(uniteHosts ? { uniteHosts } : {}),
    ...(aiSwitches ? { aiSwitches } : {}),
  };
}

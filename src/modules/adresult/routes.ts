// M16-12b part 1 (outline m16-12b1 with its DECIDED block): the routes behind the screens "Connections", "What is sent" and "Log".
//
//   registerAdResultRoutes(app, pipeline, deps: AdResultRouteDeps { clock, secrets?: SecretStore, sendingAvailable?: (platform) => boolean })
//   The platform answer has `sending_available` (false until a sender is registered; then warning `sending_not_available`).
//   permissions.ts: AD_RESULTS_MANAGE = 'ad_results.manage', AD_RESULTS_VIEW = 'ad_results.view' (whole business only)
//   GET    /v1/ad-results/platforms                         view     200 { data: [platform answer] }
//   PATCH  /v1/ad-results/platforms/:platform                manage   If-Match "<setting version>"; switching a hash ON is a
//          person's with a fresh second factor (as going live); body { mode?: off|test,
//          automation_stages?, send_phone_hash?, send_email_hash?, send_website_leads?, locations?: [{ location_id, enabled }] }
//          200 platform answer + ETag
//   POST   /v1/ad-results/platforms/:platform/go-live        manage   person only, fresh second factor; If-Match; { confirmed: true }
//   GET    /v1/ad-results/rules?platform=                    view     200 { data: [rule] }
//   POST   /v1/ad-results/rules                              manage   201 rule + ETag "<version>"
//   PATCH  /v1/ad-results/rules/:id                          manage   If-Match
//   DELETE /v1/ad-results/rules/:id                          manage   If-Match   200 { id }
//   GET    /v1/ad-results?platform=&state=&reason=&cursor=&limit=   view   200 { data: [log row], next_cursor }; a row has
//          `before_live` (the platform is live and the result is from before it went live) and `next_attempt_at` (waiting rows only)
//   POST   /v1/ad-results/:id/send-again                     manage   200 { id, state, can_send_again } (nothing a right shapes);
//          400 field `state` code not_refused | too_old | restored | not_live | before_live | switched_off | not_connected (restored and
//          before_live by the sender's own rules, checks.ts `beforeRestore` / `beforeLive`; the log's can_send_again uses them too)
//   GET /v1/ad-results/platforms also sends `Allow`: `GET, PATCH` with ad_results.manage, else `GET` (M16-13a part 2).
//   PUT    /v1/ad-results/connections/meta/:purpose          manage   person only, fresh second factor; If-Match "<version>" of the
//          connection people see (active, or needs_token: entering the token again is this Swap) on a Swap, none on the first
//          Connect; body { account_id, wa_account_id?, token }   200 connection + ETag + warnings; a connection has
//          `connected_at`; 412 `connection: connect_ended` when the clean-up or another Connect ended this one meanwhile
//          M16-13a part 2: after the checks and BEFORE anything is stored, the token is checked with Meta once (deps.checkMetaToken,
//          outside every transaction): `token_refused` stores nothing, 400 field `token` code `refused_by_meta`; `unchecked` and
//          `unavailable` save it with health_code `not_checked` and warning `token_not_checked`; `connected` as before (purpose
//          `whatsapp`: every answer but `token_refused` is `not_checked`, that kind of token was never proved). Absent
//          checker (development, tests without one): no check, as before. Warning `test_dataset_is_live` when Meta's test and
//          results connections name one dataset (also a platform warning).
//   POST   /v1/ad-results/connections/google/sign-in      manage   person only, fresh second factor; If-Match "<version>" when a
//          Google connection is shown (a Swap: other numbers or Reconnect), none on the first; body { account_id,
//          login_account_id? } (10 digits each, spaces and dashes allowed). No Idempotency-Key (it makes nothing lasting; the
//          address holds the state, which no store may keep). 200 { address } + the short cookie __Host-crm_google_pkce (the
//          verifier). No Google client on this system: 400 field `platform` code `not_available` (M16-14a part 2).
//   GET    /oauth/google/callback?code&state | ?error          Google's return (outside /v1; the pipeline reads the session
//          cookie on any path, SameSite=Lax lets it come along on this top-level GET). Always 303 to
//          /ads/connections?google=connected|cancelled|failed, no-store, no-referrer, the PKCE cookie cleared; the same `failed`
//          for a forged, used, expired, other-business or other-session answer. The code, the state and the verifier are in no
//          log, audit row, error or address of ours. Every pass of the return takes the shared lifecycle lock first; the swap
//          replaces only the connection the start saw at that version (sign-in row, 000097), else `failed` and the stored token
//          goes at once. The second factor is asked at the start only (accepted: one session, 10 minutes).
//   DELETE /v1/ad-results/connections/:id                    manage   person only, fresh second factor; If-Match
//          200 { removed, results_ended, mode } (the mode after it; Meta's `results` removed in test mode leaves test on)
//   Platform warnings: `no_connection_main` / `no_connection_whatsapp` when a switched-on rule of that way has no connection to
//   send over in the mode (main: results, or Meta's test one in test mode); `no_rule` when the platform is on and no rule is
//   switched on; `whatsapp_after_restore` (Meta) for 30 days after a restore or move in, when WhatsApp is connected or has a
//   switched-on rule; `google_sign_in_not_available` (Google) when this system has no Google client. Rule warnings: `target_looks_contact` never for Google or a target of digits alone;
//   `whatsapp_event_not_named` for an older stored Meta WhatsApp rule outside lead_received and stage_entered (a new or changed one is
//   refused: `event`/`whatsapp_not_possible`, M16-13b); `whatsapp_no_test` in test mode with a WhatsApp rule on.
//
// Every write needs an Idempotency-Key and is refused while the business is suspended or in maintenance (as webhooks). Errors:
// 400 bad_request { errors: [{ field, code }] }, 403, 404 (another business's record too), 412, 428, 503 database_unavailable (no
// secret store). No new Problem code. A warning never blocks; the platform, rule and connection answers carry `warnings`.
// Who: a person or a service client with the right reads and changes rules and settings. Connect, Swap, Disconnect and Go live
// are a signed-in person's with a fresh second factor (a client gets 403): stricter than webhooks (PADR-043), see stepUp.
// Never in an answer, a log line or the audit: the token, its secret reference, an event id, a request id, a click id, a platform's
// lead id or message, a name, phone or e-mail. The body of the PUT is not logged.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  Concealed,
  type GoogleAdsRead,
  type GoogleOAuthClient,
  type MetaTokenCheck,
} from '../../platform/adresults/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { freshFactor } from '../../platform/identity/service-client.ts';
import { isUuid } from '../../platform/ids.ts';
import type { SecretRef, SecretStore } from '../../platform/secrets/index.ts';
import { connectStandingIn } from '../../platform/tenancy/connect-guard.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { lifecycleLock } from '../../platform/tenancy/lifecycle-lock.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  type AdConnection,
  AdConnectionNotStored,
  type AdConnectionPurpose,
  activateAdConnection,
  adConnectionMovedOn,
  type ConnectionRun,
  currentAdConnection,
  endAdConnectionBeingMade,
  forgetAdConnectionSecrets,
  getAdConnection,
  listAdConnections,
  removeAdConnection,
  reserveAdConnection,
  setAdConnectionHealth,
  storeAdConnectionToken,
  typedAdId,
} from './connections.ts';
import { registerGoogleListRoutes } from './google-list-routes.ts';
import type { GoogleListsQuota } from './google-lists-quota.ts';
import {
  beginGooglePick,
  endGooglePicks,
  endOpenPicksIn,
  newPickRef,
  removePickSecrets,
  storeGooglePickToken,
} from './google-pick.ts';
import {
  finishGoogleSignIn,
  GOOGLE_SIGN_IN_MS,
  signInHash,
  startGoogleSignIn,
  useGoogleSignIn,
} from './google-sign-in.ts';
import { type AdResultLogRow, adResultLogRow, listAdResultLog } from './log.ts';
import { AD_RESULTS_MANAGE as MANAGE, AD_RESULTS_VIEW as VIEW } from './permissions.ts';
import { sendAdResultAgain } from './resend.ts';
import {
  type AdRule,
  type AdRuleInput,
  type AdRulePatch,
  createAdRule,
  getAdRule,
  listAdRules,
  removeAdRule,
  updateAdRule,
} from './rules.ts';
import {
  type AdResultSetting,
  changeAdResultSetting,
  getAdResultSetting,
  goLiveAdResults,
  listAdResultLocations,
  lockAdResultSettingRow,
} from './settings.ts';
import { AD_PLATFORMS, type AdPlatform, type AdResultCtx, type AdResultWake, isAdPlatform } from './types.ts';
import { connectWarnings, platformWarnings, ruleWarnings } from './warnings.ts';

const BASE = '/v1/ad-results';

export interface AdResultRouteDeps {
  clock: Clock;
  /**
   * Whether this system can send to a platform at all (a sender is registered). Absent: false, as in production until M16-13a /
   * 14a; going live then warns `sending_not_available` (results wait and end too_old).
   */
  sendingAvailable?: ((platform: AdPlatform) => boolean) | undefined;
  /** starts the sender after Connect, Swap, a mode or "Send again" (sender.ts `adResultWakeOf`); absent: the hourly check does */
  wake?: AdResultWake | undefined;
  /** where connection tokens are kept; absent = a Connect or Swap answers 503 database_unavailable */
  secrets?: SecretStore | undefined;
  /**
   * M16-13a part 2: Meta's token check (platform/adresults `checkMetaToken`; production only, a fake in tests). Called once per
   * Connect or Swap, after the checks and before anything is stored, with no transaction open. Absent: no check.
   */
  checkMetaToken?: ((o: { datasetId: string; token: string }) => Promise<MetaTokenCheck>) | undefined;
  /**
   * M16-14a part 2: the Google sign-in client (platform/adresults `createGoogleOAuthClient`), only when the OAuth client and the
   * public address are configured. Absent: the sign-in answers 400 `platform` / `not_available` and Google's platform answer
   * warns `google_sign_in_not_available`.
   */
  google?: Pick<GoogleOAuthClient, 'start' | 'exchange' | 'refresh'> | undefined;
  /**
   * M16-14c: "Pick from a list", only when config `googleAdsLists` is on (Google approved the wider access) AND `google` is set.
   * Absent: nothing of it exists (the list routes 404, `wider` is refused) and typing the numbers works as before.
   */
  googleLists?: { read: GoogleAdsRead; quota: GoogleListsQuota; registry: WorkRegistry } | undefined;
}

/** Where Google sends the person back (outside /v1: it is an address of the browser, not of the API). */
export const GOOGLE_CALLBACK_PATH = '/oauth/google/callback';
/** The verifier of a sign-in, for its 10 minutes; `__Host-`: this host only, Secure, Path=/; Lax: Google's return is a top-level GET */
const PKCE_COOKIE = '__Host-crm_google_pkce';
const PKCE_ATTRS = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const GOOGLE_SIGN_IN_SECONDS = GOOGLE_SIGN_IN_MS / 1000;
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** A code and a state as they may come back: printable ASCII without spaces (never read further than that) */
const PRINTABLE = /^[\x21-\x7e]{1,2048}$/;
const readCookie = (header: string | undefined, name: string): string | undefined => {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
};

// ---- schemas ------------------------------------------------------------------------------------------------------

const NOTHING = { not: {} } as const;
const S = { type: 'string' } as const;
const NS = { type: ['string', 'null'] } as const;
const B = { type: 'boolean' } as const;
const I = { type: 'integer' } as const;
const WARNINGS = { type: 'array', items: S } as const;
const UUID = {
  type: 'string',
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
} as const;
const UUID_OR_NULL = { anyOf: [UUID, { type: 'null' }] } as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;

const CONNECTION_FIELDS = {
  id: S,
  platform: S,
  purpose: S,
  account_id: S,
  wa_account_id: NS,
  status: S,
  health: S,
  health_code: NS,
  health_changed_at: NS,
  connected_at: S,
  token_set: B,
  version: I,
};
const connectionSchema = obj(CONNECTION_FIELDS);
const platformSchema = obj({
  platform: S,
  mode: S,
  live_since: NS,
  test_since: NS,
  automation_stages: B,
  send_phone_hash: B,
  send_email_hash: B,
  send_website_leads: B,
  version: I,
  locations: { type: 'array', items: obj({ location_id: S, enabled: B, changed_at: NS }) },
  waiting: I,
  checking: I,
  connections: { type: 'array', items: connectionSchema },
  sending_available: B,
  warnings: WARNINGS,
});
const ruleSchema = obj({
  id: S,
  platform: S,
  channel: S,
  location_id: NS,
  event: S,
  stage_id: NS,
  target: S,
  wait_minutes: I,
  value_mode: S,
  value_amount: NS,
  value_field_id: NS,
  currency: NS,
  enabled: B,
  on_since: NS,
  in_force: B,
  version: I,
  warnings: WARNINGS,
  created_at: S,
  updated_at: S,
});
const logSchemaFields = obj({
  id: S,
  platform: S,
  channel: S,
  event: S,
  stage_id: NS,
  target: S,
  state: S,
  reason: NS,
  provider_code: NS,
  attempts: I,
  occurred_at: S,
  created_at: S,
  finished_at: NS,
  next_attempt_at: NS,
  before_live: B,
  lead_id: NS,
  value_sent: NS,
  currency_sent: NS,
  can_send_again: B,
});
// M15-DEL3 (PADR-107): only on a result whose stage was deleted: its name, shown as "<stage_label> (deleted)"
const logSchema = {
  ...logSchemaFields,
  properties: { ...logSchemaFields.properties, stage_label: S, stage_deleted: B },
} as const;
const RULE_FIELDS_IN = {
  channel: { type: 'string', enum: ['main', 'whatsapp'] },
  event: S,
  stage_id: UUID_OR_NULL,
  location_id: UUID_OR_NULL,
  target: { type: 'string', maxLength: 400 },
  wait_minutes: I,
  value_mode: S,
  value_amount: { type: ['string', 'number', 'null'] },
  value_field_id: UUID_OR_NULL,
  currency: NS,
  enabled: B,
} as const;

// ---- answers ------------------------------------------------------------------------------------------------------

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const etag = (version: number) => `"${version}"`;

const presentConnection = (c: AdConnection) => ({
  id: c.id,
  platform: c.platform,
  purpose: c.purpose,
  account_id: c.accountId,
  wa_account_id: c.waAccountId,
  status: c.status,
  health: c.health,
  health_code: c.healthCode,
  health_changed_at: iso(c.healthChangedAt),
  // the row is made when the token is entered (a swap makes a new one), so its making is when this connection was made
  connected_at: c.createdAt.toISOString(),
  token_set: c.hasSecret,
  version: c.version,
});
type ConnectionBody = ReturnType<typeof presentConnection>;

const presentRule = (r: AdRule, all: readonly AdRule[]) => ({
  id: r.id,
  platform: r.platform,
  channel: r.channel,
  location_id: r.locationId,
  event: r.event,
  stage_id: r.stageId,
  target: r.target,
  wait_minutes: r.waitMinutes,
  value_mode: r.valueMode,
  value_amount: r.valueAmount,
  value_field_id: r.valueFieldId,
  currency: r.currency,
  enabled: r.enabled,
  on_since: iso(r.onSince),
  in_force: r.inForce,
  version: r.version,
  warnings: ruleWarnings(r, all),
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});
type RuleBody = ReturnType<typeof presentRule>;

const presentLog = (r: AdResultLogRow) => ({
  id: r.id,
  platform: r.platform,
  channel: r.channel,
  event: r.event,
  stage_id: r.stageId,
  ...(r.stageLabel !== null ? { stage_label: r.stageLabel, stage_deleted: true } : {}),
  target: r.target,
  state: r.state,
  reason: r.reason,
  provider_code: r.providerCode,
  attempts: r.attempts,
  occurred_at: r.occurredAt.toISOString(),
  created_at: r.createdAt.toISOString(),
  finished_at: iso(r.finishedAt),
  next_attempt_at: iso(r.nextAttemptAt),
  before_live: r.beforeLive,
  lead_id: r.leadId,
  value_sent: r.valueSent,
  currency_sent: r.currencySent,
  can_send_again: r.canSendAgain,
});

/** A platform as the screens see it: its setting, its Locations, how many results wait or are being checked, its connections. */
async function platformAnswer(
  tx: TenantTx,
  platform: AdPlatform,
  can: { sending: boolean; googleSignIn: boolean },
  now: Date,
  s?: AdResultSetting,
) {
  const setting = s ?? (await getAdResultSetting(tx, platform));
  // a connection still being made is not shown (a crash in between must not look like a connection)
  const connections = (await listAdConnections(tx, { platform })).filter((c) => c.status !== 'pending');
  const switched = new Map((await listAdResultLocations(tx, platform)).map((l) => [l.locationId, l]));
  const locations = await tx.db.selectFrom('platform.location').select('id').orderBy('id').execute();
  const counts = await tx.db
    .selectFrom('adresult.ad_result')
    .select((eb) => ['state', eb.fn.countAll<string>().as('n')])
    .where('platform', '=', platform)
    .where('state', 'in', ['waiting', 'sending', 'checking'])
    .groupBy('state')
    .execute();
  const n = (state: string) => Number(counts.find((c) => c.state === state)?.n ?? 0);
  return {
    platform,
    mode: setting.mode,
    live_since: iso(setting.liveSince),
    test_since: iso(setting.testSince),
    automation_stages: setting.automationStages,
    send_phone_hash: setting.sendPhoneHash,
    send_email_hash: setting.sendEmailHash,
    send_website_leads: setting.sendWebsiteLeads,
    version: setting.version,
    locations: locations.map((l) => {
      const sw = switched.get(l.id);
      return { location_id: l.id, enabled: sw?.enabled ?? true, changed_at: iso(sw?.changedAt ?? null) };
    }),
    // a result being sent right now still waits for the platform's answer
    waiting: n('waiting') + n('sending'),
    checking: n('checking'),
    connections: connections.map(presentConnection),
    sending_available: can.sending,
    warnings: platformWarnings(platform, setting, connections, {
      sendingAvailable: can.sending,
      googleSignInAvailable: can.googleSignIn,
      lastRestoreAt: (await tenantOpenIn(tx)).lastRestoreAt,
      now,
      rules: await listAdRules(tx, { platform }),
    }),
  };
}
type PlatformBody = Awaited<ReturnType<typeof platformAnswer>>;

// ---- helpers ------------------------------------------------------------------------------------------------------

const bad = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

type Invalid = Error & { validation?: { instancePath: string; keyword: string; params?: unknown }[] };
function invalid(err: Invalid): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => {
      const missing = (v.params as { missingProperty?: string } | undefined)?.missingProperty;
      return {
        field: missing ?? (v.instancePath.replace(/^\//, '').replace(/\//g, '.') || 'request'),
        code: v.keyword,
      };
    }),
  });
}

const REFERENCES = ['stage_id', 'location_id', 'value_field_id'];
/**
 * A stage, field or Location the business does not have (another business's included, row level security) answers 404, like an
 * unknown record, never a hint that it exists elsewhere.
 */
async function unknownIs404<T>(named: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const errors = e instanceof ProblemError && e.code === 'bad_request' ? (e.extra?.errors ?? []) : [];
    // only an id the caller named: a missing one stays the 400 of its field
    const unknownId = errors.some(
      (x) => REFERENCES.includes(x.field) && x.code === 'unknown' && isUuid(String(named[x.field] ?? '')),
    );
    if (unknownId) throw new ProblemError('not_found');
    throw e;
  }
}

/** The version the caller read (`"<n>"`): 428 when missing, 400 when malformed. */
function ifMatch(req: FastifyRequest): number {
  const raw = req.headers['if-match'];
  if (raw === undefined || raw === '') throw new ProblemError('precondition_required');
  const m = /^(?:W\/)?"(\d{1,9})"$/.exec(String(raw));
  if (!m) throw bad('if-match', 'invalid');
  return Number(m[1]);
}

function platformOf(raw: string): AdPlatform {
  if (!isAdPlatform(raw)) throw new ProblemError('not_found');
  return raw;
}

/** Pass 1 found nothing wrong: the token is stored outside every transaction, then the write runs again. */
class NeedsToken extends Error {
  constructor() {
    super('ad connection: the token is stored first');
  }
}

export function registerAdResultRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: AdResultRouteDeps,
): void {
  const { clock } = deps;
  // M16-14c: "Pick from a list" exists only with Google sign-in AND the lists switched on
  const lists = deps.google && deps.googleLists ? deps.googleLists : undefined;
  const sends = (platform: AdPlatform) => ({
    sending: deps.sendingAvailable?.(platform) ?? false,
    googleSignIn: deps.google !== undefined,
  });

  const ctx = (req: FastifyRequest, p: PipelineContext): AdResultCtx => ({
    tx: p.tx,
    clock,
    wake: deps.wake,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: String(req.id),
    },
  });

  /** The business may still change things: not suspended, not in maintenance (as webhooks). */
  async function open(p: PipelineContext): Promise<void> {
    if ((await connectStandingIn(p.tx, undefined)) !== 'ok') throw new ProblemError('tenant_suspended');
    if (!pipeline.refuseInMaintenance) throw new Error('ad results: no maintenance check');
    await pipeline.refuseInMaintenance(p.tx);
  }

  /** The right (403) first, then the business's state, then the body (400). */
  async function writer(
    req: FastifyRequest,
    p: PipelineContext,
    badBody?: () => ProblemError,
  ): Promise<void> {
    await p.access.require(MANAGE);
    await open(p);
    if (req.validationError) throw badBody?.() ?? invalid(req.validationError);
  }

  /**
   * Connect, Swap, Disconnect and Go live: a signed-in person only (a service client gets 403, even with the right), with a fresh
   * second factor. Stricter than webhooks, which let a client keep its own endpoints (PADR-043): these change what leaves the
   * business for an ad platform, so a leaked key must not do it.
   */
  async function stepUp(req: FastifyRequest, p: PipelineContext): Promise<void> {
    const { principal } = p;
    if (principal.kind !== 'membership') throw new ProblemError('forbidden');
    const actor = {
      membershipId: principal.id,
      sessionId: principal.sessionId,
      correlationId: String(req.id),
    };
    if (!(await freshFactor(p.tx, actor, clock.now()))) throw new ProblemError('second_factor_required');
  }

  /** Runs a function in a transaction of the caller's business (the pipeline sets the business from the session). */
  const runIn =
    (req: FastifyRequest) =>
    <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> =>
      pipeline.run(req, (p) => fn(p.tx));

  const send = (
    reply: FastifyReply,
    r: { status: number; body: unknown; replayed?: boolean },
    version?: number,
  ) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    if (version !== undefined && r.status < 300) reply.header('etag', etag(version));
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  };

  // ---- platforms --------------------------------------------------------------------------------------------------

  app.get(
    `${BASE}/platforms`,
    { schema: { response: { 200: obj({ data: { type: 'array', items: platformSchema } }) } } },
    async (req, reply) => {
      const { body, mayManage } = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const data: PlatformBody[] = [];
        for (const platform of AD_PLATFORMS)
          data.push(await platformAnswer(p.tx, platform, sends(platform), clock.now()));
        return { body: { data }, mayManage: await p.access.can(MANAGE) };
      });
      // the standard `Allow` header says whether this person may change things here (no new body field: closed answer)
      // M16-14c: the screen shows "Pick from a list" only when this header is there (no body change)
      if (lists) reply.header('ad-result-lists', 'google');
      return reply
        .header('allow', mayManage ? 'GET, PATCH' : 'GET')
        .header('cache-control', 'no-store')
        .send(body);
    },
  );

  type SettingBody = {
    mode?: 'off' | 'test';
    automation_stages?: boolean;
    send_phone_hash?: boolean;
    send_email_hash?: boolean;
    send_website_leads?: boolean;
    locations?: { location_id: string; enabled: boolean }[];
  };
  app.patch<{ Params: { platform: string }; Body: SettingBody }>(
    `${BASE}/platforms/:platform`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          properties: {
            mode: { type: 'string', enum: ['off', 'test'] },
            automation_stages: B,
            send_phone_hash: B,
            send_email_hash: B,
            send_website_leads: B,
            locations: {
              type: 'array',
              maxItems: 500,
              items: {
                type: 'object',
                required: ['location_id', 'enabled'],
                additionalProperties: NOTHING,
                properties: { location_id: S, enabled: B },
              },
            },
          },
        },
        response: { 200: platformSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite<PlatformBody>(req, async (p) => {
        await writer(req, p);
        const platform = platformOf(req.params.platform);
        const b = req.body ?? {};
        // switching a hash on sends hashed personal data from then on: the same as going live (a person, a fresh second factor).
        // Switching it off, and every other change, does not ask
        const cur = await getAdResultSetting(p.tx, platform);
        if (
          (b.send_phone_hash === true && !cur.sendPhoneHash) ||
          (b.send_email_hash === true && !cur.sendEmailHash)
        )
          await stepUp(req, p);
        const expectedVersion = ifMatch(req);
        const switches = {
          ...(b.automation_stages !== undefined ? { automationStages: b.automation_stages } : {}),
          ...(b.send_phone_hash !== undefined ? { sendPhoneHash: b.send_phone_hash } : {}),
          ...(b.send_email_hash !== undefined ? { sendEmailHash: b.send_email_hash } : {}),
          ...(b.send_website_leads !== undefined ? { sendWebsiteLeads: b.send_website_leads } : {}),
        };
        const locations = b.locations?.map((l) => ({ locationId: l.location_id, enabled: l.enabled }));
        const listed = b.locations?.find((l) => isUuid(l.location_id))?.location_id;
        const s = await unknownIs404({ location_id: listed }, () =>
          changeAdResultSetting(
            ctx(req, p),
            platform,
            {
              ...(b.mode !== undefined ? { mode: b.mode } : {}),
              ...(Object.keys(switches).length > 0 ? { switches } : {}),
              ...(locations ? { locations } : {}),
            },
            { expectedVersion },
          ),
        );
        return { status: 200, body: await platformAnswer(p.tx, platform, sends(platform), clock.now(), s) };
      });
      return send(reply, r, r.body.version);
    },
  );

  app.post<{ Params: { platform: string }; Body: { confirmed?: boolean } }>(
    `${BASE}/platforms/:platform/go-live`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['confirmed'],
          additionalProperties: NOTHING,
          // no `type`: a "true" or a 1 is not turned into true
          properties: { confirmed: { enum: [true] } },
        },
        response: { 200: platformSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite<PlatformBody>(req, async (p) => {
        // a body that is not `{ confirmed: true }` (none, a list, a "true") names `confirmed`
        await writer(req, p, () => bad('confirmed', 'required'));
        await stepUp(req, p);
        const platform = platformOf(req.params.platform);
        // going live is asked again on purpose: only new events from now on are sent
        if (req.body?.confirmed !== true) throw bad('confirmed', 'required');
        const expectedVersion = ifMatch(req);
        const s = await goLiveAdResults(ctx(req, p), platform, { expectedVersion });
        return { status: 200, body: await platformAnswer(p.tx, platform, sends(platform), clock.now(), s) };
      });
      return send(reply, r, r.body.version);
    },
  );

  // ---- rules ------------------------------------------------------------------------------------------------------

  app.get<{ Querystring: { platform?: string } }>(
    `${BASE}/rules`,
    { schema: { response: { 200: obj({ data: { type: 'array', items: ruleSchema } }) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const { platform } = req.query;
        if (platform !== undefined && !isAdPlatform(platform)) throw bad('platform', 'invalid');
        const all = await listAdRules(p.tx, platform !== undefined ? { platform } : {});
        return { data: all.map((r) => presentRule(r, all)) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  type RuleBodyIn = {
    platform?: string;
    channel?: 'main' | 'whatsapp';
    event?: string;
    stage_id?: string | null;
    location_id?: string | null;
    target?: string;
    wait_minutes?: number;
    value_mode?: string;
    value_amount?: string | number | null;
    value_field_id?: string | null;
    currency?: string | null;
    enabled?: boolean;
  };
  const ruleInput = (b: RuleBodyIn): AdRulePatch => ({
    ...(b.channel !== undefined ? { channel: b.channel } : {}),
    ...(b.event !== undefined ? { event: b.event as AdRuleInput['event'] } : {}),
    ...(b.stage_id !== undefined ? { stageId: b.stage_id } : {}),
    ...(b.location_id !== undefined ? { locationId: b.location_id } : {}),
    ...(b.target !== undefined ? { target: b.target } : {}),
    ...(b.wait_minutes !== undefined ? { waitMinutes: b.wait_minutes } : {}),
    ...(b.value_mode !== undefined ? { valueMode: b.value_mode as AdRuleInput['valueMode'] } : {}),
    ...(b.value_amount !== undefined ? { valueAmount: b.value_amount } : {}),
    ...(b.value_field_id !== undefined ? { valueFieldId: b.value_field_id } : {}),
    ...(b.currency !== undefined ? { currency: b.currency } : {}),
    ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
  });
  /** A rule with the warnings it has among the rules of its platform. */
  const ruleAnswer = async (tx: TenantTx, rule: AdRule): Promise<RuleBody> =>
    presentRule(rule, await listAdRules(tx, { platform: rule.platform }));
  const ruleOr404 = async (p: PipelineContext, id: string) => {
    if (!isUuid(id) || !(await getAdRule(p.tx, id))) throw new ProblemError('not_found');
  };

  app.post<{ Body: RuleBodyIn }>(
    `${BASE}/rules`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['platform', 'event', 'target'],
          additionalProperties: NOTHING,
          properties: { platform: S, ...RULE_FIELDS_IN },
        },
        response: { 201: ruleSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite<RuleBody>(req, async (p) => {
        await writer(req, p);
        const b = req.body;
        if (!isAdPlatform(b.platform)) throw bad('platform', 'invalid');
        const rule = await unknownIs404({ ...b }, () =>
          createAdRule(ctx(req, p), {
            ...ruleInput(b),
            platform: b.platform as AdPlatform,
            event: b.event as AdRuleInput['event'],
            target: b.target as string,
          }),
        );
        return { status: 201, body: await ruleAnswer(p.tx, rule) };
      });
      return send(reply, r, r.body.version);
    },
  );

  app.patch<{ Params: { id: string }; Body: RuleBodyIn }>(
    `${BASE}/rules/:id`,
    {
      attachValidation: true,
      schema: {
        body: { type: 'object', additionalProperties: NOTHING, properties: RULE_FIELDS_IN },
        response: { 200: ruleSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite<RuleBody>(req, async (p) => {
        await writer(req, p);
        await ruleOr404(p, req.params.id);
        const expectedVersion = ifMatch(req);
        const rule = await unknownIs404({ ...req.body }, () =>
          updateAdRule(ctx(req, p), req.params.id, ruleInput(req.body ?? {}), { expectedVersion }),
        );
        return { status: 200, body: await ruleAnswer(p.tx, rule) };
      });
      return send(reply, r, r.body.version);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/rules/:id`,
    { schema: { response: { 200: obj({ id: S }) } } },
    async (req, reply) => {
      const r = await pipeline.runWrite<{ id: string }>(req, async (p) => {
        await writer(req, p);
        await ruleOr404(p, req.params.id);
        await removeAdRule(ctx(req, p), req.params.id, { expectedVersion: ifMatch(req) });
        return { status: 200, body: { id: req.params.id.toLowerCase() } };
      });
      return send(reply, r);
    },
  );

  // ---- the log ----------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: { platform?: string; state?: string; reason?: string; cursor?: string; limit?: string };
  }>(
    BASE,
    { schema: { response: { 200: obj({ data: { type: 'array', items: logSchema }, next_cursor: NS }) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const q = req.query;
        let limit: number | undefined;
        if (q.limit !== undefined) {
          if (!/^\d{1,4}$/.test(q.limit)) throw bad('limit', 'invalid');
          limit = Number(q.limit);
        }
        const page = await listAdResultLog(
          p.tx,
          await p.access.grants(),
          { platform: q.platform, state: q.state, reason: q.reason, cursor: q.cursor, limit },
          clock.now(),
        );
        return { data: page.rows.map(presentLog), next_cursor: page.nextCursor };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/send-again`,
    { schema: { response: { 200: obj({ id: S, state: S, can_send_again: B }) } } },
    async (req, reply) => {
      // only what no right shapes: the idempotency store replays this answer for 24 hours without asking the rights again, so
      // the lead and the value are read through GET /v1/ad-results
      const r = await pipeline.runWrite<{ id: string; state: string; can_send_again: boolean }>(
        req,
        async (p) => {
          await writer(req, p);
          await sendAdResultAgain(ctx(req, p), req.params.id);
          const row = await adResultLogRow(p.tx, await p.access.grants(), req.params.id, clock.now());
          if (!row) throw new ProblemError('not_found');
          return { status: 200, body: { id: row.id, state: row.state, can_send_again: row.canSendAgain } };
        },
      );
      return send(reply, r);
    },
  );

  // ---- connections ------------------------------------------------------------------------------------------------

  type ConnectBody = { account_id: string; wa_account_id?: string | null; token: string };
  type ConnectAnswer = ConnectionBody & { warnings: string[] };
  const PURPOSES: readonly string[] = ['results', 'test', 'whatsapp'];

  app.put<{ Params: { purpose: string }; Body: ConnectBody }>(
    `${BASE}/connections/meta/:purpose`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['account_id', 'token'],
          additionalProperties: NOTHING,
          properties: {
            // no `type`: a number is not turned into text (the checks below refuse anything but text)
            account_id: { maxLength: 64 },
            wa_account_id: { maxLength: 64 },
            token: { minLength: 1, maxLength: 2000 },
          },
        },
        response: { 200: obj({ ...CONNECTION_FIELDS, warnings: WARNINGS }) },
      },
    },
    async (req, reply) => {
      const purpose = req.params.purpose as AdConnectionPurpose;
      const secrets = deps.secrets;

      /** Every check, in the write's transaction: the right, the business, the person, the body, the version read. */
      async function checks(p: PipelineContext) {
        await writer(req, p);
        await stepUp(req, p);
        if (!PURPOSES.includes(purpose)) throw new ProblemError('not_found');
        const b = req.body;
        if (typeof b.token !== 'string' || b.token.length === 0) throw bad('token', 'type');
        const accountId = typedAdId('account_id', 'meta', b.account_id);
        let waAccountId: string | null = null;
        if (purpose === 'whatsapp') waAccountId = typedAdId('wa_account_id', 'meta', b.wa_account_id);
        else if (b.wa_account_id != null) throw bad('wa_account_id', 'whatsapp_only');
        // the connection people see: working, or waiting for its token to be entered again (re-entering it is a Swap with its version)
        const before = await currentAdConnection(p.tx, 'meta', purpose);
        // a Swap names the connection the person saw (checked again under the lock); a first Connect names none
        let replaces: { id: string; version: number } | null = null;
        if (before) {
          if (ifMatch(req) !== before.version) throw new ProblemError('precondition_failed');
          replaces = { id: before.id, version: before.version };
        } else if (req.headers['if-match']) throw new ProblemError('precondition_failed');
        if (!secrets) throw new ProblemError('database_unavailable');
        return { accountId, waAccountId, before, replaces };
      }

      let reserved: { id: string; secretRef: SecretRef } | undefined;
      // M16-13a part 2: Meta did not let us check the token (or did not answer): saved, with `not_checked` and a warning
      let notChecked = false;
      const pass = () =>
        pipeline.runWrite<ConnectAnswer>(req, async (p) => {
          const c = await checks(p);
          if (!reserved) throw new NeedsToken();
          const activated = await activateAdConnection(ctx(req, p), reserved.id, {
            replaces: c.replaces,
          });
          let connection = activated.connection;
          if (notChecked) {
            await setAdConnectionHealth(p.tx, clock.now(), connection.id, 'ok', 'not_checked');
            connection = (await getAdConnection(p.tx, connection.id)) ?? connection;
          }
          const others = await listAdConnections(p.tx, { platform: 'meta' });
          return {
            status: 200,
            body: {
              ...presentConnection(connection),
              warnings: connectWarnings(connection, c.before, { others, notChecked }),
            },
          };
        });

      let r: Awaited<ReturnType<typeof pass>>;
      try {
        r = await pass();
      } catch (e) {
        if (!(e instanceof NeedsToken) || !secrets) throw e;
        // the checks above passed in a pass that has ended: no transaction is open while Meta is asked
        if (deps.checkMetaToken) {
          const checked = await deps.checkMetaToken({
            datasetId: typedAdId('account_id', 'meta', req.body.account_id),
            token: req.body.token,
          });
          if (checked === 'token_refused') throw bad('token', 'refused_by_meta');
          // a WhatsApp token is checked against a dataset we never proved that kind of token can read: never shown as checked
          notChecked = checked !== 'connected' || purpose === 'whatsapp';
        }
        const run = runIn(req);
        // the row that names the secret, committed first; then the token, outside every transaction
        const made = await pipeline.run(req, async (p) => {
          const c = await checks(p);
          try {
            const row = await reserveAdConnection(ctx(req, p), {
              platform: 'meta',
              purpose,
              accountId: c.accountId,
              waAccountId: c.waAccountId,
              ...(p.principal.kind === 'membership' ? { connectedBy: p.principal.id } : {}),
            });
            return { ...row, tenantId: p.tx.tenantId, seen: c.before };
          } catch (clash) {
            // another Connect of the same purpose reserved at the same moment (one row being made per purpose): what this
            // person saw is about to change, as when the other one had finished first
            if ((clash as { code?: string }).code === '23505') throw new ProblemError('precondition_failed');
            throw clash;
          }
        });
        reserved = { id: made.id, secretRef: made.secretRef };
        try {
          await storeAdConnectionToken({ tenantId: made.tenantId, run, secrets }, reserved, req.body.token);
        } catch (stored) {
          if (!(stored instanceof AdConnectionNotStored)) throw stored;
          // somebody else connected meanwhile (their reservation ended this one): what this person saw is old, 412; else the store
          const kept = reserved;
          const moved = await run((tx) => adConnectionMovedOn(tx, 'meta', purpose, kept.id, made.seen));
          throw new ProblemError(moved ? 'precondition_failed' : 'database_unavailable');
        }
        // a failure from here on leaves a row being made: the hourly clean-up ends it and removes its secret
        r = await pass();
        // the secrets of what it replaced: now, or by the hourly clean-up
        await forgetAdConnectionSecrets({ run, secrets, clock }).catch(() => undefined);
      }
      return send(reply, r, r.body.version);
    },
  );

  // ---- Google sign-in (M16-14a part 2) ----------------------------------------------------------------------------------

  type SignInBody = { account_id?: string; login_account_id?: string | null; wider?: boolean };
  app.post<{ Body: SignInBody }>(
    `${BASE}/connections/google/sign-in`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          // no `type`: a number is not turned into text (typedAdId refuses anything but text)
          properties: {
            account_id: { maxLength: 64 },
            login_account_id: { maxLength: 64 },
            wider: { type: 'boolean' },
          },
        },
        response: { 200: obj({ address: S }) },
      },
    },
    async (req, reply) => {
      // no Idempotency-Key on purpose: nothing lasting is made, and a stored answer would keep the state for a day
      const started = await pipeline.run(req, async (p) => {
        await writer(req, p);
        await stepUp(req, p);
        if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
        // M16-14c: "Pick from a list" takes no numbers (they are picked after the return) and no version (the save asks for it)
        const wider = req.body.wider === true;
        if (wider && !lists) throw bad('wider', 'not_available');
        if (wider && (req.body.account_id != null || req.body.login_account_id != null))
          throw bad('account_id', 'not_with_wider');
        const accountId = wider ? null : typedAdId('account_id', 'google', req.body.account_id);
        const login = req.body.login_account_id;
        const loginAccountId = wider || login == null ? null : typedAdId('login_account_id', 'google', login);
        // a Swap names the connection the person saw; the swap itself happens on Google's return
        const before = await currentAdConnection(p.tx, 'google', 'results');
        if (wider) {
          // the version is asked when the pick is saved
        } else if (before) {
          if (ifMatch(req) !== before.version) throw new ProblemError('precondition_failed');
        } else if (req.headers['if-match']) throw new ProblemError('precondition_failed');
        if (!deps.google) throw bad('platform', 'not_available');
        if (!deps.secrets) throw new ProblemError('database_unavailable');
        const s = deps.google.start({ wider });
        await startGoogleSignIn(p.tx, clock.now(), {
          stateHash: signInHash(s.state.expose()),
          memberId: p.principal.id,
          sessionRef: signInHash(p.principal.sessionId),
          accountId,
          loginAccountId,
          seen: wider || !before ? null : { id: before.id, version: before.version },
        });
        // M16-14c: a new sign-in ends every open pick of the business (their secrets go after the commit)
        const ended = await endOpenPicksIn(p.tx, clock.now());
        return { address: s.address, verifier: s.verifier, ended, tenantId: p.tx.tenantId };
      });
      if (deps.secrets)
        await removePickSecrets(deps.secrets, started.ended, started.tenantId).catch(() => undefined);
      return reply
        .header('cache-control', 'no-store')
        .header(
          'set-cookie',
          `${PKCE_COOKIE}=${started.verifier.expose()}; ${PKCE_ATTRS}; Max-Age=${GOOGLE_SIGN_IN_SECONDS}`,
        )
        .send({ address: started.address });
    },
  );

  /** Google's return, every way it can end; nothing of the query, the cookie or Google's answer leaves this function. */
  async function googleReturn(
    req: FastifyRequest,
  ): Promise<'connected' | 'cancelled' | 'failed' | 'pick' | 'lists_refused'> {
    const q = (req.query ?? {}) as Record<string, unknown>;
    if (q.error !== undefined) return q.error === 'access_denied' ? 'cancelled' : 'failed';
    const { code, state } = q;
    const verifier = readCookie(req.headers.cookie, PKCE_COOKIE);
    const client = deps.google;
    const secrets = deps.secrets;
    if (typeof code !== 'string' || !PRINTABLE.test(code)) return 'failed';
    if (typeof state !== 'string' || !PRINTABLE.test(state)) return 'failed';
    if (!verifier || !VERIFIER.test(verifier) || !client || !secrets) return 'failed';
    // this GET writes, and the pipeline takes the shared lifecycle lock for writes only: every pass here takes it first (a freeze,
    // a restore or a move begins before such a pass or after it, never during it)
    const locked = <T>(fn: (p: PipelineContext) => Promise<T>): Promise<T> =>
      pipeline.run(req, async (p) => {
        await lifecycleLock(p.tx, p.tx.tenantId, 'shared');
        return fn(p);
      });
    const run: ConnectionRun = (fn) => locked((p) => fn(p.tx));
    // T1: the business may still change things, the right is still held, then the ONE update that uses the sign-in (this state,
    // unused, in time, this member, this session; another business's row is not seen), and the row being made, committed
    const made = await locked(async (p) => {
      await p.access.require(MANAGE);
      await open(p);
      if (p.principal.kind !== 'membership') return undefined;
      // M16-14c: one return at a time per business while picks exist (the setting row first: the one lock order), so two picks at
      // once end each other instead of both staying open
      if (lists) await lockAdResultSettingRow(p.tx, clock.now(), 'google');
      const used = await useGoogleSignIn(p.tx, clock.now(), {
        stateHash: signInHash(state),
        memberId: p.principal.id,
        sessionRef: signInHash(p.principal.sessionId),
        ...(lists ? { pickRef: newPickRef() } : {}),
      });
      if (!used) return undefined;
      if ('pick' in used) {
        // M16-14c: the reference is written (above) before the token is stored; the pick's end is queued for its 30 minutes
        if (!lists) return undefined;
        const others = await beginGooglePick(p.tx, lists.registry, clock, {
          id: used.pick.id,
          correlationId: String(req.id),
        });
        return { kind: 'pick' as const, pick: used.pick, others, tenantId: p.tx.tenantId };
      }
      const row = await reserveAdConnection(ctx(req, p), {
        platform: 'google',
        purpose: 'results',
        accountId: used.accountId,
        loginAccountId: used.loginAccountId,
        connectedBy: p.principal.id,
      });
      return { kind: 'connect' as const, ...row, tenantId: p.tx.tenantId, seen: used.seen };
    });
    if (!made) return 'failed';
    if (made.kind === 'pick') {
      await removePickSecrets(secrets, made.others, made.tenantId).catch(() => undefined);
      const answer = await client
        .exchange({ code, verifier: new Concealed(verifier) })
        .catch(() => undefined);
      const pickDeps = { tenantId: made.tenantId, run, secrets, clock };
      if (answer?.kind !== 'connected' || !answer.grantsAdwords) {
        // nothing is kept; the working connection (if any) stays as it is
        await endGooglePicks(pickDeps, { id: made.pick.id }).catch(() => undefined);
        return answer?.kind === 'connected' ? 'lists_refused' : 'failed';
      }
      return (await storeGooglePickToken(pickDeps, made.pick, answer.refreshToken.expose()))
        ? 'pick'
        : 'failed';
    }
    const reserved = { id: made.id, secretRef: made.secretRef };
    // outside every transaction: the code once, then the refresh token to the reserved reference
    const kept = await finishGoogleSignIn(
      { tenantId: made.tenantId, run, secrets, clock, client },
      reserved,
      { code, verifier: new Concealed(verifier) },
    );
    if (kept !== 'stored') return 'failed';
    // the swap, with the business's standing and the right checked again in its transaction (audited as Meta's Connect). It
    // replaces only the connection the start saw, at that version (none: none may be there now); another admin's swap within the
    // 10 minutes makes it fail
    try {
      await locked(async (p) => {
        await p.access.require(MANAGE);
        await open(p);
        await activateAdConnection(ctx(req, p), reserved.id, { replaces: made.seen });
      });
    } catch {
      // the token is stored: the row ends and its secret goes now, not only by the hourly clean-up
      await run((tx) => endAdConnectionBeingMade(tx, clock, reserved.id)).catch(() => undefined);
      await forgetAdConnectionSecrets({ run, secrets, clock }).catch(() => undefined);
      return 'failed';
    }
    await forgetAdConnectionSecrets({ run, secrets, clock }).catch(() => undefined);
    return 'connected';
  }

  app.get(GOOGLE_CALLBACK_PATH, async (req, reply) => {
    // any failure ends in the same fixed address: no error text, so nothing of the query can travel on
    const outcome = await googleReturn(req).catch(() => 'failed' as const);
    return reply
      .code(303)
      .header('location', `/ads/connections?google=${outcome}`)
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .header('set-cookie', `${PKCE_COOKIE}=; ${PKCE_ATTRS}; Max-Age=0`)
      .send();
  });

  app.delete<{ Params: { id: string } }>(
    `${BASE}/connections/:id`,
    { schema: { response: { 200: obj({ removed: B, results_ended: I, mode: S }) } } },
    async (req, reply) => {
      const r = await pipeline.runWrite<{ removed: boolean; results_ended: number; mode: string }>(
        req,
        async (p) => {
          await writer(req, p);
          await stepUp(req, p);
          if (!isUuid(req.params.id)) throw new ProblemError('not_found');
          const expectedVersion = ifMatch(req);
          // unknown first, then a stale version (checked again under the lock)
          const cur = await getAdConnection(p.tx, req.params.id);
          if (!cur) throw new ProblemError('not_found');
          if (cur.version !== expectedVersion) throw new ProblemError('precondition_failed');
          const out = await removeAdConnection(ctx(req, p), req.params.id, { expectedVersion });
          return {
            status: 200,
            body: { removed: out.removed, results_ended: out.resultsEnded, mode: out.mode },
          };
        },
      );
      // the secret: now, or by the hourly clean-up when the store fails now
      if (deps.secrets && !r.replayed)
        await forgetAdConnectionSecrets({ run: runIn(req), secrets: deps.secrets, clock }).catch(
          () => undefined,
        );
      // M16-14c: removing a connection also ends every open Google pick of the business
      if (deps.secrets && !r.replayed)
        await endGooglePicks({ run: runIn(req), secrets: deps.secrets, clock }).catch(() => undefined);
      return send(reply, r);
    },
  );

  // M16-14c: the lists, only when Google approved the wider access (config) and Google sign-in is set up
  if (lists && deps.google && deps.secrets)
    registerGoogleListRoutes(
      app,
      pipeline,
      { clock, read: lists.read, oauth: deps.google, secrets: deps.secrets, quota: lists.quota },
      { open, stepUp, ctx, ifMatch, present: presentConnection },
    );
}

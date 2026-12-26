// M16-14c (outline m16-14c sections 3 to 5, option B): "Sign in, then pick from lists". Registered only when config
// `googleAdsLists` is on (Google approved the wider access); off, none of these exists (404) and typing works as before.
//
//   GET    /v1/ad-results/connections/google/accounts                             manage   the accounts the person can reach:
//          { data: [{ id, name, manager, level, login_account_id, test_account }], truncated, warnings }
//   GET    /v1/ad-results/connections/google/accounts/:id/conversion-actions?login_account_id=   manage
//          { owner_id, login_account_id, data: [{ id, name, type, category, counting_type, click_window_days, warnings }],
//          truncated, warnings }: the owner of the conversion actions (cross-account tracking: a manager), and its ENABLED actions
//   PUT    /v1/ad-results/connections/google/account                              manage   person only, fresh second factor;
//          If-Match of the shown Google connection (none on the first); body { account_id, login_account_id? }: the account is
//          asked for its conversion owner once, and THE OWNER is saved (Data Manager's operating account). The token of the
//          person's pick (or of the working connection) is copied to a new connection: the 12b-1 order (reserve, store, swap); other
//          numbers end the `checking` rows (14a part 2); then the pick ends. 200 connection + ETag + warnings
//   DELETE /v1/ad-results/connections/google/pick                                 manage   ends the person's pick now (cancel)
// The token: the person's own open pick (same member and session, 30 minutes, the business open and not restored since), else the
// working Google connection's (a connection made by a pick holds the wider access too). Lists are never stored, cached or logged;
// the call runs with this business's token only. No Idempotency-Key on these routes: they keep nothing but what If-Match guards
// (a repeated PUT finds a newer version: 412), and a stored answer would hold account names for a day.
// Errors: 400 `token` `no_access` (no pick and no working connection), 403 `access_missing` as 400 `token` `wider_access_missing`
// (the token lacks the Google Ads scope: sign in with "Pick from a list"), 400 `account_id` `two_step_needed` (a manager demands
// 2-step verification), 429 rate_limited with Retry-After (our share of the day, or Google's), 503 database_unavailable when
// Google does not answer or our project is refused. No new Problem code.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  type GoogleAdsRead,
  type GoogleAdsReadAnswer,
  type GoogleOAuthClient,
  readGoogleRefreshToken,
} from '../../platform/adresults/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { SecretRef, SecretStore } from '../../platform/secrets/index.ts';
import {
  type AdConnection,
  AdConnectionNotStored,
  activateAdConnection,
  activeAdConnection,
  adConnectionMovedOn,
  currentAdConnection,
  endAdConnectionBeingMade,
  forgetAdConnectionSecrets,
  listAdConnections,
  reserveAdConnection,
  storeAdConnectionToken,
  typedAdId,
} from './connections.ts';
import type { GoogleListsQuota } from './google-lists-quota.ts';
import { endGooglePicks, openGooglePick } from './google-pick.ts';
import { signInHash } from './google-sign-in.ts';
import { AD_RESULTS_MANAGE as MANAGE } from './permissions.ts';
import type { AdResultCtx } from './types.ts';
import { connectWarnings } from './warnings.ts';

export interface GoogleListDeps {
  clock: Clock;
  read: GoogleAdsRead;
  oauth: Pick<GoogleOAuthClient, 'refresh'>;
  secrets: SecretStore;
  quota: GoogleListsQuota;
}

/** What routes.ts lends: the same checks as every other ad-results route (one path each). */
export interface GoogleListHelpers {
  open(p: PipelineContext): Promise<void>;
  stepUp(req: FastifyRequest, p: PipelineContext): Promise<void>;
  ctx(req: FastifyRequest, p: PipelineContext): AdResultCtx;
  ifMatch(req: FastifyRequest): number;
  present(c: AdConnection): Record<string, unknown> & { version: number };
}

const NOTHING = { not: {} } as const;
/** the roots asked for their accounts at most (each is one operation) */
const MAX_ROOTS = 20;
const MAX_ACCOUNTS = 500;

const bad = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

/** A Google answer that is not ok, as our answer (Google's words never travel). */
function refusal(
  a: Exclude<GoogleAdsReadAnswer<unknown>, { kind: 'ok' }>,
  quota: GoogleListsQuota,
): ProblemError {
  switch (a.kind) {
    case 'access_missing':
      return bad('token', 'wider_access_missing');
    case 'two_step_needed':
      return bad('account_id', 'two_step_needed');
    case 'used_up': {
      const until = quota.usedUp(a.retryAt);
      return new ProblemError('rate_limited', undefined, retryAfterSeconds(until, new Date()));
    }
    default:
      return new ProblemError('database_unavailable');
  }
}
const retryAfterSeconds = (until: Date, now: Date) =>
  Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));

export function registerGoogleListRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: GoogleListDeps,
  h: GoogleListHelpers,
): void {
  const { clock, quota } = deps;
  const BASE = '/v1/ad-results/connections/google';

  /**
   * The reading checks, in one transaction: the right, the business open, a signed-in person (as DELETE pick), then which token.
   * The person's own pick: everything that Google person reaches (they just signed in for it). Without one, the working connection,
   * with a fresh second factor, and only its own account tree (`root`: the manager it is reached through, else the account itself),
   * never every account its Google person can reach (an agency's other clients).
   */
  async function source(
    req: FastifyRequest,
    p: PipelineContext,
  ): Promise<{ secretRef: SecretRef; pickId: string | null; root: string | null }> {
    await p.access.require(MANAGE);
    await h.open(p);
    if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
    const pick = await openGooglePick(p.tx, clock.now(), {
      memberId: p.principal.id,
      sessionRef: signInHash(p.principal.sessionId),
    });
    if (pick) return { secretRef: pick.secretRef, pickId: pick.id, root: null };
    const c = await activeAdConnection(p.tx, 'google', 'results');
    if (!c) throw bad('token', 'no_access');
    await h.stepUp(req, p);
    return {
      secretRef: c.secretRef,
      pickId: null,
      root: c.connection.loginAccountId ?? c.connection.accountId,
    };
  }

  /**
   * Through the connection only its own tree: the root itself, or an account Google lists under it (one operation), asked through
   * the root. Answers the login account to ask through. Inside a pick: what the person sent.
   */
  async function within(
    tenantId: string,
    token: string,
    root: string | null,
    id: string,
    login: string | null,
  ): Promise<string | null> {
    if (root === null) return login;
    if (login !== null && login !== root) throw bad('login_account_id', 'not_under_connection');
    if (id === root) return login;
    const taken = quota.take(tenantId, 1);
    if (!taken.ok)
      throw new ProblemError('rate_limited', undefined, retryAfterSeconds(taken.retryAt, clock.now()));
    const under = await deps.read.clients(token, root);
    if (under.kind !== 'ok') throw refusal(under, quota);
    if (!under.value.some((c) => c.id === id)) throw bad('account_id', 'not_under_connection');
    return root;
  }

  /** Outside every transaction: an access token from the refresh token (never kept), and the operations taken from the day. */
  async function access(tenantId: string, secretRef: SecretRef, operations: number) {
    const taken = quota.take(tenantId, operations);
    if (!taken.ok)
      throw new ProblemError('rate_limited', undefined, retryAfterSeconds(taken.retryAt, clock.now()));
    const a = await deps.oauth.refresh({ secrets: deps.secrets, secretRef, tenantId });
    if (a.kind === 'access_expired') throw bad('token', 'wider_access_missing');
    if (a.kind !== 'ok') throw new ProblemError('database_unavailable');
    return { token: a.accessToken.expose(), near: taken.near };
  }
  const tenantOf = (p: PipelineContext) => (p.tx as TenantTx).tenantId;
  const noStore = (reply: FastifyReply) => reply.header('cache-control', 'no-store');

  app.get(`${BASE}/accounts`, async (req, reply) => {
    const src = await pipeline.run(req, async (p) => ({ ...(await source(req, p)), tenantId: tenantOf(p) }));
    const first = await access(src.tenantId, src.secretRef, src.root === null ? 1 : 0);
    // through the connection: its own tree only (no list of everything the Google person reaches)
    let roots: GoogleAdsReadAnswer<string[]> = {
      kind: 'ok',
      value: src.root ? [src.root] : [],
      truncated: false,
    };
    if (src.root === null) roots = await deps.read.accessibleCustomers(first.token);
    if (roots.kind !== 'ok') throw refusal(roots, quota);
    const asked = roots.value.slice(0, MAX_ROOTS);
    let near = first.near;
    let truncated = roots.value.length > asked.length;
    const seen = new Set<string>();
    const data: Record<string, unknown>[] = [];
    for (const root of asked) {
      const more = quota.take(src.tenantId, 1);
      if (!more.ok) {
        truncated = true;
        break;
      }
      near ||= more.near;
      const rows = await deps.read.clients(first.token, root);
      if (rows.kind === 'access_missing') continue; // an account the person reaches but may not list: left out
      if (rows.kind !== 'ok') throw refusal(rows, quota);
      truncated ||= rows.truncated;
      for (const c of rows.value) {
        if (seen.has(c.id) || data.length >= MAX_ACCOUNTS) continue;
        seen.add(c.id);
        data.push({
          id: c.id,
          name: c.name,
          manager: c.manager,
          level: c.level,
          // below the root: Google is asked through the root (login-customer-id)
          login_account_id: c.id === root ? null : root,
          test_account: c.testAccount,
        });
      }
    }
    const warnings = near ? ['google_lists_limit_near'] : [];
    return noStore(reply).send({ data, truncated: truncated || data.length >= MAX_ACCOUNTS, warnings });
  });

  app.get<{ Params: { id: string }; Querystring: { login_account_id?: string } }>(
    `${BASE}/accounts/:id/conversion-actions`,
    async (req, reply) => {
      const id = typedAdId('account_id', 'google', req.params.id);
      const asked =
        req.query.login_account_id === undefined || req.query.login_account_id === ''
          ? null
          : typedAdId('login_account_id', 'google', req.query.login_account_id);
      const src = await pipeline.run(req, async (p) => ({
        ...(await source(req, p)),
        tenantId: tenantOf(p),
      }));
      const a = await access(src.tenantId, src.secretRef, 2);
      const login = await within(src.tenantId, a.token, src.root, id, asked);
      const owner = await deps.read.conversionOwner(a.token, id, login);
      if (owner.kind !== 'ok') throw refusal(owner, quota);
      const ownerId = owner.value.ownerId ?? id;
      // the owner above the account is a manager: asked through it, unless the person came through another manager
      const via = login ?? (ownerId !== id ? ownerId : null);
      const actions = await deps.read.conversionActions(a.token, ownerId, via === ownerId ? null : via);
      if (actions.kind !== 'ok') throw refusal(actions, quota);
      const data = actions.value.map((x) => ({
        id: x.id,
        name: x.name,
        type: x.type,
        category: x.category,
        counting_type: x.countingType,
        click_window_days: x.clickWindowDays,
        warnings: [
          ...(x.type === 'UPLOAD_CLICKS' ? [] : ['not_upload_clicks']),
          ...(x.clickWindowDays !== null && x.clickWindowDays < 30 ? ['short_click_window'] : []),
          ...(x.countingType === 'ONE_PER_CLICK' ? ['counts_one_per_click'] : []),
        ],
      }));
      return noStore(reply).send({
        owner_id: ownerId,
        login_account_id: via === ownerId ? null : via,
        data,
        truncated: actions.truncated,
        warnings: a.near ? ['google_lists_limit_near'] : [],
      });
    },
  );

  type AccountBody = { account_id: string; login_account_id?: string | null };
  app.put<{ Body: AccountBody }>(
    `${BASE}/account`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['account_id'],
          additionalProperties: NOTHING,
          properties: { account_id: { maxLength: 64 }, login_account_id: { maxLength: 64 } },
        },
      },
    },
    async (req, reply) => {
      if (req.validationError) throw bad('request', 'invalid');
      /** the checks of a pass that writes: the right, the business, the person, the numbers, the version shown */
      async function checks(p: PipelineContext) {
        const s = await source(req, p);
        await h.stepUp(req, p);
        const accountId = typedAdId('account_id', 'google', req.body.account_id);
        const l = req.body.login_account_id;
        const loginAccountId = l == null || l === '' ? null : typedAdId('login_account_id', 'google', l);
        const before = await currentAdConnection(p.tx, 'google', 'results');
        let replaces: { id: string; version: number } | null = null;
        if (before) {
          if (h.ifMatch(req) !== before.version) throw new ProblemError('precondition_failed');
          replaces = { id: before.id, version: before.version };
        } else if (req.headers['if-match']) throw new ProblemError('precondition_failed');
        return { ...s, accountId, loginAccountId, before, replaces, tenantId: tenantOf(p) };
      }
      const c1 = await pipeline.run(req, checks);
      // the owner of the conversion actions is what Data Manager sends to: asked once, outside every transaction
      const a = await access(c1.tenantId, c1.secretRef, 1);
      const asked = await within(c1.tenantId, a.token, c1.root, c1.accountId, c1.loginAccountId);
      const owner = await deps.read.conversionOwner(a.token, c1.accountId, asked);
      if (owner.kind !== 'ok') throw refusal(owner, quota);
      const ownerId = owner.value.ownerId ?? c1.accountId;
      const via = asked ?? (ownerId !== c1.accountId ? ownerId : null);
      const loginAccountId = via === ownerId ? null : via;
      const token = await readGoogleRefreshToken({
        secrets: deps.secrets,
        secretRef: c1.secretRef,
        tenantId: c1.tenantId,
      }).catch(() => {
        throw bad('token', 'no_access');
      });
      const run = <T>(fn: (tx: TenantTx) => Promise<T>) => pipeline.run(req, (p) => fn(p.tx));
      // reserve (committed), store, swap: as every connection (12b-1)
      // a later pass reads with the same token as the first, or the person saw something else (412)
      const same = async (p: PipelineContext) => {
        const c = await checks(p);
        if (c.secretRef !== c1.secretRef) throw new ProblemError('precondition_failed');
        return c;
      };
      const made = await pipeline.run(req, async (p) => {
        const c = await same(p);
        try {
          const row = await reserveAdConnection(h.ctx(req, p), {
            platform: 'google',
            purpose: 'results',
            accountId: ownerId,
            loginAccountId,
            ...(p.principal.kind === 'membership' ? { connectedBy: p.principal.id } : {}),
          });
          return { ...row, seen: c.before, replaces: c.replaces };
        } catch (clash) {
          if ((clash as { code?: string }).code === '23505') throw new ProblemError('precondition_failed');
          throw clash;
        }
      });
      try {
        await storeAdConnectionToken({ tenantId: c1.tenantId, run, secrets: deps.secrets }, made, token);
      } catch (e) {
        if (!(e instanceof AdConnectionNotStored)) throw e;
        const moved = await run((tx) => adConnectionMovedOn(tx, 'google', 'results', made.id, made.seen));
        throw new ProblemError(moved ? 'precondition_failed' : 'database_unavailable');
      }
      let body: Record<string, unknown> & { version: number };
      try {
        body = await pipeline.run(req, async (p) => {
          await same(p);
          const done = await activateAdConnection(h.ctx(req, p), made.id, { replaces: made.replaces });
          const others = await listAdConnections(p.tx, { platform: 'google' });
          return {
            ...h.present(done.connection),
            warnings: [
              ...connectWarnings(done.connection, made.seen, { others }),
              ...(a.near ? ['google_lists_limit_near'] : []),
            ],
          };
        });
      } catch (e) {
        await run((tx) => endAdConnectionBeingMade(tx, clock, made.id)).catch(() => undefined);
        await forgetAdConnectionSecrets({ run, secrets: deps.secrets, clock }).catch(() => undefined);
        throw e;
      }
      // the pick is done: its secret goes now; the old connection's secret as after every swap
      if (c1.pickId)
        await endGooglePicks({ run, secrets: deps.secrets, clock }, { id: c1.pickId }).catch(() => undefined);
      await forgetAdConnectionSecrets({ run, secrets: deps.secrets, clock }).catch(() => undefined);
      return noStore(reply).header('etag', `"${body.version}"`).send(body);
    },
  );

  app.delete(`${BASE}/pick`, async (req, reply) => {
    const memberId = await pipeline.run(req, async (p) => {
      await p.access.require(MANAGE);
      if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
      return p.principal.id;
    });
    await endGooglePicks(
      { run: (fn) => pipeline.run(req, (p) => fn(p.tx)), secrets: deps.secrets, clock },
      { memberId },
    );
    return noStore(reply).send({ ended: true });
  });
}

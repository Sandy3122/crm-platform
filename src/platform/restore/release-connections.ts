// The release of the old clinic's WhatsApp numbers and Meta Pages during a move (M12-02e; PADR-021, 031, 048, 081). One number or
// Page has one active route in the whole platform, so the old clinic must give it up before the new one can have it. Explicit
// operator steps, never a part of the move itself (tools/ops/move-connections.ts):
//
//   prepare-keys          the new tenant's keys and tokens are stored and checked. Nothing is taken away yet.
//   release-connections   the old clinic's connections are removed at the provider and here. The gap starts: until connect-target
//                         (connect-target.ts) nobody receives what patients write.
//
// Order of the release, so that a stop anywhere is finished by running it again:
//   1 the target's keys are checked once more; without them the release is refused, so no gap starts without need;
//   2 a row in the target says when the gap started and which connections it is about. From then on the target cannot be
//     opened before the gap is confirmed (tenancy/connection-gap.ts);
//   3 one connection after another, each removed by its own service: provider first, then route and row, then the secret. A
//     connection that is already removed is never asked for at the provider again;
//   4 secrets a stopped run left behind;
//   5 one audit row in the source.
// Both tenants are read again before every connection: a cancel of the move, or a target that was opened, stops the release.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  endPageRequestWithoutSecret,
  listMetaPages,
  META_PAGE_TOKEN_PURPOSE,
  MetaPageError,
  movePageRequestsIn,
  openMovePageRequest,
  type PageDeps,
  removeMetaPage,
  takeMovePageRequest,
} from '../leadads/index.ts';
import {
  type ConnectDeps,
  ConnectionError,
  endRequestWithoutSecret,
  GALLABOX_SECRET_PURPOSE,
  listConnections,
  type MoveRequest,
  moveRequestsIn,
  openMoveRequest,
  removeConnection,
  takeMoveRequest,
} from '../messaging/index.ts';
import { newSecretRef, SecretError, type SecretStore } from '../secrets/index.ts';
import { type ConnectionGap, connectionGapIn, GAP_STARTED, recordGap } from '../tenancy/connection-gap.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { type MoveMark, moveMarkOf } from '../tenancy/moved-out.ts';
import { requireOutside } from '../tenancy/outside.ts';
import type { WorkRegistry } from '../work/index.ts';
import { refuseWorkInFlight } from './moved-source.ts';

export type ConnectionMoveRefusal =
  | 'unknown_tenant'
  | 'same_tenant'
  /** one of the two is a partner's sandbox */
  | 'sandbox_tenant'
  /** the source is not marked as moved to this target, or the target does not name this source */
  | 'not_moved'
  /** the move was cancelled: only `release-connections --side target` may still run */
  | 'move_cancelled'
  /** --side target: only for the target of a cancelled move */
  | 'not_cancelled'
  /** the load has not finished, so the source's runs and messages may not have been ended */
  | 'move_unfinished'
  /** the target left maintenance since the move began */
  | 'target_opened'
  /** the source is not active in maintenance, or its offboarding has begun */
  | 'source_not_ready'
  /** this process cannot reach WhatsApp or Meta (secret store, public address or Meta app missing) */
  | 'not_configured'
  /** an id that is no connection of the source, or one that was not released */
  | 'unknown_connection'
  /** release: the target has no stored keys for a connection (ids: which) */
  | 'keys_missing'
  /** release: the target's keys or token did not pass their check (ids: which) */
  | 'keys_check_failed'
  /** another run of these steps is using the keys right now, or stopped less than two minutes ago */
  | 'busy'
  /** connect-target, confirm-gap: nothing was released */
  | 'nothing_released'
  /** confirm-gap: a released connection is not connected yet */
  | 'gap_not_ended'
  /** --leave names a connection that is connected in the target already */
  | 'already_connected'
  /** connect-unite: a visit type or service of the connection is not in the target yet */
  | 'service_missing';

export class ConnectionMoveRefused extends Error {
  readonly code: ConnectionMoveRefusal;
  readonly ids: readonly string[];
  constructor(code: ConnectionMoveRefusal, ids: readonly string[] = []) {
    super(`connection move refused: ${code}`);
    this.name = 'ConnectionMoveRefused';
    this.code = code;
    this.ids = ids;
  }
}

export interface ConnectionMoveDeps {
  db: Database;
  clock: Clock;
  registry: WorkRegistry;
  secrets: SecretStore | undefined;
  /** undefined: this process cannot reach Gallabox */
  whatsapp: ConnectDeps | undefined;
  /** undefined: this process cannot reach Meta */
  pages: PageDeps | undefined;
}

export interface ConnectionMoveActor {
  /** the old clinic */
  from: string;
  /** the new tenant */
  to: string;
  operator: string;
  ticket: string;
  /** false: a dry run (checks and counts; nothing is written here or changed at a provider) */
  confirm: boolean;
}

// ---- where the two tenants stand ----------------------------------------------------------------------------------------------

const pair = async (db: Database, i: { from: string; to: string }): Promise<[MoveMark, MoveMark]> => {
  if (i.from === i.to) throw new ConnectionMoveRefused('same_tenant');
  const source = await moveMarkOf(db, i.from);
  const target = await moveMarkOf(db, i.to);
  if (!source || !target) throw new ConnectionMoveRefused('unknown_tenant');
  // M12-19: asked here as well as before each provider call
  if (source.kind !== 'standard' || target.kind !== 'standard')
    throw new ConnectionMoveRefused('sandbox_tenant');
  return [source, target];
};
const isSealed = (target: MoveMark, from: string): boolean =>
  target.movedTo === from && target.movedTargetChanges === null && target.moveSource === from;

/**
 * Both tenants are exactly those of one finished move whose target was never opened. The finished load is also the proof that
 * the source's runs and unsent messages were ended: it is written only after that step.
 */
export async function requireMove(db: Database, i: { from: string; to: string }): Promise<void> {
  const [source, target] = await pair(db, i);
  if (isSealed(target, i.from)) throw new ConnectionMoveRefused('move_cancelled');
  if (source.movedTo !== i.to || source.movedTargetChanges === null || target.moveSource !== i.from)
    throw new ConnectionMoveRefused('not_moved');
  if (target.moveLoadedAt === null) throw new ConnectionMoveRefused('move_unfinished');
  if (source.state !== 'active' || source.mode !== 'maintenance' || source.offboardingStep !== null)
    throw new ConnectionMoveRefused('source_not_ready');
  if (
    target.state !== 'active' ||
    target.mode !== 'maintenance' ||
    target.movedOutAt !== null ||
    target.modeChanges !== source.movedTargetChanges
  )
    throw new ConnectionMoveRefused('target_opened');
}

/** The target of a cancelled move: closed for good, and it may still hold what connect-target gave it. */
async function requireSealed(db: Database, i: { from: string; to: string }): Promise<void> {
  const [, target] = await pair(db, i);
  if (!isSealed(target, i.from)) throw new ConnectionMoveRefused('not_cancelled');
  if (target.state !== 'active' || target.offboardingStep !== null)
    throw new ConnectionMoveRefused('source_not_ready');
}

/** In a transaction of the target that writes: it is still in maintenance, and stays so until the transaction ends. */
export async function holdTarget(tx: TenantTx, from: string): Promise<void> {
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'moved_to', 'move_source'])
    .executeTakeFirst();
  if (t?.moved_to) throw new ConnectionMoveRefused('move_cancelled');
  if (t?.move_source !== from) throw new ConnectionMoveRefused('not_moved');
  if (t.state !== 'active' || t.mode !== 'maintenance') throw new ConnectionMoveRefused('target_opened');
}

// ---- the source's connections ---------------------------------------------------------------------------------------------------

export interface SourceWhatsApp {
  id: string;
  accountId: string;
  channelId: string;
  displayPhone: string;
  /** not removed yet: the source still holds the number */
  live: boolean;
  paused: boolean;
}
export interface SourcePage {
  id: string;
  pageId: string;
  pageName: string;
  defaultLocationId: string | null;
  live: boolean;
  paused: boolean;
}

/** What this move is about: the source's live connections and the ones it released for this target. */
export async function sourceConnections(
  db: Database,
  from: string,
  gap: ConnectionGap | null,
): Promise<{ whatsapp: SourceWhatsApp[]; pages: SourcePage[] }> {
  const wa = new Set(gap?.whatsapp);
  const pg = new Set(gap?.pages);
  return db.withTenant(from, async (tx) => {
    const w = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['id', 'status', 'display_phone', 'provider_account_id', 'provider_channel_id'])
      .where('provider', '=', 'gallabox')
      .orderBy('id')
      .execute();
    const p = await tx.db
      .selectFrom('inbound.meta_page_connection')
      .select(['id', 'status', 'page_id', 'page_name', 'default_location_id'])
      .orderBy('id')
      .execute();
    return {
      whatsapp: w
        .filter((r) => r.status !== 'removed' || wa.has(r.id))
        .map((r) => ({
          id: r.id,
          accountId: r.provider_account_id ?? '',
          channelId: r.provider_channel_id ?? '',
          displayPhone: r.display_phone,
          live: r.status !== 'removed',
          paused: r.status === 'disabled',
        })),
      pages: p
        .filter((r) => r.status === 'active' || r.status === 'paused' || pg.has(r.id))
        .map((r) => ({
          id: r.id,
          pageId: r.page_id,
          pageName: r.page_name,
          defaultLocationId: r.default_location_id,
          live: r.status === 'active' || r.status === 'paused',
          paused: r.status === 'paused',
        })),
    };
  });
}

export const gapOf = (db: Database, to: string): Promise<ConnectionGap | null> =>
  db.withTenant(to, connectionGapIn);

/** Removes one stored secret; one that is already gone is what was wanted. */
export async function dropStored(secrets: SecretStore, ref: string): Promise<void> {
  try {
    await secrets.remove(ref as Parameters<SecretStore['remove']>[0]);
  } catch (e) {
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
}

// ---- prepare-keys -----------------------------------------------------------------------------------------------------------------

/** Keys and tokens as read from standard input. Never logged, printed or put into an error. */
export interface MoveKeys {
  whatsapp: { id: string; apiKey: string; apiSecret: string }[];
  pages: { id: string; token: string }[];
}
export interface PreparedConnection {
  /** the id of the SOURCE's connection */
  id: string;
  what: 'whatsapp' | 'page';
  /** `stored`: checked before (or a dry run found them); `check_failed`: refused or not reachable, and removed again */
  keys: 'checked' | 'stored' | 'missing' | 'check_failed' | 'connected';
}

type Kind = PreparedConnection['what'];
const requestsOf = (db: Database, to: string, what: Kind): Promise<MoveRequest[]> =>
  db.withTenant(to, what === 'whatsapp' ? moveRequestsIn : movePageRequestsIn);
const endFailed = (db: Database, clock: Clock, to: string, what: Kind, id: string): Promise<unknown> =>
  db.withTenant(
    to,
    (tx): Promise<unknown> =>
      what === 'whatsapp'
        ? endRequestWithoutSecret(tx, clock, id)
        : endPageRequestWithoutSecret(tx, clock, id),
  );

/** Whether a live connection of the target already holds the secret of this pending request (a connect that stopped half way). */
export async function heldInTarget(
  db: Database,
  to: string,
  what: Kind,
  secretRef: string,
): Promise<{ id: string; webhook: boolean } | undefined> {
  return db.withTenant(to, async (tx) => {
    if (what === 'page') {
      const p = await tx.db
        .selectFrom('inbound.meta_page_connection')
        .select('id')
        .where('secret_ref', '=', secretRef)
        .where('status', 'in', ['active', 'paused'])
        .executeTakeFirst();
      return p && { id: p.id, webhook: true };
    }
    const w = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['id', 'provider_webhook_id'])
      .where('secret_ref', '=', secretRef)
      .where('status', '<>', 'removed')
      .executeTakeFirst();
    return w && { id: w.id, webhook: w.provider_webhook_id !== null };
  });
}

/** The request for this run alone; refused while another run has it (see takeMoveRequest). */
export async function takeRequest(
  d: { db: Database; clock: Clock },
  to: string,
  what: Kind,
  r: MoveRequest,
): Promise<void> {
  const mine = await d.db.withTenant(to, (tx) =>
    what === 'whatsapp' ? takeMoveRequest(tx, d.clock, r.id) : takeMovePageRequest(tx, d.clock, r.id),
  );
  if (!mine) throw new ConnectionMoveRefused('busy', [r.sourceId]);
}

/** The secret goes first, then the row that names it: a stop in between is finished by the next run, or by the offboarding. */
export async function dropPrepared(
  d: { db: Database; clock: Clock; secrets: SecretStore },
  to: string,
  what: Kind,
  r: MoveRequest,
): Promise<void> {
  if (r.secretRef !== null) await dropStored(d.secrets, r.secretRef);
  await endFailed(d.db, d.clock, to, what, r.id);
}

/** Whether the stored keys work for this very number or Page; anything but a clear yes is a no. */
async function keysWork(
  d: ConnectionMoveDeps,
  c: SourceWhatsApp | SourcePage,
  ref: string,
): Promise<boolean> {
  try {
    if ('pageId' in c) return (await d.pages?.openChannel(ref).checkLeadAccess(c.pageId)) === true;
    const target = { accountId: c.accountId, channelId: c.channelId };
    return (await d.whatsapp?.openChannel(ref, target).health())?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Stores and checks the target's keys. Without keys for a connection it says whether some are stored. Keys given again replace
 * the ones stored before, which also cleans up after a run that stopped.
 */
export async function prepareKeys(
  d: ConnectionMoveDeps,
  i: ConnectionMoveActor & { keys: MoveKeys },
): Promise<PreparedConnection[]> {
  const { db, clock, secrets } = d;
  await requireMove(db, i);
  await db.withTenant(i.to, requireOutside);
  const { whatsapp, pages } = await sourceConnections(db, i.from, await gapOf(db, i.to));
  const given = new Map<string, { ref: () => ReturnType<typeof newSecretRef>; value: string }>();
  for (const k of i.keys.whatsapp) {
    const c = whatsapp.find((x) => x.id === k.id);
    if (!c) throw new ConnectionMoveRefused('unknown_connection', [k.id]);
    given.set(k.id, {
      ref: () => newSecretRef(GALLABOX_SECRET_PURPOSE),
      value: JSON.stringify({ apiKey: k.apiKey, apiSecret: k.apiSecret, displayPhone: c.displayPhone }),
    });
  }
  for (const k of i.keys.pages) {
    if (!pages.some((x) => x.id === k.id)) throw new ConnectionMoveRefused('unknown_connection', [k.id]);
    given.set(k.id, { ref: () => newSecretRef(META_PAGE_TOKEN_PURPOSE), value: k.token });
  }
  if (i.confirm && given.size > 0) {
    if (!secrets || (i.keys.whatsapp.length > 0 && !d.whatsapp) || (i.keys.pages.length > 0 && !d.pages))
      throw new ConnectionMoveRefused('not_configured');
  }

  const out: PreparedConnection[] = [];
  for (const what of ['whatsapp', 'page'] as const) {
    for (const c of what === 'whatsapp' ? whatsapp : pages) {
      const mine = (await requestsOf(db, i.to, what)).filter((r) => r.sourceId === c.id);
      if (mine.some((r) => r.connectionId !== null)) {
        out.push({ id: c.id, what, keys: 'connected' });
        continue;
      }
      const k = given.get(c.id);
      if (!k || !i.confirm || !secrets) {
        out.push({ id: c.id, what, keys: mine.length > 0 ? 'stored' : 'missing' });
        continue;
      }
      await requireMove(db, i);
      // a connect that stopped after it claimed the number owns its keys: connect-target finishes or undoes it first
      const held = await Promise.all(
        mine.map((r) => r.secretRef !== null && heldInTarget(db, i.to, what, r.secretRef)),
      );
      if (held.some(Boolean)) {
        out.push({ id: c.id, what, keys: 'stored' });
        continue;
      }
      for (const r of mine) {
        await takeRequest(d, i.to, what, r);
        await dropPrepared({ db, clock, secrets }, i.to, what, r);
      }
      const secretRef = k.ref();
      const id = await db.withTenant(i.to, async (tx) => {
        await holdTarget(tx, i.from);
        const common = { sourceId: c.id, secretRef, correlationId: uuidv7() };
        return 'pageId' in c
          ? openMovePageRequest(tx, d.registry, clock, { ...common, pageId: c.pageId, pageName: c.pageName })
          : openMoveRequest(tx, d.registry, clock, {
              ...common,
              accountId: c.accountId,
              channelId: c.channelId,
            });
      });
      await secrets.putAt(secretRef, k.value);
      if (await keysWork(d, c, secretRef)) out.push({ id: c.id, what, keys: 'checked' });
      else {
        const failed = { id, sourceId: c.id, secretRef, connectionId: null };
        await takeRequest(d, i.to, what, failed);
        await dropPrepared({ db, clock, secrets }, i.to, what, failed);
        out.push({ id: c.id, what, keys: 'check_failed' });
      }
    }
  }
  return out;
}

// ---- release-connections ----------------------------------------------------------------------------------------------------------

export interface ReleasedConnection {
  id: string;
  what: Kind;
  /**
   * `ready`: a dry run; `provider_failed`: the number stays with the old clinic, run it again; `not_tried`: an earlier one
   * failed; `unsubscribe_unconfirmed`: released here, but Meta did not confirm: Meta may still deliver
   */
  outcome: 'ready' | 'released' | 'unsubscribe_unconfirmed' | 'provider_failed' | 'not_tried';
}
export interface ReleaseReport {
  dryRun: boolean;
  /** what this run did or would do; empty when nothing was left to release */
  connections: ReleasedConnection[];
  /** WhatsApp numbers on Meta Cloud: this tool has no way to release them */
  byHand: string[];
  complete: boolean;
  gapStartedAt: Date | null;
}

export async function releaseConnections(
  d: ConnectionMoveDeps,
  i: ConnectionMoveActor & {
    /** `target`: frees what the target of a CANCELLED move holds, so the old clinic can connect it again */
    side: 'source' | 'target';
    /** source connections the operator gives up by name: released without keys and not connected in the target */
    leave: readonly string[];
  },
): Promise<ReleaseReport> {
  const { db, clock, secrets } = d;
  const holder = i.side === 'source' ? i.from : i.to;
  const standing = () => (i.side === 'source' ? requireMove(db, i) : requireSealed(db, i));
  await standing();
  await db.withTenant(holder, requireOutside);
  if (i.side === 'source') await db.withTenant(i.to, requireOutside);
  await db.withTenant(holder, (tx) => refuseWorkInFlight(tx, clock));

  const whatsapp = await listConnections(db, holder);
  const pages = await listMetaPages(db, holder);
  const live: ReleasedConnection[] = [
    ...whatsapp.map((c) => ({ id: c.id, what: 'whatsapp' as const, outcome: 'ready' as const })),
    ...pages.map((c) => ({ id: c.id, what: 'page' as const, outcome: 'ready' as const })),
  ];
  const unknown = i.leave.filter((id) => !live.some((c) => c.id === id));
  if (unknown.length > 0) throw new ConnectionMoveRefused('unknown_connection', unknown);
  if ((whatsapp.length > 0 && !d.whatsapp) || (pages.length > 0 && !d.pages))
    throw new ConnectionMoveRefused('not_configured');
  const byHand = await db.withTenant(holder, async (tx) =>
    (
      await tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select('id')
        .where('provider', '<>', 'gallabox')
        .where('status', '<>', 'removed')
        .orderBy('id')
        .execute()
    ).map((r) => r.id),
  );

  if (i.side === 'source') await requireWorkingKeys(d, i);
  const report = async (complete: boolean): Promise<ReleaseReport> => ({
    dryRun: !i.confirm,
    connections: live,
    byHand,
    complete,
    gapStartedAt: i.side === 'source' ? ((await gapOf(db, i.to))?.startedAt ?? null) : null,
  });
  if (!i.confirm) return report(true);

  const correlationId = uuidv7();
  if (i.side === 'source' && live.length > 0) {
    const pausedIds = [
      ...whatsapp.filter((c) => c.status === 'disabled'),
      ...pages.filter((c) => c.status === 'paused'),
    ].map((c) => c.id);
    await db.withTenant(i.to, async (tx) => {
      await holdTarget(tx, i.from);
      const gap = await connectionGapIn(tx);
      const known = new Set([...(gap?.whatsapp ?? []), ...(gap?.pages ?? [])]);
      const now = live.filter((c) => !known.has(c.id));
      const leaving = i.leave.filter((id) => !gap?.left.includes(id));
      if (now.length === 0 && leaving.length === 0) return;
      await recordGap(
        tx,
        GAP_STARTED,
        { ...i, source: i.from, at: clock.now(), correlationId },
        {
          whatsapp: now.filter((c) => c.what === 'whatsapp').map((c) => c.id),
          pages: now.filter((c) => c.what === 'page').map((c) => c.id),
          paused: pausedIds.filter((id) => now.some((c) => c.id === id)),
          left: leaving,
        },
      );
    });
  }

  let failed = false;
  for (const c of live) {
    if (failed) {
      c.outcome = 'not_tried';
      continue;
    }
    await standing();
    await db.withTenant(holder, async (tx) => {
      await requireOutside(tx);
      await refuseWorkInFlight(tx, clock);
    });
    c.outcome = await release(d, holder, c);
    failed = c.outcome === 'provider_failed';
  }
  if (secrets) {
    for (const ref of await leftoverSecrets(db, holder)) await dropStored(secrets, ref);
    // the target of a cancelled move also gives back the keys that were prepared and never used
    if (i.side === 'target')
      for (const what of ['whatsapp', 'page'] as const)
        for (const r of await requestsOf(db, holder, what))
          if (r.secretRef !== null && !(await heldInTarget(db, holder, what, r.secretRef))) {
            await takeRequest(d, holder, what, r);
            await dropPrepared({ db, clock, secrets }, holder, what, r);
          }
  }
  const n = (o: ReleasedConnection['outcome']): AuditValue => live.filter((c) => c.outcome === o).length;
  if (live.length > 0)
    await db.withTenant(holder, (tx) =>
      audit(tx, {
        actorType: 'operator',
        actorId: null,
        action: 'tenant.connections_released',
        entityType: 'tenant',
        entityId: holder,
        correlationId,
        data: {
          operator: i.operator,
          ticket: i.ticket,
          other_tenant: i.side === 'source' ? i.to : i.from,
          n_released: n('released'),
          n_unconfirmed: n('unsubscribe_unconfirmed'),
          n_failed: n('provider_failed'),
          n_not_tried: n('not_tried'),
        },
      }),
    );
  return report(!failed);
}

/** Every live connection of the source that is not given up has keys in the target that work now; else nothing is released. */
async function requireWorkingKeys(
  d: ConnectionMoveDeps,
  i: { from: string; to: string; leave: readonly string[] },
): Promise<void> {
  const gap = await gapOf(d.db, i.to);
  const left = new Set([...i.leave, ...(gap?.left ?? [])]);
  const { whatsapp, pages } = await sourceConnections(d.db, i.from, null);
  const missing: string[] = [];
  const refused: string[] = [];
  for (const [what, list] of [
    ['whatsapp', whatsapp],
    ['page', pages],
  ] as const) {
    const requests = await requestsOf(d.db, i.to, what);
    for (const c of list) {
      if (left.has(c.id)) continue;
      const ref = requests.findLast((r) => r.sourceId === c.id && r.secretRef !== null)?.secretRef;
      if (!ref) missing.push(c.id);
      else if (!(await keysWork(d, c, ref))) refused.push(c.id);
    }
  }
  if (missing.length > 0) throw new ConnectionMoveRefused('keys_missing', missing);
  if (refused.length > 0) throw new ConnectionMoveRefused('keys_check_failed', refused);
}

/** One connection, through the service that owns it. One that somebody else removed meanwhile is released. */
async function release(
  d: ConnectionMoveDeps,
  holder: string,
  c: { id: string; what: Kind },
): Promise<ReleasedConnection['outcome']> {
  try {
    if (c.what === 'whatsapp') {
      await removeConnection(d.whatsapp as ConnectDeps, holder, c.id);
      return 'released';
    }
    const v = await removeMetaPage(d.pages as PageDeps, holder, c.id);
    return v.status === 'unsubscribe_unconfirmed' ? 'unsubscribe_unconfirmed' : 'released';
  } catch (e) {
    if (e instanceof ConnectionError || e instanceof MetaPageError)
      return e.code === 'not_found' ? 'released' : 'provider_failed';
    throw e;
  }
}

/** The secrets that only removed connections name: a run that stopped after the row was marked can leave one behind. */
async function leftoverSecrets(db: Database, holder: string): Promise<string[]> {
  return db.withTenant(holder, async (tx) => {
    const w = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select('secret_ref')
      .where('status', '=', 'removed')
      .where('secret_ref', 'is not', null)
      .execute();
    const p = await tx.db
      .selectFrom('inbound.meta_page_connection')
      .select('secret_ref')
      .where('status', 'in', ['removed', 'unsubscribe_unconfirmed'])
      .execute();
    return [...w, ...p].flatMap((r) => (r.secret_ref === null ? [] : [r.secret_ref]));
  });
}

/** Command-line ids: uuids only, each once. */
export const connectionIds = (list: readonly string[]): string[] | undefined =>
  list.every(isUuid) ? [...new Set(list)] : undefined;

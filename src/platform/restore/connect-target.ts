// The new tenant of a move gets the old clinic's WhatsApp numbers and Meta Pages (M12-02e; PADR-021, 045, 048, 081), after
// release-connections.ts took them from the old one. The new tenant is in maintenance: the API answers 503 there, the workers
// hold its work, and it has no staff yet. So an operator command calls the same connect services the worker would.
//
// Per released number: connect, give it to the Locations it sent for in the old clinic, read the provider's template list once,
// and set the purpose the clinic gave each template. The purpose is read from the export of the move, never from the live source;
// Meta's status and category come only from the provider's list. Per released Page: connect, then the lead marks below.
//
// Lead marks. The first sweep after the reopening asks Meta for the leads of the last 48 hours. It would make every lead the
// export already brought a second time, because the new tenant's inbox is empty. So the leads the old clinic processed are
// entered here as processed, in the form lead processing itself writes; the sweep then finds them there. Only when the Inquiry
// made from that very lead exists in this tenant: a lead that arrived after the export was made has none here, and the sweep must
// bring it. A mark starts no work and no event.
//
// Every step can be repeated: a second run asks no provider to connect again what is connected.
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { exportPrefix, readExport } from '../export/index.ts';
import { type Files, FilesError } from '../files/index.ts';
import { uuidv7 } from '../ids.ts';
import { storeInboxEntry } from '../inbound/index.ts';
import { SWEEP_LOOKBACK_MS } from '../inbound/sweep.ts';
import {
  connectMetaPage,
  endMovePageRequestDone,
  finishMetaPageConnect,
  MetaPageError,
  movePageRequestsIn,
  type PageDeps,
  removeMetaPage,
  setMetaPagePaused,
} from '../leadads/index.ts';
import {
  applyTemplates,
  type ConnectDeps,
  ConnectionError,
  connectGallaboxStored,
  endMoveRequestDone,
  isMessagingError,
  listLocationLinks,
  listSettingsTemplates,
  type MessagingCheckDeps,
  type MoveRequest,
  moveRequestsIn,
  removeConnection,
  scheduleConnectionChecks,
  scheduleSilenceCheck,
  setConnectionPaused,
  setLocationConnection,
  setTemplatePlatformCategory,
} from '../messaging/index.ts';
import {
  type ConnectionGap,
  connectionGapIn,
  GAP_CONFIRMED,
  GAP_ENDED,
  GAP_LEFT,
  recordGap,
} from '../tenancy/connection-gap.ts';
import { requireOutside } from '../tenancy/outside.ts';
import {
  type ConnectionMoveActor,
  type ConnectionMoveDeps,
  ConnectionMoveRefused,
  dropPrepared,
  gapOf,
  heldInTarget,
  holdTarget,
  requireMove,
  type SourcePage,
  type SourceWhatsApp,
  sourceConnections,
  takeRequest,
} from './release-connections.ts';

/** The Inquiry module's part of the lead marks; each call is made in the tenant transaction it is given. */
export interface MovedLeadsPort {
  /** provider lead id -> the Inquiry made from it (a lead whose person was erased has none) */
  inquiriesOfLeads(tx: TenantTx, leadIds: readonly string[]): Promise<Map<string, string>>;
  /** which of these Inquiries this tenant has */
  existingInquiries(tx: TenantTx, inquiryIds: readonly string[]): Promise<Set<string>>;
}

export interface ConnectTargetDeps extends ConnectionMoveDeps {
  files: Files | undefined;
  templates: Pick<MessagingCheckDeps, 'clock' | 'affectedBookings' | 'tasks'>;
  leads: MovedLeadsPort;
}

export interface TargetWhatsApp {
  /** the id of the SOURCE's connection */
  id: string;
  /**
   * `still_in_old_clinic`: not released yet; `keys_needed`: run prepare-keys for it; `templates_not_read`: connected, but the
   * provider did not give its template list; any other value but `connected` and `ready`: the connect failed with that code
   */
  outcome: string;
  /** the new connection in the target */
  connectionId: string | null;
  locations: number;
  /** false: the export could not be read or holds no templates, so no purpose was set */
  purposesRead: boolean;
  /** `name (language)` of templates without a purpose: nothing goes out with them until the clinic sets it */
  withoutPurpose: string[];
}
export interface LeadMarks {
  /** leads that are in the target already: entered as processed, so the sweep does not make them again */
  marked: number;
  /** processed in the old clinic, but their Inquiry is not in the target: the sweep brings them */
  leftToSweep: number;
  /** processed, with no Inquiry left: maybe a person who was erased. The sweep may bring them back (M12-02f) */
  maybeErased: number;
  /** inbox ids of the old clinic: received, never processed, and too old for the sweep. Nothing brings these */
  lost: string[];
}
export interface TargetPage {
  id: string;
  outcome: string;
  connectionId: string | null;
  leads: LeadMarks | null;
}
export interface ConnectReport {
  dryRun: boolean;
  whatsapp: TargetWhatsApp[];
  pages: TargetPage[];
  /** ids given up by name */
  left: string[];
  complete: boolean;
  gapStartedAt: Date;
  gapEndedAt: Date | null;
  /** leads made during the gap are found again only when the target is open before this time */
  openBefore: Date;
}

const CONNECTED = 'connected';
const openBefore = (gap: ConnectionGap): Date => new Date(gap.startedAt.getTime() + SWEEP_LOOKBACK_MS);

export async function connectTarget(
  d: ConnectTargetDeps,
  i: ConnectionMoveActor & { leave: readonly string[] },
): Promise<ConnectReport> {
  const { db, clock } = d;
  await requireMove(db, i);
  await db.withTenant(i.to, requireOutside);
  let gap = await gapOf(db, i.to);
  if (!gap) throw new ConnectionMoveRefused('nothing_released');
  const released = [...gap.whatsapp, ...gap.pages];
  const unknown = i.leave.filter((id) => !released.includes(id));
  if (unknown.length > 0) throw new ConnectionMoveRefused('unknown_connection', unknown);
  const requests = [
    ...(await db.withTenant(i.to, moveRequestsIn)),
    ...(await db.withTenant(i.to, movePageRequestsIn)),
  ];
  const connected = i.leave.filter((id) =>
    requests.some((r) => r.sourceId === id && r.connectionId !== null),
  );
  if (connected.length > 0) throw new ConnectionMoveRefused('already_connected', connected);
  // what is given up needs its provider too: a connect that stopped half way is undone there
  if (
    i.confirm &&
    ((gap.whatsapp.length > 0 && !d.whatsapp) || (gap.pages.length > 0 && !d.pages) || !d.secrets)
  )
    throw new ConnectionMoveRefused('not_configured');
  const actor = { operator: i.operator, ticket: i.ticket, source: i.from, correlationId: uuidv7() };
  const more = i.leave.filter((id) => !gap?.left.includes(id));
  if (i.confirm && more.length > 0) {
    await db.withTenant(i.to, async (tx) => {
      await holdTarget(tx, i.from);
      await recordGap(tx, GAP_LEFT, { ...actor, at: clock.now() }, { left: more });
    });
    gap = (await gapOf(db, i.to)) as ConnectionGap;
  }
  const left = new Set([...gap.left, ...i.leave]);
  const source = await sourceConnections(db, i.from, gap);
  const wa = source.whatsapp.filter((c) => gap?.whatsapp.includes(c.id) && !left.has(c.id));
  const pages = source.pages.filter((c) => gap?.pages.includes(c.id) && !left.has(c.id));
  if (i.confirm) await dropLeft(d, i.to, left);

  const purposes = wa.length > 0 ? await exportedPurposes(db, d.files, i) : null;
  const report: ConnectReport = {
    dryRun: !i.confirm,
    whatsapp: [],
    pages: [],
    left: [...left].sort(),
    complete: false,
    gapStartedAt: gap.startedAt,
    gapEndedAt: gap.endedAt,
    openBefore: openBefore(gap),
  };
  for (const c of wa) report.whatsapp.push(await oneWhatsApp(d, i, c, purposes, gap));
  for (const c of pages) report.pages.push(await onePage(d, i, c, gap));
  if (!i.confirm) return report;

  report.complete = [...report.whatsapp, ...report.pages].every((c) => c.outcome === CONNECTED);
  if (report.complete && gap.endedAt === null) {
    const at = clock.now();
    await db.withTenant(i.to, async (tx) => {
      await holdTarget(tx, i.from);
      // the ids are counted again here: a release that goes on at this moment makes the gap longer
      const now = await connectionGapIn(tx);
      if (now?.whatsapp.length !== gap?.whatsapp.length || now?.pages.length !== gap?.pages.length) {
        report.complete = false;
        return;
      }
      await recordGap(
        tx,
        GAP_ENDED,
        { ...actor, at },
        {
          n_released: released.length,
          n_left: left.size,
          n_lead_marks: report.pages.reduce((n, p) => n + (p.leads?.marked ?? 0), 0),
        },
      );
      report.gapEndedAt = at;
    });
  }
  return report;
}

/** The operator says that somebody looked for the messages of the gap. Only then can the target be opened. */
export async function confirmGap(
  d: Pick<ConnectionMoveDeps, 'db' | 'clock'>,
  i: ConnectionMoveActor,
): Promise<{ dryRun: boolean; startedAt: Date; endedAt: Date; openBefore: Date }> {
  await requireMove(d.db, i);
  return d.db.withTenant(i.to, async (tx) => {
    await holdTarget(tx, i.from);
    const gap = await connectionGapIn(tx);
    if (!gap) throw new ConnectionMoveRefused('nothing_released');
    if (gap.endedAt === null) throw new ConnectionMoveRefused('gap_not_ended');
    if (i.confirm && gap.confirmedAt === null)
      await recordGap(
        tx,
        GAP_CONFIRMED,
        { ...i, source: i.from, at: d.clock.now(), correlationId: uuidv7() },
        { n_released: gap.whatsapp.length + gap.pages.length },
      );
    return {
      dryRun: !i.confirm,
      startedAt: gap.startedAt,
      endedAt: gap.endedAt,
      openBefore: openBefore(gap),
    };
  });
}

/** Two runs of prepare-keys at once leave two pairs of keys for one connection; the one that was not used goes. */
async function dropOthers(
  d: Parameters<typeof dropPrepared>[0],
  to: string,
  what: 'whatsapp' | 'page',
  requests: readonly MoveRequest[],
  used: string,
): Promise<void> {
  for (const r of requests.filter((x) => x.secretRef !== null && x.id !== used))
    await dropPrepared(d, to, what, r);
}

/** Keys that were prepared for a connection the operator gave up, and a half-made connection that holds them. */
async function dropLeft(d: ConnectTargetDeps, to: string, left: ReadonlySet<string>): Promise<void> {
  const secrets = d.secrets;
  if (!secrets) return;
  for (const what of ['whatsapp', 'page'] as const)
    for (const r of await d.db.withTenant(to, what === 'whatsapp' ? moveRequestsIn : movePageRequestsIn)) {
      if (!left.has(r.sourceId) || r.secretRef === null) continue;
      const held = await heldInTarget(d.db, to, what, r.secretRef);
      await takeRequest(d, to, what, r);
      if (held && what === 'whatsapp') await removeConnection(d.whatsapp as ConnectDeps, to, held.id);
      if (held && what === 'page') await removeMetaPage(d.pages as PageDeps, to, held.id);
      await dropPrepared({ ...d, secrets }, to, what, r);
    }
}

// ---- one WhatsApp number --------------------------------------------------------------------------------------------------------

type Actor = Pick<ConnectionMoveActor, 'from' | 'to' | 'confirm'>;

async function oneWhatsApp(
  d: ConnectTargetDeps,
  i: Actor,
  c: SourceWhatsApp,
  purposes: Purposes | null,
  gap: ConnectionGap,
): Promise<TargetWhatsApp> {
  const out: TargetWhatsApp = {
    id: c.id,
    outcome: 'ready',
    connectionId: null,
    locations: 0,
    purposesRead: purposes !== null,
    withoutPurpose: [],
  };
  if (c.live) return { ...out, outcome: 'still_in_old_clinic' };
  const requests = (await d.db.withTenant(i.to, moveRequestsIn)).filter((r) => r.sourceId === c.id);
  out.connectionId = requests.find((r) => r.connectionId !== null)?.connectionId ?? null;
  const pending = requests.findLast((r) => r.secretRef !== null);
  if (!i.confirm) {
    out.outcome = out.connectionId ? CONNECTED : pending ? 'ready' : 'keys_needed';
    return out;
  }
  const deps = d.whatsapp as ConnectDeps;
  await requireMove(d.db, i);
  await d.db.withTenant(i.to, requireOutside);
  if (out.connectionId === null) {
    if (!pending?.secretRef) return { ...out, outcome: 'keys_needed' };
    await takeRequest(d, i.to, 'whatsapp', pending);
    const held = await heldInTarget(d.db, i.to, 'whatsapp', pending.secretRef);
    if (held && !held.webhook) {
      // an earlier run stopped between the claim and the webhook: undone, as the worker does, never registered twice
      await removeConnection(deps, i.to, held.id);
      await dropPrepared({ ...d, secrets: deps.secrets }, i.to, 'whatsapp', pending);
      return { ...out, outcome: 'keys_needed' };
    }
    try {
      out.connectionId =
        held?.id ??
        (
          await connectGallaboxStored(deps, i.to, {
            secretRef: pending.secretRef,
            accountId: c.accountId,
            channelId: c.channelId,
            displayPhone: c.displayPhone,
          })
        ).id;
    } catch (e) {
      if (!(e instanceof ConnectionError)) throw e;
      // the service has undone what it did and deleted the keys
      await dropPrepared({ ...d, secrets: deps.secrets }, i.to, 'whatsapp', pending);
      return { ...out, outcome: e.code };
    }
    const id = out.connectionId;
    await d.db.withTenant(i.to, (tx) => endMoveRequestDone(tx, d.clock, pending.id, id));
    await dropOthers({ ...d, secrets: deps.secrets }, i.to, 'whatsapp', requests, pending.id);
  }
  const id = out.connectionId;
  const links = await d.db.withTenant(i.from, (tx) => listLocationLinks(tx, c.id));
  await d.db.withTenant(i.to, async (tx) => {
    await holdTarget(tx, i.from);
    const mine = new Set(
      (await tx.db.selectFrom('platform.location').select('id').execute()).map((l) => l.id),
    );
    for (const l of links.filter((x) => mine.has(x.locationId))) {
      await setLocationConnection(tx, l.locationId, id);
      out.locations++;
    }
    // a run that stopped right after the webhook was stored has not armed them; each is armed once
    const correlationId = uuidv7();
    await scheduleSilenceCheck(tx, d.registry, d.clock, id, correlationId);
    await scheduleConnectionChecks(tx, d.registry, d.clock, id, correlationId);
  });
  out.withoutPurpose = await readTemplates(d, i, c, id, purposes).catch((e: unknown) => {
    if (!isMessagingError(e)) throw e;
    out.outcome = 'templates_not_read';
    return [];
  });
  // paused in the old clinic: it stores what arrives and sends nothing, here as there
  if (gap.paused.includes(c.id)) await setConnectionPaused(deps, i.to, id, true);
  if (out.outcome === 'ready') out.outcome = CONNECTED;
  return out;
}

/** The provider's list, the clinic's purposes, then the list once more: a template takes Meta's state only once it has a purpose. */
async function readTemplates(
  d: ConnectTargetDeps,
  i: Actor,
  c: SourceWhatsApp,
  connectionId: string,
  purposes: Purposes | null,
): Promise<string[]> {
  const secretRef = await d.db.withTenant(i.to, async (tx) => {
    await requireOutside(tx);
    const r = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select('secret_ref')
      .where('id', '=', connectionId)
      .executeTakeFirstOrThrow();
    return r.secret_ref as string;
  });
  const list = await (d.whatsapp as ConnectDeps)
    .openChannel(secretRef, { accountId: c.accountId, channelId: c.channelId })
    .listTemplates();
  return d.db.withTenant(i.to, async (tx) => {
    await holdTarget(tx, i.from);
    await applyTemplates(d.templates, tx, connectionId, list);
    for (const t of await listSettingsTemplates(tx, connectionId)) {
      const purpose = purposes?.get(purposeKey(c.id, t.name, t.language));
      if (t.awaitingPlatformCategory && purpose)
        await setTemplatePlatformCategory(tx, d.registry, d.clock, t.id, purpose, uuidv7());
    }
    await applyTemplates(d.templates, tx, connectionId, list);
    return (await listSettingsTemplates(tx, connectionId))
      .filter((t) => t.awaitingPlatformCategory)
      .map((t) => `${t.name} (${t.language})`);
  });
}

type Purposes = Map<string, 'transactional' | 'marketing'>;
const purposeKey = (connectionId: string, name: string, language: string) =>
  JSON.stringify([connectionId, name, language]);
const TEMPLATES = 'whatsapp_templates';

/**
 * The purpose staff gave each template, from the export the target was loaded from. The file must be the one the export row
 * describes (size, SHA-256, rows). Null when it cannot be read or was made before the export held templates: then no purpose
 * is set, every template stays blocked, and the command says so.
 */
async function exportedPurposes(
  db: Database,
  files: Files | undefined,
  i: { from: string; to: string },
): Promise<Purposes | null> {
  const exportId = await db.withTenant(
    i.to,
    async (tx) =>
      (await tx.db.selectFrom('platform.tenant').select('last_restore_export').executeTakeFirst())
        ?.last_restore_export,
  );
  if (!exportId || !files) return null;
  const record = await db.withTenant(i.from, (tx) => readExport(tx, exportId));
  const entry = record?.manifest?.files.find((f) => f.entity === TEMPLATES);
  if (record?.state !== 'done' || entry?.name !== `${TEMPLATES}.jsonl`) return null;
  let body: Buffer;
  try {
    body = await files.get(i.from, `${exportPrefix(exportId)}${entry.name}`);
  } catch (e) {
    if (e instanceof FilesError) return null;
    throw e;
  }
  if (body.length !== entry.bytes || createHash('sha256').update(body).digest('hex') !== entry.sha256)
    return null;
  const out: Purposes = new Map();
  for (const line of body.toString('utf8').split('\n')) {
    if (line === '') continue;
    const t = JSON.parse(line) as Record<string, unknown>;
    const p = t.platform_category;
    if (t.awaiting_platform_category !== false || (p !== 'transactional' && p !== 'marketing')) continue;
    out.set(purposeKey(String(t.connection_id), String(t.template_name), String(t.language)), p);
  }
  return out;
}

// ---- one Page -------------------------------------------------------------------------------------------------------------------

async function onePage(
  d: ConnectTargetDeps,
  i: Actor,
  c: SourcePage,
  gap: ConnectionGap,
): Promise<TargetPage> {
  const out: TargetPage = { id: c.id, outcome: 'ready', connectionId: null, leads: null };
  if (c.live) return { ...out, outcome: 'still_in_old_clinic' };
  const requests = (await d.db.withTenant(i.to, movePageRequestsIn)).filter((r) => r.sourceId === c.id);
  out.connectionId = requests.find((r) => r.connectionId !== null)?.connectionId ?? null;
  const pending = requests.findLast((r) => r.secretRef !== null);
  if (!i.confirm) {
    out.outcome = out.connectionId ? CONNECTED : pending ? 'ready' : 'keys_needed';
    return out;
  }
  const deps = d.pages as PageDeps;
  await requireMove(d.db, i);
  await d.db.withTenant(i.to, requireOutside);
  if (out.connectionId === null) {
    if (!pending?.secretRef) return { ...out, outcome: 'keys_needed' };
    const secretRef = pending.secretRef;
    await takeRequest(d, i.to, 'page', pending);
    try {
      const held = await heldInTarget(d.db, i.to, 'page', secretRef);
      const location = c.defaultLocationId;
      const known =
        location !== null &&
        (await d.db.withTenant(i.to, (tx) =>
          tx.db.selectFrom('platform.location').select('id').where('id', '=', location).executeTakeFirst(),
        )) !== undefined;
      out.connectionId = (
        held
          ? await finishMetaPageConnect(deps, i.to, held.id)
          : await connectMetaPage(deps, i.to, {
              secretRef,
              pageId: c.pageId,
              pageName: c.pageName,
              defaultLocationId: known ? location : null,
            })
      ).id;
    } catch (e) {
      if (!(e instanceof MetaPageError)) throw e;
      // a claim that could not be finished keeps its token: the next run goes on with it
      if (!(await heldInTarget(d.db, i.to, 'page', secretRef)))
        await dropPrepared({ ...d, secrets: deps.secrets }, i.to, 'page', pending);
      return { ...out, outcome: e.code };
    }
    const id = out.connectionId;
    await d.db.withTenant(i.to, (tx) => endMovePageRequestDone(tx, d.clock, pending.id, id));
    await dropOthers({ ...d, secrets: deps.secrets }, i.to, 'page', requests, pending.id);
  }
  out.leads = await markMovedLeads(d, i, c.pageId, out.connectionId);
  if (gap.paused.includes(c.id)) await setMetaPagePaused(deps, i.to, out.connectionId, true);
  return { ...out, outcome: CONNECTED };
}

const LEAD_BATCH = 500;
/** The sweep looks back 48 hours from a moment after this one, so every lead it can list was received later than this. */
const MARK_MARGIN_MS = 24 * 3_600_000;

async function markMovedLeads(
  d: ConnectTargetDeps,
  i: Actor,
  pageId: string,
  connectionId: string,
): Promise<LeadMarks> {
  const { db, clock } = d;
  const now = clock.now().getTime();
  const out: LeadMarks = { marked: 0, leftToSweep: 0, maybeErased: 0, lost: [] };
  const routeId = await db.withTenant(
    i.to,
    async (tx) =>
      (
        await tx.db
          .selectFrom('inbound.meta_page_connection')
          .select('route_id')
          .where('id', '=', connectionId)
          .executeTakeFirstOrThrow()
      ).route_id,
  );
  const ofPage = (tx: TenantTx) =>
    tx.db
      .selectFrom('inbound.inbox as e')
      .innerJoin('inbound.route as r', 'r.id', 'e.route_id')
      .where('e.system', '=', 'meta_leadgen')
      .where('r.system', '=', 'meta_leadgen')
      .where('r.external_id', '=', pageId);
  out.lost = (
    await db.withTenant(i.from, (tx) =>
      ofPage(tx)
        .select('e.id')
        .where('e.processed', '=', false)
        .where('e.received_at', '<', new Date(now - SWEEP_LOOKBACK_MS))
        .orderBy('e.id')
        .execute(),
    )
  ).map((r) => r.id);

  for (let after: string | undefined; ; ) {
    const from = after;
    const batch = await db.withTenant(i.from, async (tx) => {
      let q = ofPage(tx)
        .select(['e.id', 'e.vendor_event_id', 'e.received_at', 'e.lead_outcome'])
        .where('e.processed', '=', true)
        .where('e.received_at', '>=', new Date(now - SWEEP_LOOKBACK_MS - MARK_MARGIN_MS));
      if (from !== undefined) q = q.where('e.id', '>', from);
      const rows = await q.orderBy('e.id').limit(LEAD_BATCH).execute();
      const leads = rows.map((r) => r.vendor_event_id);
      return { rows, made: leads.length > 0 ? await d.leads.inquiriesOfLeads(tx, leads) : new Map() };
    });
    if (batch.rows.length === 0) return out;
    await db.withTenant(i.to, async (tx) => {
      await holdTarget(tx, i.from);
      const here = await d.leads.existingInquiries(tx, [...batch.made.values()]);
      for (const e of batch.rows) {
        const inquiry = batch.made.get(e.vendor_event_id);
        if (inquiry === undefined) out.maybeErased++;
        else if (!here.has(inquiry)) out.leftToSweep++;
        else {
          await enterProcessed(tx, clock, routeId, e.vendor_event_id, e.received_at);
          out.marked++;
        }
      }
    });
    after = batch.rows.at(-1)?.id;
  }
}

/** The entry as lead processing leaves it. One a webhook stored meanwhile is ended too: its waiting work then does nothing. */
async function enterProcessed(
  tx: TenantTx,
  clock: Clock,
  routeId: string,
  leadId: string,
  receivedAt: Date,
): Promise<void> {
  const { id } = await storeInboxEntry(tx, {
    routeId,
    system: 'meta_leadgen',
    vendorEventId: leadId,
    eventType: 'leadgen',
    source: 'sweep',
    receivedAt,
  });
  await tx.db
    .updateTable('inbound.inbox')
    .set({ processed: true, processed_at: clock.now(), lead_outcome: 'created' })
    .where('id', '=', id)
    .where('processed', '=', false)
    .execute();
}

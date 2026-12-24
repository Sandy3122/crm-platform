// The restore sinks (M11-12; PADR-021 step 4, PADR-030 related record sets, PADR-029 erasure wins).
//
// A sink loads the rows of ONE entity type of a tenant export back into the tenant of the caller's transaction. It is
// built from that entity's export source (src/platform/export, `tableSource`), so the table, the columns and the key are
// written down once per module: the restore writes back exactly the allow-listed columns that went out, nothing more.
//
//  * Insert by stable id, never update or delete: `insert ... on conflict (tenant_id, <key>) do nothing`. A row that is
//    still live keeps its live values (changes made since the incident win; PADR-021 step 5 reconciles them), and a
//    second run changes nothing. tenant_id is never read from the file: it is the column default (the transaction's
//    tenant), and row level security checks every row.
//  * A row whose reference is missing in the target (`requires`, e.g. a Contact's Location) is not loaded and counted:
//    PADR-030 "a missing reference is an explicit recovery decision, never an invented record".
//  * `erasedRefs` names the columns whose ids the runner checks against the live erasure ledger before loading: a row
//    naming an erased id is skipped (the erased record and every row it owns).
//  * `feed`: the change-feed entity type of the rows, when they have one; the runner records one entry per row actually
//    inserted, origin `restore`. No business event is ever emitted (PADR-021 Stage 06/08 notes).
import type { Clock } from '../clock/index.ts';
import { type Database, type RawBuilder, sql, type TenantTx } from '../db/index.ts';
import type { ExportKey, ExportSource } from '../export/core.ts';
import type { FeedEntityType } from '../feed/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import type { OwnersOf } from './owners.ts';

export type RestoreRefusal =
  /** no such tenant (source or target) */
  | 'unknown_tenant'
  /** the source or the target is deleted (tombstoned) */
  | 'tenant_deleted'
  /** the target is not active in maintenance mode */
  | 'not_in_maintenance'
  /** M12-19: a move from or into a partner's sandbox (made-up records) */
  | 'sandbox_tenant'
  /** a move onto the source itself */
  | 'same_tenant'
  /** the export id is not a done export of the source tenant (another tenant's id and an unknown one alike) */
  | 'export_not_found'
  /** no files helper in this deployment */
  | 'files_unavailable'
  /** a file missing or changed: row count, byte count or SHA-256 differs from the manifest, or the manifest itself */
  | 'export_mismatch'
  /** the export was written by a newer schema than this build's database */
  | 'restore_schema_newer'
  /** a move whose source is still live: it must be in maintenance, so nobody changes it meanwhile */
  | 'source_live'
  /** M12-02a: a move whose source is suspended: its reminders still go out. Reactivate it, start maintenance, run again */
  | 'source_suspended'
  /** M12-02a: the source was already moved to another tenant */
  | 'source_moved'
  /** M12-02a: the tenant to load into is marked as moved out (or its own move was cancelled): it can only be offboarded */
  | 'moved_out'
  /** M12-02a: the move was cancelled while it ran */
  | 'move_cancelled'
  /** M12-02a: a cancel of this move stopped half way (both tenants are marked): run the cancel again */
  | 'cancel_unfinished'
  /** M12-02a: a worker still holds work of the source (a send may be with the provider); run again in a few minutes */
  | 'work_in_flight'
  /**
   * M12-02a: a move only goes into a new and empty tenant: never opened since it was put in maintenance, not the target of
   * another move, nothing restored into it, no records, connection, published workflow or second person of its own (the
   * entity code says which)
   */
  | 'target_not_new'
  /** M12-02a, cancel: the two tenants are given the wrong way round (nothing changed) */
  | 'wrong_way_round'
  /** M12-02a, cancel: the source is not marked as moved to this target */
  | 'not_moved'
  /** M12-02a: the target left maintenance after the move began, so it may have sent */
  | 'target_opened'
  /** M12-02a, cancel; M12-02d, a move that has not begun: the offboarding of the source was requested */
  | 'offboarding_started'
  /** M12-02b, the Unite read: the target of a move whose load has not finished */
  | 'move_unfinished'
  /** M12-02b: the tenant this one names as its source is not marked as moved to it */
  | 'not_the_source'
  /** M12-02b: no such unfinished run in this stay in maintenance: nothing to give up */
  | 'run_not_found'
  /** M12-02b: a load into this tenant is running, or stopped before its end */
  | 'restore_unfinished'
  /** M12-02b: no erasure fingerprint key here, so an erased person could not be told from a new patient */
  | 'erasure_key_missing'
  /** M12-02b: the tenant was reopened, or something was restored, while Unite was being read */
  | 'changed_meanwhile'
  /**
   * A move, and the target holds a row of a record (or of a WhatsApp sender) the source erased after it was loaded: the marker is not
   * set (PADR-029), and every later run refuses too (M12-02f). The way out is to cancel and move into a new tenant
   */
  | 'source_erased_during_move'
  /** M12-02f: the old clinic of a move holds an erasure this tenant does not know: run the move again, which copies it */
  | 'erasures_not_copied'
  /** M12-02f: a deletion of the old clinic has not run to its end; in maintenance it waits, and after a move it would never run */
  | 'erasure_unfinished'
  /** M12-02h: a wait for another command's lock, or a slow statement, reached the limit: nothing of that step was written */
  | 'waited_too_long'
  /** M12-02d: a worker writes an export of the tenant to load into: it would hold a part of what is being loaded */
  | 'export_running'
  /** M12-02d, a move: the export was not made for a move in this maintenance of the old clinic, so later changes may be missing in it */
  | 'export_before_maintenance'
  /** M12-02d, the export for a move: the named person is no active staff member of the clinic with every export permission */
  | 'not_export_admin'
  /** M12-04: people were erased here, but the fingerprint key (or the version of it they were written with) is not configured, so their numbers cannot be recognised */
  | 'fingerprint_key_missing'
  /** M12-04: the configured key is not the one that wrote these fingerprints (or nothing can prove that it is) */
  | 'fingerprint_key_wrong'
  /** M12-04: the export has more rows or bytes than this command may hold in memory; nothing was read or written */
  | 'export_too_large'
  /** M12-04: a move, and the clinic had unprocessed messages at the export that nobody accepted to leave behind */
  | 'messages_waiting'
  /** M12-05: website entries or Meta leads the other tenant of the move received stay behind there, and nobody accepted that */
  | 'entries_left_behind'
  /** M12-02c: somebody began to open the clinic in this maintenance: nothing may be loaded, read or set up behind it */
  | 'opening_begun'
  /** M12-02c, the reminders step: read Unite first (never run, or something was loaded since) */
  | 'unite_not_read'
  /** M12-02c: nothing was loaded and no move cancelled in this maintenance: every reminder is as it was */
  | 'nothing_to_set_up'
  /** M12-02c: a booking to leave out is not one of this clinic (the ids stand where the entity code stands) */
  | 'unknown_booking'
  /** M12-02c: messages wait unread in the old clinic of the move; the operator must name how many (the number stands there) */
  | 'messages_not_accepted'
  /** the database refused a batch (another unique key, a reference, a check): the SQLSTATE and the entity code only */
  | 'load_failed';

/**
 * A refusal of the restore tool: a code, the entity code and the SQLSTATE where they apply; never a value from a record
 * (the database's own message, detail and row are dropped).
 */
export class RestoreRefused extends Error {
  readonly code: RestoreRefusal;
  readonly entity: string | undefined;
  readonly sqlstate: string | undefined;
  constructor(code: RestoreRefusal, entity?: string, sqlstate?: string) {
    super(`restore refused: ${code}${entity ? ` (${entity}${sqlstate ? ` ${sqlstate}` : ''})` : ''}`);
    this.name = 'RestoreRefused';
    this.code = code;
    this.entity = entity;
    this.sqlstate = sqlstate;
  }
}

export interface LoadResult {
  /** rows whose references all exist in the target */
  eligible: number;
  /** rows actually inserted */
  inserted: number;
  /**
   * M12-02h: rows whose own key was in the target before this run, looked up and never worked out. The eligible rows that
   * are neither inserted nor present were left out: something in the target stands against them.
   */
  present: number;
  /** id and version of each inserted row, for the change feed (sinks with a `feed` entity type only) */
  changed: { id: string; version: number }[];
  /** ids of the rows actually inserted, for entities keyed by `id` (a later sink may load only into these) */
  ids?: string[];
  /**
   * M11-13 review: ids of rows deliberately not loaded and listed for an administrator to review (ids only): a role
   * assignment of a removed member, of a member whose roles changed since the export, or of a service client.
   */
  held?: string[];
  /** M12-03: loaded, but a person must look at it: code -> how many, and ids or codes that say where */
  attention?: Record<string, RestoreAttention>;
}

/** M12-03: `count` things of one kind; `ids` are ids or codes only (they may name fewer than `count`: see each code) */
export interface RestoreAttention {
  count: number;
  ids: string[];
  /** waiting_runs_ended only: every one of those runs, the earliest due first; never cut */
  runs?: EndedRun[];
  /** role_permissions_left_out only: the roles, and what each does not have */
  roles?: RoleToCheck[];
}

/**
 * M12-02h: a role that lacks permissions the export gives it. `name` was typed by the clinic: for the operator's screen
 * only, never for the audit data or a log.
 */
export interface RoleToCheck {
  roleId: string;
  name: string;
  permissions: string[];
}

/** An automation run that was waiting in the export and does not go on: stored as ended, or left out. Ids, codes and times only. */
export interface EndedRun {
  runId: string;
  workflowId: string;
  /** the record the run is about: booking, contact, inquiry, task or deal */
  recordType: string;
  recordId: string;
  /** M16-08a2: the Setup of the run, by its id; null = the first Setup (a run made before Setups, or an older export) */
  setupId: string | null;
  /** the step it stood on (its id in the workflow); null when the export does not hold that version */
  stepId: string | null;
  /** when that step was due, as the export knew it; null when it was not worked out yet */
  dueAt: Date | null;
  /** due before the load: what comes after the step may have happened late, or in the old clinic, or not at all */
  alreadyDue: boolean;
  /** the record is not in this tenant, so the run itself was not written either */
  recordMissing: boolean;
  /** M16-08a2: the run had still to start the Setups after it; they do not start either */
  laterSetupsNotStarted: boolean;
}

/** The earliest due first; one without a due time before all others, because nobody can tell. */
export const byDue = (a: EndedRun, b: EndedRun): number =>
  (a.dueAt?.getTime() ?? 0) - (b.dueAt?.getTime() ?? 0) || (a.runId < b.runId ? -1 : 1);

/** What a sink is told about the run (M11-13). */
export interface LoadCtx {
  move: boolean;
  /** per entity code: ids of the rows THIS run inserted so far (earlier stages) */
  inserted: ReadonlyMap<string, readonly string[]>;
  /** every row of the export, per entity code (read only) */
  exportRows: ReadonlyMap<string, readonly Record<string, unknown>[]>;
  /** the platform clock's now, for grants that expire */
  now: Date;
  /** the run's correlation id, for the audit rows a sink writes */
  correlationId: string;
  /** for a sink that writes through its module's own function, which records the change */
  registry: WorkRegistry;
  /** the rows of this batch that are not loaded because of an erased person: nothing of them is ever written */
  erasedRows?: readonly Record<string, unknown>[];
  /** a move only: what the sink's `readSource` found in the old clinic */
  sourceChanges?: readonly AuditChange[];
}

/** One audit row about a setting (see changed-since.ts). */
export interface AuditChange {
  id: string;
  at: Date;
  action: string;
  entityId: string | null;
  data: Record<string, unknown>;
}

/**
 * M11-13 re-audit: a row that names no person itself but belongs to people through another exported entity (a booking
 * through its attendees; a booking's Unite link through the same attendees). The runner looks those people up in the
 * erasure ledger, from the EXPORT's rows, and skips the row: `all` when every such person is erased (and there is at
 * least one), `any` when one is. The erased people are counted in skippedErasedIds like any other.
 */
export interface ErasedVia {
  /** this row's column naming the parent (a booking's own id; a link's booking_id) */
  column: string;
  /** the exported entity whose rows name the people (booking_attendees) */
  entity: string;
  /** that entity's column naming the parent */
  parentColumn: string;
  /** that entity's column naming the person */
  personColumn: string;
  when: 'all' | 'any';
}

/** M12-04: what a sink's `before` gets. */
export interface BeforeCtx {
  tenantId: string;
  exportRows: LoadCtx['exportRows'];
  clock: Clock;
  /** throws the refusal when the target left maintenance, or was sealed or deleted (a transaction of its own) */
  stillAllowed(): Promise<void>;
  /** the load lock and the lifecycle lock, as every batch takes them, for the caller's transaction (any role) */
  lock(tx: TenantTx): Promise<void>;
}

export interface RestoreSink {
  entity: string;
  /** load order: lower stages first (configuration, then records, then the rows that link them) */
  stage: number;
  /** columns whose ids are checked against the erasure ledger (a row naming an erased id is skipped) */
  erasedRefs: readonly string[];
  /** the people the row belongs to through another exported entity (see ErasedVia) */
  erasedVia?: ErasedVia;
  /**
   * M11-13: loaded only by an in-place restore. A move skips it and the report says so (role assignments name the
   * source's people: in the new tenant they are invited again).
   */
  inPlaceOnly?: boolean;
  /** M12-03: why a move skips an `inPlaceOnly` entity; default `invite_again` */
  moveReason?: NotRestoredReason;
  /** a column naming another row of the same entity (merged_into): rows are ordered so the named row loads first */
  selfRef?: string;
  /** the change-feed entity type of these rows; absent: no feed entry (configuration) */
  feed?: FeedEntityType;
  /** M12-02a: whether the tenant has a row of this entity; only for a clinic's records, never for its set-up */
  hasAny?(tx: TenantTx): Promise<boolean>;
  /**
   * M12-02h: these rows are written only together with the row of `entity` they name in `column`, in ITS transaction, and
   * only when this run inserted that row (a role's permissions). `loadInto` writes them for the rows just inserted; `load`
   * then writes nothing and only counts. So a load that stops never leaves the one without the other.
   */
  into?: { column: string; entity: string };
  loadInto?(tx: TenantTx, parentIds: readonly string[], ctx: LoadCtx): Promise<void>;
  /**
   * M12-04: whether one of these rows is sure to be refused by the database, because a row with another id has its name or
   * code already. Only for set-up a new tenant can have; asked before the load closes or writes anything.
   */
  taken?(tx: TenantTx, rows: readonly Record<string, unknown>[]): Promise<boolean>;
  /** the only columns a row of this entity may carry; a row with any other key refuses the whole restore */
  columns?: readonly string[];
  /** M12-04: the people and WhatsApp senders each row belongs to, worked out from the whole export (see owners.ts) */
  owners?(exportRows: LoadCtx['exportRows']): OwnersOf;
  /**
   * M12-04: run once before the first batch of a confirmed load, in transactions of its own; safe to repeat. Whoever writes
   * there calls `stillAllowed` right before, and `lock` first inside the writing transaction.
   */
  before?(db: Database, c: BeforeCtx): Promise<void>;
  /**
   * M12-02f, a move only: whether the target holds one of these rows. Asked for the rows a batch leaves out because of an erasure: one
   * that is there was loaded before the old clinic erased the person. Every sink that checks erasures must answer it.
   */
  holds?(tx: TenantTx, rows: readonly Record<string, unknown>[]): Promise<boolean>;
  /** M12-06a: `load` is called once also when the export has no row, because a setting that is missing then must be named */
  evenWithoutRows?: boolean;
  /**
   * M12-06a, a move only: the changes the OLD clinic made after the export; `load` gets them as `ctx.sourceChanges`. Read before
   * the first batch, in a transaction of the source.
   */
  readSource?(tx: TenantTx, exportRows: LoadCtx['exportRows']): Promise<readonly AuditChange[]>;
  /** inserts the rows (already filtered for erased ids) in the caller's tenant transaction */
  load(tx: TenantTx, rows: readonly Record<string, unknown>[], ctx: LoadCtx): Promise<LoadResult>;
}

/** rows of one statement of `loadInto` */
const INTO_ROWS = 500;
const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
const TABLE = /^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$/;

export interface Requirement {
  /** the column of this row */
  column: string;
  /** the table whose `id` it names (row level security keeps the check to the transaction's tenant) */
  table: string;
}

/** Entity types with feed entries that are set-up, not records: an empty new clinic may already have them. */
const SET_UP_FEEDS: readonly FeedEntityType[] = ['booking_service', 'bookable_resource', 'resource_type'];

/** The sink of one exported entity type, from its export source (table, columns and key as exported). */
export function tableSink(
  source: ExportSource,
  opts: {
    stage: number;
    erasedRefs?: readonly string[];
    requires?: readonly Requirement[];
    selfRef?: string;
    feed?: FeedEntityType;
    /**
     * A row that collides with a live one under ANY unique key, not only its id, is left out (and counted in `leftOut`) instead
     * of refusing the run; the rows that reference it are then left out as missing references. For set-up with a natural key (a
     * role's name), and for records where the live row says the same thing or something newer: each use says which. Never where
     * the collision would lose something nobody hears of: list it then.
     */
    skipAnyConflict?: boolean;
    /** M12-04: the columns of its other unique key, when a collision refuses the load: see RestoreSink.taken */
    uniqueBy?: readonly string[];
    /**
     * Columns written as null on a MOVE (owner's decision, M11-12 review): Membership ids of the source tenant (who
     * recorded, verified, revoked or created) mean nothing in the new tenant. An in-place restore keeps them.
     */
    clearOnMove?: readonly string[];
    /** M11-13: loaded by an in-place restore only; a move skips the entity (see RestoreSink.inPlaceOnly) */
    inPlaceOnly?: boolean;
    /** M12-03: see RestoreSink.moveReason */
    moveReason?: NotRestoredReason;
    /** M12-03: a further condition on the row (`r`); a row that does not meet it counts as a missing reference */
    where?: RawBuilder<boolean>;
    /**
     * M11-13 review: rows are inserted only when `column` names a row of `entity` that THIS run inserted, in the same
     * transaction (M12-02h; see RestoreSink.into). A row naming a row that was already live is left out: a role's
     * permissions are added only to a role the restore itself put back, never to a role that exists in the target (that
     * would widen a live role).
     */
    onlyInto?: { column: string; entity: string };
    /** M11-13 re-audit: see ErasedVia */
    erasedVia?: ErasedVia;
    /**
     * M11-13 re-audit: the row loads only when `table` holds a row whose `refColumn` equals this row's `column` (a Unite
     * link only when its booking has an attendee in the target); otherwise it counts as a missing reference.
     */
    requiresRow?: { column: string; table: string; refColumn: string };
  },
): RestoreSink {
  const { table, columns } = source;
  const key: readonly ExportKey[] = source.key ?? [{ column: 'id', type: 'uuid' }];
  if (!table || !columns || !TABLE.test(table))
    throw new Error(`restore entity ${source.entity}: not a table source`);
  const erasedRefs = opts.erasedRefs ?? [];
  const clearOnMove = opts.clearOnMove ?? [];
  const requires = opts.requires ?? [];
  for (const c of [
    ...erasedRefs,
    ...clearOnMove,
    ...(opts.uniqueBy ?? []),
    ...requires.map((r) => r.column),
    ...(opts.selfRef ? [opts.selfRef] : []),
    ...(opts.onlyInto ? [opts.onlyInto.column] : []),
    ...(opts.erasedVia ? [opts.erasedVia.column] : []),
    ...(opts.requiresRow ? [opts.requiresRow.column] : []),
  ])
    if (!columns.includes(c)) throw new Error(`restore entity ${source.entity}: column ${c} is not exported`);
  for (const r of requires)
    if (!TABLE.test(r.table) || !IDENT.test(r.column))
      throw new Error(`restore entity ${source.entity}: bad requirement`);
  if (opts.feed && !(columns.includes('id') && key.length === 1 && key[0]?.column === 'id'))
    throw new Error(`restore entity ${source.entity}: a feed entity needs an id key`);

  const list = sql.join(columns.map((c) => sql.ref(c)));
  const fromR = sql.join(columns.map((c) => sql.ref(`r.${c}`)));
  const conflict = sql.join(['tenant_id', ...key.map((k) => k.column)].map((c) => sql.ref(c)));
  const conds: RawBuilder<boolean>[] = requires.map(
    (q) =>
      sql<boolean>`(${sql.ref(`r.${q.column}`)} is null or exists (select 1 from ${sql.table(q.table)} p where p.id = ${sql.ref(`r.${q.column}`)}))`,
  );
  const rr = opts.requiresRow;
  if (rr) {
    if (!TABLE.test(rr.table) || !IDENT.test(rr.refColumn))
      throw new Error(`restore entity ${source.entity}: bad requirement`);
    conds.push(
      sql<boolean>`exists (select 1 from ${sql.table(rr.table)} p where ${sql.ref(`p.${rr.refColumn}`)} = ${sql.ref(`r.${rr.column}`)})`,
    );
  }
  if (opts.where) conds.push(opts.where);
  const where = conds.length > 0 ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
  const idKeyed = columns.includes('id') && key.length === 1 && key[0]?.column === 'id';
  const returning = idKeyed
    ? sql`jsonb_build_object('id', ins.id, 'version', ${columns.includes('version') ? sql`ins.version` : sql`1`})`
    : sql`null::jsonb`;
  const into = opts.onlyInto;
  /** whether the target holds a row with the key of `ok` (as it was when the statement began) */
  const isHere = sql<boolean>`exists (select 1 from ${sql.table(table)} h where ${
    // no key: one row per tenant
    key.length === 0
      ? sql`true`
      : sql.join(
          key.map((k) => sql`${sql.ref(`h.${k.column}`)} = ${sql.ref(`ok.${k.column}`)}`),
          sql` and `,
        )
  })`;
  // only the allow-listed columns of each row; tenant_id is never among them (tableSource refuses it)
  const pick = (rows: readonly Record<string, unknown>[], move: boolean): string => {
    const cleared = new Set(move ? clearOnMove : []);
    return JSON.stringify(
      rows.map((row) =>
        Object.fromEntries(columns.map((c) => [c, cleared.has(c) ? null : (row[c] ?? null)])),
      ),
    );
  };
  const okRows = (picked: string) => sql`
    r as (
      select ${fromR} from jsonb_populate_recordset(null::${sql.table(table)}, ${picked}::jsonb) as r
    ), ok as (
      select * from r ${where}
    )`;

  const write = async (
    tx: TenantTx,
    rows: readonly Record<string, unknown>[],
    ctx: LoadCtx,
  ): Promise<LoadResult> => {
    const r = await sql<{
      eligible: number;
      present: number;
      inserted: number;
      changed: { id: string; version: number }[];
    }>`
      with ${okRows(pick(rows, ctx.move))}, ins as (
        insert into ${sql.table(table)} as ins (${list})
        select ${list} from ok
        on conflict ${opts.skipAnyConflict ? sql`` : sql`(${conflict})`} do nothing
        returning ${returning} as change
      )
      select (select count(*) from ok)::int as eligible,
             (select count(*) from ok where ${isHere})::int as present,
             (select count(*) from ins)::int as inserted,
             coalesce((select jsonb_agg(change) from ins where change is not null), '[]'::jsonb) as changed`.execute(
      tx.db,
    );
    const row = r.rows[0];
    const changed = (row?.changed ?? []).map((c) => ({ id: c.id, version: Number(c.version) }));
    return {
      eligible: row?.eligible ?? 0,
      inserted: row?.inserted ?? 0,
      present: row?.present ?? 0,
      changed: opts.feed ? changed : [],
      ...(idKeyed ? { ids: changed.map((c) => c.id) } : {}),
    };
  };

  const writerFor =
    (column: string): NonNullable<RestoreSink['loadInto']> =>
    async (tx, parentIds, ctx) => {
      const ours = new Set<unknown>(parentIds);
      const rows = (ctx.exportRows.get(source.entity) ?? []).filter((row) => ours.has(row[column]));
      for (let i = 0; i < rows.length; i += INTO_ROWS) await write(tx, rows.slice(i, i + INTO_ROWS), ctx);
    };

  /** The rows of an `into` entity: written with their parent before this; here they are only counted. */
  const count = async (
    tx: TenantTx,
    rows: readonly Record<string, unknown>[],
    ctx: LoadCtx,
    by: { column: string; entity: string },
  ): Promise<LoadResult> => {
    const parents = [...(ctx.inserted.get(by.entity) ?? [])];
    const r = await sql<{ eligible: number; present: number; inserted: number }>`
      with ${okRows(pick(rows, ctx.move))}, seen as (
        select ${isHere} as here, ${sql.ref(`ok.${by.column}`)} = any(${parents}::uuid[]) as ours from ok
      )
      select count(*)::int as eligible,
             (count(*) filter (where here and not ours))::int as present,
             (count(*) filter (where here and ours))::int as inserted from seen`.execute(tx.db);
    const { eligible = 0, present = 0, inserted = 0 } = r.rows[0] ?? {};
    return { eligible, present, inserted, changed: [] };
  };
  const uniqueBy = opts.uniqueBy ?? [];

  return {
    entity: source.entity,
    stage: opts.stage,
    erasedRefs,
    ...(opts.selfRef ? { selfRef: opts.selfRef } : {}),
    ...(opts.feed ? { feed: opts.feed } : {}),
    ...(opts.feed && !SET_UP_FEEDS.includes(opts.feed)
      ? {
          hasAny: async (tx: TenantTx) =>
            (await sql`select 1 from ${sql.table(table)} limit 1`.execute(tx.db)).rows.length > 0,
        }
      : {}),
    ...(uniqueBy.length > 0
      ? {
          // a row whose id is here is skipped by the insert, whatever its name is now
          taken: async (tx: TenantTx, rows: readonly Record<string, unknown>[]) =>
            (
              await sql`
                select 1 from jsonb_populate_recordset(null::${sql.table(table)}, ${JSON.stringify(rows)}::jsonb) r
                  join ${sql.table(table)} h
                    on ${sql.join(
                      uniqueBy.map((c) => sql`${sql.ref(`h.${c}`)} = ${sql.ref(`r.${c}`)}`),
                      sql` and `,
                    )}
                 where not exists (select 1 from ${sql.table(table)} s where s.id = r.id) limit 1`.execute(
                tx.db,
              )
            ).rows.length > 0,
        }
      : {}),
    ...(opts.inPlaceOnly ? { inPlaceOnly: true } : {}),
    ...(opts.moveReason ? { moveReason: opts.moveReason } : {}),
    ...(opts.erasedVia ? { erasedVia: opts.erasedVia } : {}),
    ...(into ? { into, loadInto: writerFor(into.column) } : {}),
    columns,
    holds: async (tx, rows) =>
      (
        await sql`
          select 1 from jsonb_populate_recordset(null::${sql.table(table)}, ${pick(rows, false)}::jsonb) ok
           where ${isHere} limit 1`.execute(tx.db)
      ).rows.length > 0,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, present: 0, changed: [] };
      return into ? count(tx, rows, ctx, into) : write(tx, rows, ctx);
    },
  };
}

/** The export source of `entity` among `sources` (a module names its own); throws when it is not there. */
export function sourceOf(sources: readonly ExportSource[], entity: string): ExportSource {
  const s = sources.find((x) => x.entity === entity);
  if (!s) throw new Error(`no export source ${entity}`);
  return s;
}

/** One entry per role: its permissions can come in two batches. */
export function mergeRoles(roles: readonly RoleToCheck[]): RoleToCheck[] {
  const byId = new Map<string, RoleToCheck>();
  for (const r of roles) {
    const so = byId.get(r.roleId);
    byId.set(r.roleId, so ? { ...so, permissions: [...so.permissions, ...r.permissions] } : r);
  }
  return [...byId.values()];
}

/** Every entity code once; sinks in load order (stage, then entity code). */
export function checkSinks(sinks: readonly RestoreSink[]): RestoreSink[] {
  const seen = new Set<string>();
  for (const s of sinks) {
    if (seen.has(s.entity)) throw new Error(`restore entity ${s.entity} declared twice`);
    seen.add(s.entity);
    if ((s.erasedRefs.length > 0 || s.erasedVia || s.owners) && !s.holds)
      throw new Error(
        `restore entity ${s.entity}: it leaves out erased people, so it must say what is there`,
      );
  }
  for (const s of sinks) {
    if (!s.into) continue;
    const parent = sinks.find((x) => x.entity === s.into?.entity);
    if (!parent || parent.stage >= s.stage || !s.loadInto)
      throw new Error(`restore entity ${s.entity}: ${s.into.entity} must load before it`);
    // `loadInto` runs in the parent's batch, which knows nothing of these: they would be skipped in silence, and a row of
    // an erased person would come back (`owners`) or be written before what it needs (`before`)
    if (
      s.erasedRefs.length > 0 ||
      s.erasedVia ||
      s.owners ||
      s.before ||
      s.selfRef ||
      s.feed ||
      s.inPlaceOnly
    )
      throw new Error(
        `restore entity ${s.entity}: loaded with its parent, so it has no check, preparation, order or feed of its own`,
      );
  }
  return [...sinks].sort((a, b) =>
    a.stage !== b.stage ? a.stage - b.stage : a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0,
  );
}

/**
 * M11-13 (PADR-021 step 4: "derived data is rebuilt"): one rebuild of derived data, run once after the last batch in the
 * target tenant's transaction (relationship projection, search rows, the typed field index, reporting rollups). It writes derived rows or queues the owning module's existing rebuild work kind; never a business
 * event, never a send. `kinds`: every work kind it may queue, checked against the registry before the first write, so a
 * restore never stops between its last batch and its marker for a kind nobody registered.
 */
export interface RestoreRebuild {
  /** a short code, listed in the report */
  name: string;
  kinds: readonly string[];
  run(tx: TenantTx, ctx: RebuildCtx): Promise<void>;
}

export interface RebuildCtx {
  registry: WorkRegistry;
  clock: Clock;
  correlationId: string;
  move: boolean;
}

/**
 * M11-13: exported entity types a restore never loads, and why (listed in the report, never silently dropped):
 *  - `invite_again`: people. A Membership's identity link never leaves (the export), so it cannot be written back; on a
 *    move the role assignments and service clients of the source's people stay behind too. People are invited again.
 *  - `reconnect`: connections whose secrets never leave (WhatsApp connections; service client keys). Connected again.
 *  - `history_only` (M12-06a): who was let in once. Kept in the export for the clinic; loading it could let somebody in again.
 */
export type NotRestoredReason = 'invite_again' | 'reconnect' | 'history_only';

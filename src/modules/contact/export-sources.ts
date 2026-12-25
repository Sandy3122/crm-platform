// The Contact module's entity types in the tenant export (M11-11, PADR-030): the module names its own tables and the
// columns that go out; the platform kind only runs the reads. Erased people never go out (PADR-030: erased IDs are skipped,
// the live erasure ledger wins), whatever the erasure itself left behind: an erased Contact, a contact point no live
// Contact links (and no consent of a live Contact or at number level names), a link, tag, external reference or
// consent of an erased Contact, and a relationship unless both ends exist and are not erased ("whose other end
// exists"). Derived data (search rows, the typed index) is never exported.
import { sql } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type LoadResult, type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';

/** `t.<column>` names a Contact that exists and is not erased (same tenant; row level security applies too) */
const live = (column: string) =>
  sql<boolean>`exists (select 1 from contact.contact c
                        where c.tenant_id = t.tenant_id and c.id = ${sql.ref(`t.${column}`)} and c.status <> 'erased')`;

export const contactExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'contacts',
    table: 'contact.contact',
    columns: [
      'id',
      'name',
      'date_of_birth',
      'preferred_language',
      'location_id',
      'custom_values',
      'status',
      'merged_into',
      'version',
      'created_at',
      'updated_at',
    ],
    where: sql<boolean>`t.status <> 'erased'`,
  }),
  tableSource({
    entity: 'contact_points',
    table: 'contact.contact_point',
    columns: ['id', 'kind', 'value', 'created_at'],
    where: sql<boolean>`(
      exists (select 1 from contact.contact_point_link l
                join contact.contact c on c.tenant_id = l.tenant_id and c.id = l.contact_id
               where l.tenant_id = t.tenant_id and l.contact_point_id = t.id and c.status <> 'erased')
      or exists (select 1 from contact.consent k
                   left join contact.contact c on c.tenant_id = k.tenant_id and c.id = k.contact_id
                  where k.tenant_id = t.tenant_id and k.contact_point_id = t.id
                    and (k.contact_id is null or c.status <> 'erased')))`,
  }),
  tableSource({
    entity: 'contact_point_links',
    table: 'contact.contact_point_link',
    columns: ['contact_id', 'contact_point_id', 'is_primary', 'created_at'],
    key: [
      { column: 'contact_id', type: 'uuid' },
      { column: 'contact_point_id', type: 'uuid' },
    ],
    where: live('contact_id'),
  }),
  tableSource({
    entity: 'consents',
    table: 'contact.consent',
    columns: [
      'id',
      'contact_point_id',
      'contact_id',
      'channel',
      'purpose',
      'kind',
      'source',
      'evidence_ref',
      'recorded_by',
      'recorded_at',
    ],
    // a number-level consent (no Contact) stays; a Contact's consent only while that Contact is live
    where: sql<boolean>`(t.contact_id is null or ${live('contact_id')})`,
  }),
  tableSource({
    // M16-11a: a person's "yes" or "no" to sharing results with ad platforms, only while the person is live
    entity: 'ad_sharing_choices',
    table: 'contact.ad_sharing',
    columns: [
      'id',
      'contact_id',
      'choice',
      'source',
      'evidence_ref',
      'recorded_by',
      'recorded_at',
      'confirmed',
    ],
    where: live('contact_id'),
  }),
  tableSource({
    entity: 'tag_definitions',
    table: 'contact.tag_definition',
    columns: ['id', 'code', 'label', 'retired', 'created_at', 'updated_at'],
  }),
  tableSource({
    entity: 'contact_tags',
    table: 'contact.contact_tag',
    columns: ['contact_id', 'tag_id', 'added_at', 'added_by_origin'],
    key: [
      { column: 'contact_id', type: 'uuid' },
      { column: 'tag_id', type: 'uuid' },
    ],
    where: live('contact_id'),
  }),
  tableSource({
    entity: 'relationships',
    table: 'contact.relationship',
    columns: [
      'id',
      'from_contact_id',
      'to_contact_id',
      'type',
      'scope',
      'authorization_source',
      'authorization_ref',
      'verified_at',
      'verified_by',
      'valid_from',
      'valid_until',
      'revoked_at',
      'revoked_by',
      'revoke_reason',
      'version',
      'created_by',
      'created_at',
      'updated_at',
    ],
    where: sql<boolean>`(${live('from_contact_id')} and ${live('to_contact_id')})`,
  }),
  tableSource({
    entity: 'external_references',
    table: 'contact.external_ref',
    columns: ['id', 'contact_id', 'connection_id', 'kind', 'scope', 'value', 'created_at'],
    where: live('contact_id'),
  }),
  tableSource({
    // M12-05: `moved` holds counts only
    entity: 'contact_merge_requests',
    table: 'contact.merge_request',
    columns: [
      'id',
      'loser_id',
      'survivor_id',
      'status',
      'proposed_by',
      'proposed_at',
      'decided_by',
      'decided_at',
      'moved',
      'version',
    ],
    where: sql<boolean>`(${live('loser_id')} and ${live('survivor_id')})`,
  }),
];

const src = (entity: string) => sourceOf(contactExportSources, entity);
const CONTACT = 'contact.contact';
const POINT = 'contact.contact_point';

const liveHere = (column: string) =>
  sql<boolean>`exists (select 1 from contact.contact p where p.id = ${sql.ref(`r.${column}`)} and p.status <> 'erased')`;

const merges = tableSink(src('contact_merge_requests'), {
  stage: 3,
  erasedRefs: ['loser_id', 'survivor_id'],
  where: sql<boolean>`(${liveHere('loser_id')} and ${liveHere('survivor_id')})`,
  clearOnMove: ['proposed_by', 'decided_by'],
  // one open proposal per Contact: a live one is never replaced
  skipAnyConflict: true,
  feed: 'contact_merge',
});

/**
 * Merge history (M12-05). The merge itself is in the Contacts; nothing is merged by a load. The table only takes an open
 * proposal and lets it be closed once, so a closed request goes in as one and is closed in the same transaction. Two requests
 * can name the same Contact, and only one may stand open: they go in one after the other, the open one last. One that cannot
 * go in because another proposal about the same Contact is open here is listed for a person to look at.
 */
const mergeSink: RestoreSink = {
  ...merges,
  async load(tx, rows, ctx) {
    const rounds: Record<string, unknown>[][] = [];
    const perLoser = new Map<unknown, number>();
    const closed = rows.filter((r) => r.status !== 'proposed');
    for (const r of [...closed, ...rows.filter((x) => x.status === 'proposed')]) {
      const n = perLoser.get(r.loser_id) ?? 0;
      perLoser.set(r.loser_id, n + 1);
      let round = rounds[n];
      if (!round) {
        round = [];
        rounds[n] = round;
      }
      round.push(r);
    }
    const total: LoadResult = { eligible: 0, inserted: 0, present: 0, changed: [], ids: [] };
    for (const round of rounds) {
      const open = { status: 'proposed', decided_by: null, decided_at: null, moved: null, version: 1 };
      const loaded = await merges.load(
        tx,
        round.map((r) => ({ ...r, ...open })),
        ctx,
      );
      const ids = new Set(loaded.changed.map((c) => c.id));
      const done = round.filter((r) => ids.has(String(r.id)) && r.status !== 'proposed');
      await sql`
        update contact.merge_request m
           set status = r.status, decided_by = ${ctx.move ? sql`null` : sql`r.decided_by`}, decided_at = r.decided_at,
               moved = r.moved, version = m.version + 1
          from jsonb_populate_recordset(null::contact.merge_request, ${JSON.stringify(done)}::jsonb) r
         where m.id = r.id`.execute(tx.db);
      const closedIds = new Set(done.map((r) => r.id));
      total.eligible += loaded.eligible;
      total.inserted += loaded.inserted;
      total.present += loaded.present;
      total.changed.push(...loaded.changed.map((c) => (closedIds.has(c.id) ? { ...c, version: 2 } : c)));
      total.ids?.push(...ids);
    }
    const left = await sql<{ id: string }>`
      select r.id from jsonb_populate_recordset(null::contact.merge_request, ${JSON.stringify(rows)}::jsonb) r
       where ${liveHere('loser_id')} and ${liveHere('survivor_id')}
         and not exists (select 1 from contact.merge_request m where m.id = r.id)
       order by 1`.execute(tx.db);
    const held = left.rows.map((x) => x.id);
    return { ...total, eligible: total.eligible - held.length, held };
  },
};

/**
 * The restore sinks of the same entity types (M11-12, PADR-030 related record set): the same tables and columns as the
 * export above. An erased Contact (the live erasure ledger, PADR-029) is skipped with every row it owns: its own points
 * and relationships are in its ledger entry, and every link, consent, tag and reference names it. External references
 * name a Unite connection, which part 1 does not load: they wait as missing references (M11-13). On a move, the
 * source tenant's Membership ids (who recorded a consent, who verified, revoked or created a relationship) are not
 * carried (owner's decision, M11-12 review).
 */
export const contactRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('tag_definitions'), { stage: 0, uniqueBy: ['code'] }),
  tableSink(src('contacts'), {
    stage: 2,
    erasedRefs: ['id', 'merged_into'],
    requires: [{ column: 'location_id', table: 'platform.location' }],
    selfRef: 'merged_into',
    feed: 'contact',
  }),
  tableSink(src('contact_points'), { stage: 2, erasedRefs: ['id'] }),
  tableSink(src('contact_point_links'), {
    stage: 3,
    erasedRefs: ['contact_id', 'contact_point_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'contact_point_id', table: POINT },
    ],
  }),
  tableSink(src('consents'), {
    stage: 3,
    erasedRefs: ['id', 'contact_id', 'contact_point_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'contact_point_id', table: POINT },
    ],
    clearOnMove: ['recorded_by'],
    feed: 'consent',
  }),
  // M16-11a: no feed entry (no change-feed type for it); a "no" given after the export comes across a move with the opt-outs
  tableSink(src('ad_sharing_choices'), {
    stage: 3,
    erasedRefs: ['id', 'contact_id'],
    requires: [{ column: 'contact_id', table: CONTACT }],
    clearOnMove: ['recorded_by'],
  }),
  tableSink(src('contact_tags'), {
    stage: 3,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'tag_id', table: 'contact.tag_definition' },
    ],
  }),
  tableSink(src('relationships'), {
    stage: 3,
    erasedRefs: ['id', 'from_contact_id', 'to_contact_id'],
    requires: [
      { column: 'from_contact_id', table: CONTACT },
      { column: 'to_contact_id', table: CONTACT },
    ],
    // the source's Membership ids; verified_at goes with verified_by (the table pairs them), so a moved relationship
    // arrives unverified and is verified again in the new tenant
    clearOnMove: ['verified_by', 'verified_at', 'revoked_by', 'created_by'],
    feed: 'relationship',
  }),
  tableSink(src('external_references'), {
    stage: 3,
    erasedRefs: ['id', 'contact_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'connection_id', table: 'platform.unite_connection' },
    ],
  }),
  mergeSink,
];

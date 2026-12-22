// The Contact module's entity types in the tenant export (M11-11, PADR-030): the module names its own tables and the
// columns that go out; the platform kind only runs the reads. Erased people never go out (PADR-030: erased IDs are skipped,
// the live erasure ledger wins), whatever the erasure itself left behind: an erased Contact, a contact point no live
// Contact links (and no consent of a live Contact or at number level names), a link, tag, external reference or
// consent of an erased Contact, and a relationship unless both ends exist and are not erased ("whose other end
// exists"). Derived data (search rows, the typed index) is never exported.
import { sql } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';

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
];

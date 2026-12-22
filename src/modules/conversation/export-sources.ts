// The Conversation module's entity type in the tenant export (M11-11, PADR-030): Conversations as shared units, without
// message bodies (they are not part of the minimal v1 export; see the task's accepted gaps).
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';

export const conversationExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'conversations',
    table: 'conversation.conversation',
    columns: [
      'id',
      'channel',
      'contact_id',
      'identity_state',
      'location_id',
      'inquiry_id',
      'flagged_for_staff',
      'status',
      'assignee_membership_id',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
];

/**
 * The restore sink (M11-13): Conversations as shared units (the export carries no message bodies). Restoring one sends
 * nothing, changes no delivery status and queues no outbound work. A Conversation of an erased Contact is skipped; on a
 * move the source's assignee Membership is not carried.
 */
export const conversationRestoreSinks: readonly RestoreSink[] = [
  tableSink(sourceOf(conversationExportSources, 'conversations'), {
    stage: 5,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'contact_id', table: 'contact.contact' },
      { column: 'location_id', table: 'platform.location' },
      { column: 'inquiry_id', table: 'inquiry.inquiry' },
    ],
    clearOnMove: ['assignee_membership_id'],
    feed: 'conversation',
  }),
];

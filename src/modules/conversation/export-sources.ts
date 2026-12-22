// The Conversation module's entity type in the tenant export (M11-11, PADR-030): Conversations as shared units, without
// message bodies (they are not part of the minimal v1 export; see the task's accepted gaps).
import { type ExportSource, tableSource } from '../../platform/export/index.ts';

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

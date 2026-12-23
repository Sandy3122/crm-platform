// WhatsApp templates in the tenant export and its restore (M12-03; PADR-030, 048). Without the provider's template id.
//
// In place a template comes back blocked: the provider may have paused it or called it marketing since the export. It is
// PENDING, MARKETING and never synced, so no send passes, and no marketing message passes as a reminder without consent.
// The next template sync writes the provider's own status and category. The purpose staff gave it stays: it never changes.
//
// In place only. A template belongs to one WhatsApp connection, and Meta approves it for that account. A moved clinic
// connects its number again (another connection, maybe another number), so an approval from the export must never open a
// send there: the template sync reads the provider's own list, and the clinic sets each template's purpose again.
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';
import { messageExportSources, messageRestoreSinks } from './export-messages.ts';

export const messagingExportSources: readonly ExportSource[] = [
  ...messageExportSources,
  tableSource({
    entity: 'whatsapp_templates',
    table: 'inbound.whatsapp_template',
    columns: [
      'id',
      'connection_id',
      'template_name',
      'language',
      'meta_category',
      'platform_category',
      'meta_status',
      'quality',
      'params',
      'awaiting_platform_category',
      'last_synced_at',
      'created_at',
      'updated_at',
    ],
  }),
];

const UNCONFIRMED = {
  meta_status: 'PENDING',
  meta_category: 'MARKETING',
  quality: 'UNKNOWN',
  last_synced_at: null,
};
const base: RestoreSink = tableSink(sourceOf(messagingExportSources, 'whatsapp_templates'), {
  stage: 1,
  // same name and language on a connection: the template that is here has today's state
  skipAnyConflict: true,
  inPlaceOnly: true,
  moveReason: 'reconnect',
  requires: [{ column: 'connection_id', table: 'inbound.whatsapp_connection' }],
});

export const messagingRestoreSinks: readonly RestoreSink[] = [
  ...messageRestoreSinks,
  {
    ...base,
    load: (tx, rows, ctx) =>
      base.load(
        tx,
        rows.map((r) => ({ ...r, ...UNCONFIRMED })),
        ctx,
      ),
  },
];

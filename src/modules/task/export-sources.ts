// The Task module's entity type in the tenant export (M11-11, PADR-030): Tasks, allow-listed columns.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';

export const taskExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'tasks',
    table: 'task.task',
    columns: [
      'id',
      'location_id',
      'contact_id',
      'inquiry_id',
      'assignee_membership_id',
      'due_at',
      'state',
      'type_code',
      'title',
      'completion_note',
      'origin',
      'booking_id',
      'done_at',
      'done_by',
      'cancelled_at',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
];

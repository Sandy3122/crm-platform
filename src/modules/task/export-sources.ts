// The Task module's entity type in the tenant export (M11-11, PADR-030): Tasks, allow-listed columns.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';
import { markOverdueRaised, overdueHeldBack } from './overdue.ts';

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
      'workflow_run_id',
      // M16-08d B6 (format 17): the automation of an admin Task; an older export loads it as null (found through its run)
      'workflow_id',
      'done_at',
      'done_by',
      'cancelled_at',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
];

const base: RestoreSink = tableSink(sourceOf(taskExportSources, 'tasks'), {
  stage: 5,
  erasedRefs: ['contact_id'],
  requires: [
    { column: 'location_id', table: 'platform.location' },
    { column: 'contact_id', table: 'contact.contact' },
    { column: 'inquiry_id', table: 'inquiry.inquiry' },
    { column: 'booking_id', table: 'platform.booking' },
  ],
  clearOnMove: ['assignee_membership_id', 'done_by'],
  feed: 'task',
});

/**
 * The restore sink (M11-13): a Task after its Contact, Lead and Booking. A Task of an erased Contact is skipped; on a
 * move the source's Membership ids (assignee, who completed it) are not carried. A restored Task sends nothing, and one
 * already past its due time at the load does not raise `task.overdue` after the reopening (M12-03): that would start
 * workflows. The report names those Tasks, because nobody else is told.
 */
export const taskRestoreSinks: readonly RestoreSink[] = [
  {
    ...base,
    async load(tx, rows, ctx) {
      const loaded = await base.load(tx, rows, ctx);
      await markOverdueRaised(tx, loaded.ids ?? [], ctx.now);
      const ids = rows.flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));
      const held = await overdueHeldBack(tx, ids, ctx.now);
      return {
        ...loaded,
        ...(held.length > 0
          ? { attention: { task_overdue_not_raised: { count: held.length, ids: held } } }
          : {}),
      };
    },
  },
];

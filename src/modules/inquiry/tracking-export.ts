// What a business keeps of a visit, in the tenant export and its restore (M16-03a, format 9; PADR-029, 030): the URL value
// names it keeps or ignores, their mappings to a choice field, the source rules and the names seen (names only), and (M16-16,
// format 17; 18 when joined) the campaign costs the business typed. Set-up, no personal data; nothing here starts, sends or
// emits anything.
//
// The target of a move has its own starting rows already (`finishTenant` wrote them). The exported choices win over those that
// nobody changed (standard, version 1), so a name the business ignored stays ignored and a starting rule it deleted stays
// deleted. Any other row of the target is newer and stays. The other platforms' click ids go with each lead (export-history.ts).
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type LoadCtx, type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';

const BY_NAME = [{ column: 'name', type: 'text' }] as const;

export const trackingExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'url_values',
    table: 'inquiry.url_value',
    columns: ['name', 'label', 'state', 'standard', 'version', 'created_at', 'updated_at'],
    key: BY_NAME,
  }),
  tableSource({
    entity: 'url_names_seen',
    table: 'inquiry.url_name_seen',
    columns: ['name', 'first_seen_at', 'last_seen_at'],
    key: BY_NAME,
  }),
  tableSource({
    entity: 'url_value_maps',
    table: 'inquiry.url_value_map',
    columns: [
      'id',
      'url_name',
      'field_id',
      'option_id',
      'match',
      'pattern',
      'case_sensitive',
      'position',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'source_rules',
    table: 'inquiry.source_rule',
    columns: [
      'id',
      'url_name',
      'match',
      'pattern',
      'case_sensitive',
      'category',
      'position',
      'standard',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  // M16-16 (format 17; 18 when joined): the campaign costs the business typed; numbers and ids only
  tableSource({
    entity: 'campaign_costs',
    table: 'inquiry.campaign_cost',
    columns: [
      'id',
      'field_id',
      'option_id',
      'month',
      'currency',
      'amount_minor',
      'version',
      'created_at',
      'updated_at',
      'updated_by',
    ],
  }),
];

const src = (entity: string) => sourceOf(trackingExportSources, entity);

const values = tableSink(src('url_values'), { stage: 0 });
/** a starting name nobody changed here takes the exported choice (ignored, a label); any other row here is newer and stays */
const valueSink: RestoreSink = {
  ...values,
  async load(tx, rows, ctx) {
    const result = await values.load(tx, rows, ctx);
    if (rows.length > 0)
      await sql`
        update inquiry.url_value v
           set state = r.state, label = r.label, version = r.version, updated_at = r.updated_at
          from jsonb_populate_recordset(null::inquiry.url_value, ${JSON.stringify(rows)}::jsonb) r
         where v.name = r.name and v.standard and v.version = 1
           and (v.state is distinct from r.state or v.label is distinct from r.label)`.execute(tx.db);
    return result;
  },
};

const rules = tableSink(src('source_rules'), {
  stage: 1,
  requiresRow: { column: 'url_name', table: 'inquiry.url_value', refColumn: 'name' },
});
/** whether the export holds the business's starting names (format 9 or later, from a business that had them) */
const holdsStandard = (ctx: LoadCtx): boolean =>
  (ctx.exportRows.get('url_values') ?? []).some((r) => r.standard === true);
/**
 * Called also when the export has no rule: a starting rule here that nobody changed and that the export does not hold was
 * deleted by the business, so it goes before the exported ones load. Safe to repeat (it reads the whole export).
 */
const ruleSink: RestoreSink = {
  ...rules,
  evenWithoutRows: true,
  async load(tx: TenantTx, rows, ctx) {
    if (holdsStandard(ctx)) {
      const ids = (ctx.exportRows.get('source_rules') ?? []).map((r) => String(r.id));
      await sql`
        delete from inquiry.source_rule
         where standard and version = 1 and not (id = any(${ids}::uuid[]))`.execute(tx.db);
    }
    return rules.load(tx, rows, ctx);
  },
};

export const trackingRestoreSinks: readonly RestoreSink[] = [
  valueSink,
  tableSink(src('url_names_seen'), { stage: 0 }),
  tableSink(src('url_value_maps'), {
    stage: 1,
    requires: [{ column: 'field_id', table: 'platform.field_definition' }],
    requiresRow: { column: 'url_name', table: 'inquiry.url_value', refColumn: 'name' },
  }),
  ruleSink,
  // M16-16: a cost needs its field. A row whose field, option, month and currency the target already holds is left out (and
  // counted): the live amount was typed later. The member who typed it means nothing in a moved business.
  tableSink(src('campaign_costs'), {
    stage: 1,
    requires: [{ column: 'field_id', table: 'platform.field_definition' }],
    skipAnyConflict: true,
    clearOnMove: ['updated_by'],
  }),
];

// M16-11b (plan 6, PADR-030): the module's four tables in the tenant export (format 14), and their restore sinks.
// After a restore or a move nothing old is ever sent:
//  - every platform's setting loads OFF, without its moments (going live is a new choice), also when the export holds no setting
//    and also for a setting the business already holds (a restore in place);
//  - rules and Location switches load as they were;
//  - a record that was waiting and never tried ends `not_sent` / `restored`; one tried before, being sent or checked ends
//    `unknown` / `restored`; a correction
//    that was due is `failed`; a final record loads as it was (it protects against a second send). The open records the business
//    already holds (a restore in place) end the same way, and a correction of theirs that was due is `failed`.
//  - a record whose lead, platform and target the business already holds under another id is left out (it would be a second row
//    for one result) and counted in the report as left out, like the other set-up the restore skips.
// The pace of the sender, the lease, the fence and Google's request id are not exported (not-exported.ts, NOT_CLINIC_COLUMNS).
// M16 C0 (format 15): the connections to Meta and Google, working or waiting for a token, WITHOUT the reference to their token and
// without their health. They load as `needs_token` (a token is never carried over: the business connects again) and only where the
// business has no connection of that platform and purpose yet, so a restore never touches a live connection or its secret. Who
// connected is a staff id: kept by a restore in place, emptied on a move. Google sign-ins in progress are not exported.
// `send_website_leads` of the setting is exported like the other switches.
// No feed entry and no business event: a restore never sends.
import { sql } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import {
  type ErasedVia,
  keepingOut,
  type RestoreAttention,
  type RestoreSink,
  sourceOf,
  tableSink,
} from '../../platform/restore/index.ts';
import { asRestored, endOpenAfterRestore } from './results.ts';
import { switchOffAfterRestore } from './settings.ts';

const BY_PLATFORM = [{ column: 'platform', type: 'text' }] as const;

/** M16 C0: a connection as the export carries it (never its secret's reference, its health or a sign-in) */
export const adConnectionExportSource: ExportSource = tableSource({
  entity: 'ad_result_connections',
  table: 'adresult.connection',
  columns: [
    'id',
    'platform',
    'purpose',
    'account_id',
    'login_account_id',
    'wa_account_id',
    'status',
    'connected_by',
    'version',
    'created_at',
    'updated_at',
  ],
  where: sql<boolean>`t.status in ('active', 'needs_token')`,
});
export const adResultExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'ad_result_settings',
    table: 'adresult.setting',
    columns: [
      'platform',
      'mode',
      'live_since',
      'test_since',
      'automation_stages',
      'send_phone_hash',
      'send_email_hash',
      'send_website_leads',
      'version',
      'created_at',
      'updated_at',
    ],
    key: BY_PLATFORM,
  }),
  tableSource({
    entity: 'ad_result_location_switches',
    table: 'adresult.location_switch',
    columns: ['platform', 'location_id', 'enabled', 'changed_at'],
    key: [...BY_PLATFORM, { column: 'location_id', type: 'uuid' }],
  }),
  tableSource({
    entity: 'ad_result_rules',
    table: 'adresult.rule',
    columns: [
      'id',
      'platform',
      'channel',
      'location_id',
      'event',
      'stage_id',
      'target',
      'wait_minutes',
      'value_mode',
      'value_amount',
      'value_field_id',
      'currency',
      'enabled',
      'on_since',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'ad_results',
    table: 'adresult.ad_result',
    columns: [
      'id',
      'inquiry_id',
      'platform',
      'channel',
      'target',
      'event',
      'stage_id',
      'rule_id',
      'occurred_at',
      'event_id',
      'state',
      'reason',
      'provider_code',
      'attempts',
      'first_attempt_at',
      'last_attempt_at',
      'value_sent',
      'currency_sent',
      'correction',
      'created_at',
      'finished_at',
    ],
  }),
  adConnectionExportSource,
];

const src = (entity: string) => sourceOf(adResultExportSources, entity);
/** a record belongs to the person of its lead (the export's leads name them) */
const LEAD_PERSON: ErasedVia = {
  column: 'inquiry_id',
  entity: 'inquiries',
  parentColumn: 'id',
  personColumn: 'contact_id',
  when: 'any',
};

const settings = tableSink(src('ad_result_settings'), { stage: 1 });
/** Off, without its moments, also with no setting in the export (an older one) and for a setting already here. */
const settingSink: RestoreSink = {
  ...settings,
  evenWithoutRows: true,
  async load(tx, rows, ctx) {
    const loaded = await settings.load(
      tx,
      rows.map((r) => ({ ...r, mode: 'off', live_since: null, test_since: null })),
      ctx,
    );
    await switchOffAfterRestore(tx, ctx.now);
    return loaded;
  },
};

const results = tableSink(src('ad_results'), {
  stage: 6,
  // the row here, under any key, stays: it is the protection against a second send
  skipAnyConflict: true,
  erasedVia: LEAD_PERSON,
  requires: [
    { column: 'inquiry_id', table: 'inquiry.inquiry' },
    { column: 'stage_id', table: 'inquiry.stage' },
  ],
});
/** Nothing old is sent: open records end `restored`, those loaded and those the business already holds. */
const resultSink: RestoreSink = {
  ...results,
  evenWithoutRows: true,
  async load(tx, rows, ctx) {
    await endOpenAfterRestore(tx, ctx.now);
    return results.load(
      tx,
      rows.map((r) => asRestored(r, ctx.now)),
      ctx,
    );
  },
};

const connections = tableSink(src('ad_result_connections'), {
  stage: 1,
  // a staff id of the old business means nothing in the new one
  clearOnMove: ['connected_by'],
});
const asNeedsToken: RestoreSink = {
  ...connections,
  load: (tx, rows, ctx) =>
    connections.load(
      tx,
      rows.map((r) => ({ ...r, status: 'needs_token' })),
      ctx,
    ),
};
/**
 * M16 C0: a connection comes back waiting for its token; a token is never carried over and "live" never comes back by itself.
 * Never beside (or over) a connection the business has: a working one keeps its secret, a waiting one stays the one. Such a row
 * is left out and named in the report (`ad_connection_kept`), not counted as a missing reference.
 */
export const adConnectionRestoreSink: RestoreSink = keepingOut(asNeedsToken, src('ad_result_connections'), {
  async keepOut(tx, rows) {
    const here = await tx.db
      .selectFrom('adresult.connection')
      .select(['platform', 'purpose'])
      .where('status', '<>', 'removed')
      .execute();
    const taken = new Set(here.map((x) => `${x.platform}/${x.purpose}`));
    const out = new Set<unknown>();
    for (const r of rows) {
      const k = `${String(r.platform)}/${String(r.purpose)}`;
      if (taken.has(k)) out.add(r.id);
      taken.add(k); // a second row of the same platform and purpose in the export stays out too
    }
    return (row) => out.has(row.id);
  },
  attention: (_tx, out): Record<string, RestoreAttention> =>
    out.length > 0 ? { ad_connection_kept: { count: out.length, ids: out.map((r) => String(r.id)) } } : {},
});

export const adResultRestoreSinks: readonly RestoreSink[] = [
  adConnectionRestoreSink,
  settingSink,
  tableSink(src('ad_result_location_switches'), {
    stage: 1,
    requires: [{ column: 'location_id', table: 'platform.location' }],
  }),
  tableSink(src('ad_result_rules'), {
    stage: 1,
    requires: [
      { column: 'location_id', table: 'platform.location' },
      { column: 'stage_id', table: 'inquiry.stage' },
      { column: 'value_field_id', table: 'platform.field_definition' },
    ],
  }),
  resultSink,
];

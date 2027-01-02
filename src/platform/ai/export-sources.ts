// The AI assistant in the tenant export and its restore (M15-IX group C, format 19; PADR-110, PADR-030). What goes out: the
// business's AI settings (the switches, the auto-reply rules, the approved instructions and knowledge text), the model and switch
// of each job, and for each provider only the fact that a key was saved (the provider, when, and who accepted the disclosure).
// NEVER a key: not the secret, not its reference, not its last 4 characters, not the vendor's answer about it (those columns are
// in NOT_CLINIC_COLUMNS). The AI log (ai.reply_log) stays out: a purgeable record of ids, codes and counts (NOT_CLINIC_RECORDS).
//
// The restore: the settings and the jobs name the person who last changed them (a Membership, never empty), so they load in an
// in-place restore only, like saved views: on a move the business sets its AI up again with its own keys. A row that is live
// wins; nothing is sent, queued or switched on that the business had not switched on, and no business event is written. The
// keys themselves are never restored (`platformNotRestored`: entered again).
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';

const MEMBERSHIP = 'iam.membership';

export const aiExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'ai_provider_keys',
    table: 'ai.provider_key',
    columns: [
      'id',
      'provider',
      'disclosure_accepted_by',
      'disclosure_accepted_at',
      'created_at',
      'changed_at',
      'changed_by',
    ],
  }),
  tableSource({
    entity: 'ai_job_configs',
    table: 'ai.job_config',
    columns: ['job', 'provider', 'model', 'enabled', 'model_listed', 'changed_at', 'changed_by'],
    key: [{ column: 'job', type: 'text' }],
  }),
  tableSource({
    entity: 'ai_settings',
    table: 'ai.settings',
    columns: [
      'ai_enabled',
      'disclosure',
      'disclosure_text',
      'auto_reply_enabled',
      'auto_reply_when',
      'hours_mode',
      'hours_start',
      'hours_end',
      'hours_days',
      'reply_cap_per_hour',
      'reply_cap_per_day',
      'reply_max_length',
      'instructions',
      'knowledge',
      'link_hosts',
      'allowed_emails',
      'urgent_words',
      'urgent_include_defaults',
      'handoff_words',
      'handoff_include_defaults',
      'forbidden_words',
      'version',
      'changed_at',
      'changed_by',
    ],
    // one row per business
    key: [],
  }),
];

const src = (entity: string) => sourceOf(aiExportSources, entity);

export const aiRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('ai_job_configs'), {
    stage: 1,
    inPlaceOnly: true,
    moveReason: 'reconnect',
    requires: [{ column: 'changed_by', table: MEMBERSHIP }],
  }),
  tableSink(src('ai_settings'), {
    stage: 1,
    inPlaceOnly: true,
    moveReason: 'reconnect',
    requires: [{ column: 'changed_by', table: MEMBERSHIP }],
  }),
];

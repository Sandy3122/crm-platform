// Allow-lists for log fields, metric labels and trace attributes (PADR-059 A). A name that is not here
// cannot be logged: the types refuse it at compile time and the runtime drops it. Add a name only if
// its value can never hold personal data or free text.

export const LOG_FIELDS = {
  work_item_id: 'string',
  work_kind: 'string',
  pool: 'string',
  outcome: 'string',
  error_code: 'string',
  attempt: 'number',
  duration_ms: 'number',
  count: 'number',
  status_code: 'number',
  method: 'string',
  route: 'string', // the route template, never the URL
  ref_type: 'string',
  ref_id: 'string',
  worker_id: 'string',
  reason_code: 'string',
  // M15-S2: an operator console change of a Unite API host (ops.unite_host_changed). The operator is an id; the origins are
  // Unite's own https origins (checked against Unite's domains before they are stored) or 'none': never personal data
  operator_id: 'string',
  unite_environment: 'string',
  unite_old_origin: 'string',
  unite_new_origin: 'string',
  /** the correlation id (a uuid) of the operator activity rows the line belongs to (platform.operator_action) */
  ops_action_id: 'string',
  // M15-S4: why a step failed, as a code only: a mail sender code (EAUTH, ETLS, ... from mailErrorCode), a PostgreSQL
  // SQLSTATE, a known error class name or an OpsProblem code. Never an error message (it can hold an address or a name)
  cause_code: 'string',
  /** M15-S4: the name of the step that failed (an operator activity step such as 'tenant' or 'invite'), a fixed word */
  step: 'string',
  // M15-IX-11 (PADR-110, PADR-054 F): one call of the AI gateway. The provider and the job are fixed words; the model is the
  // vendor's model code, checked against a code pattern before it is logged ('other' when it does not fit); the status class
  // is 2xx/4xx/5xx/timeout/network; the token counts are numbers. Never a key, a prompt or an output
  ai_provider: 'string',
  ai_model: 'string',
  ai_job: 'string',
  status_class: 'string',
  tokens_in: 'number',
  tokens_out: 'number',
} as const;

export type LogFieldName = keyof typeof LOG_FIELDS;
type Kind = { string: string; number: number };
export type LogFields = { [K in LogFieldName]?: Kind[(typeof LOG_FIELDS)[K]] | null };

export const METRIC_LABELS = [
  'pool',
  'kind',
  'outcome',
  'route',
  'method',
  'status_class',
  'result',
  'category', // a send's category: reply, transactional or deferrable (M4-07); never an id
  // a hosted form's id (M5-07 drop counter): a uuidv7 made by the database, never the form key, an origin or an address;
  // the label set is bounded by the number of forms
  'form_id',
] as const;
export type MetricLabelName = (typeof METRIC_LABELS)[number];

export const TRACE_ATTRIBUTES = [
  'pool',
  'kind',
  'outcome',
  'route',
  'method',
  'status_code',
  'attempt',
  'work_item_id',
  'ref_type',
  'ref_id',
] as const;
export type TraceAttributeName = (typeof TRACE_ATTRIBUTES)[number];

/** Label and attribute values are short codes, never text: lower-case letters, digits and . _ : - only. */
export const CODE_VALUE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;

/** Event codes: dotted lower_snake words, for example `work.item_done`. */
export const EVENT_CODE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export type EventCode = `${string}.${string}`;

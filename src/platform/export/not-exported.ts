// What the tenant export does NOT carry (M11-18, from the M11 review; PADR-030, PADR-031 step 5). Offboarding deletes
// every tenant row for good, so the deletion refuses until the operator accepts this list by a separate flag
// (src/platform/tenancy/offboarding.ts). One place: when an entity type joins the export, move its table from
// NOT_EXPORTED to EXPORTED_SINCE with a new format number (M12-03: a clinic may have confirmed an older export).
// test/offboarding.test.ts fails while a table is in both lists, or a new tenant table is in none.

export interface NotExportedCategory {
  /** a short code: printed, and stored in the offboarding record when the operator accepts it */
  code: string;
  /** in plain words, for the operator and the clinic */
  what: string;
  tables: readonly string[];
  /** `schema.table.column`: clinic data in a table the export does carry, in a column it leaves out */
  columns?: readonly string[];
}

/** The clinic's own records and settings that a deletion destroys and the export does not hold. */
export const NOT_EXPORTED: readonly NotExportedCategory[] = [
  {
    // M12-04, and it stays: the raw delivery is blanked within 30 days (media saved since M15-S111: `message_media`)
    code: 'message_contents',
    what:
      'pictures and voice notes (their messages are exported without content), the text of a pressed reply button, ' +
      'and messages, leads and website form entries that were not processed yet when the export was made',
    // M12-05: the raw answers of a website entry go when it is processed, or 30 days after they came
    tables: ['inbound.inbox', 'inbound.hosted_submission'],
  },
  {
    // M12-06a: PADR-077 says the note is never returned by the platform
    code: 'emergency_access_notes',
    what: 'what a person typed as the reason for an emergency access (who, whom, when and the reason code are exported)',
    tables: [],
    columns: ['iam.break_glass_grant.note'],
  },
  {
    // M15-S7 (PADR-105), for now: this build still runs on schema 107, which has none of these columns, and the export names
    // its columns, so carrying them would fail every export there. They join the export (EXPORTED_SINCE, format 19) in the
    // change that moves SUPPORTED_SCHEMA.min to 108. A website loaded from an export goes back to `marked`.
    code: 'whatsapp_tracking',
    what:
      "how each website's tracking script treats WhatsApp links (the mode, the business's numbers, where the site's own " +
      'visitor id is read and its pattern), the visitor id and reference code a chat or lead matched, and its New or ' +
      'Returning label',
    tables: [],
    columns: [
      'inbound.website.whatsapp_mode',
      'inbound.website.whatsapp_numbers',
      'inbound.website.site_id_source',
      'inbound.website.site_id_name',
      'inbound.website.site_id_pattern',
      'conversation.conversation_identifier.site_visitor_id',
      'conversation.conversation_identifier.whatsapp_ref',
      'conversation.conversation_visit.visitor_id',
      'inquiry.first_touch_identifier.site_visitor_id',
      'inquiry.first_touch_identifier.whatsapp_ref',
      'inquiry.first_touch_identifier.returning_kind',
      'inquiry.first_touch_identifier.same_visitor_lead_id',
    ],
  },
  {
    // M15-DEL1..3 (PADR-107), for now: this build still runs on schema 108, which has none of these columns, and the export
    // names its columns, so carrying them would fail every export there. They join the export in the change that moves
    // SUPPORTED_SCHEMA.min to 110. Until then a loaded history row whose reference was emptied gets a fallback name (the
    // database writes "(deleted stage)" or "(deleted automation)" where its check needs one) and the rest show no name.
    code: 'deleted_setting_names',
    what:
      'the names that history keeps of a deleted setting (a stage, lost reason, source, Referrer, product, Location, ' +
      'booking service or automation), and whether a deleted stage counted as qualified',
    tables: [],
    columns: [
      'inquiry.stage_change.from_stage_label',
      'inquiry.stage_change.to_stage_label',
      'inquiry.stage_change.lost_reason_label',
      'inquiry.stage_change.from_stage_qualified',
      'inquiry.stage_change.to_stage_qualified',
      'inquiry.bulk_job.stage_label',
      'inquiry.bulk_job.lost_reason_label',
      'adresult.ad_result.stage_label',
      'inquiry.first_touch.source_label',
      'inquiry.referrer_change.from_referrer_party',
      'inquiry.referrer_change.to_referrer_party',
      'deal.deal.product_name',
      'platform.booking.location_name',
      'platform.booking.service_name',
      'inbound.message_attempt.location_name',
      'platform.workflow_run.workflow_name',
    ],
  },
  {
    // M15-S111, for now: this build still runs on schema 110, which has none of these columns, and the export names its columns,
    // so carrying them would fail every export there. They join the export in the change that moves SUPPORTED_SCHEMA.min to 111.
    // The saved photos, voice notes and files themselves are never exported (the files helper, not a table).
    code: 'message_media',
    what:
      'what kind a WhatsApp message that is not text was (a photo, a voice note, a file), the name of a file a customer ' +
      'sent, the photos, voice notes, videos and files saved from those messages, and the names of the Meta campaign, ad ' +
      'set and ad a lead came from (their ids are exported)',
    tables: [],
    columns: [
      'conversation.message_stub.content_kind',
      'conversation.message_stub.attachment_name',
      'conversation.message_stub.media_status',
      'conversation.message_stub.media_mime',
      'conversation.message_stub.media_bytes',
      'conversation.message_stub.media_key',
      'inquiry.first_touch.campaign_name',
      'inquiry.first_touch.adset_name',
      'inquiry.first_touch.ad_name',
    ],
  },
  {
    // M15-IX group A, for now. It was left out while the build still ran on schema 108, which has none of these. SUPPORTED_SCHEMA.min
    // is 116 since the export carries groups B and C (format 19), so nothing blocks it any more: it joins in a change of its own.
    code: 'inbox_setup',
    what:
      "the inbox's teams and their members, the team a conversation was given to, each person's pinned conversations, the " +
      'chat tags and the tags on conversations, the automatic sharing of new chats per Location and who is available for it',
    tables: [
      'conversation.team',
      'conversation.team_member',
      'conversation.conversation_pin',
      'conversation.chat_tag',
      'conversation.conversation_tag',
      'conversation.auto_assign_rule',
      'conversation.agent_availability',
      'conversation.auto_assign_turn',
    ],
    columns: ['conversation.conversation.assignee_team_id'],
  },
];

/** What the export carries today and did not carry before format `since`. */
export interface AddedCategory extends NotExportedCategory {
  since: number;
}

/**
 * What joined the export, and with which format (M12-03). An export a clinic confirmed earlier does not hold it, so its
 * deletion still asks (`notExportedIn`). When a group, or a part of one, leaves NOT_EXPORTED: raise EXPORT_FORMAT_VERSION
 * and put its tables and columns here with that number. test/offboarding.test.ts fails when either is forgotten.
 */
export const EXPORTED_SINCE: readonly AddedCategory[] = [
  {
    since: 2,
    code: 'workflows',
    what: 'workflows, notification settings, message templates and the history of what the automation did',
    tables: [
      'platform.workflow',
      'platform.workflow_version',
      'platform.workflow_run',
      'platform.workflow_run_step',
      'platform.workflow_action_log',
      'platform.notification_type',
      'platform.notification_type_location',
      'platform.notification_duplicate_flag',
      'inbound.whatsapp_template',
    ],
    columns: ['task.task.workflow_run_id'],
  },
  {
    // M12-12b exported these while the format was still 1, so a format 1 export may or may not hold them: it counts as not
    since: 2,
    code: 'webhook_endpoints',
    what: 'the webhook addresses partners registered (the host name only) and what each one is sent',
    tables: ['platform.webhook_endpoint', 'platform.webhook_subscription'],
  },
  {
    since: 3,
    code: 'messages',
    what: 'message bodies and history: what was sent and received on WhatsApp, and the advert a conversation came from',
    tables: [
      'conversation.message_stub',
      'conversation.conversation_identifier',
      'inbound.message_attempt',
      'inbound.whatsapp_conversation',
    ],
    columns: ['conversation.conversation.first_touch'],
  },
  {
    since: 3,
    code: 'messaging_choices',
    what: 'WhatsApp consent records and the contact times patients prefer',
    tables: ['inbound.whatsapp_consent', 'inbound.contact_time_preference', 'inbound.contact_time_window'],
  },
  {
    since: 4,
    code: 'forms',
    what: 'website forms, lead form mappings and the answers people gave',
    // of inbound.route only the Pages of the lead forms: the other routes are webhook routing inside this platform
    tables: [
      'inbound.hosted_form',
      'inbound.form_question',
      'inbound.form_field_map',
      'inbound.unmapped_answer',
      'inbound.route',
    ],
  },
  {
    since: 4,
    code: 'lead_history',
    what: 'first contact source of each lead, links from leads to visits, referrer changes, bulk and inactivity changes',
    tables: [
      'inquiry.first_touch',
      'inquiry.first_touch_identifier',
      'inquiry.attendee_link',
      'inquiry.referrer_change',
      'inquiry.bulk_job',
      'inquiry.bulk_job_item',
      'inquiry.inactivity_change',
      'inquiry.inactivity_preview',
      'inquiry.inactivity_preview_item',
    ],
    columns: ['inquiry.stage_change.inactivity_change_id'],
  },
  {
    since: 4,
    code: 'record_links',
    what: 'contact merge history and the people a deal is about',
    tables: ['contact.merge_request', 'deal.subject_link'],
  },
  {
    since: 5,
    code: 'booking_details',
    what: 'the doctor, room or chair of each booking, opening hours, closures, working hours and booking rules',
    tables: [
      'platform.booking_resource',
      'platform.resource_occupancy',
      'platform.booking_service_eligibility',
      'platform.location_booking_rule',
      'platform.location_closure',
      'platform.location_opening_hours',
      'platform.resource_break',
      'platform.resource_time_off',
      'platform.resource_type',
      'platform.resource_working_hours',
    ],
  },
  {
    since: 5,
    code: 'settings',
    what: 'saved views, language and currency settings, business parameters, sign-in and network rules',
    tables: [
      'platform.saved_view',
      'platform.location_locale',
      'platform.parameter_version',
      'platform.field_settings',
      'platform.tenant_ip_allowlist',
      'platform.tenant_sign_in_policy',
    ],
  },
  {
    since: 5,
    code: 'access_history',
    what: 'emergency access grants and platform operator access requests',
    tables: [
      'iam.break_glass_grant',
      'iam.operator_access_request',
      'platform.tenant_operator_access_location',
    ],
  },
  {
    since: 6,
    code: 'connected_system_setup',
    what: 'Unite connection, mappings and sync history, the visit type text of Unite appointments, Meta Page connections',
    tables: [
      'platform.unite_connection',
      'platform.location_booking_connection',
      'platform.unite_doctor_map',
      'platform.unite_visit_type_map',
      'platform.sync_attention_item',
      'platform.external_operation',
      'inbound.meta_page_connection',
    ],
    columns: ['platform.booking_external_link.visit_type_raw'],
  },
  {
    since: 6,
    code: 'money_and_referrals',
    what: 'treatment invoices read from the connected system, referral month closes and corrections',
    tables: ['platform.invoice', 'platform.referral_close', 'platform.referral_adjustment'],
  },
  {
    // M16-02: new tables, and new columns in a table of format 4
    since: 7,
    code: 'lead_visits',
    what: 'the website visit of each lead (pages, referring sites and URL values), its ad click ids and click time',
    tables: ['inquiry.touch', 'inquiry.touch_value'],
    columns: [
      'inquiry.first_touch_identifier.gclid',
      'inquiry.first_touch_identifier.gbraid',
      'inquiry.first_touch_identifier.wbraid',
      'inquiry.first_touch_identifier.fbclid',
      'inquiry.first_touch_identifier.fbc',
      'inquiry.first_touch_identifier.fbp',
      'inquiry.first_touch_identifier.clicked_at',
      'inquiry.first_touch_identifier.result_seed',
    ],
  },
  {
    since: 8,
    code: 'automation_setups',
    what: 'which Setup of an automation each run belonged to, and which Setups after it had still to start',
    tables: [],
    columns: [
      'platform.workflow_run.setup_id',
      'platform.workflow_run.next_setup_id',
      'platform.workflow_run.setup_checked_at',
    ],
  },
  {
    // M16-03a: new tables
    since: 9,
    code: 'tracking_setup',
    what: "websites for the tracking script, the URL values kept and their mappings, source rules, URL names seen, and other platforms' click ids of each lead",
    tables: [
      'inbound.website',
      'inquiry.url_value',
      'inquiry.url_name_seen',
      'inquiry.url_value_map',
      'inquiry.source_rule',
      'inquiry.touch_click_id',
    ],
  },
  {
    // M16-05a: a new table, and the lead source of a field map and of an unmapped answer
    since: 10,
    code: 'incoming_webhooks',
    what: 'incoming webhooks (lead sources) with their address, Location and category, and which field maps and unmapped answers belong to each',
    tables: ['inbound.lead_source'],
    columns: ['inbound.form_field_map.lead_source_id', 'inbound.unmapped_answer.lead_source_id'],
  },
  {
    // M16-09: one new column of a table format 1 holds
    since: 11,
    code: 'qualified_stages',
    what: 'which stages count as qualified in the campaign report',
    tables: [],
    columns: ['inquiry.stage.counts_as_qualified'],
  },
  {
    // M16-06a: a new table, and new columns of tables format 3 and 4 hold
    since: 12,
    code: 'chat_clicks',
    what: 'the website visit joined to a WhatsApp conversation, and the click time, ad id and ad type of a WhatsApp ad click on conversations, senders and leads',
    tables: ['conversation.conversation_visit'],
    columns: [
      'conversation.conversation_identifier.clicked_at',
      'conversation.conversation_identifier.wa_ad_id',
      'conversation.conversation_identifier.wa_ad_type',
      'inquiry.first_touch_identifier.wa_clicked_at',
      'inquiry.first_touch_identifier.wa_ad_id',
      'inquiry.first_touch_identifier.wa_ad_type',
      'inbound.whatsapp_conversation.first_touch_at',
    ],
  },
  {
    // M16-11a: a new table
    since: 13,
    code: 'ad_sharing_choices',
    what: 'each person\'s "yes" or "no" to sharing their results with ad platforms (Meta, Google)',
    tables: ['contact.ad_sharing'],
  },
  {
    // M16-11b: four new tables
    since: 14,
    code: 'ad_results',
    what:
      'which results are sent to ad platforms (Meta, Google): the settings, the switch per Location, the rules, and the record ' +
      'of each result sent or not sent',
    tables: ['adresult.setting', 'adresult.location_switch', 'adresult.rule', 'adresult.ad_result'],
  },
  {
    // M16 C0: a new table, and a new column of a table format 14 holds
    since: 15,
    code: 'ad_result_connections',
    what:
      'which Meta and Google accounts results are sent to (never the token: after a restore or a move each is connected again), ' +
      'and whether website leads are sent to Meta',
    tables: ['adresult.connection'],
    columns: ['adresult.setting.send_website_leads'],
  },
  {
    // M16-08f F2a: one new column of a table format 4 holds
    since: 16,
    code: 'lead_request_channel',
    what: "how each lead's request came in (a website form, an incoming webhook or a Meta lead form)",
    tables: [],
    columns: ['inquiry.first_touch.request_channel'],
  },
  {
    // M16-08d B6 (B6-0): a new column of a table format 7 holds
    since: 17,
    code: 'lead_click_marks',
    what: 'which kinds of ad click id each lead ever had (names only, never an id), so "no click id" is not guessed from its age',
    tables: [],
    columns: ['inquiry.first_touch_identifier.had_click_ids'],
  },
  {
    // M16-08d B6 (B6c): a new column of a table format 1 holds
    since: 17,
    code: 'task_automation',
    what: 'which automation an administrator task is about',
    tables: [],
    columns: ['task.task.workflow_id'],
  },
  {
    // M16-16: a new table
    since: 18,
    code: 'campaign_costs',
    what: 'what each ad campaign cost per month, as the business typed it',
    tables: ['inquiry.campaign_cost'],
  },
  {
    // M15-IX group B: three new tables (SUPPORTED_SCHEMA.min moved to 116 with them)
    since: 19,
    code: 'inbox_notes_and_quick_replies',
    what: "staff's internal notes on conversations and whom they mentioned, and the quick replies (canned texts) set up for the inbox",
    tables: ['conversation.note', 'conversation.note_mention', 'conversation.quick_reply'],
  },
  {
    // M15-IX group C: three new tables and the "Sent by AI" mark of a message of format 3. Never a key: of a key only that it
    // was saved, for which provider, when and who accepted the disclosure
    since: 19,
    code: 'ai_assistant',
    what:
      "the AI assistant's set-up (for which AI providers the business saved a key, never the key itself, the model and switch " +
      'of each job, the automatic reply rules, the approved instructions and knowledge text) and which messages the assistant sent',
    tables: ['ai.provider_key', 'ai.job_config', 'ai.settings'],
    columns: ['conversation.message_stub.sent_by_ai'],
  },
];

/** What an export of this format does not hold: today's list, and everything that joined with a later format. */
export const notExportedIn = (formatVersion: number): readonly NotExportedCategory[] => [
  ...NOT_EXPORTED,
  ...EXPORTED_SINCE.filter((c) => !(formatVersion >= c.since)),
];

/** Columns the export leaves out of a table it carries that hold no clinic data, each with the reason. */
export const NOT_CLINIC_COLUMNS: Readonly<Record<string, string>> = {
  'platform.location.schedule_version': 'a counter that orders changes to the opening hours',
  'iam.membership.identity_id': "the link to the person's platform-wide sign-in, which is not clinic data",
  'iam.service_client.public_jwk': 'key material',
  'iam.service_client.previous_public_jwk': 'key material',
  'iam.service_client.previous_key_thumbprint': 'names a replaced key',
  'iam.service_client.previous_key_expires_at': 'when a replaced key stops working',
  'iam.service_client.row_version': 'a change counter',
  'platform.webhook_endpoint.url': 'can hold a token of the receiver; the host name is exported',
  // M16-11b: the sender's own state, which a restore or a move starts afresh (nothing old is sent)
  'adresult.setting.slow_until': 'the pace of sending',
  'adresult.setting.next_send_at': 'the pace of sending',
  'adresult.setting.last_accepted_at': 'sending health',
  'adresult.ad_result.turn': 'a counter that fences the answer of one send',
  'adresult.ad_result.next_attempt_at': 'the pace of sending (a loaded record never sends again)',
  'adresult.ad_result.lease_until': 'the lease of a send in progress',
  // M16 C0: a connection's secret and health are its own (after a restore or a move it is connected again)
  'adresult.connection.secret_ref': 'a reference to a secret',
  'adresult.connection.health': 'connection health',
  'adresult.connection.health_code': 'connection health',
  'adresult.connection.health_changed_at': 'connection health',
  'adresult.connection.checked_at': 'connection health',
  'adresult.ad_result.request_id':
    "the platform's id of a request in progress (a loaded record never asks again)",
  'platform.webhook_endpoint.state_changed_at': 'delivery health',
  'platform.webhook_endpoint.consecutive_failures': 'delivery health',
  'platform.webhook_endpoint.failing_since': 'delivery health',
  'platform.webhook_endpoint.last_success_at': 'delivery health',
  'platform.webhook_endpoint.slow_until': 'delivery health',
  'platform.webhook_endpoint.next_send_at': 'delivery health',
  'platform.webhook_endpoint.row_version': 'a change counter',
  // M15-S7: the live check of the WhatsApp setup page, which a restore or a move starts afresh
  'inbound.website.last_whatsapp_click_at': 'tracking health',
  'inbound.website.last_whatsapp_match_at': 'tracking health',
  'inbound.website.last_whatsapp_refused_at': 'tracking health',
  'platform.webhook_endpoint.deleted_at': 'only endpoints that are not deleted are exported',
  'inbound.whatsapp_connection.last_event_at': 'connection health',
  'inbound.whatsapp_connection.silence_alert_open': 'connection health',
  'inbound.whatsapp_connection.route_id': 'webhook routing inside this platform',
  'inbound.whatsapp_connection.previous_route_id': 'webhook routing inside this platform',
  'inbound.whatsapp_connection.provider_webhook_id': "the provider's id of this platform's webhook",
  'inbound.whatsapp_connection.webhook_token_digest': 'secret material',
  'inbound.whatsapp_connection.secret_ref': 'a reference to a secret',
  'inquiry.inquiry.outcome_workflow_id': 'never filled: no workflow closes a Lead today',
  'inquiry.inquiry.outcome_workflow_version': 'the version of that workflow; never filled',
  'inquiry.bulk_job.cursor': 'how far a running change has come; a load never goes on with one',
  'inquiry.inactivity_change.cursor': 'how far a running change has come; a load never goes on with one',
  'inbound.route.system': 'only the routes of Meta lead forms are exported',
  'inbound.route.status': 'whether the route receives; the connection itself is made again',
  'platform.resource_occupancy.reservation_id':
    'a hold of some minutes while somebody books; only the slots of bookings are exported',
  'iam.break_glass_grant.last_alerted_at': 'when the last alert went out, so it is given once in a while',
  'iam.operator_access_request.requested_by':
    "the operator's platform-wide sign-in, which is not clinic data",
  'platform.workflow.soft_warned_at': 'when the busy warning was last given, so it is given once an hour',
  'inbound.whatsapp_template.provider_template_id':
    "the provider's id of the template; the next template sync fills it in",
  'inbound.whatsapp_template.effective_category': 'computed by the database from the two categories',
  'task.task.execution_key': 'stops an automation step from making the same Task twice',
  'conversation.message_stub.provider_message_id': "the provider's id of the message",
  'inbound.message_attempt.provider_message_id': "the provider's id of the message",
  'inbound.message_attempt.work_item_id': 'the queue entry that sends it',
  'inbound.message_attempt.last_status_read_at': 'when the provider was last asked about it',
  'platform.unite_connection.credential_ref': 'a reference to a secret',
  'platform.unite_connection.health': 'connection health',
  'platform.unite_connection.consecutive_failures': 'connection health',
  'platform.unite_connection.last_success_at': 'connection health',
  'platform.unite_connection.last_failure_at': 'connection health',
  'platform.unite_connection.last_contract_check_at': 'connection health',
  'platform.unite_connection.last_contract_check_ok': 'connection health',
  'platform.unite_connection.pacer_next_call_at': 'keeps the calls to Unite apart',
  'platform.unite_connection.pacer_lease_until': 'keeps the calls to Unite apart',
  'platform.unite_connection.last_manual_sync_at': 'stops a second manual sync right after the first',
  'platform.external_operation.fresh_fingerprint':
    "a hash over the patient's number in Unite, used only while the change is being sent",
  'inbound.meta_page_connection.route_id': 'webhook routing inside this platform',
  'inbound.meta_page_connection.secret_ref': 'a reference to a secret',
  'inbound.meta_page_connection.health': 'connection health',
  'inbound.meta_page_connection.last_success_at': 'connection health',
  // M16-05a: a loaded lead source is paused and has no secret; what it received is not exported (message_contents)
  'inbound.lead_source.id_salt': 'secret material for the duplicate rule; a loaded source gets a new one',
  'inbound.lead_source.test_fields':
    'the field names of the last test delivery, shown while the map is made; the next test brings them again',
  'inbound.lead_source.test_values': 'the values of the last test delivery, kept at most 24 hours',
  'inbound.lead_source.test_at': 'when the last test came',
  'inbound.lead_source.tests_received': 'a count of test deliveries',
  'inbound.lead_source.last_received_at': 'delivery health',
  'inbound.lead_source.last_refused_at': 'delivery health',
  'inbound.lead_source.last_refused_code': 'delivery health',
  // M15-IX group C: an AI key never leaves; the business enters it again after a restore or a move. The check's result and code
  // are codes, not secrets: the audit rows ai.key_saved and ai.key_replaced hold them and are exported (isolation review L4)
  'ai.provider_key.secret_ref': 'a reference to a secret',
  'ai.provider_key.key_last4': 'part of the key',
  'ai.provider_key.status': "the vendor's check of the key, shown again after the key is entered",
  'ai.provider_key.check_code': "the vendor's check of the key, shown again after the key is entered",
  'ai.provider_key.checked_at': "the vendor's check of the key, shown again after the key is entered",
};

/**
 * Tenant tables that are left out on purpose and that the clinic does not lose as records (PADR-030): sign-in material,
 * queues and technical state, what is computed again from exported records, erasure bookkeeping, the platform's plan data.
 */
export const NOT_CLINIC_RECORDS: readonly string[] = [
  // sign-in and invitations
  'iam.membership_invite',
  'iam.session',
  // queues, technical state and connection plumbing
  'inbound.connection_checklist',
  'inbound.connection_health',
  'inbound.connection_location',
  'inbound.connection_request',
  'inbound.meta_page_request',
  // M12-04: the text of a message until it is sent; the thread holds the same text
  'inbound.message_outbox',
  // M15-IX group B (PADR-111): a link a provider fetches a staff file through, living an hour; hashes, keys and counts only
  'inbound.media_link',
  // M15-IX group B: a staff photo or file uploaded and not sent yet, kept at most a day; once sent it is the message's media
  'conversation.attachment',
  // M15-IX group C: the AI log (ids, codes, token counts and times; never a text), the metering of the business's AI use
  'ai.reply_log',
  'platform.billing_notice',
  'platform.business_event',
  'platform.change_entry',
  'platform.feed_state',
  'platform.idempotency_record',
  'platform.processed_event',
  // M12-16: how often a partner's client called the API, kept 90 days; the clients themselves are exported
  'platform.service_client_usage',
  'platform.slot_reservation',
  'platform.tenant_export',
  'platform.unite_window_state',
  'platform.usage_counter',
  // M12-12b: references to signing keys, and what was sent when, kept as long as the feed
  'platform.webhook_delivery',
  'platform.webhook_key',
  'platform.work_item',
  // M17-22: which person dismissed which platform notice, and that the admins' e-mail of a notice was queued; the notices
  // themselves are our team's, not the business's
  'platform.ops_notice_dismissal',
  'platform.ops_notice_mail',
  // M16 C0: a Google sign-in in progress, hashes only; it lives 10 minutes
  'adresult.google_sign_in',
  // M16-06a: a tap on a WhatsApp link waiting for its message. It holds a website visit (the visitor id, click ids and pages)
  // for at most 7 days, and is left out because it lives that short; a code that was used is already on its conversation
  // (conversation.conversation_visit, exported)
  'inbound.whatsapp_tap',
  // M15-S7: a WhatsApp click of a website in `site_id` mode, waiting for its message, the same: at most 7 days, under the
  // fingerprint of the site's id; a visit that was used is on its conversation (conversation.conversation_visit, exported)
  'inbound.whatsapp_site_visit',
  // M15-L2 (PADR-106): hourly counts of lead attempts refused or dropped before they were stored, codes only, kept 90 days
  'inbound.intake_count',
  // computed from exported records
  'iam.service_relationship',
  'platform.field_value_index',
  'platform.rollup',
  'platform.rollup_dirty',
  'platform.rollup_served',
  'platform.search_entry',
  // M12-05: stand-ins from before the Lead tables existed. Reports read them together with the real Leads; no code writes them
  'platform.inquiry',
  'platform.inquiry_link',
  'platform.referrer',
  // erasure bookkeeping and the platform's own plan data
  'platform.erasure_fingerprint',
  'platform.erasure_ledger',
  'platform.tenant_plan',
];

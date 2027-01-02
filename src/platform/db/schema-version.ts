// The schema versions this build works with (PADR-055 F as amended, PADR-025). Readiness is true when the
// database's version is inside the range. A rolling deploy runs old and new copies on one schema, so a
// build accepts any version from `min` (oldest it works with) upward: expand/contract keeps older builds
// working on newer schemas. `latest` is the newest committed migration this build knows; a test keeps it
// in step with migrations/committed. Raise `min` only when this build needs a migration to have run.
// M6-04b reads platform.rv_contact_visit (schema 48); M7-15 reads platform.rv_field_value (schema 49).
// M9-08: the IP allow-list gate reads platform.tenant_ip_allowlist on every authenticated request (schema 50),
// so this build no longer works on schema 49.
// Pre-M9 hotfix: the worker writes the new erased_patient attention kind, which an older schema's CHECK
// constraint refuses (23514) — so this build needs the wider CHECK from schema 51.
// M9-10: `latest` moves to 52 because the deal.product migration is now the newest migration, not because
// anything reads the table yet (M9-11 adds the routes). `min` stays 51: a build on schema 51 still works.
// M9-11: `min` moves to 53. `createDeal` always writes `product_id`, and the new product routes read
// `version` unconditionally, so this build fails (42703, unknown column) on schema 51 or 52 — unlike M9-10,
// where nothing read the new table yet.
// M9-02: `min` and `latest` move to 54. Every custom-field change writes platform.business_event.data and the
// workflow consumer reads it for every event, so this build fails (42703) on schema 53.
// M9-04: both move to 55. The attendee link route writes booking_attendee.rebooked_attendee_id, and `addAttendee`
// clears it when a person comes back, which schema 54 does not have, so this build would fail (42703) on 54.
// M10-02: both move to 56. The operator access routes read and write iam.operator_access_request, which schema 55
// does not have, so this build would fail (42P01) on 55.
// M10-03: both move to 57. requestOperatorAccess reads platform.tenant_operator_access_location and writes
// iam.operator_access_request.requested_location, which schema 56 does not have (42P01 / 42703).
// M10-04: both move to 58. The operator-approval gate reads iam.session.second_factor_verified_at and
// iam.identity_credential (PADR-091), which schema 57 does not have, so this build would fail (42703 / 42P01) on 57.
// M10-05: both move to 59. The bearer check and the token endpoint read iam.service_client's key columns (PADR-092),
// which schema 58 does not have, so this build would fail (42703) on 58.
// M10-06: both move to 60. Provisioning and the create-field route read and write platform.field_settings (PADR-093),
// which schema 59 does not have, so this build would fail (42P01) on 59.
// M10-04b: both move to 61. The sign-in second-factor gate reads platform.tenant_sign_in_policy on every gated request
// (PADR-091, PADR-071 D5/D6), which schema 60 does not have, so this build would fail (42P01) on 60.
// M10-04c: both move to 62. The passkey routes read and write iam.webauthn_challenge and the passkey columns of
// iam.identity_credential (PADR-091), which schema 61 does not have, so this build would fail (42P01 / 42703) on 61.
// M11-02: both move to 63. Provisioning writes platform.tenant_plan, and the automation engine and the tag caps read
// it with platform.plan (PADR-097), which schema 62 does not have, so this build would fail (42P01) on 62.
// M11-04: both move to 64. The 100% usage crossing and the daily usage notice write platform.usage_counter.last_notice_on,
// which schema 63 does not have, so this build would fail (42703) on 63.
// M11-06: both move to 65. The daily renewal sweep and GET /v1/billing read platform.tenant_bundle and
// platform.tenant_invoice (PADR-097), which schema 64 does not have, so this build would fail (42P01) on 64.
// M11-07: both move to 66. The send path and inbound processing read platform.tenant.clinic_phone and
// inbound.whatsapp_conversation.holding_reply_at (PADR-098), which schema 65 does not have (42703 on 65).
// M11-08 adds schema 67 (lifecycle commands). M11-11: both move to 68. The export routes and the usage answer read
// platform.tenant_export (PADR-030), which schema 67 does not have, so this build would fail (42P01) on 67.
// M11-12: both move to 69. The restore tool writes platform.tenant.last_restore_at and last_restore_export (PADR-021),
// which schema 68 does not have, so this build would fail (42703) on 68.
// M11-15: both move to 70. Sign-in and signup read and write iam.login_challenge.purpose (and signup its
// signup_tenant_id), which schema 69 does not have, so this build would fail (42703) on 69.
// M11-14: both move to 71 (after 000070). Offboarding reads and writes the platform.tenant offboarding columns and the
// work queue reads work_item.runs_when_offboarding, which schema 70 does not have, so this build would fail (42703) on 70.
// M12-21: both move to 72. An erasure and the 30-day clearing blank inbound.inbox.payload, which crm_app may not update on
// schema 71, so this build would fail (42501) on 71.
// M12-02a: both move to 73. The lifecycle, offboarding and restore commands read platform.tenant.moved_out_at, which schema
// 72 does not have, so they would fail (42703) on 72.
// M12-10: both move to 74. Every feed entry is written and read with platform.change_entry.merged_into, and every feed read
// uses platform.feed_state.feed_id. Schema 73 has neither, so every business write would fail (42703) on 73.
// M12-16: both move to 75. The usage counts of service clients are written to and read from platform.service_client_usage,
// which schema 74 does not have, so GET /v1/service-clients/{id}/usage would fail (42P01) on 74.
// M12-08: only latest moves to 76. It tightens what may be inserted into platform.tenant; this build reads and writes nothing
// that schema 75 lacks.
// M12-12b: both move to 77. The webhook endpoint routes, the key sweep, the export and the offboarding read and write
// platform.webhook_endpoint, webhook_subscription and webhook_key, which schema 76 does not have (42P01 on 76).
// M12-19: both move to 78. Connecting and sending (WhatsApp, Meta, Unite) and the move of a clinic read platform.tenant.kind,
// which schema 77 does not have, so they would fail (42703) on 77.
// M12-09: only latest moves to 79. The API and the workers use nothing new; on 78 only the operator's removal of unused
// sign-ins fails (its role has no rights there).
// M12-05: only latest moves to 80. On 79 only one operator command is refused as before: a new export in place of a damaged one
// the clinic had already confirmed.
// M12-02f: both move to 81. Every look-up of an erased number or address reads platform.erasure_fingerprint.key_owner, which schema
// 80 does not have, so leads, WhatsApp messages and the Unite poll would fail (42703) on 80.
// M12-06d: both move to 82. Saving a WhatsApp or Meta connection reads platform.tenant.state and the work item as crm_connector, which
// has no right to on schema 81, so every connect and every new Page token would fail (42501) on 81.
// M16-02: both move to 83. Every new Lead writes inquiry.first_touch_identifier.result_seed and a Lead with a visit inquiry.touch,
// which schema 82 does not have, so every new Lead would fail (42703) on 82.
// M16-08a2: both move to 84 (000084 sits on top of 000083 of M16-02). The workflow engine writes and reads
// platform.workflow_run.setup_id, next_setup_id and setup_checked_at on every run, which schema 83 does not have (42703 on 83).
// M16-03a: both move to 85. The hourly sweep arms the tracking set-up (inquiry.url_value) and deletes from
// inquiry.touch_click_id, which schema 84 does not have, so it would fail (42P01) on 84.
// M16-05a: both move to 86. The export reads inbound.lead_source and the lead_source_id of the field maps and unmapped answers,
// which schema 85 does not have, so every export would fail (42P01) on 85.
// M16-09: both move to 89. Every write of a stage uses inquiry.stage.counts_as_qualified and the campaign report reads
// platform.rv_inquiry_qualified, which schema 88 does not have, so both would fail (42703, 42P01) on 88.
// M16-06a: both move to 90. The 90-day deletions and the export read conversation.conversation_identifier.clicked_at,
// conversation.conversation_visit and inquiry.first_touch_identifier.wa_clicked_at, and a new thread with a WhatsApp click id
// writes its clicked_at, which schema 89 does not have, so they would fail (42703, 42P01) on 89.
// M16-11a: both move to 91. The export, a merge, the erasure work and the move of a business read contact.ad_sharing, which
// schema 90 does not have, so they would fail (42P01) on 90.
// M16-11b: both move to 92. The export, the restore, the move and the erasure read the schema adresult, which schema 91 does not
// have (42P01 on 91).
// M16 C0: both move to 93. The export, the restore, the move, the offboarding and the hourly clean-up read adresult.connection and
// adresult.setting.send_website_leads, which schema 92 does not have (42P01, 42703 on 92).
// M16-08f1: only latest moves to 95 (an index and its check). The code reads nothing new: the cap by number runs on 93 too, slower.
// M16-08f F2a: both move to 96. Lead intake writes inquiry.first_touch.request_channel, and the export, the restore and the move
// read it, which schema 95 does not have (42703 on 95).
// M16-08d B6: both move to 97. The export, the restore and the move name inquiry.first_touch_identifier.had_click_ids and
// task.task.workflow_id, and the condition "is there a click id" reads had_click_ids, which schema 96 does not have (42703 on 96).
// M16-16: both move to 98. The cost routes, the export, the restore and the move read
// inquiry.campaign_cost, which schema 97 does not have (42P01 on 97).
// M16-14c: both move to 99. The sign-in, the pick, the hourly clean-up and the offboarding read
// adresult.google_sign_in.secret_ref and pick_ended_at, which schema 98 does not have (42703 on 98).
// M17-02: both move to 100. The operator bootstrap command, and from M17-03 the operator sign-in and the ops routes, read and
// write platform.operator, operator_session and operator_action, which schema 99 does not have (42P01 on 99).
// M17-12/13: both move to 101. The billing work kinds, the Razorpay and Stripe callbacks and the decision-due list read and
// write the payment tables (provider settings, links, subscriptions, callback log, decision-due entries), which schema 100
// does not have (42P01 on 100).
// M17-15/18: both move to 102. The session rule and the per-request session check read iam.identity.sign_in_blocked_at, and
// the operator sign-in and Our team read platform.operator.invited_at, which schema 101 does not have (42703 on 101).
// M17-20/21: both move to 103. Sign-up reads platform.platform_setting, the mail recorder writes platform.mail_delivery and
// the console reads and writes platform.platform_key, which schema 102 does not have (42P01 on 102).
// M17-16/17: both move to 104. The hand-off exchange, the view gate, the support and look routes, the hourly view sweep
// and the offboarding step read and write platform.founder_look, operator_handoff and operator_look_read, which schema 103
// does not have (42P01 on 103).
// M17-08/09/10: both move to 105. The worker's daily decision mail reads and writes platform.ops_daily_mail (42P01 on 104),
// and the plan editor writes platform.plan as crm_provisioner, which has no write grant on 104 (42501 on 104).
// M17-22: both move to 106. The notice routes, the CRM banner read and the notice mail kind read and write
// platform.ops_notice, ops_notice_dismissal and ops_notice_mail, which schema 105 does not have (42P01 on 105).
// M15-S2: latest moves to 107, min stays 106. The Unite host resolver, the settings answer and the unite-hosts route read and
// write platform.platform_setting.value_text (42703 on 106); the reads fall back on 106, so the build still runs there.
// M15-S7: latest moves to 108, min to 107. The website routes and the public settings answer read inbound.website's WhatsApp
// columns (42703 on 107) through readWebsiteWhatsapp, which falls back to `marked` there; the new table and identifier columns
// are used only for a website in `auto` or `site_id` mode, which a 107 database cannot hold. min is 107: the schema live on
// the starter, and the oldest this build is released against.
// M15-L (PADR-106): latest moves to 109, min to 108. The lead log reads and writes inbound.inbox's inquiry_id, contact_new and
// placement and inbound.intake_count (42703 / 42P01 on 108) only after leadLogReady; on 108 it writes as before. min is 108: the
// schema live on the starter.
// M15-DEL1 (PADR-107): latest moves to 110, min stays 108. The delete routes write the new label columns and NULL a run's
// workflow id (42703 / 23502 on 109) only after deletionReady; below 110 they answer 503 schema_out_of_range. Nothing else
// reads them.
// M15-S111: latest moves to 111, min stays 108. The message kind, file name and saved media of a WhatsApp message and the Meta ad
// names of a lead are written and read only after the schema 111 gates (mediaReady, adNamesReady); on 110 nothing names them.
// M15-TPL-E: latest moves to 113, min stays 108. 000112 loosened the template category guard but did not raise the version;
// 000113 only raises it. Nothing in the build is gated on 112 or 113.
// M15-IX group A: latest moves to 114, min stays 108. The teams, pins, chat tags, automatic sharing and the team of a chat are read
// and written only after inboxReady (schema 114); below it the new routes answer 503 schema_out_of_range, the list's new filters
// find nothing, and nothing is queued for automatic sharing.
// M15-IX group B: latest moves to 115, min stays 108. Notes and their mentions, quick replies, staff uploads and the media links
// are read and written only after notesReady (schema 115); below it the new routes answer 503 schema_out_of_range, the Mentions
// folder finds nothing, and a reply with a file is refused.
// M15-IX group C: latest moves to 116, min stays 108. The AI keys, the model per job, the business's AI settings, the AI log and
// the "Sent by AI" marker are read and written only after aiReady (schema 116); below it the AI routes answer 503
// schema_out_of_range and no auto-reply is queued.
// M15 follow-up (export of groups B and C, format 19): min moves to 116, latest stays. The export and the restore name
// conversation.note, note_mention, quick_reply, the ai tables and conversation.message_stub.sent_by_ai, which schema 115 and
// below do not have, so every export would fail (42P01 / 42703) there. 116 is the schema live on the starter; a build of before
// this (min 108) runs on 116 too, so a rolling deploy is safe.
export const SUPPORTED_SCHEMA = { min: 116, latest: 116 } as const;

export function schemaInRange(version: number | null): boolean {
  return version !== null && version >= SUPPORTED_SCHEMA.min;
}

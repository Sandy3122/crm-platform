# Meta lead ads — contract facts (M5-01)

Read from Meta's developer documentation on 2026-11-23. Nothing was called live. A fact without a source is not a fact:
anything not stated is listed under "Not stated" and is built the safe way.

Sources (S1 to S5):
- S1 https://developers.facebook.com/docs/graph-api/webhooks/getting-started
- S2 https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-leadgen/
- S3 https://developers.facebook.com/documentation/ads-commerce/marketing-api/guides/lead-ads/retrieving
- S4 https://developers.facebook.com/documentation/ads-commerce/marketing-api/guides/lead-ads/quickstart/webhooks-integration
- S5 https://developers.facebook.com/docs/graph-api/changelog
- Not readable on 2026-11-23: the Lead node reference (`/docs/graph-api/reference/user-lead-gen-info/` and the
  marketing-api copy both answer 404).

## 1. Webhook notification

- Body: `object: "page"`, `entry: [{ id, time, changes: [{ field: "leadgen", value: {...} }] }]` (S2, S3, S4).
- `value` carries `leadgen_id`, `page_id`, `form_id`, `adgroup_id`, `ad_id`, `created_time` (Unix seconds). No names,
  no campaign or ad set id, no answers: **the notification is a pointer; the lead is read afterwards** (S2).
- Batches hold **at most 1000 updates**; batching is not guaranteed (S1). Our cap `MAX_EVENTS_PER_REQUEST` (2000) is
  above that and stays as a guard.
- Answer 200 fast; failed deliveries are retried and **dropped after 36 hours**; past notifications cannot be queried
  (S1). The 48-hour sweep window (PADR-045) covers the whole retry period.

## 2. Subscription handshake and signature

- Verification is a `GET` with `hub.mode=subscribe`, `hub.challenge` (an integer) and `hub.verify_token` (the token
  set in the App Dashboard); answer with the `hub.challenge` value when the token matches (S1).
- Every POST is signed: header `X-Hub-Signature-256`, value `sha256=<hex>`, a SHA-256 signature of the payload with
  the App Secret (S1). The existing `verifySignature` (HMAC-SHA256 over the raw bytes) matches.

## 3. Reading a lead

- `GET /<LEADGEN_ID>` and `GET /<FORM_ID>/leads` with `fields=created_time,id,ad_id,form_id,field_data`;
  `field_data` is a list of `{ name, values }` (S3).
- The consent checkboxes are **not** in `field_data`: read `GET /<LEADGEN_ID>?fields=custom_disclaimer_responses`
  (items `checkbox_key`, `is_checked`) (S3).
- Time filter: `filtering=[{"field":"time_created","operator":"GREATER_THAN","value":<unix>}]`; operators
  `LESS_THAN`, `GREATER_THAN`, `GREATER_THAN_OR_EQUAL` (S3, shown on the ad's `/leads` edge).

## 4. Permissions and access

- `leads_retrieval` is required to read leads; the pages also list `ads_management`, `pages_show_list`,
  `pages_read_engagement`, `pages_manage_ads`; the leadgen webhook needs `pages_manage_metadata` as well (S2, S3).
  S4 spells it `lead_retrieval` once; the other pages say `leads_retrieval` (taken as correct).
- Subscribe a Page: `POST /{page-id}/subscribed_apps?subscribed_fields=leadgen` with a Page access token (S2).
- The token must come from a person who can do the ADVERTISE task on the Page; by default every Page admin has leads
  access unless business admins restrict it in Leads Access Manager (S2).

## 5. Limits and versions

- Lead reads: "200 multiplied by 24 then multiplied by the number of leads created in the past 90 days" per Page (S3).
- Latest Graph API version **v27.0** (introduced 2026-11-04, end date not set); v26.0 introduced 2026-07-29 (S5).
  The version is configuration, never a constant in code.

## 6. Not stated (built the safe way)

| Question | Safe build |
|---|---|
| How long Meta keeps a lead readable | Read the lead as soon as the inbox item is processed; a lead that cannot be read is retried, then marked and alerted, never dropped silently |
| Webhook body maximum in bytes | Keep the 1 MiB request cap of `webhooks.ts` |
| Whether the lead read returns `adset_id`, `campaign_id`, `is_organic`, `platform` and names | Ask for them in `fields`; store what comes back; a missing id stays null (no extra ads permission is requested in M5) |
| The edge that lists a Page's forms | Use `/{page-id}/leadgen_forms` behind `LeadAdsChannel`, mark it "to confirm against the live API at the M5-12 demo" |
| App Review steps | The owner's action (TASKS-M5 item 3) |

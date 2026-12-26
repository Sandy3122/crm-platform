# Tasks — M16 Ads: UTM and click ids in, lead results out

Status: **CREATED 2026-12-23 on the owner's word ("Yes, please create the milestone"). The plan, its 12 decisions and PADR-101 were APPROVED by the owner the same day.** **M12 is closed since 2026-12-24 (`docs/status/M12-CLOSE.md`), so building can start: **M16: all tasks done 2026-12-26 and in `main`; the release follows a green full run (`docs/status/M16-CLOSE.md`).** First free migration number: 000100. Next decision number: PADR-102. One task = one branch from the latest
`main` = one pull request. Format follows `docs/build/TASKS-M12.md`. M16 is a new milestone; it is not in
`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md`. Decision record: **PADR-101 (accepted)**, `docs/decisions/05f_*.md` section 36.

## What M16 is, in plain words

- **Part A, tracking in.** When a link has UTM values, they are saved with the lead. When it has none, the lead comes in as before.
  Each business decides on the Ads pages which URL values are kept, what they mean, and uses them in automations and reports.
- **Automation builder (inside Part A).** One builder for leads, contacts, bookings and tasks: several Setups, each with its own conditions and actions.
- **Part B, the sending engine.** One safe way to tell an ad platform "this lead became good". Off by default.
- **Part C, Meta results.** For leads from Meta lead forms, from WhatsApp ads and from website clicks on Meta ads.
- **Part D, Google results.** By click id; hashed phone or e-mail when the business switches it on.

## One product for every business (owner, 2026-12-23: "this is general crm"; "Please don't restrict anything")

A shop, school, estate agent or clinic gets the same screens, events and automations, with no special mode, lock or forced event names for any kind of business. Stages are the business's own. What Google and Meta accept from a business is between
that business and the platform; the product shows their answer. What stays is the owner's own data rules, the same for all: opt-out, erasure, one send per lead and event, and never notes, messages, or treatment, doctor and other health fields.

**Warnings, never blocks (owner, 2026-12-23: "We should show the warnings that's it").** One short text with a link to the official page; the business reads it and goes on. No approval step:

| Where | Warning |
|---|---|
| Connecting Google or Meta | "Google and Meta limit data about health and some other subjects. They may refuse events or suspend the ad account." |
| Switching on hashed phone or e-mail | "Google does not allow this for medical services." |
| Typing an event name | "Do not name a treatment, a condition or a person." Shown stronger when the text looks like a phone number or e-mail address |
| Switching on website leads to Meta | "Meta may limit websites in the health category." |
| Tracking without cookie consent | "Some countries ask for consent first." |

Part A needs nothing from Google or Meta. Parts C and D can be built on simulators; live use waits for the owner's items below.

## The owner's words this plan answers

| Asked | Where |
|---|---|
| "track the UTM params if we have" (2026-12-23) | M16-02 to M16-04 |
| "we have to get the visitorId" | M16-04, M16-06 |
| "there should [not] be any hardcoded thing ... like an integration or setup" | M16-03a, M16-03b, M16-07, M16-12b |
| "the webhook should be so much capable" | M16-05 |
| "mapable from the application automations" | M16-03a, M16-08a1 to M16-08e |
| "the automation has to work like this like universal one", with a screen recording of the Ledsak automation builder | M16-08a1 to M16-08e |
| "closed-loop conversion tracking" for WhatsApp, Meta Ads and Google Ads: identifiers in, stage changes and values out, automatic, with consent and no duplicates; a reference recording of another CRM | Parts B, C and D |
| "Google lead forms: not needed" | Left out for good |
| The seven wants and the data rules of the first message | all; the ones not built now are in "Left out" |

## What exists today (read in the code, 2026-12-23)

| Fact | Where |
|---|---|
| Website leads store no UTM value, click id or page; the source is always `website` | `src/platform/inbound/hosted-processing.ts`, `src/app/lead-intake.ts` |
| The embed code we give businesses collects none of them | `apps/web/src/screens/settings/lead-forms-rules.ts` `embedSnippet` |
| `google_ads` is a source category, but nothing sets it automatically | `migrations/committed/000023-*`, `src/app/lead-intake.ts` |
| The WhatsApp click id stays on the chat; linking the chat to a lead does not copy it | `src/modules/conversation/commands.ts`, `src/modules/inquiry/commands.ts` |
| Whether Gallabox passes the WhatsApp ad data at all is unproven | `05f` PADR-081 |
| **A defect:** a lead from Meta, a website form or the form API publishes no `inquiry.created` event, because the intake passes the event bus for the Contact only. Automations on "new lead" never start for them, and reports are not told | `src/app/lead-intake.ts` (`c` in `createLead`), `src/modules/inquiry/commands.ts` `emit` |
| The intake takes every category other than `website` for a Meta lead (duplicate check and stored Meta lead id) | `src/app/lead-intake.ts` `createLead` |
| A business's own stages each have the category open, won or lost; there is no core "qualified" | `migrations/committed/000023-*` |
| An automation condition can test a **choice** field for a value, but a **text** field only for "is set" (no tenant text in a definition) | `src/platform/automation/conditions.ts`, PADR-051 |
| A definition is one straight line of at most 20 steps; a false condition ends the run; there are no branches yet | `src/platform/automation/engine.ts` `MAX_STEPS`, `docs/build/TASKS-M6.md` M6-04 |
| The database allows one active run per workflow and record, **and one run per workflow version and event**; a second one is dropped without an error | `migrations/committed/000008-*` line 68 and `workflow_run_one_active` |
| Actions today: assign (by role, in turn), send a WhatsApp template, tag, create a task, notify staff. None sets a field, stage, Location or source | `src/app/workflow-*.ts`, `src/modules/task/automation.ts` |
| Starts today: lead created, lead or contact field changed, contact created or updated, five booking and seat changes and a no-show, task created, completed or overdue. **None for a stage change** | `src/app/workflow-triggers.ts` |
| A lead's first source can never be changed: the application role has no update right on it | `migrations/committed/000023-*` line 293 |
| A form map can already turn an answer into an option of a choice field | `src/platform/inbound/form-mapping.ts` `inquiry_field.options` |
| A choice field holds at most 100 options, and an option is retired, never removed | `src/platform/fields/index.ts` |
| Consent records cover messages (WhatsApp, SMS, e-mail, voice), not sharing with ad platforms | `migrations/committed/000015-*` `contact.consent` |
| Facebook login is not built; an admin pastes a Page token | `docs/status/M5-CLOSE.md` section 3 |
| The guarded egress helper is for addresses customers type; provider calls go through fixed-host adapters | `src/platform/egress/send.ts`, `src/platform/leadads/graph.ts` |
| All JavaScript is about 2 kB under its 560 kB limit | `docs/status/PROJECT_STATUS.md` |

## Outside rules (official pages, read 2026-12-23)

"Checked twice" means the page was read again by the planner. The others were read once, by a research agent. M16-01 reads every load-bearing page again.

| Rule | Effect | Source |
|---|---|---|
| "Advertisements for healthcare-related content are not allowed for lead forms." | **A dental clinic may not use Google lead forms**, as written | https://support.google.com/adspolicy/answer/9472930 (checked twice) |
| Conversions of sensitive categories, such as "purchases of medical services", can't be used in enhanced conversions | Information for health businesses; the switch is off at first and its help text links this page | https://support.google.com/adspolicy/answer/7475709 (checked twice) |
| The same page: "You may not upload conversion information related to sensitive categories." It does not mention click-id import | Click id only is **unclear for a health business**. No lock (owner, 2026-12-23) | same (checked twice) |
| New offline-conversion integrations must use the Data Manager API since 2026-06-15 | Part D uses it | https://developers.google.com/google-ads/api/docs/conversions/upload-offline (upd. 2026-12-21) |
| Developer tokens ended 2026-09-09; no manager account needed | Not on the owner's list any more | https://developers.google.com/google-ads/api/docs/api-policy/developer-token (upd. 2026-12-11) |
| The `datamanager` scope is sensitive: verification "can take several weeks" | Owner starts early | https://developers.google.com/data-manager/api/devguides/concepts/oauth-verification (upd. 2026-12-14) |
| The `adwords` scope (account lists, cost) is called restricted; that can mean a yearly security assessment | Not used in M16 | https://developers.google.com/google-ads/api/docs/productionize/secure-credentials (upd. 2026-12-02) |
| A click older than 90 days is not imported | "Too old" | https://support.google.com/google-ads/answer/15081888 |
| A repeated `transactionId` becomes an adjustment, not a second conversion; no retraction, only value 0 | Safe retry; no undo | https://developers.google.com/data-manager/api/devguides/events/google-ads/conversion-adjustments (upd. 2026-12-15) |
| One bad record fails the request; the final result comes later by `request_id` | One business per request; status is read later | https://developers.google.com/data-manager/api/devguides/concepts/understand-errors ; .../diagnostics |
| 300 requests a minute and 100,000 a day per Cloud project | Shared by all businesses | https://developers.google.com/data-manager/api/devguides/limits (upd. 2026-12-14) |
| Meta events at most 7 days old; one too-old event fails the whole request | One event per request; "too old" | https://developers.facebook.com/documentation/ads-commerce/conversions-api/using-the-api |
| CRM events: `action_source=system_generated`, `lead_id`, `event_source=crm`, `lead_event_source`; names are free | Field table below | .../conversions-api/conversion-leads-integration/payload-specification |
| Same `event_id` and `event_name`: the first copy is kept (48 hours) | Retry window | .../conversions-api/deduplicate-pixel-and-server-events |
| Meta's health category names "provider/patient relationships"; it may limit or block a dataset, in some or all regions | Unclear for a dental clinic; "blocked by Meta" is a normal state | https://www.facebook.com/business/help/1402913027039332 ; .../511197658391698 |
| Event names must not "reflect, imply, or be based on" health information; custom names are no way around | Help text next to the event name; no forced names (owner, 2026-12-23) | https://www.facebook.com/business/help/361948878201809 |
| WhatsApp ad events: a fixed name list, only what happens in the chat, no deduplication by Meta | Not built now | .../conversions-api/business-messaging |
| A test event code is not a sandbox: such events are used | Test mode never uses it on a live dataset | .../conversions-api/using-the-api |
| A token made in Events Manager needs no App Review | First way to connect | .../conversions-api/get-started |

Meta pages show no date. Legal questions belong to the owner's team; the platform rules above are product limits, not legal advice.

## What the reference recording shows (2026-12-23)

The other CRM has one page per platform: dataset id, pasted token, optional test code, a delivery switch that is off, "include leads from other sources", a table "CRM stage to event name" where each row
sends once per lead, and "View logs". Imported and sample leads send nothing. M16 follows this shape. Differences on purpose: the opt-out is read again at sending; a test never goes to a live dataset.

**The same recording shows Meta's own page for the first clinic.** Its website data sources are in the category "Health & wellness". One was reviewed and **rejected**; one says restrictions "may start in 8 days"; the chart of
received events falls to almost nothing from about 1 December. So Meta's limits are real for this business today, not only a risk. What exactly is limited is behind "View details", which the recording does not open.

## Owner's answers of 2026-12-23 (automation builder)

| Question | Answer |
|---|---|
| Typed values in automations | Allowed for UTM, campaign and ordinary lead fields. Not for names, phone numbers, e-mail, notes or health fields |
| Value by path (screenshot of Ledsak, 2026-12-23) | In "Set a lead field" the value may be a path, for example field `Gclid`, value `{{lead.utm_params.gclid}}` |
| "API Integration" action | Left out. Signed webhooks (M12) tell other systems about changes |
| Several Setups match | All of them run, from top to bottom |

The first answer changes PADR-051; the text is in PADR-101, accepted with the plan.

## Owner decisions, all answered 2026-12-23

| # | Question | Answer |
|---|---|---|
| 1 | Google lead forms | Not needed |
| 2 | Whose results may be sent | **Everyone who did not opt out** (the recommendation was: only people who agreed) |
| 3 | How a business connects Meta | Paste the dataset id and an Events Manager token; Facebook login later |
| 4 | How a business connects Google | **Both:** type the numbers first (M16-14a); lists to pick from once Google gives the wider access (M16-14c) |
| 5 | Web app size limit of 560 kB | Raise to 600 kB; on 2026-12-25 raised again to **700 kB** for all JavaScript (the builder, the webhook settings and the ad-result screens did not fit); the limit for the first load stays 170 kB |
| 6 | Order | **All of M16 right after M12**, then M13 and M15; M14 when wanted |
| 7 | Visitors who never contact the business | Nothing on our server |
| 8 | When tracking starts | **Always at once**; a business can still choose to wait for cookie consent |
| 9 | The defect repair starts "new lead" automations for Meta and website leads | For all automations, with a note to each business before the release |
| 10 | How Part A reaches `prod` | **One release for all of M16** |
| 11 | Value of a "paying customer" | A fixed amount, or the value staff put on the lead; real payments later (Q-018) |
| 12 | Does a stage set by an automation count as a result | Only when the business switches it on |

Answers 2 and 8 are worth a look by the owner's legal team; nothing in the product waits for it: leads of health businesses, and countries that ask for permission before anything is stored in a browser.

## What the owner provides

| Item | For | Takes long? |
|---|---|---|
| Google Cloud project, public home page, privacy policy, demo video, brand and sign-in verification | D | Yes, several weeks |
| Wider Google access (`adwords`) for lists to pick from | D, M16-14c | Yes; ask in the same verification |
| Advised, nothing waits for it. Legal team: sending without a yes (decision 2) and tracking without cookie consent (decision 8), per country | A, C, D live | Unknown |
| Advised, nothing waits for it. Google's written answer: may a dental clinic (UAE, India) import offline conversions by click id? | D | Unknown |
| Meta business verification, a Meta app, App Review | Lead forms live (M5); Facebook login later | Yes, plan several weeks |
| **Now:** "View details" of every data source in Meta Events Manager (what is limited, from when), and a review request where it is still open | C | The recording says 8 days for one source |
| Advised, nothing waits for it. Meta's written answer on CRM lead events of a dental clinic (UAE, India) | C | Unknown |
| A test click on a real WhatsApp ad, and Gallabox's answer: does it pass the click id, and may we send events for a number it runs | C (WhatsApp) | Unknown |
| A public address for the tracking script and the webhook | A, live | No; needs AWS |
| The production secret store | Webhook secrets (A), C, D live | With M15 |
| `npm run db:commit` for every task marked "Migration: yes" | A to D | No |
| A yes to add click-id patterns to the privacy scan (`tools/checks/privacy-scan.ts`) | A | No |
| Advised, nothing waits for it. Google and Meta in the list of companies that process data; the legal answer PADR-052 asks for (Q-001, question 7) | C, D | Your legal team |
| A test website; a real WhatsApp ad click through Gallabox | Live check of A | No |

## Order against M13, M14 and M15

- **Order (decision 6):** M12, all of M16, M13, M15. Parts B to D are built and tested on simulators; live sending still needs AWS and the secret store (M15).
- **One release (decision 10):** M16 is released when its last task is done. A missing outside approval does not hold the release; it only keeps that platform switched off.
- **Before going live:** Part A must be there, because UTM values and click ids cannot be added to old leads later.
- **M13 (import)** does not depend on M16. Imported leads never send results (origin `import`).
- **M14 (AI)** is independent.
- Every task with a migration waits until M12 has released `migrations/current.sql`.

## Event table: what is sent, when, and the exact fields

Every row is off until the business switches it on. "When" adds the business's waiting time (default 24 hours), so a quick correction is not sent.

The business makes a table "stage or event, then platform event", as in the reference. Each row sends once per lead. These are the rows it can switch on:

**Any stage of the business can be linked to an event.** The table shows the usual ones; booking rows appear only when the business uses bookings.

| Event | When it is sent | Usual name to Meta (the business can choose or type another) | WhatsApp ads |
|---|---|---|---|
| Lead received | The lead is created | `Lead` | `LeadSubmitted` |
| Contacted | The lead first enters a stage the business chose | `Contact` | not possible |
| Qualified | The lead first enters a stage marked as qualified | `QualifiedLead` | `QualifiedLead` |
| Appointment booked | The first visit linked to the lead | `Schedule` | not possible |
| Visited | The linked visit is marked attended | typed by the business | not possible |
| Paying customer | The lead first enters a won stage | `ConvertedLead`, or `Purchase` (needs a value) | not possible |
| Lost or bad lead | **Not sent** | none | none |

Google gets no name: the business picks one of its Google conversion actions for each row. "Not possible": Meta takes only what happens inside the chat. A typed name is never refused; a warning is shown.

| Google field (Data Manager API) | Value |
|---|---|
| destination account, `productDestinationId` | The business's account and the conversion action of that event |
| `eventTimestamp` | When it happened |
| `eventSource` | Fixed; the allowed value is read again in M16-14a |
| `gclid`; if absent `wbraid`; if absent `gbraid` | One click id |
| `transactionId` | An opaque id for this event, the same at every retry; not the lead's id |
| `conversionValue`, `currency` | Only when the business switched value on |
| `consent` | `adUserData` is "granted" only when the person really said yes; without a yes the field is left empty, never filled in as "granted"; `adPersonalization` always denied |
| `userData` with hashed phone or e-mail | Only when the business switched each on; off by default |
| **Never** | Name, plain phone or e-mail, IP address, page, Location, notes, messages, sensitive or health fields |

| Meta field (Conversions API) | Value |
|---|---|
| `event_name`, `event_time` | The name of that row; when it happened |
| `event_id` | An opaque id for this event, the same at every retry |
| `action_source` | `system_generated` |
| `user_data.lead_id` | The Meta lead id (leads from Meta forms) |
| `user_data.ph`, `user_data.em` (hashed) | Only when the business switched each on; off by default |
| `custom_data.event_source`, `lead_event_source` | `crm`; the product's name |
| `custom_data.value`, `currency` | Only when the business switched value on |
| WhatsApp ads instead: `action_source` `business_messaging`, `messaging_channel` `whatsapp`, `whatsapp_business_account_id`, `ctwa_clid` | The business's account and the click id; no lead id |
| Website clicks instead: `fbc` only | Read again 2026-12-26: a `system_generated` event **without** `event_source` and `lead_event_source` (Meta: that form is only for leads of its own forms). No page address, no browser name, no `fbp` |
| **Never** | Page path, IP address, Location, notes, messages, sensitive or health fields (treatment, doctor) |

**Corrections.** A stage moved back sends nothing. If a value was sent to Google and the event proves wrong, value 0 is sent for the same
`transactionId`; it still counts as one conversion. Meta has no documented correction. **Erasure** stops every waiting event and removes the
ids; what was already sent cannot be taken back, and the erasure screen says so.

## Screens and their states

**Where they are (owner, 2026-12-24: "We shouldn't put everything under the settings we should bring it to the side navbar properly visible"):** in the side menu,
not under Settings; the menu is in M16-07a. Screens 1 to 3 and 6 to 8 are pages of **Ads**, screen 4 of **Integrations**, screen 5 of **Automations**, screen 9 of **Reports**.
Each screen has: loading, empty, error with "Try again", no right to view (403), and saved.

1. **Tracking: websites.** The list of websites, the script to copy, "start at once" (default) or "wait for cookie consent". States: never seen,
   working (last seen), paused.
2. **Tracking: URL values.** The standard names (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id`, `utm_source_platform`, `utm_creative_format`, `utm_marketing_tactic`, the click ids) are
   there from the start; "Add a value" for the business's own. A new name is listed by name only, with "Start saving" or "Ignore".
   Click ids are marked "private: never shown".
3. **Tracking: meaning of values.** For each value: keep it only, or map it to a lead field. `implants_dubai` and `implants-uae` can both become
   "Implants campaign". Match: exactly, or starts with; upper and lower case are the same unless the business switches that off. New values wait in a list with a count. "Also fill older leads" shows how many first.
   Source rules sit here ("`gclid` present: Google Ads") and can be reordered.
4. **Incoming webhooks.** Add a source: name, Location, address, secret shown once. Send a test, see its fields, map them, switch it on. States:
   waiting for a test, needs mapping, active, failing, paused. Actions: new secret, pause, remove. Failed leads are listed with "Try again".
5. **Automation builder.** Title, what starts it, then Setups as tabs (add, rename, copy, move, remove). In each: "All conditions", "Any condition" or "No conditions"; condition rows; action rows; waits.
   States: draft, active, paused, not complete (the missing part is named), stopped because a field or person is gone, and an older automation shown as one Setup.
   A test shows for one lead which Setups match and why, and changes nothing.
6. **Ad results: connection** (one card per platform). States: not connected, checking, connected, access expired, refused, blocked by the platform.
   Actions: connect, reconnect, remove.
7. **Ad results: what is sent.** On or off per platform and Location, a table "stage or event, then platform event" (add, switch off, remove), with waiting time, value and currency, and a switch per
   extra piece of data. Mode: off, test, live. Going live asks again and says "only new events from now on".
8. **Ad results: log.** Time, platform, event, lead (link, only for people who may see it), state, reason, "Send again". Filters by state and
   reason. No name, phone, click id or lead id of a platform.
9. **Report: campaigns.** Leads, qualified, booked, visited, customers per campaign, source or medium, with "data as of".

Reasons a result was not sent: `no_click_id`, `opted_out`, `switched_off`, `too_old`, `before_live`, `erased`, `restored`, `imported`, `platform_blocked`, `corrected`, `automation_stage`,
`no_answer` (a request without an answer that may not be repeated) and `no_result_key` (a lead from before result seeds); a refusal is `platform_refused` with the platform's code (M16-11b).

## Rules for every task

- **No stops for approvals (owner, 2026-12-24):** "use orchestrator and complete the milestone as soon as possible with out-most quality. And you no need to ask for any kind of approvals you have all rights work with
  sub-agents. Never stop for any kind of approvals". So the agent takes the recommended option, writes it here and goes on, `db:commit` included. Reviews and green GitHub checks still decide every merge, and no gate is
  weakened. Deployment, money, secrets and messages to businesses are not part of this milestone. Independent tasks run side by side, each in its own worktree and branch from `main`; only one migration task at a time.
- New tables: ENABLE and FORCE row level security with the standard policy, `tenant_id` in every unique constraint.
- UTM values, visitor ids, click ids and pages are treated as personal data: erased with the person; never in logs, metrics, audit, the change feed, webhooks or
  addresses of our own API. Click ids are also never in reports or API answers.
- Click ids are deleted 90 days after the click, when no platform takes them. The Meta lead id stays, because it prevents a second import of the same lead.
- **Every new table** is in export, restore, move and offboarding, with the grants of the erasure and deletion roles, and one test each. This is a criterion of every task that adds a table.
- A migration task raises `SUPPORTED_SCHEMA.min` when its code needs the change. One migration task at a time, `migration-reviewer` before the owner's commit.
- Tests about "twice" or "at once" run at the same time on real PostgreSQL 18.
- Restore, move, import and parameter changes never send a result (PADR-005, 034).
- Tests use simulators and made-up data. At most 10 browser tests per screen; they run at the milestone close.
- "Isolation cases" means at least: another tenant's id answers 404; no row of another tenant is read, sent or reported.

---

# Part A — tracking in

## M16-01 Own-words check and facts read again
Status: done 2026-12-24 (branch `m16-01-facts`) · Depends on: the owner's yes · Migration: no · gate: own-words "how a UTM value travels from the link to an automation"
Steps: one multiple-choice question to the owner, scored; read again every outside rule Part A uses, with date.
- [x] The score and the explanation are recorded here. (Asked 2026-12-24 as one multiple-choice question. The owner chose the right answer, "The browser keeps it". No score 0-4: only the owner's own words
  are scored, and no reason was written, as in M10-01.) Explanation: the script keeps the value in the visitor's own browser and sends it with the form; the CRM saves it with the lead; the automation reads it from the
  lead. Google and Meta send us nothing at the click, our server stores no visitor who never contacts the business (decision 7), and the link is gone when the automation runs.
- [x] Each fact Part A uses has a page and a date of that day. (Table below. The help pages of Google and Meta were read through a page reader that shortens them, not word for word.)

Read again 2026-12-24:

| Fact | What it means for us | Page |
|---|---|---|
| Google click ids are case sensitive; Google's example keeps them 90 days in a cookie or local storage | Stored exactly as they came, never in lower case; the browser keeps them 90 days | https://support.google.com/google-ads/answer/7012522 |
| `wbraid`: a tap in an iOS app that opens the website. `gbraid`: a tap on the web that opens an iOS app | All three names stay in the standard list | https://developers.google.com/google-ads/api/docs/conversions/upload-offline |
| Nine UTM names, three more than in our list: `utm_source_platform`, `utm_creative_format`, `utm_marketing_tactic` | Added to the standard list (M16-03a) | https://support.google.com/analytics/answer/10917952 |
| Google Analytics counts `Meta` and `meta` as two values | We store the value as it came; the "meaning of values" list ignores upper and lower case unless the business switches that off (M16-03a) | same page |
| `fbc` is `fb.<index>.<time in milliseconds>.<fbclid>`; the click id is case sensitive and never changed; without a cookie the time is when it was first seen; the newest `fbclid` counts; 90 days | The click time is stored to the millisecond (M16-02); the script replaces an older `fbclid` (M16-04) | https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/fbp-and-fbc |
| The WhatsApp click id comes with the first message from the ad, and **is missing for ads in WhatsApp Status** | Such a chat still counts as an ad lead, with the ad's own id; its results are "not sent, no click id" (M16-06, M16-13b) | https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/text |

Found on the way, for Part D (M16-14a and M16-14b settle them; nothing in Part A changes):
- Results matched by hashed phone or e-mail only are refused 63 days after the click, not 90 (https://support.google.com/google-ads/answer/15081888). "Too old" needs both limits.
- The Google Ads API page advises to send every click id we have (used in the order `gclid`, `wbraid`, `gbraid`); our field table sends one. The guide of the Data Manager API, which we use, says only "`gbraid` or `wbraid`".
  To be tried with validate-only before the table is changed.
- Google now also takes "session attributes", a text its own script makes in the browser. Not in our plan; it would put Google's script on the page. A possible later addition, the owner's choice.
Reviewers: none.

## M16-01a Repair: a lead from outside starts automations and counts in reports
Status: done 2026-12-23 (branch `m16-01a-new-lead-events`) · Depends on: nothing · Migration: no · Decisions: PADR-005, 051, 052
Can be built before the rest of M16. Steps: the intake passes the event bus to the lead as well; a note for businesses that have active "new lead" automations (`docs/runbooks/note-new-lead-automations.md`; the owner sends it before the release).
Tests: `test/lead-starts-automations.test.ts`, with the worker composed as in production and Meta played by the simulator.
- [x] A website lead, a form-API lead and a Meta lead each publish `inquiry.created` once, and start a "new lead" automation once. (The public form and the form API accept a submission through one function, `acceptHostedSubmission`; the test calls it for both, not over HTTP.)
- [x] A field set by the form's map is readable at the automation's first condition; without the value the run stops as "false". (Tested for a website lead.)
- [x] The same lead arriving twice starts nothing twice. (The same submission twice; a Meta lead by webhook and sweep; a Meta lead whose inbox entry was lost in a restore in place.)
- [x] Restore and import publish nothing. (A Lead written with origin restore, migration, import or parameter_change.)
- [x] The reports of that month count the lead without a rebuild.
Isolation cases: the run belongs to the lead's tenant only.
Reviewers: isolation-auditor (safe to merge), independent-reviewer (code correct; its findings on notes and tests are closed here).
Known and accepted:
- "New lead" automations cannot message a customer today: `send_message` is for bookings only, until M16-08.
- **A lead that is new here starts the automation, also an old one** (told to the owner 2026-12-23). After a restore from an older export, a lead that came after the export is made again and starts it again. After a move the same can happen until pull request 2 of M12-02d is in `main`.
- A website form sent again with the same submission id after a restore that lost the inbox makes a second Lead: only a Meta lead has an id of its own on the Lead. Very unlikely.
- An erased person can come back as a lead after a move until M12-02f is done; no real business is moved before that.

## M16-02 Store the visit of a lead
Status: done 2026-12-24 (Claude Code; branch `m16-02-visit-storage`; migration-reviewer, isolation-auditor) · Depends on: M16-01, M12 has released the migration file · Migration: **yes** (000083) · Decisions: PADR-018, 029, 052, 101
Steps: (1) table `inquiry.touch`: lead, `first` or `latest`, visitor id, landing page and referring site without their query, time; (2) table
`inquiry.touch_value`: name and value of each kept URL value; (3) new columns `gclid`, `gbraid`, `wbraid`, `fbclid`, `fbc`, `fbp` and the click time in
`inquiry.first_touch_identifier`; (4) `createInquiry` takes an optional visit; (5) erasure and merge; (6) export and restore; (7) the 90-day deletion
of click ids as a work kind with all declarations; (8) a random "result seed" per lead, erased with it and carried by export (used in M16-11b); the application role gets the right to blank click ids, nothing more.
- [x] A lead with UTM values keeps them; a lead without any is created exactly as before.
- [x] Too long or malformed values are dropped and counted, and never stop the lead (a count only; the list of unknown names comes with M16-03a).
- [x] Erasing the person removes every touch, value and click id; a merge keeps them with the lead.
- [x] Export and restore carry them; the restore starts no automation and no send.
- [x] Click ids are gone 90 days after the click; the Meta lead id stays.
- [x] No click id is in any API answer, log line or feed entry (privacy scan with planted values).
Build choices (the agent's, inside the approved plan): the lead's WhatsApp click id is deleted after 90 days too; without a click time the days count from the moment it was stored; the application may only empty a click id,
never change or fill one (filling an empty place comes with M16-06); no route takes or shows a visit yet (M16-03a, M16-04).
Only the names a business keeps are stored (`visit.keep`; until M16-03a the nine standard UTM names). Impossible dates are dropped, the lead comes in. In a page address, a part with an e-mail address, a phone number or a secret code is
replaced by `-`. A business that moved out empties its click ids too.
Known and accepted: click ids of an old export loaded later, or of a move, are emptied up to about a day after maintenance ends; an export file keeps them as long as the file is kept.
From the migration review: 000083 holds locks on the lead tables for some seconds with millions of leads. Nothing is deployed, so it stays one step; a later migration on `inquiry.first_touch_identifier` builds its index
concurrently and validates its checks in the next release. Code older than schema 83 does not erase touches: the first release that stores a visit (M16-03a, M16-04) never runs beside code on schema 82.
Evidence: `test/inquiry-visit.test.ts`, `test/click-id-purge.test.ts`, `test/proofs/a1-m16-visit.test.ts`, `test/restore-forms-history.test.ts`, `test/offboarding.test.ts`.
Isolation cases: the new tables in the A1 catalogue test; another tenant's lead.
Reviewers: migration-reviewer, isolation-auditor.

## M16-03a URL values, mapping and source rules: tables and intake
Status: done 2026-12-24 (Claude Code; part 1 merged as #305, part 2 on branch `m16-03a2-visit-meaning`; migration-reviewer, isolation-auditor) · Depends on: M16-01a, M16-02 · Migration: **yes** · Decisions: PADR-017, 018, 037, 051, 101
Steps: (1) tenant tables for websites, kept URL values, value mappings and source rules; (2) the standard names as starting rows, editable: new tenants get them at set-up, existing tenants from a one-time job per tenant (origin `parameter_change`, safe to run twice); (3) optional: map a value to an option of a
**choice** field, to group campaigns (many values to one option; exact or "starts with"; first match by position), through the one existing mapper; (4) the field is set in the lead's own transaction;
(5) unknown URL names are recorded without content; (6) the intake is told the **channel** (Meta form, website, webhook) apart from the category, and a source rule changes only the category, at creation only, never for
Meta form leads.
- [x] A business's own URL value is kept and mapped with no code change; a value without a mapping never blocks the lead.
- [x] A tenant made before M16 keeps UTM values from its first lead after the release.
- [x] An unknown URL name is listed, and its content is nowhere in the database.
- [x] A rule makes a lead with `gclid` count as Google Ads; it stores no Meta lead id and is never taken for a repeated Meta lead.
- [x] Click ids of other platforms that a business keeps (msclkid, ttclid, twclid, li_fat_id, dclid, yclid, srsltid, epik, sccid, irclickid, rdt_cid) are deleted after 90 days as well; one list for the code and the database check. (Copying one by its path, and that reports and API answers never show one, are boxes of M16-08c and M16-03b.)
- [x] A business that keeps a name like `email` or `phone` sees a warning and may go on; the value is erased with the person.
- [x] A mapping is refused unless its field is an active, filterable choice field without a special right, not unique and not owned by another system.
- [x] A required lead field that is empty never stops a lead from outside (Meta form, website form, form API); staff still must fill it. (Defect found while planning: such a lead was refused, tried again and given up.)
Two parts, each its own pull request: (1) storage and life cycle: migration 000085, set-up job, other platforms' click ids, erasure, export, restore, move, and the defect above; (2) meaning at intake: mapping, source rules, unknown names, commands.
Part 1 built 2026-12-24 (tests: `test/lead-required-field.test.ts`, `tracking-setup.test.ts`, `click-id-purge.test.ts`, `inquiry-visit.test.ts`, `proofs/a1-m16-tracking.test.ts`). The boxes that stay open need part 2 or a later task; storing, deleting and
erasing the other platforms' click ids is proven, copying one by its path comes with M16-08c. A name that looks like it holds personal data is only counted, never listed; a plain person's name cannot be recognised (accepted: only the business sees the list).
The application may not change the URL name of a mapping or rule: a new name is a new row.
Build choices: names are the key of a URL value, so mappings survive a move; other platforms' click ids have a table of their own, which reports and answers never read; starting source rules only for `gclid`, `gbraid`, `wbraid` (Google Ads), none for
`fbclid`, because unpaid Facebook links carry it too; a form answer wins over a URL mapping for the same field; a mapping reads the first visit, and the latest only when the first has no such value.
Used under the owner's "never stop for any kind of approvals" (2026-12-24): one more approved entry in `tools/checks/db-catalog.ts`. The router role may read five columns of `inbound.website` (id, tenant, public key, status, allowed origins),
as it does for `inbound.hosted_form`, because a visitor's request names no tenant.
Part 2 built 2026-12-24 (tests: `test/tracking-intake.test.ts`). A fault while a visit is read never loses the lead: it is made without its visit, and a code is logged. The warnings for names like `email` come from the commands; the
screens show them in M16-07. Nothing passes a visit to the intake yet: the script and forms (M16-04) and the webhook (M16-05) do. The permission `tracking.manage` exists, but no role template has it before M16-07.
Isolation cases: another tenant's website, value or field answers 404, and its option the same as an option that does not exist; the new tables in the A1 catalogue test.
Reviewers: migration-reviewer, isolation-auditor.

## M16-03b URL values: routes, new values and older leads
Status: done (Claude Code; part 1 2026-12-24, part 2 2026-12-25, its screen 2026-12-26 with M16-07) · Depends on: M16-03a · Migration: no · Decisions: PADR-034, 038, 052, 101
Steps: (1) routes with permission `tracking.manage`; (2) the list of values without a mapping is read from the leads at that moment, never copied; (3) "fill older leads": preview, then only empty fields, origin `parameter_change`, then
the affected reports are rebuilt.
- [x] Erasing the only lead with a value removes the value from the list. (`test/tracking-unmapped-values.test.ts`: "erasing the only lead with a value removes the value from the list…")
- [x] Filling older leads changes only empty fields and starts no automation, and the report agrees afterwards. (`test/tracking-fill.test.ts`: "fills only empty fields, starts no automation, keeps the inactivity clock, and the report agrees afterwards")
- [x] A name reserved for a click id cannot be added as an ordinary value.
- [x] No API answer shows a click id, ours or another platform's; a mapping to a field the caller may not see is left out of the list.
Two parts, each its own pull request: (1) the settings routes under `/v1/tracking` and `GET /v1/inquiries/{id}/visit`; (2) the values without a mapping and "fill older leads".
Part 1 built 2026-12-24 (tests: `test/tracking-routes.test.ts`, `test/inquiry-visit-route.test.ts`). A mapping is hidden only when its field carries a right the person lacks; one whose field or option is archived stays in the list with a warning and can be deleted. The visit of a lead leaves out a value
that is mapped to a field the reader may not see, and does not say so. Opening the settings writes the starting rules only in normal operation, never in maintenance. **No role has `tracking.manage` before M16-07, so no business can open these settings yet.**
Part 2 built 2026-12-25, reviewed by isolation-auditor (tests: `test/tracking-unmapped-values.test.ts`, `tracking-fill.test.ts`, `tracking-fill-concurrency.test.ts`, `tracking-fill-repairs.test.ts`). `GET /v1/tracking/unmapped-values?name=` reads the values from the leads at that moment: one value per lead (the first visit, the latest when the first has none), most leads first, at most 200 with `more`; a value any mapping matches is left out, one that looks personal is only counted. Only leads the person may see count (Location, hold); without a lead right, or for a name mapped to a field the person may not read, the answer is `omitted`.
"Fill older leads": `POST /v1/tracking/fill/preview` (stores nothing), `POST /v1/tracking/fill` with the preview's `settings_tag`, `GET /v1/tracking/fill` (`idle`, `running`, `stopped` with `settings_changed` or `failed`). The work kind `inquiry.tracking_fill` (pool d, priority 3, one ordering key per business, never expires, held in maintenance and suspension, 5 tries, dead letters to platform operations) fills 200 leads per transaction and hands the place reached to the next item; no job table, no migration. Only empty fields are filled, origin `parameter_change`: no business event, no automation, no message, no report event, and the inactivity clock stays. A held, erased or merged person's lead is left alone; source rules are never applied to older leads. Every batch compares the settings tag: a mapping changed meanwhile stops the run, and the person starts again from a new preview.
Criterion 2, "the affected reports are rebuilt": the field breakdown is live (no stored report reads custom fields), so nothing needs a rebuild; the test proves the breakdown agrees after a fill.
A field emptied by hand is filled again by the next fill. The preview cannot count those: there is no cheap history of field values to read. The screen (M16-07) says it in words.
Known: the preview looks at 20,000 leads with a value of a mapped name at most and then answers `complete: false` (its numbers are then a lower estimate).
Rights: the preview and the start need `inquiries.view` tenant-wide as well as `tracking.manage`; the state of a fill shows no count of leads. The templates Clinic admin and Marketing carry both.
A batch locks its leads in the order of the person's id, as a merge locks its pair, so the two never wait for each other in a circle. A lead a merge moved between the read and the lock (the old person then answers merged or not found) fails the batch, which is tried again; a lead is skipped only when its present person is erased or merged.
Restore with a fill open: leads brought back below the place the fill had reached are not filled; "start again" (a new preview) covers them.
A real restore with a fill open is judged by reading the code only (audit 2026-12-25), not by a test: a restore runs in maintenance, where the fill is held, and a test would need a whole restore of a business for a case whose worst result is an empty field that "start again" fills.
Move of a business: the old business keeps saying `running` until it is offboarded (its work is held there); the new business starts its own fill.
Speed, measured once by probe: about 48 to 55 ms a batch of 200 leads on 200,000 leads.
For the screen (M16-07): a fill raises the version of a lead, so somebody saving that lead at the same moment gets the conflict message and saves again.
Isolation cases: every route with another tenant's id answers 404.
Reviewers: isolation-auditor.

## M16-04 The tracking script and our forms
Status: done 2026-12-24 (Claude Code; part 1, the server, #309; part 2, the script, on branch `m16-04b-tracking-script`; the script line inside the copied form code moves to M16-07, which has the list of websites) · Depends on: M16-03a · Migration: no · Decisions: PADR-045, 101
Steps: (1) a small static script served by us, with a public website key; it asks the server only for the names to keep; (2) a random visitor id and the first and
latest visit in the visitor's browser, on that website only; (3) it starts at once; when the business chose "wait for cookie consent", it stores nothing
before a consent call from the page; (4) it adds the visit to our form and offers `getVisit()` for the business's own form; (5) `POST /v1/public/forms/...` and
`POST /v1/form-submissions` take an optional `visit` (additive); (6) the copied form code includes the script.
- [x] UTM values from the first page arrive with a form sent from another page of the same website.
- [x] A link without UTM values stores no empty values and the form works.
- [x] A later visit with other UTM values keeps the first and replaces the latest.
- [x] In consent mode nothing is stored in the browser before the consent call.
- [x] A blocked, broken or missing script never stops the form.
- [x] The server drops every URL name the business does not keep, also when the browser sends it.
- [x] A visit never travels as form answers: no click id and no raw address in the stored answers a form's map does not use (the 90-day deletion does not reach them).
- [x] Nothing about a visitor reaches our server before a form is sent, except a tap on the WhatsApp button (M16-06); the script's own requests carry no page address.
- [x] After the move of a business two businesses hold the same website key until the old one is deleted: the look-up takes only the one that takes entries (`theOneThatTakesEntries` in `src/platform/inbound/hosted-form-public.ts`, shared with our forms), never the first row; with a test for a moved business.
Two parts, each its own pull request: (1) the server: the public settings route of a website, `visit` on both form routes, hand-over to the lead intake; (2) the browser: the script, the copied form code, the guide.
Part 1 built 2026-12-24 (tests: `test/tracking-public-route.test.ts`, `tracking-form-visit.test.ts`, `visit-envelope.test.ts`). A visit is an extra: broken, too large or too deep, it is left out and counted, and the form is answered as without it. From the third try the lead is made without its visit.
A click id typed into a form field the business has mapped still fills that field, as before; an unmapped one is taken into the visit, or dropped when the business does not keep it. A NUL or half a character in an answer, which lost the lead before, is now repaired.
Follow-up, older than this task: on the form API deeply nested `fields` or `consents` give 500 instead of 400; a form whose answers are exactly at the 64 KiB limit gives 500, because the stored row is larger than the database allows. For the owner's infrastructure list: the access logs of the host that serves `/t/` keep no address and no Referer, and that host sends the cache and cross-origin headers of `apps/web/public/_headers` (a repair of the script reaches websites within about an hour only then).
Part 2 built 2026-12-24 (tests: `apps/web/src/tracking-script.test.ts`, 20, on a small fake page; the review ran the script against the server's own reader). `/t/v1.js` has no dependency, sets no cookie and sends nothing but its one question for the settings. Guide for businesses and their web developers: `docs/runbooks/website-tracking.md`.
Known: a record made before a business chose to wait for consent stays in the browser, unused, until the visitor agrees or refuses. A `+` in a click id becomes a space.
Isolation cases: a website key of another tenant, a wrong origin and a disabled website answer the same 404.
Reviewers: isolation-auditor, ui-reviewer.

## M16-05 Incoming webhook for any website or tool
Status: done 2026-12-25 (Claude Code; three parts: the storage, receiving leads, the settings on branch `m16-05c-lead-source-settings`; its screen is M16-07) · Depends on: M16-03a · Migration: **yes** · Decisions: PADR-037, 041, 045, 101
Steps: (1) a lead source with a public id in the address and a secret in the secret store; (2) `POST /v1/public/lead-sources/{id}`: JSON or form data, at most 64 KiB, limits per source
and address; (3) proof of the sender: an HMAC signature, or the secret in a header for simple tools; never the secret in the address; (4) the body goes to the
existing inbox and is answered 202 at once; (5) fields are mapped by path, UTM values included, through the same mapper as the forms; (6) duplicates by a
chosen id field, else by a hash of the body within 24 hours; (7) test mode: the last test's field names are shown, its values only until mapping is saved and at most
24 hours; (8) raw bodies are deleted after processing, failed ones after 30 days with a warning at day 23.
- [x] A test from an unknown tool can be mapped and switched on without code.
- [x] The same delivery twice makes one lead, also when both arrive together.
- [x] A wrong secret, an unknown source and a paused source are refused and store nothing.
- [x] A lead that cannot be read or has no phone and no e-mail is listed for staff, never lost silently.
- [x] A new secret works at once and the old one for 24 hours more.
- [x] Restore and move bring the source back paused, without its secret.
Isolation cases: a source of another tenant; a mapping to another tenant's Location or field.
Reviewers: migration-reviewer, isolation-auditor.
Three parts, each its own pull request: (05a) the storage, export, restore and deletion; (05b) the public route and the processing; (05c) the settings routes.
Part 05a built 2026-12-24 (migrations 000086, 000087, 000088; export format 10; tests: `test/lead-source-rules.test.ts`, `lead-source-keys.test.ts`, `lead-source-life-cycle.test.ts`, `proofs/a1-m16-lead-source.test.ts`). Nothing receives a delivery yet. For a later release with much data: a foreign key on `unmapped_answer` was checked at once.
Note for part 05b (migration review of 000086): a content type with a TAB or another control character must be cleaned before the insert into `inbound.hosted_submission`, else the delivery fails with 23514 (check `hosted_submission_content_type`).
Conditions from the privacy review of part 05a (2026-12-24):
- [x] 05b: nothing writes `test_values` before the work kind that deletes them after 24 hours exists; erasing a person clears the test values of every lead source of the business in the same transaction (the values name no Contact).
- [x] 05b: a test's field names that look like an e-mail address or a phone number are not kept in `test_fields`.
- [x] 05b: the router finds a source with the rule of `theOneThatTakesEntries` (`judgeCopies`); a copy held by a business outside the move is answered as unknown (test).
- [x] 05c: the route binds only a key it made itself in the same request, never a key id from the body.
Part 05b built 2026-12-25 (no migration; amendment 5 to PADR-101; tests: `test/lead-webhook-receive.test.ts`, `lead-webhook-process.test.ts`, `lead-webhook-repairs.test.ts`; isolation-auditor: four rounds, last answer "merge").
Done in 05c:
- [x] A staff route for webhook leads that could not be made: its count and its list agree; "Try again" and "Dismiss" for them.
- [x] A field name of only 7 to 15 digits is not shown in a test; staff can type its path by hand.
- [x] The guide for sending a lead to an incoming webhook, and its line in `docs/api/CHANGELOG.md` (the route is not in the partner documentation yet).
- [x] A test through the settings: the UTM values of a delivery reach the visit of the lead by a mapping staff made.
Part 05c built 2026-12-25 (no migration; tests: `test/lead-source-settings-api.test.ts`, `lead-webhook-stuck-api.test.ts`; isolation-auditor: no finding above low, its points repaired or written here). Reading needs `integrations.view`, changing
`integrations.manage`, values also `contacts.view`, each for the whole business. Accepted: "Try again" in the same moment as the deletion on day 30 can find the body gone; the entry stays listed and says so.
For the screen (M16-07): the queue of stuck leads links to the list of Meta and form leads only, so show both lists; the secret once with a copy button; "a delivery with a wrong secret came"; the number of hidden field names with a box to type a path.

## M16-06 WhatsApp: join the click to the lead
Status: done 2026-12-25 (Claude Code; in three parts on branches `m16-06a-chat-click-storage`, `m16-06b-chat-join` and `m16-06-whatsapp-button`; a test on a real iPhone and Android phone and with a real Gallabox ad click belongs to going live) · Depends on: M16-04 · Migration: **yes** · Decisions: PADR-052, 081, 101
Steps: (1) linking a chat to a lead copies the chat's ad data and click id to the lead only into empty places, and never changes the first source; (2) the script's WhatsApp button makes a
short code when it is tapped and puts it in the message; only then is the visit stored, for 7 days (the browser makes the code: amendment 7); (3) an incoming message with a valid code
joins that visit to the chat, once; (4) unused codes are deleted; (5) the chat's own copy of the WhatsApp click id is deleted 90 days after the click as well (found in M16-02; PADR-101 point 9).
- [x] A lead linked to an ad chat has its click id; a lead with its own first touch keeps it.
- [x] A tapped button joins UTM values to the chat; without the code the chat works as before.
- [x] A used, expired, invented or other business's code joins nothing and is not told to the sender.
- [x] If the code cannot be made, the button still opens WhatsApp.
Repair ahead of the task, 2026-12-24 (branch `m16-06-long-ad-address`, `test/inbound-processing-fixes.test.ts`): the first message after an ad click was not processed when the ad address, the click id or the headline was longer than 500 characters. Now only the value that is too long is left out.
Isolation cases: another tenant's code. Known limit: Gallabox's own ad data stays unproven until a real click.
Part 1 built 2026-12-25 (migration 000090; export format 12; tests: `test/chat-click-*.test.ts`, `test/proofs/a1-m16-chat-click.test.ts`; migration-reviewer and isolation-auditor, findings repaired). Step 5 is done: click ids of a chat, of the
sender's first message and of a joined visit go 90 days after the message was sent; an erasure empties the ad data of the chat at once. Nothing makes or takes a code yet.
Conditions for part 2 (from the reviews): the time of a click is copied from its source, never "now"; ids 90 days old or older are refused; a visit is written through one function that takes click ids out of its values; a later ad click fills
`conversation_identifier`, never the sender's first referral. Follow-up for the close of M16: the 90-day deletions wait while a business is leaving (leads and chats alike).
Part 2 built 2026-12-25 (no migration; amendment 7 to PADR-101; `POST /v1/public/websites/{key}/whatsapp-taps`; tests: `test/whatsapp-tap-*.test.ts`; isolation-auditor "after fixes": linking filled a lead for people who may only view it, and three
small ones, all repaired). A visit joined by a code is proven on the server; the box about the button closes with part 3. Known: the limits per minute count in each API process; joins are seen in log lines, there is no counter.
Part 3 built 2026-12-25 (no migration, no new route): any WhatsApp link marked `data-crm-whatsapp` carries a short code in the opened address only; the page's link gets its own address back at once; a refusal forgets the code; the link is never
stopped or delayed (tests: `apps/web/src/tracking-whatsapp.test.ts`, `test/whatsapp-button.test.ts`; guide: `docs/runbooks/website-tracking.md`). Staff can link a conversation to an open lead (`apps/web/tests/inbox-link-lead.spec.ts`). ui-reviewer
(12 points) and isolation-auditor (two rounds, "safe to merge"), all repaired. The script is about 4 kB compressed without its comments. Known: "Link to a lead" is also shown to people who may not change conversations (they get "not permitted");
a link cannot be removed again, only moved; Firefox, Safari and real phones are not tried yet.
Reviewers: migration-reviewer, isolation-auditor.

## M16-07a Side menu: work areas come out of Settings
Status: done 2026-12-24 (Claude Code; branch `m16-07a-side-menu`; ui-reviewer, two rounds) · Depends on: M16-01 · Migration: no · Decisions: PADR-070, 101
Added on the owner's word of 2026-12-24: "We shouldn't put everything under the settings we should bring it to the side navbar properly visible."
Comes before every new M16 screen, so that none is built in Settings and moved later. The grouping is the agent's proposal; the owner may change it.

| Side menu | Pages under it | Today |
|---|---|---|
| Today, Inbox, Calendar, Contacts, Companies, Leads, Deals, Activities, Reports | as today | side menu |
| **Automations** (new) | All automations, Standard messages | Settings, Automations |
| **Ads** (new) | Websites, URL values, Meaning of values, Connections, What is sent, Log | new in M16 |
| **Products** (new) | one page | Settings, Customisation |
| **Team** (new) | People, Roles, Field visibility | Settings, Workspace |
| Integrations | as today, and Incoming webhooks (new in M16) | side menu |
| **Developers** (new) | Webhooks, API clients | Settings, Developers |
| Settings | Workspace (Locations, Operator access, Usage and plan, Billing), Lead settings, Data, Customisation (Words, Custom fields), Account | Settings |

What stays in Settings is set up once and rarely opened. Automations, Ads and Products are in the section "Main", the others in "Admin".
Steps: the one menu config `apps/web/src/nav/config.ts` (it also makes the routes, breadcrumbs and page titles); an icon for each new entry; the old addresses lead to the
new ones; links inside the app, their browser specs and the guides; the sidebar text and drawing in `docs/ui/DESIGN_SYSTEM.md` section 3. **Ads** appears with its first page (M16-07), never empty.
- [x] Automations, Products, Team and Developers open from the side menu, on a computer and in "More" on a phone; they are no longer listed in Settings. (`apps/web/src/nav/config.test.ts`, `apps/web/tests/nav.spec.ts`)
- [x] An old address (bookmark, link in a message) opens the same page, also with the id of an open item in it. (`apps/web/src/nav/legacy.ts`: one table, search and hash kept, Back works)
- [x] No permission changes: a page asks for the same right as before, and a person without it sees "not permitted".
- [x] A long menu scrolls, and the collapsed menu shows an icon with its name for every entry; an entry with pages opens them from its icon.
Rule from now on: a new page a business works with goes into the side menu; only a page that is set up once goes into Settings.
Found and repaired here: the "open" links in the usage and billing e-mails led to pages that do not exist (the old links work now as well); names never showed in the collapsed menu; the tab title and our e-mails said "Clinic CRM" and
now say "CRM Platform", as the top bar does.
Known: the whole browser suite runs at the milestone close; here only the changed specs and those that check titles ran. All JavaScript is about 567.7 of 570 kB: M16-07 raises the limit to 600 kB first (decision 5).
Reviewers: ui-reviewer.

## M16-07 Screens for tracking and webhooks
Status: done 2026-12-26 (Claude Code; pages Websites, URL values, Incoming webhooks and Meaning of values 2026-12-25; values waiting for a meaning and "Also fill older leads" 2026-12-26; screen boxes proven by the browser run of 2026-12-26) · Depends on: M16-07a, M16-03b to M16-06, decision 5 · Migration: no · Decisions: PADR-070
Steps: screens 1 to 4 with every state listed; permission `tracking.manage`; raise the size limit in `apps/web/package.json` to 600 kB (decision 5) unless M12-25c has done it; the lead page shows source, medium, campaign, term and content.
- [x] A business manager sets up a website, a value, a mapping and a webhook with no developer. (`apps/web/tests/ads-websites.spec.ts` "adds a website…", `ads-url-values.spec.ts` "new names: Start saving…", `ads-meaning.spec.ts` "…adding a meaning…", `incoming-webhooks.spec.ts` "adds an incoming webhook…", "…switching on sends the version…", "matches fields…"; browser run 51925985360 on `main` `734ac6fe`. The browser specs use a made-up API; the routes have their own tests.)
- [x] A secret is shown once and never again. (`incoming-webhooks.spec.ts`: "adds an incoming webhook: the secret is shown once…" (gone after Done and after a reload), "a new secret is shown once…", "a create that is answered again shows no secret…"; browser run 51925985360 on `main` `734ac6fe`.)
- [x] No URL value, visitor id or key is in a page title, our address bar or browser storage of the staff app. (Address, title and storage are asserted in `ads-url-values`, `ads-meaning`, `ads-fill`, `ads-websites` and `incoming-webhooks` specs and, for values, `campaign-report`; browser run 51925985360 on `main` `734ac6fe`. The visitor id never reaches the app: `test/inquiry-visit-route.test.ts` "no answer of the visit carries a click id or the visitor id…", GitHub run 51924137151 on the head of #356.)
- [x] The JavaScript stays in its limit. (job "web build, bundle budget" green in GitHub run 51924137151 on the head of #356 and in browser run 51925985360 on `main` `734ac6fe`.)
Part 1 built 2026-12-25: side menu "Ads" with Websites (state, code line, consent line, pause) and URL values (save, stop, label, new names seen). ui-reviewer: 14 points, all repaired. JavaScript 583.6 of 600 kB; the plan had expected about 7 kB for
three Ads pages, the first two took 14. The browser is not told which rights a person has, so the menu entry shows for everybody and the page says when it is not permitted.
Part A3a built 2026-12-25 (branch `m16-07-value-meanings`; reviewed by isolation-auditor and, in two rounds, ui-reviewer): page "Meaning of values" under Ads with two tabs, "Meanings" and "Lead source": list, add, edit, delete, order with two buttons per row (`OrderButtons`, saved with all the ids), empty states with an example, refusals and warnings in words, a 412 that keeps what was typed. New route `GET /v1/tracking/fields` (the choice fields a meaning may set, through the one `readableChoiceFields`; contract only added, nothing breaking, oasdiff v1.46.0). The URL values page links to it.

Repair round after review (2026-12-25, same branch): the sheet keeps the row and version it opened with, and Reload merges what was typed with the newest row (no silent undo of a colleague's change); a row deleted by somebody else leaves the sheet open with a note; a delete that finds nothing counts as done; order buttons hide while a search is typed; texts and sizes trimmed as the reviewers asked. The list is flat on purpose: the first meaning of a field wins, so grouping by URL value would hide the real order.
Part A3b done 2026-12-26 (UI review in two rounds, findings repaired): a third tab "Waiting for a meaning" (choose a URL value, see its values that no meaning matches with how many leads each came with, "Give a meaning" opens the sheet with the value filled in); the button "Fill older leads" and, right after a meaning is saved, "Also fill older leads?": the count first, what will and will not change, then start, running and done, a count that went out of date counted again, a stop because a meaning changed, and a person without `inquiries.view` for every Location told why it is not offered. Links to the page from the lead's visit section (a value with no label), from the campaign report (nothing to group by, and the row "Not matched yet"). Everything is in the API; nothing was added on the server. The API reports no number of leads done, only running, finished or stopped, so the screen shows "running" and "finished", and the count shown is the one from before the start. The browser cannot know a person's rights: the count is asked, and a 403 is shown as "not offered" in words. JavaScript: the Meaning page chunk is 11.5 kB gzip (was 7.4); all JavaScript 656.79 of 700 kB. Tests: unit tests of the rules and words, `apps/web/tests/ads-fill.spec.ts` (9, green on 2026-12-26 on the page alone). After review: the dialog after a save opens only when the quiet count says some lead would get a value; a stop that happened while the window was closed is told. The order route has no `If-Match`: the list of ids is the check, so a list that changed answers 400 or 404 and the page reads it again.
- [x] A meaning and a source rule can be added, changed, ordered and deleted by a business manager with no developer. (browser spec `apps/web/tests/ads-meaning.spec.ts`, written, runs at the milestone close; unit tests `meaning-rules.test.ts`)
- [x] `GET /v1/tracking/fields` lists no field or option the caller may not read, and nothing of another business. (`test/tracking-fields.test.ts`)
Link to add (M16-09 review, 2026-12-25): the page "Meaning of values" adds both links to itself when it is built: from the campaign report (the empty state "A grouping appears here once a URL value has a meaning." and the row "Not matched yet") and from the lead page. The campaign report has no link to it until then.
Reviewers: ui-reviewer, isolation-auditor.

**M16-07, incoming webhooks screen: done 2026-12-25 (Claude Code; branch `m16-07-webhook-settings`; ui-reviewer, security audit).** Page Integrations > Incoming webhooks and a tab "Leads not added yet" on Needs attention. The Websites and URL values part is on branch `m16-07-websites` with its own text. The task stays in progress until that part is merged.
- [x] An incoming webhook is added, its secret is shown once with a copy button, and it is in no address, title or storage, and not on the page after Done or a reload. (`tests/incoming-webhooks.spec.ts`: "adds an incoming webhook…", "a new secret is shown once…", "a create that is answered again…")
- [x] A wrong-secret delivery and the warnings are said in words and never block switching on; a stale page is told. (`tests/incoming-webhooks.spec.ts`: "a delivery with a wrong secret…")
- [x] The fields of a test are matched to a contact field, a lead field, a Location, consent or the ad and website details; hidden names are counted and a name can be typed; a save goes against the map's own version and keeps another person's matching. (`tests/incoming-webhooks.spec.ts`: "matches fields…", `src/screens/integrations/incoming-rules.test.ts`)
- [x] The leads that did not arrive are in one place with both lists; the time a delivery is kept, Dismiss (also when the content is deleted) and Try again are said in words. (`tests/incoming-webhooks.spec.ts`: "leads not added yet…", `tests/reports-more.spec.ts`: the queue link)
- [x] A person who may not read is told in words (the list read). (`tests/incoming-webhooks.spec.ts`: "a person who may not look…")
- [x] A refused write by a person without `integrations.manage` is shown in words. (`apps/web/src/screens/integrations/incoming-rules.test.ts`: "a write refused because the person lacks integrations.manage is said in words": the page has no words of its own for a 403, so the shared permission sentence is shown; the server refusal is its own test)
Known: stuck Facebook and form leads can only be read here (the API has no retry or dismiss for them); at most 100 stuck deliveries are listed (the page says so); the address shown uses the app's own host (the deployment must set the API host if it differs); everybody sees the buttons and people without the right get "not permitted" (the browser has no list of rights). Size: this part alone adds 22.6 kB gzip (all JavaScript 591.91 of 600 kB on its own); with the Websites part the total must be checked before merge.

## The automation builder: rules for M16-08a1 to M16-08e

- **A Setup** has a mode (all, any, or no conditions: always runs), conditions, and actions with waits. An automation made before M16 is read as one Setup without conditions, with its steps unchanged. The old format stays
  readable for good, and stored versions are never rewritten.
- **Order.** One pass per event walks the Setups from top to bottom. Each matching Setup gets its own run, which goes to its first wait in a transaction of its own before the next Setup is checked. The place reached is saved, so a crash
  neither skips nor repeats a Setup. After a wait a Setup goes on by itself.
- **What a later Setup sees:** changes to a field, stage, Location or person made above it. Messages and tasks are handed to other workers and are not seen yet.
- A Setup's conditions are checked when it starts. A condition step after a wait stays possible. One condition that cannot be read blocks the Setup, also with "any".
- Each start keeps its rule for late events, for every Setup.
- **Every safety rule of PADR-051 stays:** consent, approved templates, message caps, no chain by default, publish rights, one effect per step.
- **Source.** The first source is never changed. "Working source" is a ready-made choice field of the business, not a core column, and is not used in funnel, revenue or ad reports.

## M16-08a1 Engine: the new format and its checks
Status: done 2026-12-24 (Claude Code; branch `m16-08a1-setups-format`; isolation-auditor, independent-reviewer) · Depends on: M16-01 · Migration: no · Decisions: PADR-051, 101
Steps: (1) format with at most 10 Setups, 20 steps each and 50 in all; (2) one function gives every step of every Setup, and **every** reader uses it: publish rights, consent guard, anchors, fields, tags, loop check, export, retention; (3) export and
restore of the new format; (4) publishing more than one Setup stays refused until M16-08a2.
- [x] A message, field or anchor that is only in Setup 2 gets the same refusals as in a straight automation: rights, consent, anchor, loop. (`test/workflow-setups.test.ts`)
- [x] No code reads a definition's steps past the one function (a test looks for it). (`src/platform/automation/setups.ts`, `test/workflow-steps-reader.test.ts`; server only: the editor screen reads the new form from M16-08d)
- [x] Every automation test that exists today passes unchanged.
Base built 2026-12-24 (branch `m16-07p0-base`), before the screens: the limit for all JavaScript is 600 kB (decision 5); `tracking.manage` is in the role templates Marketing and Clinic admin (choice of the plan, on the owner list with the screens), and older businesses get it through the operator's backfill (runbook step B11a), also a Clinic admin that already got an earlier addition; a role a person changed is only reported.
Known: no screen or route adds this right to a role a business changed or made itself; there only the Tenant admin manages tracking. It belongs to the role screen (M16-07 or a follow-up).
Isolation cases: a definition of another tenant answers 404.
Added after the reviews: an active definition that needs Setups, or that cannot be read, starts nothing: a `blocked` run with a reason code and one staff notice; resume and publish refuse a definition that cannot be read.
Note for M16-08a2: every reader of `stepsOfOnlySetup` moves to "Setup and step"; the two reason codes `blocked_needs_setups` and `blocked_unreadable` stay for old workers.
Reviewers: isolation-auditor, independent-reviewer.

## M16-08a2 Engine: one run per Setup
Status: done 2026-12-26 (Claude Code; part 1 merged as #304, part 2 2026-12-24, part 3 with M16-08d B4, #341) · Depends on: M16-08a1, M12 has released the migration file · Migration: **yes** · Decisions: PADR-005, 034, 049, 051, 083, 101
Migration (000084): the **id** of the Setup on the run (`setup_id`, empty means the first Setup), the Setup still to start (`next_setup_id`) and the time its conditions were judged; both uniqueness rules count per Setup; new rules are added before the old ones go, with a lock time limit; old code that still runs writes nothing there. The run-facts view gets the column at its end.
Steps: (1) the order above; (2) erasure, merge and pause stop all Setups of a record; the circuit breaker counts all Setups of an automation together and pauses the whole automation; the caps per conversation stay; (3) run reports count
runs per Setup and say so.
- [x] Two matching Setups both run, in order, and the second sees the first one's field change.
- [x] A wait in Setup 1 does not delay Setup 2.
- [x] "Any" runs once when several conditions are true; "all" needs every one.
- [x] A stop between two Setups is finished by the next try, with nothing done twice.
- [x] The same event twice, or two workers at once, start each Setup once.
- [x] A six-month recall that waits since before the migration ends after it, once.
Three parts, each its own pull request: (1) the engine; (2) reminders, restore and reports; (3) the publish gate, opened only when the editor of M16-08d reads Setups, because today's editor would save them away.
Build choices (plan checked by plan-approver, 2026-12-24; amendment 2 to PADR-101): one run per Setup; a run that reaches its first pause or its end starts the next Setup in the same transaction; a Setup whose conditions are not true ends with `setup_not_matched`; a Setup
that keeps failing does not stop the later ones; pause and the circuit breaker stop the whole pass; the same event delivered again never goes on to a later Setup.
Part 1 built 2026-12-24 (tests: `test/workflow-setups-run.test.ts`, `workflow-setups-run-visits.test.ts`, `workflow-setups-ends.test.ts`); the boxes above are proven in the engine, with definitions stored below the application, because the publish gate is closed.
Also decided in part 1: a last attempt that fails or times out still starts the next Setup, once; staff get a notice when later Setups could not start; when a visit is given to a person to call, its reminders end in every Setup and any other Setup goes on.
Not proven by a test: the item's details failing on the very last attempt. For part 2: name a later Setup that goes on in the restore check list; reports count runs per Setup. For M16-08d: staff words for the notice titles, which still show a code.
Part 2 built 2026-12-24 (tests: `test/workflow-setups-reminders.test.ts`, `reminders-set-up-setups.test.ts`, `reports-workflows-setups-api.test.ts`): reminders of every Setup are set up again after a restore or a move, each once; a reminder whose time passed while the
business was closed is never sent late at the opening, also when a later Setup starts there; the operator's check list names each later Setup that goes on and each one that will not start; the run list and the reports count runs per Setup.
Follow-up closed 2026-12-26 by `05f` §47 addition, point F (M16-08f): resuming a **paused** automation no longer sends an overdue reminder or confirmation of a visit more than 24 hours late (one Setup or several); a review request keeps its own window. Tests: `test/workflow-send-message.test.ts`, "M16-08f send_message: a reminder resumed late is dropped…" (3 tests). Staff are not shown the missed ones (the step is `expired` in the run history); the owner may object (item 149 in `docs/status/STAGE17.md`).
Known gaps, all low, accepted for part 2 (independent review, 2026-12-24), to close with part 3: for a visit that the first quiet poll finds after the opening, a Setup that is no reminder does not start and only the audit log says so (staff should get one Task per automation); the "call now" list can name
a later Setup whose conditions would have been false; the operator tool can say "the administrators have a Task" after a first try that was undone; the mark of a passed reminder is safe only while a run always goes on from its wait step (`engine.ts`), so no code may leave a run on a send step; the log lines of the operator tools name the tenant `platform` instead of the business.
Part 3 built 2026-12-26 with M16-08d B4 (branch `m16-08d-b4-several-setups`, no migration): the publish gate is open. A resume refuses only a definition that cannot be read; a publish and the check refuse that, and also a Setup id that a later version dropped and that comes back with other content while runs of it are kept (400 `setups.id` `reused`). A Setup condition that is not true is written as `setup_condition_false` (the step's `condition_false` reads "so it stopped"; older rows keep theirs).
The five gaps above are closed, each with its test: a quiet poll after the opening gives the administrators one Task per automation and day, with its own code `automation.new_visits_not_started` (no run stands for these visits); the "call now" list marks a reminder of a later Setup that had not started "may not apply"; the operator tool names only what its committed transaction wrote (`committedSetupsNotStarted`); the operator tools' log lines name the business; no path leaves a run on a send step.
Isolation cases: the changed table in the A1 catalogue test.
Reviewers: migration-reviewer, isolation-auditor, independent-reviewer.

## M16-08b Conditions on every ordinary field
Status: done 2026-12-26 (Claude Code; part 1 2026-12-24, part 2 2026-12-26) · Depends on: M16-08a2, M16-02 · Migration: no · Decisions: PADR-004, 036, 051, 101
Steps: (0) URL values and lead facts are read through a port given at start-up, as visits are; without it the Setup is blocked; (1) UTM values and other kept URL values, directly, without a mapping: the first visit, or "latest visit" when chosen; (2) lead facts: stage, lost reason, Location, assigned person, source, new or existing customer, a repeated lead (the
person had a lead before); (3) custom fields; (4) operators by type: equals, does not equal, contains, does not contain, is one of, is none of, greater, less, is filled in, is empty; text ignores
capital letters and outer spaces; (5) typed values: at most 200 characters, only on allowed fields; (6) a value that looks like a phone number or e-mail address is refused; (7) office hours for leads too.
- [x] "UTM Source equals google and UTM Campaign contains implants" matches the right leads and no other.
- [x] A lead without UTM values matches "is empty" and never "contains".
- [x] Name, phone, e-mail, note and message are not offered, and the API refuses them. Sensitive and health fields are not offered either; the API refuses typed values and new operators on them, and the conditions of today keep running with the right they need today (amendment 3 to PADR-101).
- [x] Click ids can only be asked "is there one"; their value is never compared or shown.
- [x] No typed value and no field value is in run history, logs or audit.
- [x] A viewer who may not read a field never learns the result of a condition on it: such runs are left out of the run list, a single one answers 404, and the list says that some are not shown (a gap that existed before; first planned as a code `condition_hidden`, but a run's id and time still led to the person).
- [x] After an erasure no condition of any kind reads "empty": the Setup is blocked. In a booking with several people it goes on for the others, and no step acts for the erased one.
Two parts, each its own pull request: (1) operators, typed values, custom fields, lead facts, office hours for leads, a list of condition fields for the editor; (2) URL values and click ids, after M16-03a part 1.
Build choices (plan checked by plan-approver, 2026-12-24): "existing customer" is the fact stored when the lead was created, as in the reports; first visit means first, with no fallback to the latest; an empty click id is only "empty" while none can have been deleted yet, else the Setup is blocked;
URL names like `email` or `phone` offer only "is filled in" and "is empty"; a text field must be filterable. Two tests of `test/workflow-conditions.test.ts` that say "text takes no value" change, because typed values on ordinary text fields are the point of this task.
Part 1 built 2026-12-24 (tests: `test/workflow-fact-conditions.test.ts`). The boxes that stay open need the URL values of part 2. E-mail addresses and phone numbers in other scripts (Arabic,
Persian, Hindi, full-width digits) are recognised; a name typed as a value cannot be. A run whose person or record is gone is blocked; a missing record no longer reads as "empty". The worker now logs blocked runs, with codes and ids only.
Accepted (low, review): the counts per state and the monthly run report still count hidden runs, as totals without a record.
UI review 2026-12-24: saving in the present editor keeps everything stored next to the steps, and an automation made of Setups cannot be changed there (before, saving would have thrown the Setups away).
Contract: one more approved line in `api/oasdiff-ignore.txt` for the optional `some_hidden`, used under the owner's "never stop for any kind of approvals" (2026-12-24).
Part 2 built 2026-12-26 (no migration; outline `.local/m16-plans/m16-08b2-outline.md`): the URL values a business keeps are facts of the lead's port, per business:
`inquiry.latest_url.<name>` and `inquiry.first_url.<name>`, read by the one rule of `visitValue` (latest = the latest touch or the only one; first = the first, no fallback), text with every
text operator; a typed value may be plain digits (campaign ids, amendment 3 to PADR-101, with the `plain_number` warning). A name like `email` or `phone` offers only "is filled in" and "is
empty". A URL name whose mapping points to a field with a right is no condition field (as for the paths of M16-08c). Click ids (`inquiry.click.<name>`: the kept click names, and `fbc`, `fbp`,
`ctwa_clid`) can only be asked "is there one"; the database is asked only whether one is there (`click-kept.ts`), so an id never reaches a run. "None" is answered only while none can have
been deleted yet (the lead's visit, its first touch or the time it was stored, is less than 90 days old); else `blocked_value_expired`. Known gap until the
mark `had_click` (next migration): a click older than the lead (a click time told by the website script, or a WhatsApp click of up to 89 days copied from the thread by chat-fill)
can be deleted while the lead is young, and then reads "empty". The clock's time reaches the port as a parameter of
`read`. A URL name that is later ignored, removed or mapped to a field with a right is no longer a fact: publish answers `unknown_field`, a run `blocked_unknown_field`, never "empty". The rights
are those of every lead fact (`inquiries.view` for the whole business), so the list of condition fields, the run history and "Try it" treat them alike. Extra: GET /v1/inquiries/{id}/visit sends
the header `Click-Ids-Kept` (`gclid;until="2027-03-14"`, the names and deletion days of the kept click ids, never an id; a header because the answer's schema is closed); one CHANGELOG point.
Tests (test-writer): `test/workflow-url-value-conditions.test.ts`, `test/inquiry-visit-click-header.test.ts`. Reviewed 2026-12-26 by isolation-auditor: safe to merge.
Isolation cases: a field, stage, person, source or Location of another tenant is refused at publish.
Reviewers: isolation-auditor, independent-reviewer.

## M16-08c Actions that change the lead
Status: done 2026-12-26 (Claude Code; three parts 2026-12-25; the warning row on the screen with M16-08d) · Depends on: M16-08a2 · Migration: no · Decisions: PADR-018, 040, 051, 101
Steps: (1) set a lead field: a chosen value, a typed value, or a **path** such as `{{lead.utm_params.gclid}}`. A path can be typed or picked from a list, and works for every kept URL value, every click id and the ordinary lead fields; it is a plain lookup, no
formula or script; it reads the latest visit, and `lead.first_utm_params...` the first; (2) set the stage (a lost stage needs a reason); (3) set the Location; (4) "Working source" as a ready-made choice field, set like any other, given to new and existing tenants the same way as in M16-03a; a tenant that already has the most fields allowed is told so, and nothing fails; (5) assign to a named
person, beside today's "by role"; (6) a start "lead stage changed"; (7) every change through the Inquiry module's own command, with a step key, in pool b, and each action declares the events it publishes for the loop check; (8) at publish the person must hold every right used.
- [x] Each action writes once when its step is repeated, and the lead's history says "automation".
- [x] `{{lead.utm_params.gclid}}` puts the click id of that lead in the chosen text field; a lead without one leaves the field as it was, and the run history says "no value".
- [x] An unknown path shows a warning at its row; publishing stays possible (the server does both since part 2; the row on the screen comes with M16-08d). (row: `settings-automation-builder.spec.ts` "a mistake the server finds … and a warning never stops the save", browser run 51925985360 on `main` `734ac6fe`; publishing: the server tests of `test/workflow-lead-paths.test.ts`, GitHub run 51924137151 on the head of #356.)
- [x] The present editor keeps an action step whole when it has a key or a value it does not know (a number, a yes/no); today it drops them on saving (found in the UI review of M16-08b).
- [x] The same path works for the click ids of other platforms (`msclkid`, `ttclid` and the nine others).
- [x] A copied click id is erased with the person, and is not in logs, run history, change feed, webhooks or reports.
- [x] The first source is the same before and after; reports by first source do not change.
- [x] Name, phone, e-mail, consent, sensitive and health fields cannot be set.
- [x] A person who left, a retired stage or a closed Location blocks the Setup and tells the administrators.
- [x] A change by an automation starts no other automation unless that one was published with the right for chains.
- [x] A lead moved to another Location is no longer seen by people without access there.
Isolation cases: a target of another tenant is refused at publish and again at run time.
Part 1 built 2026-12-25 (no migration; amendment 6 to PADR-101; tests: `test/workflow-lead-actions.test.ts`, `workflow-lead-repairs.test.ts`, `workflow-lead-late-rule.test.ts`, `workflow-lead-location-scope.test.ts`, `restore-workflows.test.ts`;
isolation-auditor "safe to merge", independent-reviewer "merge"). For M16-08d: words for the new notices, codes and "changed by automation"; the warning when a target is retired reads the new warnings route.
Part 2 built 2026-12-25 (no migration; PADR-101 point 10; tests: `test/workflow-lead-paths.test.ts`, `workflow-definition-http.test.ts`, `workflow-fact-conditions.test.ts`, `apps/web/src/screens/settings/automations-steps.test.ts`; isolation-auditor and ui-reviewer: "after fixes", repaired).
Not a path: "repeated lead" (it reads across Locations). Repaired on the way: saving a draft dropped `triggerFilter`, `syncGraceMs` and `emits` without a word (now kept; other unknown keys are refused; `setups` opens with M16-08d); runs that start
on a field a person may not see are left out of the list and the counts. For M16-08d: the picker, and words for `path_unknown`, `path_personal`, `path_click_id_kept`, `path_never_fits`, `path_invalid`, `path_required`, `value_personal`. M16-08b part 2 uses `visitValue` of `visit-read.ts`.
Part 3 built 2026-12-25 (no migration; `src/modules/inquiry/working-source.ts`, `test/working-source.test.ts`): the hourly check gives a business the choice field "Working source" once it has its first lead, with its own source list as options.
Not at set-up as step 4 says: a field in an empty new business blocked moving a business that had made its own field with this name into it (found by both reviewers). A business that has such a field, or archived it, gets no second one; one with 100 lead fields gets one notice.
For the screens: words for the notice `inquiry.working_source_field_limit`.
Reviewers: isolation-auditor.

## M16-08d The builder screen
Status: done 2026-12-26 (Claude Code; the routes and the screen 2026-12-25; B4 and B6, server and screens, 2026-12-26; the three screen boxes proven in #359) · Depends on: M16-07a, M16-08b, M16-08c, decision 5 · Migration: no · Decisions: PADR-070
Steps: screen 5 with all its states; the box "Assign lead field" with Field name and Field value, where a value or a path is typed or picked, and an example value is shown next to it; lists with search; the record type first, then only what fits it; keyboard use for adding and moving; the sentence that sums up each Setup in plain words.
- [x] The example "Setup 1 Google implants, Setup 2 Facebook" is built, saved, opened again and published with no code. (the example: `test/workflow-try-api.test.ts` "Setup 1 \"Google\" fits a Google lead, Setup 2 \"Facebook\" does not"; the screen: `apps/web/tests/settings-automation-builder.spec.ts` "a draft with two Setups publishes", browser part at the close) Now proven on the screen: `settings-automation-builder.spec.ts` "the example \"Setup 1 Google implants, Setup 2 Facebook\" is built with no code, saved, opened again and published" names both Setups, adds a condition to each by clicking, saves (the saved body has both titles and both conditions), opens the saved draft again (both tabs, the value kept) and publishes; and `model.test.ts` "the example of two Setups, built from nothing" builds, writes, reads and writes again with nothing lost. Both passed locally 2026-12-26 (branch `m16-close-tests`); GitHub's browser run is at the close.
- [x] An older automation opens without loss, and a part this screen does not know is kept as it is. Until this task the present editor reads only `steps`: a draft with Setups that arrives by a move would look empty and be overwritten by "Save" (found in M16-08a1). (server: `test/workflow-several-setups-api.test.ts` "one Setup in the new form and the older `steps` form: the same runs…"; the screen that keeps an unknown part has no test yet: open) Now proven on the screen's own model: `apps/web/src/screens/automations/model.test.ts` "writes an old definition back as it was, with every key it does not know", "writes the new form back as it was…", "keeps an unknown key of a step when the step is edited" (GitHub run 51924137151 on the head of #356).
- [x] A stage or option that a live automation names is retired: the business sees a warning which automations use it (found in the review of M16-08b: "is not Won" also matches leads in a new stage that replaces Won). Proven for a stage and a field: `settings-automation-b6.spec.ts` "retiring a stage or a field that an automation uses names it first…" (browser run 51925985360 on `main` `734ac6fe`). An option: `settings-custom-fields.spec.ts` "Edit a choice field: retire one choice and add another in one save" ticks a choice in the edit sheet, reads "Automations use this" with "Welcome new leads: a condition, in the running version" under it, and the save still goes through (passed locally 2026-12-26).
- [x] Contacts, bookings and tasks work in the same builder with the parts that fit them. (`apps/web/tests/settings-automation-builder.spec.ts`: "the record type limits what can be added…" and "\"a person\" stays chosen…"; browser part at the close) Contact and task starts: the same spec test opens a contact automation (the person's tag offered, the Location's opening hours not, "assign" listed but off) and a task automation (no tag, no hours, "assign" on); `model.test.ts` "builds for a contact and for a task as for a lead" builds a complete, fitting contact automation with a tag step and a task step and marks a lead-only step on a task start. Only menus and the model are proven for contacts and tasks, not a saved contact automation in the browser (passed locally 2026-12-26).
- [x] A copied Setup works on its own; changing it leaves the first one alone. A converted older automation keeps the Setup id `setup_1`; every new Setup or copy gets an id never used before in that automation. (server: `test/workflow-several-setups-api.test.ts` "v1 has Setup 1 and 2; v2 drops Setup 2; v3 adds the same steps under a new id" and "an old Setup id sent by hand with OTHER steps … is refused"; a copy on the screen has no test yet: open) Now proven on the screen's own model: `model.test.ts` "copies a Setup right after the original with new ids everywhere, and the copy stands alone" and "stays old while it is one Setup… the first Setup keeps setup_1 when it changes" (GitHub run 51924137151 on the head of #356).
- [x] Two marketing Setups that can run within an hour show a warning: the second message to the same chat is not sent (the cap of one an hour stays). (Server half, built 2026-12-26: the check and warnings answers carry `marketing_within_hour` at the later message, its `field` the earlier row, never a refusal; only when the time between the two is known, and not for two Setups that can never both fit, the builder's own rule. `test/workflow-contact-message.test.ts`: "two Setups 30 minutes apart, and two steps of one Setup 59 minutes apart, warn…" and "two hours apart, after a wait for an event…, or in two Setups that can never both fit: no warning". The screen already says it from its own model, `apps/web/src/screens/automations/model.ts` `warningsOf`; browser part at the close.)
- [x] With this editor in place the publish gate for several Setups opens (part 3 of M16-08a2). (`test/workflow-several-setups-api.test.ts`: "publish two Setups over HTTP, make a lead: each Setup acts once…"; the screen: `apps/web/tests/settings-automation-builder.spec.ts` "a draft with two Setups publishes", browser part at the close)
- [x] A mistake is shown at its row. (`apps/web/tests/settings-automation-builder.spec.ts`: "a mistake the server finds stands at its Setup and its row…"; browser part at the close) Passed in browser run 51925985360 on `main` `734ac6fe`.
- [x] The JavaScript stays in its limit. (checked by the web size gate at the close; the B6 and Google screens are not joined yet) Checked: job "web build, bundle budget" green in browser run 51925985360 on `main` `734ac6fe`, with the B6 and Google screens in.
Part 1 built 2026-12-25 (no migration; tests: `test/workflow-builder-api.test.ts`, `workflow-builder-repairs-api`, `workflow-choices-api`): drafts with Setups can be saved and read; a check that names every mistake with its Setup and row and
saves nothing; rename; pick lists with only what the person may read. A draft has a version: of two people saving it, the second is told. A draft with Setups cannot be saved without its version, so an old browser tab never replaces it. Publishing several
Setups stays closed. The isolation-auditor found lost saves when somebody else published in between; repaired. Staff have no name in the data: a person in a pick list is shown by e-mail to those who may manage the team, by id to others; the screen has to
solve that. The present editor sends no version yet and is replaced by this screen.
Screen built 2026-12-25 (`apps/web/src/screens/automations/`, builder-page and parts): one page for every Setup with tabs, rows, the sentence that sums up each Setup, the check and its mistakes at the row, every save and publish with its version (`If-Match`; the version is taken from the answer only), a leave guard, the old editor removed.
Second round: a later read that fails never takes the page (nor its unsaved work) away; "keep my work" sends over the newest version; text that cannot be read is kept by name (row and field) and blocks the save; a 401 with unsaved work ends on sign-in; values are written in the zone of the business.
Browser tests: 18 in `tests/settings-automation-builder.spec.ts` (above the usual 10 per screen, on purpose): the builder is the biggest screen of the product and each test stands for one way a person could lose typed work or save over someone else's (stale save, keep my work, rename and pause, a failed re-read, a 401 with unsaved work, text that cannot be read, a publish that is refused as stale).
B4 built 2026-12-26 (branch `m16-08d-b4-several-setups`, no migration): automations with several Setups, and Setups with conditions, publish and resume (400 `setups` `not_yet` is gone; an unreadable definition is still 400). A Setup id that a later published version dropped and that comes back with other conditions or
steps while runs of it are kept is refused (400 `setups.id` `reused`, also in the check's `publish_errors` with its `setup_id`); the same id with the same content (going back to a version) publishes, and the builder gives every new Setup a new id, so a normal click never meets it. Staff words for the notice codes
(`automation.setups_not_started`, `setup_not_found`, `hand_on_failed`, `run_blocked`, `breaker_tripped`) and for `reused` are on the screen side. Tests: `test/workflow-several-setups-api.test.ts`, `workflow-several-setups-cap-api.test.ts` and the changed `workflow-setups`, `workflow-builder-api`. Reviewed 2026-12-26: isolation-auditor safe to merge; independent review not safe at first (two medium points), safe after the repairs and their tests; merged as #341. A ui-reviewer run for B4's few screen words is not recorded.
B6 server built 2026-12-26 (branch `m16-08d-b6-history-examples`, outline `.local/m16-plans/m16-08d-b6-outline.md`, migration 000097, schema 97, export format 17), four parts that merge
alone. (B6-0) The click mark: `inquiry.first_touch_identifier.had_click_ids` lists the names of the click ids a lead ever held (codes, never an id), set by two database triggers for every writer
(website script, webhook, form, WhatsApp, chat fill, ad click fill, import, restore, move), names only ever added, erased with the row. A condition "is there a <click id>" now reads "empty"
only when the lead never held that name, whatever its age; held and gone is `blocked_value_expired`. A row from before 000097 or an older export has no list and keeps the 90-day age rule.
(B6a) `GET /v1/workflows/{id}/runs?setup_id=` (in the query, so paging stays right; `setup_1` also gives the runs from before Setups; the hidden-run rule unchanged), and
`GET /v1/workflow-examples`: four lead examples a business copies as a draft (off): Google lead and Facebook lead (source type `google_ads` / `meta_ads`: a Task "call this lead" due in 1 hour),
lead without source (source type `unknown`: a Task to check the source, due in 24 hours), repeated lead (`repeated` true: a staff notice Task). They name no record and need none (`needs` is
empty), so a copy publishes as it is; with nobody named, the Task is open and unassigned on the lead at the Contact's Location, in the task list of everyone with `tasks.view` there. (B6b)
`GET /v1/workflow-uses?kind=stage|field|option|tag|template|url_name&id=`: which automations (published version and draft, not archived) name the record, and where (condition, start filter,
step), read only through `setups.ts`; facts and actions declare what they name (`usesOf` hooks). A warning before retiring, never a block. It needs the right that retires that kind
(`inquiry_settings.manage`, `custom_fields.manage`, `contacts.manage`, `tracking.manage`; a template: `workflows.view`); names only with `workflows.view`. (B6c) `task.task.workflow_id`: an admin
Task names its automation (the engine's notices and the restore notice about new visits, which has no run); `GET /v1/tasks/{id}/automation` (Task rule and `workflows.view`, else 404; older Tasks
are found through their run). The `Task`, `WorkflowRun` and `WorkflowRunPage` schemas are closed, so only new routes and one optional query parameter were added. Tests (test-writer):
`test/inquiry-had-click.test.ts`, `test/workflow-b6-runs-examples.test.ts`, `test/workflow-b6-uses.test.ts`, `test/task-automation-route.test.ts`. The box about retired stages closes with the
retire dialogs (screen), which use `workflow-uses`.
Reviewers: ui-reviewer, isolation-auditor.

## M16-08e Try it, starting examples and run history
Status: done 2026-12-26 (Claude Code; "try it" and its panel, run history per Setup, examples and "used by" screens) · Depends on: M16-08d · Migration: no · Decisions: PADR-051, 070
Steps: (1) "Try with a lead": which Setups match and which condition failed, only for a lead the person may see; (2) run history per Setup; (3) four examples, off: Google lead, Facebook lead, lead without
source, repeated lead.
- [x] A try changes nothing, sends nothing and leaves no run. (`test/workflow-try-api.test.ts`: "a matching Setup … every table keeps its rows…")
- [x] The history names the Setup and the condition that failed, without values. (server, ids and codes only: `test/workflow-several-setups-api.test.ts` "Setup 1 matches and acts; Setup 2 does not match … staff see the reason on Setup 2 only" and "mode \"any\": a false condition is recorded as `setup_condition_false`…"; the history screen comes with the B6 screens: open) Passed: `settings-automation-b6.spec.ts` "the history is narrowed to one Setup, and a run names the condition that stopped it" (browser run 51925985360 on `main` `734ac6fe`). The server sends ids and codes only; the screen words the condition from the automation itself (its typed value shows, no value of the lead).
Isolation cases: trying with another tenant's lead answers 404.
Reviewers: isolation-auditor, ui-reviewer.
Part 1 built 2026-12-26 (server only, no migration; outline `.local/m16-plans/m16-08e-try-outline.md`): `POST /v1/workflows/{id}/try` with `entity_id`, `version` (draft, or the live
version) or the builder's unsaved `definition` (checked as a save checks it). Staff only, `workflows.manage`, 20 tries a minute per person. The request's transaction is made read-only before
anything is read (`readOnlyFromHere` in `src/platform/db`: PostgreSQL then refuses every write, and refuses to switch back; refused inside a savepoint), so a try cannot write a run, a work
item, an event, a notice or an audit row. The conditions are judged by the engine's own function, moved unchanged out of the timer into `src/platform/automation/judge.ts`. The lead
follows the Lead page's rule (`leadForViewer`, now shared with the Lead routes); a held lead (also for a holder, so nothing is audited) or an erased one is 404 like another business's. A
condition on a field the person may not read (the run-history rule), on the tags of a Contact whose tags the tags route would refuse them (a treating relationship is not enough there) or on visits without `bookings.view` for the whole business
(a visit condition reads the Contact's bookings in every Location) answers `not_shown`, and so does its Setup. The answer holds the builder's Setup and condition ids, positions and codes, never a value or a title, and
lists what a try cannot tell (`messages_checked_when_it_runs`, `changes_by_earlier_setups`, `already_running`, `step_guards`); a start filter is `not_judged`. Leads only: another start is 400
`trigger_event` `not_supported`. Tests (test-writer): `test/db-read-only.test.ts`, `test/workflow-try-api.test.ts`. Reviewed 2026-12-26 by isolation-auditor (two rounds; the tags rule repaired in the second): safe to merge.
B6 screens built 2026-12-26 (screen only, no migration, no new package; waits for ui-reviewer): the history of runs has a filter "Show runs of this Setup" (shown when the version has several) and a run that stopped on a condition names it from the version that ran; "New automation" on the list (and in its empty state; hidden for a person who may not edit) opens a dialog: "Start empty" (a name and the start; the draft holds one placeholder wait because the server takes no draft without a step; the builder warns "This does nothing yet. Add a step." and still saves and publishes it (the server takes a wait-only Setup), and the first step added takes the placeholder out in the same change, with Undo; the dialog reads name, "How to start", then the fields of the choice) or one of the examples the server gives for a lead; the draft is off and opens in the builder ("Answer a new lead" asks for its template and language first, so the copy can be saved); before a stage, a custom field or a choice of a field is retired, the automations that use it are named (a warning with "Retire anyway", never a block; paused ones say so). Retire actions for tags, templates and URL names do not exist on the screen today, so "used by" is wired to the three places that retire. A hint, never a block, when "new lead" looks at ad values or the click. Tests: `message-start.test.ts` (unit), `tests/settings-automation-b6.spec.ts` (5 browser tests; the last only takes the dark and right-to-left screenshots). Tests: one more browser test for "Start empty" (name, start, step, save, open again).
Part 2 built 2026-12-26 (screen only, no migration, no new package): the panel "Try it with a lead" in the builder, loaded as its own chunk (`try-panel.tsx`). A person finds a lead by the name of its Contact (the shared search hook, `entity: inquiry`; no phone), presses one button and reads, at each Setup and each condition, "fits", "does not fit" or "not shown to you", and which condition stopped it. It sends the unsaved work of the page (`definition`); what is missing is said at its rows first and nothing is asked. It says that nothing is sent or changed and lists the four things a try cannot tell. A start that is not a lead gets a sentence instead of the button. 404, 403, 429, a refusal of the unsaved work and a lost connection each have words; the result is dropped as soon as the page changes. The lead's name stays in the panel's state (not in the address, the title or storage). Tests: `try-notes.test.ts` (unit), `tests/settings-automation-try.spec.ts` (4 browser tests). Open for the server: `POST /v1/workflows/{id}/try` is not in `READ_ONLY_POSTS` (`src/platform/http/auth.ts`), so in maintenance and suspension a try is refused like a write; add it if a try should work then.

## M16-08f Messages in lead automations
Status: done 2026-12-26 (Claude Code; F1 (migrations 000094 and 000095, `05f` section 47), F2a (000096), F2b (#351), F3 to F5 (#356)) · Depends on: M16-08a2; the screen part on M16-08d · Migration: yes, an index only · Decisions: PADR-035, 048, 051, 082, 088, 101 with an amendment of this task

Found on 2026-12-25: `send_message` was for bookings only "until M16-08", and no task held it. Plan checked by plan-approver.

Rules:
- An **answer** goes out at once: start "new lead", within 24 hours of the person's request, a template Meta classes as transactional. Every other automatic message about a lead is marketing and needs the person's yes.
- A STOP ends every automatic message that is not about a booking. Booking messages keep their rules, with one change (`05f` §47 addition, point F, 2026-12-26): a reminder or confirmation of a visit without its own window is not sent more than 24 hours late; a review request keeps its window.
- At most one automatic message an hour per automation and number and 10 a day per number, also when no chat exists yet. A reminder is never refused because of lead messages.
- A template takes the first name and the Location's name, nothing else. A name that is not known becomes a neutral word.
- When a message cannot go, staff get one Task on the lead and the next steps go on.

F2a built 2026-12-26 (migration 000096, export format 16): `inquiry.first_touch.request_channel` (`website`, `webhook`, `meta_form`) says how the person's own request came in. Lead intake writes it once; a lead typed by staff, sent through the public API or made earlier has none, so it never gets an answer without a marketing yes. An incoming webhook can map the time the person sent the form ("submitted at": Unix seconds or milliseconds, a date, or a date and time with its zone). A mapped time that is missing or cannot be read: the lead is made as always, dated at the arrival, without a request channel. No path mapped: a warning (`submitted_at_not_mapped`), never a block. Tests: `test/inquiry-request-channel.test.ts`, `inquiry-request-channel-api.test.ts`. Follow-ups for F3: show on the source when times could not be read; say that a website form is dated by its arrival.

F2b built 2026-12-26 (no migration; `05f` §47 addition of 2026-12-26; owner list item 149): `send_message` serves leads too. To the lead's Contact as it is now, on its first usable phone, from the lead's Location only, with `first_name` (an unknown name becomes "there") and `location_name` only. An answer needs the start "new lead", a request channel, provenance `captured` and less than 24 hours since the earlier of the request and the lead's creation (`answer_not_allowed`: no Task; `answer_too_late`: a Task), and is never sent more than 24 hours after the request. Publish refuses an answer on another start or after 24 hours of waits, visit fields, recipients and buttons for a lead; the builder gets the warning `first_name_may_be_unknown`. The count by number is exact (a lock per business and number). Lead messages count against the plan and are not sent while suspended. A refusal skips the step and the Setup goes on; an answer that cannot go makes one Task on the lead (a STOP or a full day: one per automation, person and day; the hourly count and a missing marketing yes: none). A message step about a lead runs at most 24 hours after it became due (`expired`, staff read "It was too late to do this"; the Setup goes on), so a resumed automation sends no old chase; the same 24 hours hold for a booking message step (`05f` §47 point F: no "your visit is in 2 days" hours before the visit, no review request a week late). An open merge proposal holds a queued message of any record type (never dropped); a failed or unknown lead message makes a Task that names the lead; `contact_not_erased` reads leads; a restore or a move ends waiting lead runs with a message ahead (reason `restored`, counted per automation on the operator's list). Release: workers first, no old worker left (runbook B8). Tests: `test/workflow-lead-message.test.ts`.

F4 and F5 built 2026-12-26 (no migration, no contract change; `05f` §47 amendment line of 2026-12-26; owner list item 150). F4: a fifth example, "Answer a new lead" (`answer_new_lead`): start "new lead", one Setup, a transactional `send_message`; the copy opens unsaved until the template and language are picked (`needs`), then saves and publishes; when the answer cannot go, the action already makes staff one Task. F5: `send_message` serves contacts, by the same code as leads (`recordSend`): marketing only (publish refuses an answer, `answer_not_allowed`, and recipients, buttons and visit fields, `field_not_for_contact`), to the Contact itself on its first usable phone, from its own Location; a Contact without one is sent from the business's only Location when it has exactly one, and skipped (`no_location`) when it has two or more (owner, 2026-12-26). The same strict rule of the send path (STOP on any number, one an hour per automation and number, 10 a day per number); a Contact merged away or erased stops the run, one held by an erasure or a merge waits (the contact module's no-wait lock); the 24-hour step window and the restore ending waiting runs with a message ahead hold for contacts too. A setup fault the business can fix (no connection, a template missing, not approved or of the other category) gives one Task per automation and day; a missing yes, a STOP or a full count gives none. The builder warns `may_message_twice` (never a block) when a "new contact" and a "new lead" automation both message; the other automation is named only to a person with `workflows.view`. Tests: `test/workflow-contact-message.test.ts` (the restore part is not in it).

F3 built 2026-12-26 (screen only; waits for ui-reviewer): one message form for three records. For a visit: as before. For a lead: no "Who it goes to" and no Confirm buttons; the kind is "Answer to their request" (starts that way after "new lead", marketing after any other start) or "Marketing"; for a customer: marketing only. "Add a value" (a name typed, a field picked: first name or the Location's name) for a template. Words, never a block: the record may have changed while the step waits (add "Continue only if"); two marketing messages within an hour; the answer note (staff get a task when it cannot go; say on your form that you may answer by WhatsApp); `first_name_may_be_unknown`; `may_message_twice` (names the other automation only when the server does). A refusal says "Choose Marketing for this message." (`answer_not_allowed`) and the other codes in words. When the start changes from a visit to a lead or a customer, the visit-only settings and an answer to a customer are marked at the row and stay until the person takes them away. A hint (a note) when "new lead" looks at ad values or the click: a lead from a WhatsApp chat has them only when someone links the chat; use "stage changed". Run history words for `no_location`, `no_location_locale`, `answer_not_allowed`, `answer_too_late`, `field_not_for_contact`, `template_*` and `no_connection`. One browser test of the builder spec (the old first test, that said a lead cannot send a message) now builds, saves and reopens a lead answer; no browser test was added (the builder spec stays at 18). Not done: a warning for a Location with no WhatsApp number or no template in its language is a fixed sentence under the form, not a check of the real Locations.

Parts: F1 the limit by number and STOP; F2 the action for leads (F2a how the request came in, F2b the action); F3 the screen; F4 the example "Answer a new lead"; F5 contacts, marketing only. F2 is never merged before F1.

- [x] A stranger's number typed into a form many times gets one message an hour at most. (`test/messaging-number-cap.test.ts`: the hour rule, test at line 317)
- [x] A number that said STOP gets no answer; staff get a Task. (`test/workflow-lead-message.test.ts`: "the answer is not sent over another number of the business either, the step says opted_out…" and "one Task for the automation, the PERSON and the day…")
- [x] A new lead gets one message; the same event twice, a merge, an import and a restore give no second one. (`test/workflow-lead-message.test.ts`: "a lead with a proven request gets exactly one answer, with two workers…", "the same step asked for the same lead twice…", "three leads of one number…: one message", the merge tests of part 6, and "the runs with a message ahead end with reason restored" for a restore. An import: there is no lead import yet (M13); a lead without a proven request is never answered, "a lead typed by staff or sent by the API … is not answered")
- [x] A booking reminder is sent as before, with one change (`05f` §47 addition, point F): a reminder or confirmation without its own window that is more than 24 hours late is not sent (expired, no Task); a review request with its own window is still sent late inside it. (`test/workflow-send-message.test.ts`, "M16-08f send_message: a reminder resumed late is dropped…": 30 hours late not sent, 2 hours late sent once, a marketing message with a window of three days sent 30 hours late; `test/messaging-number-cap.test.ts` "STOP + booking reminder goes", line 464)
- [x] A message that fails later makes a Task that names the lead. (`test/workflow-lead-message.test.ts`: "when the provider refuses the message for good, staff get one Task and it names the lead…")

## M16-09 Campaign report
Status: done 2026-12-25 (Claude Code; part 1, the server, on branch `m16-09-campaign-report`; part 2, the screen, on branch `m16-09-campaign-report-screen`; ui-reviewer: all medium points repaired) · Depends on: M16-03a · Migration: **yes** (the mark "counts as qualified" on a stage, and a view) · Decisions: PADR-012, 034, 052, 101
Steps: (1) a stage can be marked "counts as qualified"; (2) leads, qualified, booked, visited and customers per mapped campaign, source or medium, for the leads
created in the period; (3) people see only their Locations; (4) unmapped and absent are two separate rows; (5) read as a breakdown at the time of asking, not a new rollup kind; (6) the screen says that changing the "qualified" mark also changes past numbers.
- [x] The five numbers of a made-up month are right, with one lead counted once however often it changed stage.
- [x] The total equals the leads of the funnel report for the same filter.
- [x] Erasing a person keeps the count and removes the values.
- [x] No click id, visitor id, page or raw UTM text is in the report.
- [x] The screen says that changing the "qualified" mark also changes past numbers (`tests/campaign-report.spec.ts`, "reads the marked stages, writes only the one switch ...": the sentence is on the stages page and is the switch's description).
Part 2 built 2026-12-25 (web only): the campaign report on `/reports` (leads, qualified, booked, visited, customers; a total first; the rows "Not matched yet", "No campaign" and "Hidden from you" in words; the page's months; a Location when the business has more than one; one automatic retry when busy), a "Qualified" switch per stage on the stages page, and the "Ad and website" section on the lead page. 10 browser tests in `tests/campaign-report.spec.ts`; unit tests `campaign-rules` and `visit-rules`. Open points for the API owner: the visit answer has no "click id kept until" (the lead page cannot say it), and the stage list carries no `counts_as_qualified` (the page reads `qualified-stages` too).
Part 1 built 2026-12-24 (migration 000089, amendment 4 to PADR-101; tests: `test/reports-campaigns-api.test.ts`, `campaign-stage-mark-export.test.ts`, proof A1). Measured: 100,000 leads over 36 months in 1.8 seconds.
Isolation cases: another tenant's leads; a Location the person may not see.
Reviewers: migration-reviewer, isolation-auditor, ui-reviewer.

## M16-10 Exit of Part A
Status: done 2026-12-26 (end-to-end test, chat-link repair (#356), proof re-run and two independent reviews; repairs in #359) · Depends on: M16-01a to M16-09 (with M16-08a1 to 08e) · Migration: no
Steps: one end-to-end test: link with UTM values, second page, form, lead, mapping, automation with two Setups, report, erasure; the same through the webhook and the WhatsApp button;
independent review. A checkpoint, not a release (decision 10); the browser gate runs once, in M16-15.
- [x] The three paths pass end to end, and a link without UTM values too. (`test/m16-part-a-end-to-end.test.ts`, 7 tests, on the real composed API and the real worker kinds)
- [x] Proofs A1, A4 and A10 are run again on the changed code. (inside the four proof shards of GitHub run 51924137151 on the head of #356, schema 99; all passed.)
- [x] No high or medium finding is open. (Two independent reviews on 2026-12-26; the two medium findings of the second are repaired with tests in #359, and an audit of the repairs found nothing high or medium.)
Test built 2026-12-26 (Claude Code; branch `m16-10-exit-part-a`): website (two pages, form), webhook and WhatsApp tap, each with UTM values and a click id, and a link without any. Found on the way: a lead made from a WhatsApp chat got its
mapped field only from "fill older leads", and an automation on "new lead" runs before the chat is linked, so it sees no URL values; the test uses "stage changed". Proofs and review were open then; done 2026-12-26.
Repaired 2026-12-26 (no migration, no contract change): when a link fills the lead's visit, its mapped fields are written at once, in the link's transaction, by the same rule and writer as lead intake and "fill older leads" (`mappedFields` through `resolveVisit`, `fillEmptyFields`): only empty fields, only fields an integration may write, origin `parameter_change` (a feed entry and an audit row; no "field changed" event, so no automation, exactly as at the fill of older leads); no "new lead" event; a second link changes nothing. Source rules are NOT applied on link: they set the first source, which is written once at creation (PADR-014, 018, 101; `inquiry.first_touch` has no update grant); applying them later is an owner decision. Tests: `test/chat-fill-mapping.test.ts`; the WhatsApp part of the end-to-end test no longer runs "fill older leads".
Reviewers: proof-runner, independent-reviewer.

## M16-17 Texts in the finished web app (repair)
Status: done 2026-12-25 (Claude Code; branch `m16-07-smaller-bundle`; independent-reviewer, two rounds, all medium findings repaired) · Depends on: none · Migration: no · Decisions: PADR-070
Found on 2026-12-25 while measuring the program's size: a production build of the web app showed raw text codes ("{count, plural, one {# day} other {# days}} left") wherever a text holds a count, a name or a date. Present since M1. Nobody saw it,
because the browser specs run on the development server; nothing was deployed, so no customer was affected.
Steps: (1) `apps/web/build/messages.ts` puts every text into its final form when the app is built, and also the texts of a translated catalogue; (2) the build stops with file and line for a text it cannot put into that form, and when the step itself did nothing;
(3) a text that is not a message can be marked with `/* not-a-message */`. The ids of the texts are not changed (a shortening of the ids was tried, saved about 8 kB, and was dropped: a translation could be missed silently and every release would rename thousands of ids).
Size, gzip, against the build before this repair (measured 2026-12-25): all JavaScript 570.2 to 572.2 kB (+2.0), the entry file 92.76 to 92.75 kB, the start page with its first files 248.1 to 248.2 kB. It is a repair, not a saving; the limits (600 and 170 kB) hold.
- [x] Every text of the app, read back from the code the build step writes, reads the same as in the development app, with English and Arabic plural rules; a step that writes nothing turns the test red. (`apps/web/src/lib/production-messages.test.ts`)
- [x] The finished app itself is looked at by a browser test. (`apps/web/tests/production-build.spec.ts`, 4 tests; runs with the whole browser suite at the milestone close)
- [x] The build stops with file and line for a text with a placeholder that is not a message, for a text it cannot compile, and when the step wrote nothing or skipped a file or lost its hook, or when a module it did not read as source (outside `src`, or a `.js` file) holds a message or ICU text. (unit tests of the same file)
- [x] A message function is recognised by where it comes from, not by its name. (unit tests of the same file)
- [x] A translated catalogue with uncompiled texts is compiled in the build, one that is not readable stops it. (unit tests of the same file)
- [x] Built and looked at in a browser after the last change: `production-build.spec.ts` 4 of 4 on the final build, and the contacts list and the report table looked at in screenshots.
Short ids (added 2026-12-26, build only, `apps/web/build/messages.ts`): the earlier shortening was dropped because a translation could be missed silently and every release would rename ids. Now the code is the place of the id in an append-only file (see M16-19), so the same id keeps its code; source files, `lingui extract`, tests and the development server keep the long ids. The build stops on two ids with one code, on a computed id that is not listed in `COMPUTED_IDS`, on an id in a catalogue that no message of the code has, and on a long id left in the built files. Ids that are also a key of something else (a `{ id, message }` object: the tenant's own words are found by it) or a plain string elsewhere stay long (150 of 4,822). Size (gzip, sum), with hash codes first: 694.60 to 688.18 kB (-6.4); first load 235.16 to 234.84 kB. Proof: `production-messages.test.ts` (made-up Arabic and Hindi catalogues, every message equal to development) and the built app looked at in en, ar and hi.
M16-19 (added 2026-12-26, web size, no new behaviour): (1) the table's window of rows is a small hook of our own (`components/patterns/use-fixed-rows.ts`: fixed row height, overscan 8, ResizeObserver, a passive scroll listener, `scrollToIndex` with the least movement) and `@tanstack/react-virtual` is removed from `apps/web/package.json` and the lock file: -8.7 kB. Proof: `tests/data-table-window.spec.ts` (7 tests, 5,000 made-up rows; scroll to the middle and the end, End/Home/Page keys to rows outside the window, focus stays on a row, a new page does not move the scroll place, resize, phone, right-to-left) gave the same measured values against the library and against the hook (every `SNAP` line identical), and the 445 existing record-list specs pass with both. (2) the codes of the message ids come from an append-only file, `apps/web/build/message-codes.json` (the n-th line has the code n in base 36; new ids are added with `node apps/web/build/update-message-codes.ts`): -6.4 kB compared with hash codes; the build stops on an id without a code and on an edited, moved or removed line. (3) looked at and left out: `treeshake: { propertyReadSideEffects: false }` would save another 1.7 kB, but it was compared on five built screens only and is not needed to stay under the limit.
Reviewers: independent-reviewer.

---

# Part B — the sending engine

## M16-11a Opt-out from sharing results
Status: done (part 1 of 2, the server, done 2026-12-25 on branch `m16-11a-ad-sharing`; part 2, the panel on the person's page and the choice in the form map, done 2026-12-26) · Depends on: nothing (it no longer waits for M16-10) · Migration: **yes** · Decisions: PADR-014, 029, 035, 101
Steps: (1) an append-only record in the Contact module: "no" or "yes" to sharing with ad platforms, with its source (form field, staff, webhook); (2) staff set it on the person's page; (3) a person who opted out of marketing messages on any channel counts
as opted out here too; (4) a "yes" is kept because Google asks for it; (5) merge, erasure, history.
- [x] A person without any record may be sent; a person with an opt-out never is. (`test/ad-sharing-state.test.ts`, line 78)
- [x] An opt-out from marketing messages stops results too; a message opt-in is never recorded as a yes to sharing. (`test/ad-sharing-state.test.ts` "a message opt-in is never a yes", line 176, and line 470; `test/ad-sharing-merge-erasure.test.ts` "a marketing opt-out of the loser stops the survivor", line 139)
- [x] An opt-out is read at once, also for a result that already waits; a merge keeps the opt-out. (`test/ad-send-once.test.ts` "an opt-out between the check and the request", line 350; `test/ad-sharing-merge-erasure.test.ts` "a merge keeps no", line 73)
Isolation cases: the new table in the A1 catalogue test; another tenant's person.
Part 1 built 2026-12-25 (migration 000091; export format 13; `src/modules/contact/ad-sharing.ts`; `GET` and `POST /v1/contacts/{id}/ad-sharing`; tests: `test/ad-sharing-*.test.ts`, `test/proofs/a1-m16-ad-sharing.test.ts`). `adSharingState` is the one answer M16-11b uses.
Decided on the way (amendment 8 to PADR-101, `05f` section 45): a "yes" from a form, Meta lead or webhook never beats a "no", because anybody who knows a phone number can send one; it waits on the person, unconfirmed, until staff record a "yes".
When a number with a STOP leaves a person, the person keeps a "no" of their own. A form's "no" counts from its arrival, its "yes" from when it was sent. After a move the newest choice of everybody comes across, also of merged people.
The boxes close when M16-11b and M16-12a send by this answer. Release the workers before the API; going back below schema 91: `docs/runbooks/deploy-release.md`.
Part 2 built 2026-12-26 (web only, no migration), repaired after the ui-review: a section "Sharing with ad platforms" on the person's page (`screens/contact/ad-sharing.tsx`, its own lazy chunk) and the choice "Sharing with ad platforms" in the field map of a hosted form and of an incoming webhook (the shared `lead-forms-target.tsx`; sent as a `consent` with the purpose `ad_sharing`; "A tick allows sharing" or "A tick stops sharing"). The section asks "May ad platforms be told?" and says yes, no or no choice, since when and from where for the person's own choice, an opt-out from marketing messages or a hold in one sentence each, a form's yes that waits behind an earlier no, and a yes that does not count while an opt-out or a hold comes first. Staff can record a no or a yes, each with one sentence of what it does (and when a yes counts); the buttons are drawn only when the read says the `Allow` header, and the answer is read again before each press, so a stale page never puts a yes over a colleague's no and nothing is sent when that read fails. Meta lead forms have no map screen in the web app, so the choice is not offered there (follow-up; their API takes the same choice). Tests: unit for the rules and words, 6 browser tests in `tests/ad-sharing.spec.ts`.
Reviewers: migration-reviewer, isolation-auditor (part 1); ui-reviewer (part 2).

## M16-11b Rules and the send record
Status: done 2026-12-25 (Claude Code; part 1, the storage, the rules and the record; part 2, events fill the record, on branch `m16-11b-events-to-record`; both audited; the open boxes need the sender and close with M16-12a) · Depends on: M16-11a · Migration: **yes** · Decisions: PADR-005, 034, 049, 101
Steps: (1) rules per business, platform and Location: event, stage, waiting time, value, data switches, mode; (2) `ad_result`: one row per lead, platform and target (the Meta event name, or the Google conversion action), unique in the database, with a place for Google's `request_id`; (3) its event id is a hash of the lead's result seed, the platform
and that target, so it is the same again after a restore or a move; (4) a consumer of the existing business events writes the row and its work item in one transaction; (5) at sending time everything is read again: mode, opt-out, erasure, age, correction; a stage set by an automation counts only when the business switched that on (decision 12);
(6) going live stores the moment, nothing older is sent, and a restore or move clears it.
- [x] Two businesses with other stage names both work with no code change. (`test/ad-result-consumer.test.ts`)
- [x] The same event twice, or two workers at once, give one row and one send. (One row: `test/ad-result-consumer.test.ts`; one send: `test/ad-send-once.test.ts`)
- [x] Two rules with the same target, or a rule removed and added again, send once for a lead. (`test/ad-result-checks.test.ts`, `test/ad-send-edges.test.ts`)
- [x] After a restore to before a send, the same event gets the same event id, and the simulator counts one. (`test/ad-send-restore.test.ts`, Meta and Google. WhatsApp ads cannot recognise a repeat: a lead won again after such a restore can count twice there; the go-live warning says so, M16-12b.)
- [x] After an opt-out nothing is sent; when the opt-out cannot be read nothing is sent either; every lead that is not sent has a reason. (`test/ad-result-checks.test.ts`, `test/ad-send-stops.test.ts`)
- [x] Restore, move and import create no result; waiting results come back as `restored`; after a move only the new business can send. (No row from those origins, `imported` for an imported lead, `restored` before the last restore, `hold` for a moved-out business: `test/ad-result-consumer.test.ts`, `test/ad-result-checks.test.ts`; the moved-out and the moved-in business: `test/ad-send-edges.test.ts`, `test/ad-send-restore.test.ts`)
- [x] An erased person's waiting results stop, and the ids are gone from the record. (`test/ad-result-erasure.test.ts`, also with a writer at the same moment)
Part 1 built 2026-12-25 (migration 000092, export format 14; tests: `test/ad-result-*.test.ts`, `test/proofs/a1-m16-ad-result.test.ts`): settings per platform, a switch per Location, rules, and the record with one row per lead, platform and target. Proven for the storage: one row with several writers at once and after a rule was removed and added again; held results end as `restored` after a restore or a move; a rule on another business's stage, Location or field is refused. Nothing reads events and nothing is sent yet.
Part 2 built 2026-12-25 (no migration): `src/modules/adresult/consumer.ts` (kind `ad_results.event`, subscribed to the lead and visit events and to `inquiry.click_ids_filled`), `checks.ts` (everything read again before sending, in the order of plan 4.5), `notice.ts` (kind `ad_results.notice`; the hourly check tells about a rule that is on but names a retired stage or a removed value field); the read-only facts of a lead (`inquiry/result-facts.ts`) and of its visits (`platform/booking/visits.ts`). Nothing is sent: that is M16-12a. Audited in three rounds; a visit that the other system takes back and puts right again counts, with its real time.
For part 2 (audit): one lead per transaction, or lock several leads in the order of their ids. For 12a to 14b: `refused` only when the platform did not count this very row; a test never reaches a place that counts.
Isolation cases: the new tables in the A1 catalogue test; rules naming another tenant's stage or Location.
Reviewers: migration-reviewer, isolation-auditor.

## M16-12a Sending, retry and alerts
Status: done 2026-12-26 (part 1, the port and the simulator; part 2a, the sender; part 2b, hashed contact data, daily limits, the emergency stop and the none-accepted notice; merged with #348) · Depends on: M16-11b · Migration: no · Decisions: PADR-041, 049, 101
Steps: (1) one sender port with a simulator; one work kind with pool, priority, order, expiry, pause, retry, lease, timeout and dead-letter owner; (2) fixed provider hosts only, as the lead ads adapter does; (3) no database lock during a call; (4) limits per
business, so one business cannot use up the shared quota; (5) alerts: access expired, platform blocked, nothing accepted for a day.
- [x] A timeout is retried with the same event id, and the simulator counts one event. (`test/ad-send-once.test.ts`)
- [x] A refusal is final and has a reason; expired access holds results until reconnect or until they are too old. (`test/ad-send-once.test.ts`, `test/ad-send-answers.test.ts`)
- [x] Test mode never calls a live dataset or account. (Against the simulator: `test/ad-send-stops.test.ts`; the real adapters prove it again in M16-13a and M16-14a.)
- [x] No personal data or token is in logs, metrics or audit. (`test/ad-send-privacy.test.ts`, `test/ad-send-metrics.test.ts`)
Part 1 built 2026-12-24 (`src/platform/adresults`; tests: `test/adresults-port.test.ts`, 60, with the contract the real adapters will pass). Limits are set per kind of id, because Meta removes repeats for a lead id but not for a WhatsApp click.
For part 2: an id that is not in its platform's form is `invalid_message`; that row alone ends as `no_click_id`, the sender goes on. The limit of 240 requests a minute per process is only a constant so far.
Port changes of plan 12b-14 section 3.1, also in part 1: the answer `later` (too new; same event id, send again at its time), an optional closed code on `access_expired` (`expired`, `no_permission`, `not_found`), the channel derived from the id kind (`channelOf`: `ctwaClid` is `whatsapp`), the times for asking a taken result (`nextCheckAt`: 30 min, then 1, 2, 4, 8, 16 and 24 h, at most 7) and a contract case for Meta lead ids of 17 digits and more. Part 2 builds the engine side:
- Health per channel: `setting.health` counts for `main` only; the WhatsApp connection has its own health, and while it is not ok its rows wait and use no attempt.
- Row states: `later` takes the row back to `waiting` with the same event id until `retryAt`; `taken` from a check asks again at `nextCheckAt` and ends `unknown` (`no_answer`) after the 7th; without access a `checking` row waits until reconnect (no fixed limit; corrected 2026-12-26, the old "at most 45 days" is gone); after the reconnect it is asked again, or ends `unknown` (`no_answer`) when its questions are over; a Disconnect ends it `unknown`.
- Google's daily limit pauses every business in this process until the reset (midnight Pacific time), not only one.
Isolation cases: the connection of one tenant is never used for another.
Reviewers: isolation-auditor, independent-reviewer.
Part 2a built 2026-12-26 (no migration; outline `.local/m16-plans/m16-12a2-outline.md` with its two top blocks): the work kind `ad_results.send` (pool c, at most half of pool c per process through `WorkerPoolOptions.kindGroup`; the claim query is unchanged), one sender per business and platform (`src/modules/adresult/sender.ts`): T1 picks one row and makes it `sending` (`turn.ts`), T2 reads it again right before the request, the call runs with no transaction open, T3 records the answer fenced by the turn (`outcome.ts`). One lock order: the setting row, the connection rows, the result rows. The answers `busy` say whether the platform may have taken the request (`taken: no | maybe`); an attempt the platform did not count is given back and leaves `first_attempt_at` empty, so a later win can still open the row. Alerts to the business for expired access and a blocked account (once a day per connection); faults of our own to operations (codes only). Every request goes over the connection its turn was given, read again right before the request (its token reference is passed to the adapter); an answer of a connection that is no longer the active one, or of another mode, changes only its own row, never the health, the pace or other rows. Every stop of a claim names its next wake or none; a business that is not open is not woken. Outside production only the simulator is wired; production has no sender, rows wait. Part 2b: sending by hashes only, `daily_limit`, the "nothing accepted for a day" notice, the stop tool.
Part 2b built 2026-12-26 (no migration; outline `.local/m16-plans/m16-12a2b-outline.md` with its blocks on top; normalisation checked against the platforms' pages that day): a lead with no click id is matched by the hashed primary phone or e-mail when the business switched that key on (`match-keys.ts`, the only holder of a plain value; Meta and Google each get their own hash; never on WhatsApp, never with a gbraid or wbraid); the hashes are made right before the request, after the last look; a number shared with another active person who refused is not sent. Switching a key on opens the never-tried `no_click_id` rows again (`reopen.ts`). A hash-only Google result is too old after 63 days. The port's `daily_limit` answer carries a scope: `app` (our app's limit: Google's) pauses sending (not the status questions) for every business of the process until midnight in Los Angeles and raises one operations alert (`daily_limit`, platform and business) per platform and day; `account` moves only that business's `slow_until` to that midnight. The last look right before the request answers what it read (switches now, the person checked); the hashes use only that, and a stop marker written after the check holds there too. The notice "nothing accepted for a day" (`daily.ts`, hourly, once per dry spell). The emergency stop: config `CRM_AD_RESULTS_STOPPED` and `tools/ops/ad-results-stop.ts` (runbook `docs/runbooks/ad-results.md`); every writer of `slow_until` keeps the later time.

## M16-12b Ad results: connection, rules and log screens
Status: done 2026-12-26 (part 1, the routes: built 2026-12-26 on branch `m16-12b-ad-result-routes`, merged; part 2, the screens: done 2026-12-26 on branch `m16-12b-ad-result-screens`, after two design reviews and their repairs) · Depends on: M16-12a, decision 5 · Migration: no · Decisions: PADR-070, 101
Part 1 (the routes, outline `m16-12b1` with its DECIDED block): `src/modules/adresult/routes.ts` with `GET /v1/ad-results/platforms`, `PATCH .../platforms/{platform}`, `POST .../platforms/{platform}/go-live` (`confirmed: true`, a fresh second factor for staff), the rules (`GET`, `POST`, `PATCH`, `DELETE`, If-Match), the log `GET /v1/ad-results` (newest first, by page; `lead_id` only to who may see the lead, the value only with `revenue.view`), `POST /v1/ad-results/{id}/send-again`, `PUT /v1/ad-results/connections/meta/{purpose}` (Connect, or a Swap with If-Match; the token goes to the secret store in two passes) and `DELETE /v1/ad-results/connections/{id}`. Rights `ad_results.view` and `ad_results.manage` (whole business only; Marketing and Clinic admin by a new wave, runbook step B11b; notices now go to `ad_results.manage`). Switching the hashed phone or e-mail on is a signed-in person's with a fresh second factor, as going live (owner's decision via the coordinator, 2026-12-26); switching off and the other settings do not ask. "Send again" answers only `{ id, state, can_send_again }` (a replayed answer must not carry what a right shapes) and never takes an erased person's row. Warnings in `warnings.ts`, none blocks; going live without a connection warns per way a switched-on rule uses (`no_connection_main`, `no_connection_whatsapp`; `no_rule` when no rule is on), so a business with only WhatsApp rules needs only that connection; `whatsapp_after_restore` for 30 days after a restore when WhatsApp is connected or has a rule; `whatsapp_event_not_named` for a Meta WhatsApp rule outside received and qualified. "Send again" and the log's `can_send_again` also refuse a row from before the last restore (`restored`) or the last go-live (`before_live`), by the sender's own rules in `checks.ts`; the press also refuses one whose rule or Location is switched off (`switched_off`). For the screens: a log row has `before_live` and `next_attempt_at`, a connection `connected_at`; a connection waiting for its token is mended by a Swap with its version; removing Meta's `results` connection in test mode leaves test mode on, and the remove answer carries the mode. No new Problem code (field codes in 400). No amendment: PADR-101 has no sentence that going live needs a connection. A service client with the right may read and change rules and settings; Connect, Swap, Disconnect and Go live are a signed-in person's with a fresh second factor (a client gets 403). Webhooks are looser (PADR-043 lets a client keep its own endpoints); this is the coordinator's point d, on the owner's list. `sending_available` is already in the platform answer (false until a sender is registered); only the wake comes later, with one commit after M16-12a-2 is in main. Google connect stays in M16-14a; Google connections only show in the list.
Part 2 built 2026-12-26 (screens only, no server change, no new library; outline `.local/m16-plans/m16-12b2-outline.md`): three lazy pages in the side menu under Ads, right `ad_results.view` to open them: Connections (`/ads/connections`), What is sent (`/ads/results`) and Log (`/ads/log`; the plan said `/ads/results/log`, a leaf has one segment). Connections: a card per platform, a row per dataset (Meta: results, test, WhatsApp; Google shows what is there, "Google sign-in is not set up on this system yet."), its state in words and an icon, "Token: Set", Connect, Replace token (the connection's version as If-Match), Remove (asks first, the red button). What is sent: mode off, test, live (Go live asks first and says what it does), what is shared (a hashed phone or e-mail asks first because personal data leaves the CRM as a one-way code; website leads; stages an automation sets), Locations, and the rules table (add, change only what changed, own On switch, Remove asks first; the notes of the server per rule). Log: filters by platform, state and reason (codes only), pages of 50 with "Load more", the lead link only when `lead_id` is there, "Not shown" otherwise, Send again where `can_send_again`, with each 400 `state` code in words (`switched_off` names the platform), data as of with "Read again". Connect, Replace token, Remove, Go live and switching on a hashed phone or e-mail ask for a second factor within 10 minutes: the sheet or dialog says so with the link to the second factor page (the pattern of the webhooks); the token is cleared from its form after every try, so the sentence says to enter it again. `sending_available` false: "This system cannot send results to {platform} yet." on the card and mode, and every save says "Saved. Nothing is sent yet." Every platform rule is a note with words and an icon, never a stop; an unknown warning, reason, health or state gets a neutral sentence, never the bare code. Left for later: a value from a number field of the lead can be kept but not chosen; no links from the notes to the platforms (no verified address); the Meta words of 13a; connecting Google (14a); the emergency stop, daily limit and "nothing accepted" notices (12a-2b). Tests: `results-rules.test.ts`, `results-words.test.ts`; 10 browser tests in `tests/ads-results.spec.ts`, run at the milestone close. Size: see `apps/web/COMPONENTS.md`.
Before it, C0 (the storage of the connections; branch `m16-12b-connection-storage`, migration 000093, export format 15): done 2026-12-25, reviewed by migration-reviewer and isolation-auditor. Tables `adresult.connection` (platform, purpose `results`/`test`/`whatsapp`, accounts, the reference to the token, status, health) and `adresult.google_sign_in`; `adresult.setting.send_website_leads`; `src/modules/adresult/connections.ts` (reserve, store, swap, remove, the hourly clean-up, the offboarding step `ad_result_connections`). A restore or a move brings a connection back as `needs_token`, never over a live one; no token is exported. No route, screen or call to Meta or Google. For 12b-1: strip the dashes people type in a Google customer id (123-456-7890) before writing; the table takes 10 digits only.
Steps: screens 6 to 8 with their routes; permission `ad_results.manage` for connecting, rules, mode and "Send again", `ad_results.view` for the log; "Send again" only for refused results that are still young enough; remove a connection.
- [x] Everything is off for a new business; going live asks again. (Browser spec: a new business shows Off, every switch off; a radio only chooses, Save mode saves, Go live and leaving Live ask first.)
- [x] The warnings of the table above are shown, and none of them stops the business from going on. (`ads-results.spec.ts` "What is sent" shows all 14 platform notes of the table as sentences, none as the neutral "cannot word yet" line, and then the mode and Go live work; "Rules: a change" shows the 7 rule notes at their row and the change, the switch and Remove still work; the three that the page words itself while a mode is live (`connection_not_working`, `no_connection_main`, `no_connection_whatsapp`) are in the same "What is sent" test; `results-words.test.ts` "every note of the server table has its own words" lists all 24 codes. Passed locally 2026-12-26.)
- [x] Remove deletes the token and stops waiting results. (Open on the screen side: the specs prove that Remove asks first, sends DELETE with the version and tells how many waiting results ended; that the token is deleted and the rows stop is the server's part 1 tests.) Server: `test/ad-result-routes-connections.test.ts` "Disconnect deletes the token, ends waiting results" (line 291); screen: `apps/web/tests/ads-results.spec.ts` "Replace token … Remove asks first…", browser part at the close. Both passed: GitHub run 51924137151 on the head of #356 (server) and browser run 51925985360 on `main` `734ac6fe` (screen).
- [x] The log shows no name, phone, click id or platform lead id. (Browser spec: no personal data on the page and none in storage; the API sends none.)
Isolation cases: another tenant's result, connection or "Send again" answers 404; a person without the permission gets 403.
Reviewers: isolation-auditor, ui-reviewer.

---

# Part C — Meta results

## M16-13a Connect Meta and send results of lead-form leads
Status: done 2026-12-26 (two parts: the adapter; account lookup per business, wiring, check when connecting; audit: safe to merge). Tested on a made-up Meta only; the first real send waits for a real account · Depends on: M16-12b · Migration: no (its table came with C0, 000093) · Decisions: PADR-041, 045, 101
Steps: (1) read Meta's facts again; (2) connect with a dataset id and an Events Manager token, kept in the secret store; (3) the exact fields of the table, one event per request; (4) error
classes: expired, refused, blocked, busy; (5) the go-live check list: the business opens "Manage categories" in Events Manager and says what is limited; (6) simulator.
- [x] The request holds exactly the fields of the table; a test fails on any extra field. (`test/ad-meta-adapter.test.ts`: exact keys, line 103; never partner_agent, IP or page, line 210)
- [x] An event older than 7 days is `too_old` and never sent. (`test/ad-meta-adapter.test.ts`: older than 7 days is `event_too_old`, line 843)
- [x] A blocked dataset shows "Blocked by Meta" and stops sending; the product offers no other name or dataset as a way around. (stops sending: `test/ad-meta-send.test.ts` "a blocked dataset", line 424; the words "Blocked by {platform} … We do not offer another dataset or name to get round it" are in `apps/web/src/screens/ads/results-words.ts`; shown: `apps/web/tests/ads-results.spec.ts` "Connections: each state is a word and an icon", browser part at the close) Now the words are read: the same spec test checks "Blocked by Meta. Sending has stopped." and "We do not offer another dataset or name to get round it." on the blocked WhatsApp dataset (passed locally 2026-12-26).
- [x] An ordinary retry is within 48 hours with the same id; after that the result ends with a reason. (`test/ad-send-once.test.ts`: a result never answered ends with a reason, Meta stops before 47 hours, line 168)
- [x] Does not apply: if the Meta adapter answered `daily_limit`, the scope criteria of M16-14b would come first, but Meta never answers `daily_limit` (its limits answer as busy; `src/platform/adresults/meta.ts` has no daily case). Kept for a later adapter.
Meta's facts read again 2026-12-26 (recommended options taken under the owner's M16 instruction):
- API version v27.0 in one constant. One event per request; the token is a form field in the body, never in an address or a log.
- Sent means: a 2xx answer that says one event was received. A 2xx without that is "not known".
- Meta's error numbers are kept, its texts never. Wrong or expired token, missing permission, blocked, and "wait" each have their own answer; everything unknown is a refusal of that one result.
- Connecting checks the token once by reading the dataset's name. Only "Meta did not accept this token" saves nothing; any other answer is saved with "Meta did not let us check it. The first result will show whether it works."
- For part 2 (safety review 2026-12-26): the account is read in the turn's own business, from the active row only, with purpose, dataset and secret reference of the same row; one sender per business; test seams never from configuration; the token check runs before anything is stored; the same dataset typed for test and live gets a warning (test events would count live), never a block.
- Go-live check list (words with links, nothing blocks): choose the data source category (Meta gives 60 days, then limits by itself); on a limited dataset someone confirms our event names in Events Manager; Meta's test code is not a sandbox, so a test uses a second dataset; do not change the dataset later.
Part 2 built 2026-12-26 (no migration; outline `.local/m16-plans/m16-13a2-outline.md` with the orchestrator's points on top): the account of a turn is read by `adConnectionAccount(tx, platform, id)` in the work item's business only, from the one active row (purpose, account, WhatsApp account, secret reference of that row); `metaAdSenders` makes one Meta adapter per business in the production worker (outside production the simulator as before, or no sender); the adapter refuses Meta's host outside production (`refused_outside_production`, also with NODE_ENV unset). Connect and Swap ask Meta once, after the checks and before anything is stored, with no transaction open: a refused token keeps nothing (400 `token` `refused_by_meta`); "not checked" or no answer saves it with `health_code` `not_checked` and the warning `token_not_checked`. Warning `test_dataset_is_live` (connection and platform) when Meta's test and results connections name one dataset. A result with only a hashed phone or e-mail goes to Meta as a non-web event (`matchKeys`: 7 days, repeats within 48 hours; accepted by inference from Meta's pages, no example). The go-live check list stays fixed words on the Meta card (no new answer field). The lead event source is "CRM" until the owner names the product.
Isolation cases: the token of one business is never used for another; another tenant's connection answers 404.
Reviewers: migration-reviewer, isolation-auditor.

## M16-13b Send results of WhatsApp ad leads
Status: done 2026-12-26 (with M16-13c; audit: safe to merge; the sentence on the rule sheet that says why booking, visit and payment are missing was added on `m16-close-tests`). Tested on a made-up Meta only; how Meta counts a real WhatsApp event waits for a real account · Depends on: M16-13a, M16-06 · Migration: no (its table came with C0, 000093) · Decisions: PADR-052, 081, 101
Building uses the simulator. No lock: a chat without a click id sends nothing, with the reason `no_click_id`. The owner's test click through Gallabox is advised.
Steps: (1) the business's WhatsApp account and its dataset; (2) only "Lead received" and "Qualified", by click id; (3) Meta removes no duplicates here, so a send without an answer is **not** repeated: it ends as "not known"; (4) a
warning if the business also uses Gallabox's own conversion feature, because each lead would count twice.
- [x] A WhatsApp ad lead that becomes qualified sends one event; a chat without a click id sends none and says so. (`test/ad-meta-whatsapp-website.test.ts`, line 164)
- [x] A timeout never leads to a second send. (`test/ad-meta-whatsapp-website.test.ts`: "a lost answer is never sent again", line 205)
- [x] Booking, visit and payment are not offered for WhatsApp, and the screen says why. (server: `test/ad-meta-whatsapp-website.test.ts`, booking, visit and payment refused for WhatsApp, line 225; the screen's words: browser part at the close) The screen did not say why; fixed 2026-12-26 (small): choosing "WhatsApp ads" in the rule sheet now shows "Meta counts WhatsApp ad leads only when one is received and when one reaches a stage. A booked visit, an attended visit and a win are not offered here." (`whatsappEventsWhy` in `results-words.ts`, `[data-hint="whatsapp-events"]`). Proven by `ads-results.spec.ts` "Rules: an add checks first" (the two moments and the sentence) and `results-words.test.ts` (passed locally 2026-12-26).
Open for this task: how a WhatsApp result can be tested. Until then the adapter refuses it in test mode, because Meta would count it live.
Noted 2026-12-26: Meta also takes WhatsApp leads without a click id in some countries (hashed contact and page). Not built; the text says "This chat has no click id", never "Meta cannot take it".
Built 2026-12-26 (branch `m16-13b-c-whatsapp-website-results`, no migration; outline `m16-13bc-outline.md`): a lead whose first touch is a WhatsApp ad goes the WhatsApp way also without its click id, so its WhatsApp rule ends `no_click_id` and says so (the click can still join later); a new or changed WhatsApp rule for booking, visit or payment is refused with `event`/`whatsapp_not_possible` (an older stored one keeps `whatsapp_event_not_named`); in test mode the WhatsApp way sends nothing, its results wait with no attempt, and the page warns `whatsapp_no_test`. Tests: `test/ad-meta-whatsapp-website.test.ts` over the fake of Meta. The screen's words come with M16-12b part 2.
Isolation cases: another tenant's chat, account or dataset.
Reviewers: migration-reviewer, isolation-auditor.

## M16-13c Send results of website leads that came from a Meta ad
Status: done 2026-12-26 (with M16-13b; audit: safe to merge). Tested on a made-up Meta only; how well Meta matches a non-web event with only `fbc` waits for a real account · Depends on: M16-13a, M16-04 · Migration: no · Decisions: PADR-101
A switch of its own, off at first.
Steps: (1) read Meta's rules again and fix the exact fields and the kind of event; if they need a page path or IP address, stop and ask the owner; (2) build `fbc` from the stored click; (3) simulator.
- [x] Only leads with a stored Meta click are sent. (`test/ad-meta-whatsapp-website.test.ts`: website leads only with a stored Meta click, line 381)
- [x] "Lead received" for website leads warns that the website's own Pixel may already report the lead, which would count twice. A warning, never a block. (`test/ad-result-routes-settings.test.ts`: "a warning, never a block: website leads to Meta" gives `meta_website_leads` and saves)
- [x] No page path, treatment word or IP address is in the request. (`test/ad-meta-whatsapp-website.test.ts`, line 381: no page path or IP address)
Built 2026-12-26 (with M16-13b, no migration): Meta's facts forbid the CRM payload for website leads and a `website` event needs the page address and browser name, so the format of decision 2 is used: a non-web `system_generated` event with `user_data.fbc` only (and hashes when switched on), no `event_source`, no page, address, browser name or IP. The switch `send_website_leads` now decides: off, a lead with only a Meta click ends `no_click_id`; switching it on opens those never-tried rows again (as the hash switches); switched off while a result waits, it does not leave. `meta_website_leads` is the Pixel double-count warning, never a block.
Isolation cases: as M16-13a.
Reviewers: isolation-auditor, independent-reviewer.

---

# Part D — Google results

## M16-14a Google sign-in
Status: done 2026-12-26, tested on a made-up Google only (part 1 the client, part 2 the sign-in route and return (#351), part 3 the Google card on Connections (#356)) · Depends on: M16-12b · Migration: its table came with C0 (000093); two columns of part 2 go with 000097 · Decisions: PADR-041, 101
Steps: (1) read Google's facts again; (2) sign-in with the `datamanager` scope only: state, PKCE, one-time code; the refresh token in the secret store; (3) account number and a conversion action per event; (4) status, reconnect, remove.
- [x] A forged, reused or other business's sign-in answer connects nothing. (`test/ad-google-sign-in.test.ts`: forged, used or expired answers, line 234)
- [x] No code or token is in an address we keep, a log or an API answer. (`test/ad-google-sign-in.test.ts`: code, state and tokens in no log, table, header or address, line 612) Also the whole Google path: `test/ad-google-privacy.test.ts` "sign-in, lists, save, a connected send and Remove: no code or token in an answer, log line, audit row, Idempotency record or table" (the change feed included).
- [x] Expired or removed access shows "Reconnect". (server: `test/ad-google-connected.test.ts` "invalid_grant: access expired, the row waits without an attempt", line 185; the Google card with "Reconnect" is 14a part 3, not joined: open) Passed: `apps/web/tests/ads-google.spec.ts` "Sign in with Google…" shows the state `access_expired` and a button that reads "Sign in again" (the screen's word for reconnect), browser run 51925985360 on `main` `734ac6fe`.
Part 1 built 2026-12-24 (branch `m16-14a1b-google-sign-in-client`): the client only (`src/platform/adresults/google-oauth.ts`: sign-in address with state and PKCE, exchange with a check of the granted scope, refresh), two optional platform settings and a local fake; `test/google-oauth-client.test.ts`, 15 tests. No request went to Google. No storage, no route, no screen, so no box is ticked.
There is no revoke call on purpose: it would end the access of every business connected with the same Google person. Part 2 (after the connection storage) adds the return address, which also refuses a suspended, restoring or moving business, the state table, the cookie and the card.
Part 2 built 2026-12-26 (branch `m16-14a-google-connection`, outline `m16-14a2`): `POST /v1/ad-results/connections/google/sign-in` and the return `GET /oauth/google/callback` (outside /v1; the same session check), `src/modules/adresult/google-sign-in.ts`, warning `google_sign_in_not_available`. The sign-in row keeps what its start saw (`seen_connection_id`, `seen_version`, two columns that go with migration 000097): the return replaces only that connection at that version, else it ends `failed` and the stored token goes at once. Every pass of the return takes the shared lifecycle lock first. Accepted (coordinator, 2026-12-26): the second factor is asked at the start only, not again at the return; the return is bound to the same session and lives 10 minutes.
Isolation cases: the sign-in belongs to the business that started it; another tenant's connection answers 404.
Reviewers: migration-reviewer, isolation-auditor, ui-reviewer.

## M16-14b Send results to Google by click id
Status: done 2026-12-26 (both parts in `main`, #350 and #356; tested on a made-up Google only; one point left for later below) · Depends on: M16-14a · Migration: no · Decisions: PADR-049, 101; decisions `.local/m16-plans/m16-14b-decisions.md`
Steps: (1) the exact fields of the table; (2) keep `request_id`, ask for the result after 30 minutes and up to 24 hours; (3) "test" uses validate-only; (4) value 0 for a wrong event; (5) simulator.
Part 1 (branch `m16-14b-google-adapter`): `src/platform/adresults/google.ts` (fixed host `datamanager.googleapis.com`, one event per request, token handed in and sent in the Authorization header only, `GooglePace`: 250 a minute for sending and 250 for status questions apart, at most 10 in flight, per process) and `google-errors.ts` (reason first, then status; codes only). The port has a new check answer `not_known` (a duplicate transaction id, or the status is gone): the row ends `unknown` (`no_answer`), never accepted or refused; the simulator and the contract know it. Tests: `test/ad-google-adapter.test.ts` on the fake `test/support/google-ads-fake.ts`, and the shared contract over the adapter (`answersLater`: a live send is `taken`, the result comes from the status question). The adapter says `daily_limit` with scope `app` for every per-day limit (Google documents only per-project limits; see the item on scope `account` below), so the contract's `account` case is skipped for Google.
- [x] The request holds exactly the fields of the table: no phone or e-mail unless the business switched it on, and then only hashed. (`test/ad-google-adapter.test.ts`: "gclid with hashes, value, consent and a manager account: exactly these fields", "hash only: userData alone, no adIdentifiers; consent is never granted without a yes…", "the adapter carries the id kinds and hashes of the decisions and no other"; only switched-on keys: `test/ad-match-keys.test.ts` "only the keys that are switched on")
- [x] "Accepted" is shown only after Google's result, not after its first answer. (`test/ad-google-adapter.test.ts`: "validateOnly only in test mode; test mode answers accepted…"; a live send is `taken` and SUCCESS of the status question is `accepted`, "4. the later status")
- [x] A click older than 90 days is `too_old` (63 days when only a hashed phone or e-mail is sent); expired access loses no result that is still young enough. (`test/ad-google-adapter.test.ts`: "a click id: 90 days; a hash alone: 63 days; refused event_too_old before any request"; `test/ad-google-connected.test.ts`: "invalid_grant: the connection says access expired, the admins are told once, the row waits without an attempt")
- [x] Google's limits (checked 2026-12-26, https://developers.google.com/data-manager/api/devguides/limits): per Google Cloud project, so shared by all businesses, 100,000 mutate requests a day and 300 a minute. The adapter reads ErrorInfo `metadata.quota_limit` (`...PerDayPerProject` = the day: `daily_limit` with scope `app`, paused until midnight Pacific; `...PerMinutePerProject` = the minute: `busy`). Our pace is 20 a minute per business, so from about 15 busy businesses on we hit the 300 a minute: 14b needs a process-wide pace for Google or several events per request (up to 2,000). (`test/ad-google-adapter.test.ts` "3. the first answer": `...PerDayPerProject` is `daily_limit` scope `app`, `...PerMinutePerProject` is `busy`; `test/ad-google-connected.test.ts` "Google's daily limit of the app pauses every business and alerts once"; the process pace: `GooglePace` and `GoogleShareRate`)
- Left for later, not part of what is built today. Before any adapter answers `daily_limit` with scope `account` (Google answers `app`): the status questions of taken results go on during that business's pause (today they wait with its pace), and the business is told when it hits its own limit day after day (today such rows end `too_old` with no notice). Open (no adapter answers scope `account` yet).
- [x] A daily share per business of the app's shared Google limit is decided and built: today one busy business can use up the 100,000 a day for every business. (Built: `src/platform/adresults/google-share.ts`, a share of the minute and the day per business, and `GoogleListsQuota` for the lists. Tests: `test/ad-google-connected.test.ts` "a business alone uses everything…" (the minute) and "the day is shared too (box 904)…"; `test/ad-google-lists.test.ts` "the limits" and "a business over its share gets 429 with Retry-After at the next day; another business still reads; typing the numbers still works; the next day it reads again".)
Isolation cases: one business per request; the token of one business is never used for another.
Reviewers: isolation-auditor, independent-reviewer.

## M16-14c Google: pick the account and conversion actions from lists
Status: done 2026-12-26, tested on a made-up Google only · server and screen in `main` (#356), browser part passed · Depends on: M16-14b, Google's wider access · Migration: one expand migration, 000099 "99 when joined" (`secret_ref` and `pick_ended_at` on adresult.google_sign_in, a guard trigger, the column grant) · Decisions: PADR-041, 101
Typing the numbers stays possible for every business. If Google has not given the access when the rest of M16 is done, this task moves to a follow-up and does not hold the release.
Steps: (1) read Google's facts on the `adwords` access again; (2) ask for it only when the business presses "Pick from a list"; (3) read account names and conversion actions, nothing else; (4) simulator.
Built (option B, owner's words "Sign in, then pick from lists"): config `CRM_GOOGLE_ADS_LISTS=on` switches it on (off: the routes 404, no `Ad-Result-Lists` header,
`wider` refused). Sign-in with `wider: true` and no numbers; the return keeps the refresh token on the sign-in row for 30 minutes (reserve, then store); GET
`.../google/accounts`, GET `.../google/accounts/{id}/conversion-actions`, PUT `.../google/account` (saves the conversion OWNER, 12b-1 order), DELETE `.../google/pick`.
The pick's token goes at a new sign-in, cancel, the save, the connection removed, its work item `ad_results.google_pick_end` (runs in maintenance, suspended
and offboarding), the hourly clean-up and the offboarding; a restore makes older picks unusable. Limit: in memory per API copy, 2,500 a day shared, 20% per
business, a warning near the end, 429 with Retry-After; Google's day is taken as UTC midnight (not proven). Files: src/modules/adresult/google-pick.ts,
google-list-routes.ts, google-lists-quota.ts, src/platform/adresults/google-ads-read.ts, src/app/google-lists.ts. Tests: test/ad-google-lists.test.ts.
When joined: SUPPORTED_SCHEMA moves to {min: 99, latest: 99} (src/platform/db/schema-version.ts), the schema number in current.sql stays 99.
- [x] A business that says no to the wider access can still type its numbers and send. (`test/ad-google-lists.test.ts`: "lists off: typing still works", line 421; Google Ads access unticked, line 156)
- [x] No request changes anything in the business's Google Ads account. (`test/ad-google-lists.test.ts`: asks only the two read paths, line 81)
Isolation cases: the lists of one business are never shown to another.
Reviewers: isolation-auditor, ui-reviewer.

## M16-15 Exit of M16
Status: done 2026-12-26 (end-to-end tests of the Meta and Google paths, full browser run, `M16-CLOSE.md`, two independent reviews; the release follows the green full run) · Depends on: M16-13a to M16-13c, M16-14b · Migration: no
Steps: one end-to-end test per platform on the simulator: click, lead, opt-out, stage, result, log, correction, erasure, restore; privacy scan with planted ids; proofs A1, A3 and A10 again; browser
gate; independent review; `docs/status/M16-CLOSE.md`; then the release rule of `AGENTS.md`.
- [x] The Meta form, WhatsApp, Meta website and Google paths pass end to end. Before: Google on a made-up Google, `test/ad-google-end-to-end.test.ts`; Part A paths, `test/m16-part-a-end-to-end.test.ts`. Since: `test/ad-meta-paths-end-to-end.test.ts` (commit `1dd5bf96`, the three Meta paths) 11 of 11, `test/ad-google-end-to-end.test.ts` 6 of 6, `test/m16-part-a-end-to-end.test.ts` 7 of 7, run together on 2026-12-26 on PostgreSQL 18. The Meta file is on GitHub since #359.
- [x] A restored and a moved business send nothing old. (Meta: `test/ad-send-restore.test.ts` "A: the snapshot held the result waiting…" and "after a move: only the business that moved in can send"; Google on its real wiring: `test/ad-google-end-to-end.test.ts` "a restore in place…", "a move: the business that moved out sends nothing and asks nothing…" and "an erasure of the person…", each with no send and no status question in three hours of the worker, beside "the control" where both go.)
- [x] What is unproven live is listed for the owner. (`docs/status/M16-CLOSE.md`, sections 3 and 4.)
Reviewers: proof-runner, independent-reviewer.

## Optional, separate yes: M16-16 Ad cost
Read cost per campaign and show cost per qualified lead. Needs Meta `ads_read` with App Review and Google's wider `adwords` access. Recommended: later, and first as a
monthly amount the business types in.

**Optional part, included (owner, 2026-12-26: nothing is left out).** The simple version is built now: the business TYPES what a campaign cost per
month; nothing is read from Meta or Google (no `ads_read`, no wider `adwords` access, no App Review for it). Reading the cost from the platforms stays
a later, separate yes. Outline `.local/m16-plans/m16-16-outline.md` (approved 2026-12-26 with all its choices).

**PR 1, the server, built 2026-12-26 (migration 000098; export format 18; no new
Problem code):** table `inquiry.campaign_cost` (one amount per option of the report's grouping field, whole month and currency, in whole minor units,
never converted; standard row level security). `GET /v1/reports/campaigns/costs` (`reports.view` at every Location), `PUT` (one month's rows) and
`DELETE .../{id}` with `If-Match` (`tracking.manage`); audit `inquiry.campaign_cost_set` and `_removed` with the field id, month, currency and amount only.
A PUT row carries the `version` it read: another one is 412, none on a row that is there is 428, all rows or none; a row removed meanwhile (also by a DELETE at
the same moment) is inserted again, never a 500. Runbook `restore-tenant.md`: a cost deleted after the export comes back with a restore.
The report's own answer is unchanged: the screen (PR 2) divides the cost by its counts and shows cost columns only when the report covers all Locations.
What happens when the field changes (owner's point, 2026-12-26): no typed amount is ever deleted by it. A retired option keeps its amounts
(`option_retired: true`); a field the report no longer offers (its URL mappings removed) keeps them too (`field_offered: false`): they can be read and
removed, and take no new amount. Custom fields have no merge of options, and options are never removed or reused. A purged field, or one that now
has a field permission, reads as `omitted` like an unknown field; its rows stay in the table and in the export and show again if the field is offered
again. A restore keeps an amount typed again after the export (the row with the same key is left out and counted); a move clears who typed it.
Tests: `test/campaign-costs.test.ts`, `test/campaign-costs-restore.test.ts`, `test/proofs/a1-m16-campaign-cost.test.ts`.
Migration 000098 committed 2026-12-26 after migration-reviewer and isolation-auditor. PR 2, the screen, built 2026-12-26 (`apps/web/src/screens/reports/campaign-costs.tsx`, unit tests `campaign-costs-rules.test.ts`, browser spec `tests/campaign-costs.spec.ts`: browser part at the close). Its design review found 5 medium points (one: a wrong total per lead); all were repaired before the screen was committed (the total is pinned in `campaign-costs-rules.test.ts`: 8.38, not 8.72).

## Left out, and why

- **Lost or bad lead as an event:** no platform takes it as a useful signal; such leads simply send no further result.
- **Google lead forms:** not needed (owner, 2026-12-23); they can be added later.
- **Bookings, visits and payments of WhatsApp ad leads to Meta:** Meta takes only what happens in the chat.
- **"Log in with Facebook":** a follow-up after App Review (decision 3).
- **Customer lists for ads:** stay switched off (05e section 2.8).
- **UTM values in messages to customers:** not an approved field (PADR-051).
- **"API Integration" in automations:** the owner's answer; webhooks do this with ids only.
- **Automations for record types a business invents** (Ledsak's "entities"): this product has no such record types. The builder covers leads, contacts, bookings and tasks.

## Risks

- **Health businesses and platform rules.** Google and Meta limit health data, and may refuse events or suspend an ad account. The product does not prevent this (owner, 2026-12-23); it shows a refusal or block clearly.
- **Meta already limits the first clinic's websites.** Part C may bring this business little or nothing until Meta changes that. No name, dataset or tool should be used to get around it: the account could be lost.
- The platforms may say no. Part A keeps its full value without them.
- Results go out for people who were never asked (decision 2). A sent event cannot be taken back, and an opt-out works only from that moment.
- Tracking without cookie consent (decision 8) may break the rules of some countries; the business's setting is the way out.
- Visitors who refuse cookies or block scripts have no visit. Reports show "not known", never a guess.
- Meta advises at least 200 leads a month for this kind of learning; a small business may see little effect.
- The automation engine also sends reminders to customers. M16-08a1 and a2 must leave every existing automation unchanged, and its tests run in full.
- "Run all" can surprise: two Setups may set the same field, and the lower one wins. The try-out shows it.
- More than 100 campaigns do not fit in one choice field: group them, and retire old ones.
- A form is public: UTM values can be faked. They are a marketing hint, never a reason to give access.

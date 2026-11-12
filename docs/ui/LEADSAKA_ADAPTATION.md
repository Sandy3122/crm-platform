# Adapting the good parts of Leadsaka (UI1)

Status: PROPOSED 2026-11-12 (owner request: "adapt the Leadsaka UI style for Leads and Contacts; keep our dashboard; take
only the positives; build a full Settings area like Leadsaka's, with customisation, bulk operations and integrations").
Tasks: `docs/build/TASKS-UI1.md`. Evidence: the research folder `leadsaka-research/` (private, outside this repository;
cite only the redacted screenshots under `02-screenshots/_redacted/`). Labels: CONFIRMED (seen), INFERRED, UNKNOWN,
NOT TESTED. Nothing from Leadsaka's own data, names or credentials is copied here.

## 1. Where we are (checked in the code on `main@dfc5474`, 2026-11-12)

| Area | State now | Evidence in this repo |
|---|---|---|
| Foundations (RLS, consent, audit, i18n en/ar/hi, design tokens, dark mode, RTL) | Strong, ahead of Leadsaka | PADR-070; 13 CI gates |
| Core record screens (Contact, Company, Lead, Deal, Activity): list, detail, tabs, create/edit sheets, status actions | Built (M1-18b/c) | `apps/web/src/screens/*` |
| Lists | Cursor "Load more", column sort of loaded rows only, one stage and one outcome filter, **no search, no saved views UI, no column chooser, no bulk selection wired** | `records/load-more-table.tsx`, `screens/lead/list.tsx` |
| Today (dashboard) | Hard-coded page, no data | `pages/today.tsx` |
| Inbox, Calendar, Reports | `ComingSoon` | `nav/routes.tsx` |
| **Settings** | Config knows 2 pages (Locations, Team); **both are `ComingSoon`** | `nav/config.ts` |
| Settings backend | Lead stages, sources, lost reasons, referrers, inactivity rule (+ preview), locations (list/read), saved views, staff invite. **No members list, no custom-field routes, no bulk routes, no integration-config routes, no API keys** | `api/openapi.yaml` (63 paths) |
| Integrations | Unite adapter + simulator, inbound pipeline, WhatsApp/Meta code exist in `src/platform/*`; **no UI and no config API** | `src/platform/{unite,inbound}` |

## 2. What to adopt, what to improve, what to leave

Adopt the **layout and density patterns**, expressed through our tokens (PADR-070 stays; see §3):

| Leadsaka pattern (CONFIRMED unless stated) | Our version |
|---|---|
| Settings as a left tree (Profile, Data Management, Customization, Pipeline, Staff, General, Lead Table, Logs) with pill sub-tabs and count pills ("All Pipelines \| 1") | Settings module in `nav/config.ts` with groups; sidebar sub-list (already built) + a page header with a count pill |
| Field configuration screen: rows with identifier, type, status pill, required toggle, drag handle | Custom fields page (needs backend, UI1-12) |
| Custom Lead Table: Visible / Hidden column lists, "Save settings" | Column chooser on every list, saved per user in `saved-views` (UI1-07) |
| "Create New" turns into "Bulk Action ▾" with "Selected N" when rows are ticked | Same affordance; actions run on the server (UI1-10, backend first) |
| Excel-style multi-select column filters with Reset / Apply | Filter popover per column (UI1-06) |
| Connector hub: one card per integration with status (Connected / Connect / Settings / Deactivate), documentation-style pages for set-up | Integrations hub with honest status; real only where backed (UI1-11) |
| "Customize" page that renames Lead, Lead Stage, Branch, Calls, Notes… | Already planned: tenant words (`nav/label-overrides.ts`); UI page UI1-09 |
| Roles matrix: module × view-scope × permissions | Planned in M9; page spec UI1-13 |

Improve (our advantage, keep): one stage model (Leadsaka has four overlapping ones); typed custom fields (Leadsaka's
are untyped EAV, INFERRED); secrets stay server-side and are shown as "set / not set" only (Leadsaka puts credential-named
fields in browser payloads, CONFIRMED shapes); every page with loading, empty, error and not-permitted states; WCAG 2.2
AA; Arabic and Hindi; no third-party trackers on signed-in pages (Leadsaka loads GA, GTM, Brevo and a Meta relay on
every route, CONFIRMED).

Leave: generic "custom entity" for patients (we have typed records), chat in an iframe, bare error pages without the
shell, page-only select-all with no "all N matching" (we add it), the typos and mixed vocabulary.

Keep ours: the Today dashboard design (owner decision), the calm teal surface, IBM Plex.

## 3. Look and feel: decision to record (draft PADR-074, needs the owner)

Problem: the Leadsaka frame feels "SaaS-professional" because of a confident coloured frame, dense tables and breadth of
settings, not because of one colour. Changing the look of Leads and Contacts only, while Today stays as it is, would
break "one primitive base, tokens only".

Proposal (recommended): keep PADR-070 tokens; add three things through tokens, not new palettes.
1. **Density:** a table density preset `compact` as the default for lists (the `compact` class exists) and sticky header.
2. **Frame:** optional solid accent sidebar (`--color-sidebar-*` tokens) and a branch/Location switcher in the top bar.
3. **Tenant accent:** Leadsaka's blue `#295FB2` is a valid tenant accent through the existing contrast-checked accent
   mechanism (UI0-04); no second palette. The owner may set it per tenant.
Alternatives rejected: copy Leadsaka's palette globally (breaks the accepted decision and the AA test); restyle only Leads
(two looks in one product). To be recorded with `/record-decision` as PADR-074 and put on the owner-decision list.

## 4. Settings information architecture

Config-driven (module > group > page > tab, `docs/build/TASKS-UI0.md:164-202`). Status: **API** = backend exists now;
**API gap** = needs openapi + backend + RLS + isolation review first (separate task, never faked in the UI).

| Group | Page | Leadsaka counterpart | API status | Task |
|---|---|---|---|---|
| Lead settings | Stages | `/settings/pipeline`, Lead Stage | API (`/v1/inquiry-stages`) | UI1-03 |
| | Sources | Lead Sources fields | API (`/v1/inquiry-sources`) | UI1-03 |
| | Lost reasons | (stage statuses) | API (`/v1/inquiry-lost-reasons`) | UI1-03 |
| | Referrers | Referral fields | API (`/v1/referrers`) | UI1-05 |
| | Inactivity rule | Lead Inactivity Settings | API (`/v1/inquiry-settings/inactivity` + preview) | UI1-04 |
| | Lead distribution | Lead Distribution (23 fields) | API gap (routing rules) | UI1-14 |
| | Lead forms | Lead Forms builder | API gap (M5 hosted forms) | UI1-14 |
| Workspace | Locations | Branch | API read; manage = API gap for write | UI1-05 |
| | Team and roles | Staff, Roles & Permissions | **API gap**: no members list or role-assign route | UI1-13 |
| Customisation | Custom fields (per record type) | Customisation › Fields | **API gap** (migration 000014 exists, no route) | UI1-12 |
| | Words (rename record types) | Customize | partly (label overrides are client config) | UI1-09 |
| | Lead table (columns) | Custom Lead Table | `saved-views` (columns are filters-only today: check) | UI1-07 |
| Data | Saved views | Views | API (`/v1/saved-views`) | UI1-07 |
| | Import / export | Data Management | API gap (M12, `export.run`) | UI1-14 |
| | Activity log | Logs | API gap (`changes.view` feed exists, no UI route) | UI1-14 |
| Integrations | Hub | `/connectors` | API gap (config) | UI1-11 |
| | Unite EMR, WhatsApp, Meta Lead Ads, Google Ads leads, Telephony, Email, Webhooks, API keys | per connector | API gap each (M3-M5, M11) | UI1-11 |
| Account | Profile | Profile | session read (`/v1/auth/session`) | UI1-08 |

Page frame: title, one-line purpose, count pill, primary action at the end of the header, table below. Forms open in the
existing `FormSheet` (no route, no draft storage). Retire, never delete (the API retires). Every write goes through
`useWrite` (Idempotency-Key, If-Match). Not-permitted shows `NotPermittedState`, never a hidden menu.

## 5. Bulk operations (spec)

UI: row checkboxes (exists in `DataTable`), "Selected N" footer, the header CTA swaps to "Bulk actions", and an "all N
matching" step. Actions v1: change stage, assign, add tag/label (when typed), export (`export.run`), create task.
**Backend first (UI1-10):** `POST /v1/{records}/bulk` with an action, a filter or id list (cap), a preview count, one
Idempotency-Key, and a work item (PADR-005) so it is asynchronous, audited per record, never a client loop of single
writes (each row would race its `If-Match`). Result: a job id and a per-record outcome list. No UI action ships before
its endpoint.

## 6. Integrations hub (spec)

One card per connector, status from the server only: `not_set_up`, `connected`, `needs_attention`, `not_in_plan`.
Detail page: set-up steps in plain words, secret fields write-only (shown as "Set" with a Replace action, never
returned), a "Test connection" that runs on the server, last event time, an event log. Order by value to the first
customer: Unite EMR (simulator first), WhatsApp, Meta Lead Ads, Google lead forms, telephony, email (Brevo-like),
inbound webhook, outbound API keys, AI providers (off by default). Until a connector's config API exists its card says
"Not available yet" and links nothing: never a fake "Connected".

## 7. Out of scope here

Mobile layouts (the product is responsive already; Leadsaka evidence is desktop only), payments module, Flow/automation
canvas (M6), Chat (M4), custom entities. Open owner questions stay in `leadsaka-research/10-gap-analysis/recommendations.md` §g.

# Staff UI design system (PADR-070)

Status: v0 proposal (2026-10-17). The rules in sections 1, 4, 5, 6 and 7 apply from the first screen. The palette and
type in section 2 are a starting proposal: the owner approves the direction from real screens in task UI0-06, and this
file is updated with what was approved.

## 1. Brief

- **Product**: a CRM for clinic groups — enquiries, patients, WhatsApp conversations, bookings, automations, reports.
  First vertical dental; first customer a three-branch group; main market India and other countries.
- **People**: front-desk staff (fast, interrupted, often on a shared computer or tablet), call-centre agents
  (keyboard-heavy, many conversations), doctors (read-mostly, own patients), managers (reports), clinic admins
  (settings).
- **Primary job of the UI**: find the right patient and act correctly within seconds — reply, book, move, confirm —
  without mistakes and without exposing what the person should not see.
- **Character**: calm, exact, quick. "Very clear and very professional" (owner, 2026-10-17) means: nothing decorative
  competes with patient data; every state is explicit; the same thing always looks and is named the same way.

## 2. Tokens (proposal v0)

Colour — light theme (all text pairs WCAG 2.2 AA or better; computed 2026-10-17):

| Token | Value | Use | Contrast |
|---|---|---|---|
| `canvas` | `#F6F8F8` | page background (cool porcelain, not cream) | — |
| `surface` | `#FFFFFF` | panels, tables, dialogs | — |
| `ink` | `#17232E` | primary text | 15.0 on canvas |
| `muted` | `#56616C` | secondary text, labels | 5.9 on canvas |
| `line` | `#D9DFE3` | dividers (decorative) | — |
| `control-border` | `#7D8891` | input and control outlines | 3.6 on surface (≥ 3:1 required) |
| `accent` | `#0E6F68` | primary action, selection, links | 6.0 on surface; white text on it 6.0 |
| `focus` | `#2563EB` | focus ring (2 px, offset) | 5.2 on surface |
| `success` / `warning` / `danger` / `info` | `#17703A` / `#9A4A06` / `#B42318` / `#1F4FBF` | status text and icons, always with an icon or word | 5.8 – 6.7 on canvas |

Dark theme: `canvas #0F1519`, `surface #161E24`, `ink #E6ECEF` (15.4), `muted #9AA6B0` (7.4), `line #2A353D`,
`control-border #66737D` (3.5), `accent #3FB8AE` with `#06201D` text on it (7.0), `focus #7AA2F7`, status
`#4ADE80` / `#F5A524` / `#F87171` / `#7AA2F7` (6.1 – 10.6).

Tenant branding (tenant configuration): logo and one accent colour. The accent is accepted only if it keeps every
accent pair at AA; otherwise the default accent is used and the admin is told why. Nothing else is tenant-styled.

Type: **IBM Plex Sans** with **IBM Plex Sans Arabic** and **IBM Plex Sans Devanagari** — one family across the
scripts of the first markets (OFL-1.1, self-hosted through Fontsource, no font CDN). Base size 14 px / 20 px line for
data screens, 16 px for long-form text and touch-first forms. Scale: 12, 13, 14, 16, 18, 22, 28. Weights 400, 500, 600.
Tabular figures for times, amounts and counts (verify the `tnum` feature in UI0-04). Sentence case everywhere; no
all-caps labels; no monospace for small labels (IDs that people read aloud, such as a Unite file number, use the body
face with tabular figures).

Space and shape: 4 px grid. Radius tiers by role, not one radius for everything: controls 6 px, panels 8 px, dialogs
and sheets 12 px, badges full. Elevation only for things that float (popovers, menus, dialogs, toasts); panels in the
page are separated by lines and space, not shadows.

Density: `comfortable` (44 px rows and targets — tablets, touch) and `compact` (32 px rows — call centre, managers);
a per-user setting with the same layout.

Motion: only in answer to an action (open, expand, move, confirm), 120–200 ms, and none when the user prefers reduced
motion. No entrance animations, parallax or decorative motion.

## 3. Layout

```
┌──────────┬──────────────────────────────────────────────────────────────┐
│ Clinic ▾ │  Search or go to…  Ctrl K                 Location: Marina ▾  │
│          ├────────────────────────────────────┬─────────────────────────┤
│ Today    │  Work area                         │  Patient context panel  │
│ Inbox  3 │  list · table · calendar · record  │  who · next booking ·   │
│ Calendar │                                    │  consent · open enquiry │
│ Patients │                                    │  · last messages ·      │
│ Enquiries│                                    │  timeline               │
│ Reports  │                                    │                         │
│ ──────── │                                    │                         │
│ Settings │                                    │                         │
│ Lock     │                                    │                         │
└──────────┴────────────────────────────────────┴─────────────────────────┘
```

- **Sidebar** (M16-07a): two sections, "Main" (Today, Inbox, Calendar, Contacts, Companies, Leads, Deals, Activities,
  Reports, Automations, Ads, Products) and "Admin" (Team, Integrations, Developers, Settings). Ads (M16-07) lists Websites and
  URL values; its other pages join the entry when they are built.
  A fixed order, counts only where someone must act (unread inbox, needs-attention queue). Each entry is one line of
  36 px with one Lucide icon (16 px) and a short name; the open entry is tinted with the accent. An entry with pages
  (Automations, Ads, Team, Integrations, Developers) opens its pages under it while one of them is open; Settings keeps its
  pages in a panel beside the screen. The list scrolls inside the menu on a short screen, while Lock and the collapse
  button stay fixed at the bottom. Collapsed, it shows only the icons (64 px) and each one shows its name on hover and
  on keyboard focus; the icon of an entry with pages opens a small menu beside it with the entry's name and its pages,
  the open page ticked (Escape closes it and returns focus to the icon). The open page is scrolled into view in the menu. On phones it becomes a bottom bar with five items; every other entry, with its pages, is in "More".
  Right-to-left mirrors it with logical properties only. The text and icon come from `apps/web/src/nav/config.ts`.
- **Where a page goes** (owner, 2026-12-24): a page a business works with goes into the side menu; only what is set up
  once and rarely opened goes into Settings. A page that moves leaves its old address behind as a redirect
  (`nav/legacy.ts`) that keeps the search parameters and the hash.
- **Top bar**: one search (the command palette), Location switcher, tenant switcher (only for people with several
  Memberships), user menu with density, theme and lock.
- **Patient context panel** — the one memorable thing: the same panel opens beside the inbox, calendar, enquiries and
  search results, so staff never lose the patient while working. It shows only what the viewer may read.
- Content is left-aligned (start-aligned in right-to-left); tables align numbers to the end.
- Phones and tablets: the context panel becomes a sheet; the calendar shows one resource at a time.

## 4. Patterns (built once, used everywhere)

- **Lists and tables**: TanStack Table with virtual scrolling; column choice, sorting and filters from the field
  catalogue; saved views evaluated with the viewer's permissions; bulk actions only for holders of the bulk permission.
- **Record page**: header (name, key facts, primary actions), tabs or sections, timeline at the side or bottom; edits
  in place with explicit Save; version conflicts (412) explained with "reload and reapply".
- **Forms**: labels above inputs, help text under, errors under the field in words that say how to fix it; client
  validation derived from the OpenAPI schema; the server's answer is final.
- **Confirming an action** (owner decision 2026-11-12; list extended at M3-13, M4-10, M6-04a, M7-14, 2026-12-07, M9-09, M12-15, M16-07, M16-08d, M16-12b and M15-IX, group C): only
  these actions ask first. The list is the set of screens that open `ConfirmDialog`; a new one is added here in the
  same change.
  - unlink a company, close a deal, cancel an activity;
  - mark a person attended, mark a person no-show (attended moves the funnel and neither can be undone here);
  - disconnect a Location from Unite, remove a WhatsApp number (M4-10);
  - "It is gone in Unite" in the Needs attention queue (it cancels the booking in the CRM);
  - remove a person from a visit (a group booking; it asks who cancelled, patient or clinic, a required choice);
  - close a month of the referral report (the month is frozen and cannot be reopened; later changes appear as lines in
    the next open month; the main button is the red one);
  - erase a contact (the details are removed for good; the main button is the red one);
  - switch a standard message off (it stops every message of that kind at once; the main button is the red one);
  - archive an automation (it stops for good and its waiting runs end; the main button is the red one);
  - archive a custom field (it cannot be turned back on; the main button is the red one; it names the automations that use it);
  - delete an internal note in a chat (M15-IX group B; only its author; the red button; a deleted note does not come back);
  - remove an AI provider's key (M15-IX group C; the jobs that use that provider stop until a key is saved again; the red button);
  - turn on the automatic reply in Settings > AI assistant (M15-IX group C, owner rule "warn, never block": the page asks once, off to on, and says that the AI will answer customers by itself from now on, under these rules; the plain button; switching off and every other change ask nothing), and leaving that page with changes that are not saved ("Your changes are not saved.", Leave or Stay; the same question as the automation builder);
  - delete a setting through the one Delete dialog (M15-DEL-UI, PADR-107): Locations, automations, stages, sources, lost reasons,
    Referrers, products, custom fields and their choices, tags, quick replies (M15-IX group B), and inbox teams (M15-IX; chats shared with the team leave it, a
    Location whose automatic sharing names the team blocks). Nothing uses it: a plain confirm that says it cannot be undone.
    Records use it: the counts per kind, a replacement of the same kind and "Move and delete". A blocker (future bookings, a live
    automation, Unite, WhatsApp) is listed with what to do and turns the action off; warnings never do. The red button;
  - retire a stage that an automation uses (M16-08d B6): the dialog appears only then, names the automations (or says that running ones may use it) and offers "Retire anyway"; it is a warning, never a block, and a stage nothing uses is retired at once as before;
  - remove a lead-form mapping, remove a Facebook Page, delete a saved view (each the red button);
  - deactivate a team member (access ends at their next request; the red button);
  - change the IP restrictions in a way that could cut people off (M9-09; owner decision 2026-12-11): the main button is
    the red one. It asks in three cases. (1) Adding the first range: the workspace goes from open to restricted, so
    everyone outside the range loses access. (2) Removing a range while others remain: the people it covered lose
    access at their next request ("People signing in from {cidr} lose access at their next request"). Both ask before
    anything is sent, because the screen knows the list. (3) The change would leave the caller's own address outside
    the list: the server decides (409 `ip_lockout`), the screen asks (naming the caller's address) and, on confirming,
    sends the same request again with `acknowledge_lockout`. It also catches this if the list on screen was stale.
    Adding to a list that already has ranges and removing the last range only loosen or add access, so they do not
    ask for the first two reasons;
  - tighten the sign-in policy (M10-19): moving off "E-mail code only", or dropping a method, holds every admin session at
    its next request, the person's own included. The dialog says so and links to Second factor. Loosening it, or adding a
    method, asks nothing;
  - delete a webhook (nothing more is sent, what waits is not sent and its history can no longer be read; the red button), make a new webhook
    key (for 24 hours every message carries two signatures, then the old key stops; for a shared secret the new secret is
    shown once), and stop the old key early (a receiver that has not changed yet starts to refuse messages at once; the red
    button) (M12-15), stop a service client's old key now (the old key and the tokens it made stop at once; the red button), and disable a service client (final: no way back, its webhooks stop and their keys are removed; the red button) (M12-25b);
  - incoming webhooks under Integrations (M16-07): remove one (leads sent to its address are refused from then on; the
    red button), make a new secret (the old secret works for 24 more hours; the new one is shown once), and end the old
    secret now (a tool that still signs with it is refused at once; the red button), remove the matching of one of its fields
    (the next deliveries leave it unplaced; the red button), and dismiss a delivery that did not become a lead (the lead in it is not added and what it holds is deleted now,
    which cannot be undone; the red button; when the content is deleted already the dialog says only that it leaves the list);
  - fill the empty fields of older leads from the meanings (M16-07, A3b; not the red button: the dialog shows the count first, then what will and will not change, then one button; it has no "are you sure" step of its own);
  - delete a meaning of a URL value or a lead source rule (M16-07; the red button; leads saved before keep their values; a standard rule does not come back by itself);
  - "Also fill older leads" after saving a meaning of a URL value (M16-07): the dialog names the count first ("{n} older
    leads will be filled. Leads that already have a value are not changed.") and nothing is written before the main
    button;
  - in the automation builder (M16-08d): remove a Setup that has conditions or steps (the red button; an empty one goes
    without asking), "Keep my work and save over it" after another person saved the same automation (their changes are
    lost; the red button), and leaving the page with changes that are not saved ("Your changes are not saved.", Leave or
    Stay; Stay has the focus);
  - ad results (M16-12b): remove a connection (the token is deleted, waiting results stop; the red button), remove a rule (nothing
    new is sent for it; the red button), go live with a platform (only new results from then on are sent and a sent result cannot be
    taken back; the plain button, with the notes of the platform in the dialog), and switch on a hashed phone number or e-mail (personal
    data leaves the CRM as a one-way code; the plain button). Each of the last three and Connect ask for a second factor verified in the
    last 10 minutes: the dialog says so and links to Second factor. Everything else on those pages saves at once;
  - the actions that start real messages to patients: "Switch on from this time" and "Cover these {bookings} too" in
    Automations > Standard messages (owner decision 2026-12-07), and "Publish and turn on" for an automation (it acts by
    itself from then on). The dialog says in plain words that the CRM will send messages, and from when or to how many
    people; nothing is sent until the main button is pressed. "Cover these {bookings} too" cannot be undone, so its
    main button is the red one, and it names the count ("Cover 17 bookings"). The record word ({bookings}) is the
    tenant's own word, never a fixed "visits" or "bookings".

  Nothing else does: complete, reopen, change stage and restore can be undone, and complete and change stage open a
  sheet only for a note or a choice. **Owner decision to confirm** for "close a month" (M7-14 build), "remove a person
  from a visit" (M6-04a build) and the three webhook actions (M12-15 build): they were added by those builds and are listed here so the list and the screens agree.
  The M16-07 and M16-08d entries come from the M16 build plan (2026-12-24) and are listed before the screens exist, so
  each screen's PR builds exactly these and no other.
  One shared component, `records/confirm-dialog.tsx`, an
  `alertdialog` on the dialog primitive:
  - the title asks the question with the action and the record word ("Close this deal?"); the main button names the same
    action ("Close deal"), never "OK" or "Yes";
  - the safe button has the initial focus (Enter on opening never confirms) and says "Cancel"; when the action word is
    "cancel" it names what is kept ("Keep activity"). Escape and the safe button close the dialog and send nothing; focus returns to the opener;
  - while sending the main button says "Closing…", keeps focus, and Escape and the safe button do nothing; a refusal is shown in the dialog
    and takes focus; after 410 or a merge only Close is offered; choices an action needs first sit in the body, each
    with its error under it.
- **Work queues** (Needs attention, M3-13): one list per kind of work with tabs in plain words, an open and a resolved
  view, and a row per item that says in a sentence what happened, names the record by its id, links to it, and offers
  only the actions that fit its kind (the API refuses the others, so the screen never offers them; a table in a pure
  file, unit tested). Items carry ids and codes only: no name, no free text. After a resolve the row moves to Resolved,
  focus goes to the next row (or the heading), and a note says so when another person already did it (404: the list is
  read again). The action that changes another record asks first.
- **Sync badge** (M3-13): a booking on a Unite Location whose `sync_state` is not `in_sync` shows an icon and words
  ("Saved, waiting for Unite", "Needs attention", "Missing in Unite") in the booking sheet with one line of help, and as
  an icon (words when wide enough) on the calendar block; `in_sync` and no link show nothing.
- **Command palette**: go to a patient, booking or screen; run an action. It never stores search history (PADR-053);
  "recent" means recently opened records by ID.
- **Inbox**: conversation list, thread, composer, patient context panel. The composer shows the message category,
  consent and the 24-hour window state before sending, and switches to approved templates outside the window.
- **Calendar**: day and week per Location and per resource (built at M2 after its spike).
- **Dashboards**: sections with clear headings, not a wall of identical cards; every figure shows "data as of"; cells
  with a pending recompute are marked.
- **Toasts** only for confirmations of the person's own action; anything that needs action stays visible on the page.

## 5. States every screen designs (and tests)

| State | Rule |
|---|---|
| Loading | Skeleton in the final layout; never a blank screen or a spinner over the whole page |
| Empty | Says what this place is for and offers the next action |
| Error | Maps the RFC 9457 code to words: what happened and what to do; the correlation ID available to copy for support |
| Saved, waiting for Unite | Booking changes on Unite Locations show this state; the patient is told only after Unite confirms (PADR-047) |
| Externally owned field | Read-only on Unite Locations with a short reason; actions that would return 422 `field_owned_by_external_system` are not offered |
| Not permitted | Unreadable fields and revenue columns are omitted — not blank, not zero, not "hidden" (PADR-036, PADR-052) |
| Data as of | Reports show freshness; stale or pending cells are marked |
| Merged / erased | A merged record redirects to the survivor with a note; an erased one shows "This record was erased" with no data |
| Offline / connection lost | The banner says what still works; nothing is queued silently for later sending |
| Suspended tenant | Read-only with the reason and what continues for patients (PADR-031) |

## 6. Writing

- Name things by what staff understand, not internal terms (`Inquiry`, `work item`). The core words are generic by
  default (05f §7.1 #24, accepted 2026-11-03): Contacts, Companies, Leads (an Inquiry), Deals, Activities (a Task).
  The dental words ("Patients", "Enquiries") are vertical or tenant configuration, not core labels: screens never
  write a record word by hand, they take it from `apps/web/src/nav/labels.ts` (`entityLabel`, `label`), which is also
  the seam for a tenant's own words. Labels map to the i18n catalogue.
- Buttons say exactly what happens and keep the name through the flow: "Book appointment" → toast "Appointment booked".
- Errors never apologise and are never vague; they say what happened and how to fix it.
- Sentence case; plain verbs; no filler; numbers and dates in the Location's formats.

## 7. Rules that protect patients and the clinic

- No personal data in URLs or page titles (browser history and sync keep both); routes carry IDs only.
- No third-party requests: fonts, icons and scripts are bundled; strict CSP; CI fails on any request to another origin.
- The service worker caches static files only, never API responses. Lock-and-switch, tenant switch and logout clear
  in-memory data, the query cache and any drafts.
- Times show the Location's time zone, labelled when it differs from the user's.
- Accessibility: WCAG 2.2 AA; full keyboard use; visible focus; screen-reader names for every control; colour never
  carries meaning alone; touch targets ≥ 24 px (44 px in comfortable density).
- Right-to-left: logical properties only (`ms-`, `me-`, `ps-`, `pe-`, `start`, `end`); direction-aware icons flip;
  tested with a right-to-left smoke test in CI.

## 8. What would make it look unprofessional (review checklist)

- Components from different authors with different radii, shadows, spacing or motion side by side.
- Decorative gradients, glow, glassmorphism or entrance animations on work screens.
- Identical rounded cards with soft shadows as the layout for everything.
- Colour as the only signal; red used for anything other than danger.
- Truncated patient names without a tooltip or full view; ambiguous dates (always show the year when not this year).
- Inconsistent words for the same thing (Appointment / Booking / Visit) — the catalogue decides.

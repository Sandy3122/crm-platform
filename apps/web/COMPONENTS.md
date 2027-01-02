# UI Components Register

Tracks every component in `apps/web/src/components/ui/` per COMPONENT_POLICY.md.

---

### Button
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: react-aria-components 1.22.1 (shared) · Bundle cost: ~0.3 KB gzip (component only)
- Adaptations: design tokens, logical properties, data-attribute states, variant map without cva
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Input
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, logical properties, data-invalid for error state
- Gallery: `/_gallery` · Tests: pending
- Used in: `src/screens/{company,contact}/form.tsx`

### Textarea
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, logical properties, min-h-20 resize-vertical
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Select
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.5 KB gzip
- Adaptations: design tokens, logical properties, popover with shadow-float
- Gallery: `/_gallery` · Tests: pending
- Used in: `src/records/form-fields.tsx` (record forms), `src/records/filters.tsx`

### ComboBox
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.4 KB gzip
- Adaptations: design tokens, logical properties, shares styling with Select; `label`, `description` and `errorMessage` (as on Select), `emptyText` (a line in the list when nothing matches) and `inputProps` (spell-check off, select on focus; its className is merged) added 2026-12-30 for the time zone picker
- Gallery: `/_gallery` · Tests: pending
- Used in: `src/components/patterns/time-zone-picker.tsx`

### Checkbox
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.3 KB gzip
- Adaptations: design tokens, inline SVG check/indeterminate, min radius 4px
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### RadioGroup
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.3 KB gzip
- Adaptations: design tokens, vertical layout, accent dot
- Gallery: `/_gallery` · Tests: pending
- Used in: `src/screens/contact/form.tsx` (primary phone or e-mail)

### Switch
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, RTL thumb flip, duration-fast animation
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Label
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.1 KB gzip
- Adaptations: design tokens; also exports FieldDescription
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Field
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.3 KB gzip
- Adaptations: design tokens, label-above layout, FieldError with icon
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Dialog
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.5 KB gzip
- Adaptations: design tokens, backdrop-blur overlay, radius-dialog, shadow-float, data-attribute animations; M1-18c2: `DialogContent` takes `isOpen`, `onOpenChange`, `isKeyboardDismissDisabled` (controlled without a DialogTrigger, like the Sheet) and `role="alertdialog"`
- Gallery: `/_gallery` · Tests: pending (the confirm dialog built on it is tested in `tests/forms-company-links.spec.ts`, `forms-deals.spec.ts`, `forms-activities.spec.ts`)
- Used in: `src/records/confirm-dialog.tsx`

### Sheet
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.6 KB gzip
- Adaptations: design tokens, logical sides (start/end), slide animation; `SheetContent` also takes `isOpen` and `onOpenChange` (controlled, no trigger)
- Gallery: `/_gallery` · Tests: pending
- Used in: `src/records/form-sheet.tsx` (every record form)

### Popover
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.3 KB gzip
- Adaptations: design tokens, overlay arrow, auto-flip placement
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### DropdownMenu
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.5 KB gzip
- Adaptations: design tokens, destructive variant, accent highlight, separator
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Tooltip
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, inverted colors, 700ms delay
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Tabs
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.3 KB gzip
- Adaptations: design tokens, underline selected tab, muted unselected
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Breadcrumb
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.3 KB gzip
- Adaptations: design tokens, RTL chevron flip via Icon component
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Separator
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.1 KB gzip
- Adaptations: design tokens, horizontal/vertical orientation
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### ScrollArea
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.1 KB gzip
- Adaptations: thin scrollbar with token colors
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Table
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.4 KB gzip
- Adaptations: design tokens, hover rows, border-bottom line
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Badge
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, 6 variants including status colors
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Avatar
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, 3 sizes, fallback initials
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Skeleton
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.1 KB gzip
- Adaptations: design tokens, aria-hidden, motion-reduce safe
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Spinner
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, SVG, 3 sizes, motion-reduce safe
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### EmptyState
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.2 KB gzip
- Adaptations: design tokens, centered layout with icon/title/description/action slots
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Kbd
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT
- Dependencies added: none · Bundle cost: ~0.1 KB gzip
- Adaptations: design tokens, monospace font
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Toast (Toaster)
- Source: project code (`toast-store.ts`: a queue with timers; `toast.tsx`: the region; no library). It replaced the sonner wrapper in M11-16 part C to make room in the bundle (about 8.7 kB gzip off All JS).
- URL: n/a · Version / date pulled: 2026-12-22
- Licence: project code (sonner 2.0.3, MIT, is no longer a dependency)
- Dependencies added: none (sonner removed) · Bundle cost: ~1.5 KB gzip
- Behaviour: `toast`, `toast.success|error|info|dismiss`, `{ duration, action }`; every toast stays queued until closed or expired, the last three are shown, one with an action or no timeout is never dropped; time stops while hovered or focused; the region is a landmark and polite live region (a list that is in the page before the first toast) marked `data-react-aria-top-layer` (heard while a dialog is open), and the text is drawn at once as one copy; a toast that holds the focus or the pointer is never pushed out of view by a newer one; F6 or Alt+T moves focus in, Escape closes the focused one, a closed one returns focus to where it was (else the main area); `clearClientState` dismisses all; the text carries `data-title`; an icon for each tone; design tokens, bottom-end corner (mirrors in right-to-left)
- Gallery: `/_gallery` (one Toaster) · Tests: `toast-store.test.ts` (queue limit, never dropped, close, pause, a held one stays)
- Used in: every screen that confirms a save; the update-ready notice

### Command
- Source: project (React Aria Autocomplete)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components, checked 2026-10-25; corrected 2026-11-14: the package.json says Apache-2.0)
- Dependencies added: none (shared) · Bundle cost: ~0.6 KB gzip
- Adaptations: design tokens, search icon, accent highlight, no search history stored
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Calendar
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components and @internationalized/date, checked 2026-10-25; corrected 2026-11-14)
- Dependencies added: @internationalized/date 3.12.4 (shared) · Bundle cost: ~1 KB gzip
- Adaptations: design tokens, accent selected day, today indicator
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### DatePicker
- Source: project (React Aria base)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: Apache-2.0 (react-aria-components and @internationalized/date, checked 2026-10-25; corrected 2026-11-14)
- Dependencies added: none (shared) · Bundle cost: ~0.5 KB gzip
- Adaptations: design tokens, popover calendar, date segment styling
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Icon
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT (lucide-react, checked 2026-10-25)
- Dependencies added: lucide-react 1.61.0 · Bundle cost: tree-shaken per icon
- Adaptations: RTL flip for directional icons
- Gallery: `/_gallery` · Tests: pending
- Used in: —

### Disclosure
- Source: project (native `<details>` and `<summary>`, no library)
- URL: n/a · Version / date pulled: 2026-12-31
- Licence: n/a (own code; lucide-react ISC/MIT)
- Dependencies added: none · Bundle cost: ~0.3 KB gzip
- Adaptations: chevron at the inline end that turns when open (the same in left-to-right and right-to-left), hover state, visible focus, tokens only. The browser's own keyboard path is kept (Tab to the summary, Enter or Space to open).
- Gallery: pending · Tests: pending
- Used in: Website tracking (steps for each website builder, "If it does not work")

## States

Source for all: project (built on ui/ primitives, DESIGN_SYSTEM.md §5) · Licence: n/a (own code; lucide-react ISC/MIT) · Dependencies added: none · Gallery: pending · Tests: pending · Used in: —
File: `src/components/patterns/states.tsx`

- **LoadingState** (`table|card|record|list|form`, `rows`): skeleton in the final layout, `role=status` with a screen-reader label.
- **ErrorState** (`inline|full-page`): maps to words, retry button, copyable correlation ID.
- **NotPermittedState**: for a whole section the person cannot open. Individual fields use OmittedFieldGuard instead.
- **DataAsOf**: freshness label, locale-formatted; spinner icon while refreshing.
- **ExternallyOwnedField**: read-only value with lock icon, reason and optional source badge.
- **OmittedFieldGuard**: renders nothing only for `undefined`; `null` and `''` reach the child.
- **OfflineBanner**: sticky, `navigator.onLine` plus online/offline events, says what still works.
- **SuspendedTenantBanner** (M11-16): persistent warning bar in the app shell, `role="status"`, words from `api/errors.ts` (`suspendedWords`, also the answer to a refused change). **MaintenanceBanner** (M11-16): the same bar in the info look for maintenance. Which one shows comes from the session (`tenant_state`, `tenant_mode`) and from refusals (`api/standing.ts`). Project code on the existing `Banner`; no new package.
- **OperatorViewBanner** (M17-16/17): see "Operator views" below.
- **FirstRunChecklist** (`pages/first-run.tsx`, M11-16): four-step card on Today for administrators; reuses `RecordSection`, `SheetForm`, `FormField`, `SelectField`; "Hide" is in memory only. Project code, no new package.
- **VersionConflict**: inline alert banner for 412 with reload and optional dismiss (a banner, not a modal, so edits stay visible).
- **PendingSyncState**: "Saved, waiting for {target}" badge.

---

## Patterns

Composed layouts in `apps/web/src/components/patterns/`. Built only from `components/ui` primitives; no new dependencies.

### RecordPage (RecordPage, RecordHeader, RecordBody, RecordSection, RecordTimeline, RecordTimelineEntry)
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: project code (uses MIT: react-router, lucide-react, @lingui/core)
- Dependencies added: none · Bundle cost: ~2 KB gzip
- Adaptations: tokens only, logical properties, RTL-aware timeline rail, two-column body collapsing below `lg`; avatar colour is a token reference; timestamps via Intl with the active locale
- Gallery: pending · Tests: pending
- Used in: —

### FormPattern (FormSection, FormField, FormActions, FormErrorSummary, FormErrorsProvider, useFormErrors, useFieldError)
- Source: project
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: project code (wraps ui/Field, react-aria-components Apache-2.0)
- Dependencies added: none · Bundle cost: ~1.5 KB gzip
- Adaptations: maps RFC 9457 `errors` to fields, 412 shows the version-conflict message; server error clears when the field is edited; sticky actions bar
- Gallery: pending · Tests: pending
- Used in: —

### DashboardSection (DashboardSection, StatCard, DashboardGrid, DataAsOf)
- Source: project (extracted from `pages/today.tsx` DashboardCard and StatCard)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: project code (uses MIT: react-router, lucide-react)
- Dependencies added: none · Bundle cost: ~1.2 KB gzip
- Adaptations: "data as of" relative time (refreshes every 30 s, absolute time in tooltip), refreshing spinner with `aria-busy`, action as link or button
- Gallery: pending · Tests: pending
- Used in: — (today.tsx not yet migrated)

### DataTable (DataTable, DataTableToolbar, DataTablePagination, createSelectionColumn, createColumnHelper)
- Source: project (TanStack Table v8 headless, rendered with `ui/Table`; the window of rows is our own hook `use-fixed-rows.ts`, plain React: fixed row height, overscan, ResizeObserver, a passive scroll listener, `scrollToIndex` with the least movement; it replaced @tanstack/react-virtual on 2026-12-26, M16-19)
- URL: n/a · Version / date pulled: 2026-10-25
- Licence: MIT (@tanstack/react-table 8.21.3; checked 2026-10-25); `use-fixed-rows.ts` is project code
- Dependencies added: @tanstack/react-table ^8.21.3 (v9 deliberately not used: new API, no stable docs yet); @tanstack/react-virtual was removed in M16-19 · Bundle cost: not yet measured (run `test:size`)
- Adaptations: sort headers are buttons with `aria-sort` and a screen-reader hint; checkbox column for single and bulk select (`getRowId` keeps selection stable); bulk-action bar only while rows are selected, in a polite live region; column-visibility menu (keeps at least one column); `filters` slot; client or server paging with page-size select; skeleton rows in the final layout (`aria-busy`); `EmptyState` when no rows; spacer-row virtualisation inside a real `<table>`; roving-tabindex keyboard (Arrow/Home/End/PageUp/PageDown move, Enter opens, Space selects); `meta.align: 'end'` for numbers; tokens and logical properties only; strings through Lingui
- Gallery: pending · Tests: pending
- Used in: —

### Record-screen helpers (M1-18b)
- Source: project (composed from the components above; no new primitive, no new dependency) · Date: 2026-11-11
- Licence: project code
- `src/records/load-more-table.tsx`: `LoadMoreTable` (DataTable around `useCursorList`: real `<Link>` per row via `RowLink`, Enter or click on the row opens the record, "Load more" with a pending state, polite "N loaded" count, failed-load alert; client-side sort of the loaded rows only), `LoadMoreFooter`
- `src/records/display.tsx`: `FieldList` (omitted = not drawn, null = "Not recorded"), `StatusBadge` (API status words to badge variant plus text), `EmptyPlace`, `ListHeader`, `RelatedList` (a record's tab: linked rows in a section)
- `src/records/filters.tsx`: `FilterSelect` (visible label, "all" choice that sends nothing, kept in memory, placed outside `RecordList` so a filter can always be undone), `OUTCOMES`, `outcomeWord`
- `src/records/lookups.ts` (`useLocations`, `useInquiryStages`), `src/records/contact-name.ts` (`useContactName`: one read for a name shown as a link on another record), `src/lib/format.ts` (dates and money in the Location time zone), `src/lib/code-label.ts` (readable words for free-form codes)
- DataTable change: new prop `showPagination` (default true) so a list loaded in steps does not show a made-up "1-40 of 40"
- Tests: `tests/records-contacts.spec.ts`, `records-companies.spec.ts`, `records-leads.spec.ts`, `records-deals.spec.ts`, `records-activities.spec.ts` (Playwright, with axe in light, dark and right-to-left); `src/lib/*.test.ts`, `src/nav/screens.test.ts`
- Used in: `src/screens/{contact,company,lead,deal,activity}/*`

### Record forms (M1-18c1)
- Source: project (built on the registered Sheet, Select, RadioGroup, Input, Button, Skeleton and FormPattern; nothing new imported)
- Licence: project code
- Bundle cost: the form chunks (Contact form 6.1, Company form 1.1, form-sheet 1.5, the two actions files 2.8, about 10 kB gzip together) load only when a sheet opens; the entry chunk is unchanged by this code; real first load (entry plus the chunks it imports) 209.7 kB gzip against 208 kB at the start of M1-18c1
- `src/records/form-sheet.tsx`: `FormSheet` (the side sheet every record form opens in: no route, a click outside does not close it, Escape and Cancel do, the lazy form is mounted only while open, a skeleton sized to the form while its chunk loads; it uses `SheetContent` with `isOpen` and `onOpenChange` and no DialogTrigger, which avoided a "PressResponder without a pressable child" warning) and `SheetForm` (one summary for what is not tied to a field with the Reload button after a 412, the fields, and the actions whose main button names the exact action; disabled while sending; focus goes to the first invalid field)
- `src/records/form-fields.tsx`: `SelectField` (labelled select whose server error sits under it, through `useFieldError`), `FieldErrorText`, `NONE`
- `src/records/write.ts` + `write-rules.ts`: `useWrite` (one submit path: Idempotency-Key per submit, kept only for an identical re-send after an unknown outcome; If-Match on an edit; errors in words; records re-read after a save; one request on a double press) and its pure rules
- `src/records/read.ts`: `readRecord` (the record, the survivor of a merge, and the ETag); `useRecord` returns them
- `src/screens/{company,contact}/{form,actions}.tsx`: the Company and Contact forms (lazy chunks), "New", "Edit", Archive and Restore
- Native `<input type="date">` is used for the date of birth (sends YYYY-MM-DD, no time zone; avoids the date-picker's bundle cost); `index.css` sets its `color-scheme` from the theme
- Tests: `src/records/{read,write-rules}.test.ts`, `src/api/errors.test.ts`; `tests/forms-companies.spec.ts`, `tests/forms-contacts.spec.ts` (every submit asserts the request sent; axe in light, dark and right-to-left)
- Used in: `src/screens/company/*`, `src/screens/contact/*`
- Named gaps (API): no list of languages (a short built-in list is used; an existing value outside it is kept), no staff list (no assignee field), no custom-field definitions (custom fields are not in the forms and never sent), no contact-point edit routes

### Status actions, confirm dialog and the Lead, Deal and Activity forms (M1-18c2)
- Source: project (built on the registered Dialog, Sheet, Select, RadioGroup, Input, Textarea, Button and FormPattern; nothing new imported)
- Licence: project code
- Bundle cost: all lazy (the forms and the dialog load when a route's chunk or a sheet opens); the entry chunk grew 0.1 kB (159.5 to 159.7 of 170); all JavaScript 295.5 to 319.0 of 350 kB gzip for the link form, confirm dialog, five forms and their buttons together; real first load 210.0 kB
- `src/records/confirm-dialog.tsx`: `ConfirmDialog` (the ONE confirm: unlink a company, close a deal, cancel an activity; rule in `docs/ui/DESIGN_SYSTEM.md`, "Confirming an action"): an `alertdialog`, Cancel has the initial focus, Escape and Cancel send nothing and do nothing while sending, the pending main button keeps focus, a refusal is shown in the dialog and takes focus, Close only after 410 or a merge, `children` for the choices the action needs, a fallback focus target when the opener is gone
- `src/records/merged-link.tsx`: `mergedContactLink` (after 409 record_merged the link to the contact it was merged into, the same words as the Contact form; shown by the forms and the unlink dialog)
- `src/records/focus.ts`: `useFallbackFocus` (after a dialog or sheet closes and its opener was replaced, focus goes to a named button, never the page)
- `src/records/action.tsx`: `useRecordAction` (an action that runs at once and is not confirmed: reopen a deal or an activity; refusal message under the header, focus on it, Reload after a 412)
- `src/records/write.ts`: new options `precondition: 'none'` (an action on a record that takes no If-Match), `also` (other query keys read again after a save), and `reset()`; a 400 that says the record is in the wrong state (task not open, deal already open) re-reads the record like a 409
- `src/records/status-rules.ts`, `role-code.ts`, `currency.ts` (pure, unit tested): the stage move and deal close bodies, a Company link role as a code, the starting currency (a small built-in country map: a Location has no currency)
- `src/lib/format.ts`: `parseMoneyInput`, `moneyInputValue`, `currencyDigits` (money typed in major units, sent as integer minor units by string work, never a float), `zonedInputToInstant`, `instantToZonedInput`, `zoneLabel` (a due time typed on the Location's clock)
- `src/records/lookups.ts`: `useLostReasons` (moved here, one cache entry for lost reasons) and `useSources`
- `src/components/ui/select.tsx`: an invalid select now shows the red border (through the wrapper's `data-invalid`, which the button never had) and every focus shows the ring, as a text field does, so focus moved there after a refusal is visible
- `src/records/display.tsx`: `RelatedList` takes `action` (beside the heading) and `rowAction` (a button after each row, beside the link)
- `src/screens/{lead,deal,activity}/{form,actions}.tsx`, `lead/stage-form.tsx`, `activity/complete-form.tsx`, `contact/link-form.tsx` and `contact/companies.tsx`: the forms (lazy chunks) and the buttons
- Tests: `src/records/{status-rules,role-code,currency,write-rules}.test.ts`, `src/lib/format.test.ts`, `src/api/errors.test.ts`; `tests/forms-leads.spec.ts`, `forms-deals.spec.ts`, `forms-activities.spec.ts`, `forms-company-links.spec.ts` (every write asserts method, path, If-Match on a PATCH only, a UUID Idempotency-Key, X-CSRF-Token and the exact body)
- Used in: `src/screens/{lead,deal,activity,contact}/*`
- Named gaps (API): no referrer pick on a new lead (its own route; the list of referrers has no name to show), no staff list (no assignee), no custom-field definitions, no list of activity types (`type_code` is left at its default `manual`), no deal lost-reason list of its own (the tenant's lost reasons are offered, by their key), no search (a company is picked from the paged list)

### SegmentedControl and the Calendar (M2-10)
- Source: project (React Aria base: `ToggleButtonGroup` and `ToggleButton` of react-aria-components 1.22.1, already a dependency; nothing new imported, no calendar library: PADR-070 item 10, FullCalendar's resource views are paid)
- Licence: project code (Apache-2.0 base)
- Dependencies added: none (no new package) · Bundle cost: the calendar is one lazy chunk of 11.0 kB gzip (`screens/calendar/routes.ts`), loaded only when the Calendar opens; all JavaScript 361.1 to 372.7 kB of 380, entry 167.9 to 168.3 of 170
- `src/components/ui/segmented-control.tsx`: `SegmentedControl`, `SegmentedItem` (one choice of a few, always one selected, radio-group keyboard use: Day | Week); height follows `--row-height`
- The date field is the native `<input type="date">` through the registered `Input` (as the record forms do), NOT the React Aria `DatePicker`: the React Aria date picker and calendar add about 50 kB gzip, which breaks the 380 kB budget (measured: 417.7 kB with it, 372.7 kB without). The browser's own picker is keyboard and screen-reader accessible and follows the page language
- Words and state: the booking record word is in the core catalogue (`src/nav/entities.ts`, key `booking`; read through `labels.ts`; the tenant words page does not offer it yet). The Location a person chose is one in-memory store, `src/records/location-choice.ts` (cleared with the rest of the client state); the top-bar Location button stays information only
- `src/index.css` (changed): eight service colours `--color-svc-1..8` (light in `:root`, dark in both dark blocks). Colours are assigned by the position of the service id in the sorted list modulo 8, so up to eight services never share one. A block is a tint of the colour with ink text and the service name always written: colour never carries the meaning alone
- `src/screens/calendar/`: `calendar-math.ts` (pure: local days and weeks on the Location's clock, lanes for overlaps, the time axis, colour index; unit tested incl. a clock-change day in Europe/London and Asia/Dubai, Asia/Kolkata), `grid.tsx` (time axis, columns, closed days, now line, skeleton), `booking-block.tsx` (a real button; mouse and pen drag through `useMove`, see below), `booking-sheet.tsx` (detail, with the Move button for a booked booking), `data.ts` (queries), `screen.tsx`, `words.ts`, `time-text.ts`, `clock.ts` (the one source of "now")
- Gallery: `/_gallery` (Segmented control) · Tests: `src/screens/calendar/calendar-math.test.ts`; `tests/calendar.spec.ts` (day, week, states, keyboard, sheet, privacy and network, axe in light, dark and right-to-left)
- Used in: `src/screens/calendar/*`

### Moving a booking: drag and the Move dialog (M2-11, part A)
- Source: project code on the same React Aria family (Apache-2.0, `react-aria` 3.53.1 package.json, checked 2026-11-14). One new dependency, `react-aria` pinned exactly at 3.53.1 (the version `react-aria-components` 1.22.1 already installs; the lock file gains one line). Only `useMove` is imported (`react-aria/useMove`); NOT `useDrag`/`useDrop` (measured +22 kB gzip)
- Bundle cost (gzip): the calendar chunk 11.9 to 17.2 kB; all JavaScript 373.94 to 379.99 kB (limit raised by the owner to 395 kB on 2026-11-14; entry 168.29 to 168.34 of 170); `useMove` itself about 0.6 kB. About 15 kB are left for M2-12 and later
- `src/screens/calendar/drag.ts` (the gesture: mouse and pen only, 4 px before a press becomes a drag, target found by hit-testing `data-column-key` so right-to-left needs no x-maths, edge auto-scroll, Escape and a cancelled pointer stop it), `move-dialog.tsx` ("Move to..." for the keyboard and single-pointer: a date field, a Start time list of the step times over the hours shown, free times as buttons, the Location's time zone when it is not the viewer's; WCAG 2.2 2.5.7), `reschedule.ts` (the one write: POST `/v1/bookings/{id}/reschedule`, body exactly `{starts_at}`), `refusal.ts` (words that need the booking word), `calendar-math.ts` (snapping, drop target, edge scroll, free starts: unit tested)
- `useMove`'s own key handler is NOT used: it would swallow the arrow keys the scrolling grid needs. Touch does not drag (it must scroll the grid); pen may drag but is UNTESTED (a pen on a tablet may pan the grid instead); the Move dialog is the way. A drag that loses its pointer-up (window blur, context menu, hidden tab) is cancelled for good
- Tests: `tests/calendar-move.spec.ts` (drag in day and week view, right-to-left, refusals on the page, the dialog by keyboard, refusals in the dialog, axe in light, dark and right-to-left)

### Book appointment from a Lead (M2-11, part B)
- Source: project code on components already in this register (Sheet through `FormSheet`/`SheetForm`, Select, Field, Input, Textarea, Button, Toast); no new dependency and no new `components/ui` file. Licence: Apache-2.0 (react-aria-components, as above)
- Bundle cost (gzip), measured against a copy of the same tree with only these changes reverted: the sheet is a lazy chunk loaded when "Book appointment" is pressed: `book-form` 5.2 kB, plus 3.4 kB for the calendar's reads and time helpers, which now sit in a chunk shared by the Calendar and the sheet (the calendar's own chunk is 2.8 kB smaller), and +0.5 kB in the Lead's actions chunk: all JavaScript +6.3 kB net; entry +0.01 kB (the preload table in the entry names the new chunk files). The page's warning Banner is NOT reused: exporting it from the entry chunk measured +0.14 kB of first load, so the sheet repeats its look in a small local box
- `src/screens/lead/book-form.tsx` (the sheet: service, resource, date with its long form, free times; then `POST /v1/bookings`, `GET /v1/bookings/{id}`, `POST /v1/inquiries/{id}/attendee-links`; "Booked, but not linked to this lead yet" with Retry, the booking-stands notices (no permission, a different person, already linked, the Lead gone), the overbook reason, the other-system notice on open, the read-only "It may have been booked" state), `book-flow.ts` (pure and unit tested: the bodies, finding the Lead's person on the booking, the words of every refusal), `book-pending.ts` (a booking made from a Lead whose link is not done, by Lead id, in memory only, cleared with the client state: closing the sheet cannot make a second booking), `book-words.ts` (the button, title and confirmation words from the catalogue message `entity.booking.appointment`), `actions.tsx` (the button; lazy import)
- `records/form-sheet.tsx` (changed): `SheetForm` takes an optional `cancelLabel` ("Close" once something was already done); nothing else changes. `calendar/screen.tsx` (one change, allowed by the owner's brief): the first day shown is read once from the navigation state (`{date}`), never from the address
- Reuses `calendar/data.ts` (`useServices`, `useResources`, `useFreeStarts`), `calendar/time-text.ts`, `calendar/calendar-math.ts` and `records/location-choice.ts`; imports nothing else from the calendar
- Known gap: the Lead page shows no linked booking (there is no field or view for it)
- Tests: `tests/lead-book.spec.ts` (the three calls in order with one Idempotency-Key each and the exact bodies, no slot hold, link failure and Retry, close and reopen, an unknown outcome, no permission to link, mismatch and already linked, overbook with a new key, overbook 403, erased and merged contact, other system on open, the day in the Calendar, keyboard only, axe in light, dark and right-to-left for eight states), `src/screens/lead/book-flow.test.ts`

### People on a group booking: row actions, Add person, overbook prompt, cancel form (M2-12)
- Source: project code on the existing primitives (React Aria `ListBox` for the picker list, the registered `Button`, `Field`, `Input`, `Textarea`, `DialogContent`, `Badge`, `FormErrorSummary`); no new package and no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components, as above)
- Dependencies added: none · Bundle cost (gzip): the calendar chunk (`screen-*.js`, the one holding `calendar.people.*`) 14,568 to 18,684 bytes (first round 18,057: rows, rules and the action write about 1.6 kB, Add person with the overbook step about 1.2 kB, the cancel form about 0.4 kB; the review fixes added about 0.6 kB); all JavaScript 386.44 to 390.31 kB of 395 (the 386.44 start already held the other builder's Lead booking sheet), which is over the 2.5 to 3 kB allowance; entry 168.38 to 168.32 of 170 (not touched)
- `src/screens/calendar/`: `people.tsx` (the People section: a row per person with the actions of their status, Show all past ten, the refusal banner, focus and announcements), `attendee-rules.ts` (pure: which actions a status offers, the words of the refusals that need the booking word; unit tested), `attendee-writes.ts` (the three writes through `records/write.ts`, each keeping the refusal's code for the screen to branch on), `add-person-dialog.tsx` (the search picker, then the over-capacity step), `cancel-booking-dialog.tsx` (a form with a reason, not a confirm dialog; opened from the sheet footer's "Cancel booking" or from the last-person refusal), `focus-first.ts` (focus for a dialog that opens over the sheet, once its entering transition is over: `autoFocus` alone does not work there)
- M3-01 (changed): the picker searches through `POST /v1/search` (`contact-search.ts`: a hook with a 250 ms pause, the older request cancelled by an AbortController, an answer for older text dropped, "Show more" by `next_cursor`; `search-term.ts`: pure, unit tested, a letter means a name search of 2+ characters, otherwise a phone search of 6+ digits; the text is in the request body only, never in an address, a query key, a title, storage or a log, so it does not use TanStack Query). `api/client.ts`: `/v1/search` takes no Idempotency-Key (a read that uses POST). No new package, no new component file. Each result carries `phone_last4` and `date_of_birth` (the API sends them with the name), shown as a second line "ending 4567 · Jan 2, 1985" in the booking's Location format, so two people with one name can be told apart; a result with no name is called by that line, one with nothing is not selectable. The status line is mounted in every state, older rows stay dimmed (and `inert`) while newer text is searched, and "more to show" picks its plural form with `Intl.PluralRules`
- Tests: `tests/calendar-people.spec.ts` (state-aware buttons, one POST per action with no body and a key, double press, focus, refusals, picker search (debounce, hint, phone, stale answers, empty, error and retry, Show more), duplicate, full session and overbook with a new key, 403, read-only cancelled booking, Unite 422, Show all, keyboard only with and without reduced motion, axe in light, dark and right-to-left for the sheet, picker, overbook prompt and cancel form); `src/screens/calendar/attendee-rules.test.ts`
- Used in: `src/screens/calendar/booking-sheet.tsx`

### Needs attention queue, sync badge, confirm for attended and no-show (M3-13)
- Source: project code on the existing primitives (React Aria `Tabs`, `SegmentedControl`, `Select`, the registered `Button`, `Badge`, `Icon`, `ConfirmDialog`, `RecordList`, `LoadMoreFooter`, `SettingsPage`); no new package and no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components, as above)
- Dependencies added: none · Bundle cost (gzip): see the M3-13 report (the page is its own lazy chunk, `attention-*.js`; the sync badge and the two confirm dialogs sit in the calendar chunk)
- `src/screens/settings/`: `attention.tsx` (the page: open and resolved, tabs with counts, Location filter, a row per item with only the actions that fit its kind, "Open in calendar", the confirm of "It is gone in Unite", focus after a resolve, the already-resolved note), `attention-rules.ts` (pure: tab of a kind, which resolutions fit which kind, due and overdue; unit tested), `attention-data.ts` (the list by cursor under a key of state and a Location id; the resolve with one Idempotency-Key per row; one booking read for the calendar day), `attention-words.ts` (what happened per kind, buttons, resolved words, the confirm text; record words as placeholders)
- `src/screens/calendar/`: `sync-state.ts` (pure: which of the four states shows, the words and help; unit tested), `sync-badge.tsx` (the badge of the sheet and the icon of a block); `people.tsx` now asks first for Mark attended and Mark no-show through the shared `ConfirmDialog`
- Nav: `Settings > Integrations > Needs attention` (`/settings/integrations/attention`, permission `integrations.view`)
- Tests: `tests/attention-queue.spec.ts` (both tenants: tabs and counts, actions per kind, each resolution's body, the confirm, 404 already done, refused, 403, error with retry, loading, empty, Open in calendar on the Location's own day, ids only in requests, cursor paging, keyboard, 390 px, axe in four schemes), `tests/support/attention.ts`; `tests/calendar.spec.ts` (sync badge on blocks and in the sheet, axe in four schemes); `tests/calendar-people.spec.ts` (the two confirms); unit tests `attention-rules.test.ts`, `sync-state.test.ts`
- Used in: `src/screens/settings/routes.ts`, `src/nav/config.ts`, `src/screens/calendar/booking-block.tsx`, `src/screens/calendar/booking-sheet.tsx`, `src/screens/calendar/screen.tsx`

---

## Libraries (not components)

### API client and data cache (UI0-09)
- Source: npm · Date pulled: 2026-11-02
- Licence: MIT (openapi-fetch 0.17.0, @tanstack/react-query 5.105.1; checked on the npm registry 2026-11-02)
- Dependencies added: openapi-fetch 0.17.0, @tanstack/react-query 5.105.1 (exact versions) · Bundle cost: JS
  185.53 → 208.55 kB gzip for the whole app with the sign-in screen (budget 250 kB)
- Use: `src/api/` only — one client (`api()`), `unwrap`, TanStack Query defaults (`query.ts`), memory only (no persister)

### Service worker (UI0-09)
- Source: npm · Date pulled: 2026-11-02
- Licence: MIT (vite-plugin-pwa 2.0.0, workbox-build and workbox-precaching 7.4.1; checked 2026-11-02)
- Dependencies added: vite-plugin-pwa 2.0.0 (dev, exact) · Bundle cost: none in the app bundle (registered by hand
  in `src/pwa.ts`); `sw.js` plus the workbox runtime are served separately. Precache: 29 files, about 1.59 MB, mostly
  font subsets (follow-up: precache only the subsets the supported locales need)
- Audit: adds 6 moderate and 2 low advisories in build-time tools only (workbox-build, ejs, glob); the gate
  (`--audit-level=high`) passes; nothing flagged ships to the browser
- Config: `vite.config.ts` — precache the build output, no runtime caching, `/v1` and health routes never served
  from the cache, update offered with a Reload notice (`src/sw-update.ts`)

### Passkeys in the browser (M10-04c)
- Source: npm · Date pulled: 2026-12-13
- Licence: MIT (@simplewebauthn/browser 14.2.0; checked in the package's own `package.json` and LICENSE.md)
- Dependencies added: @simplewebauthn/browser 14.2.0 (exact, no sub-dependencies; the server half is the separate
  `@simplewebauthn/server` already in the API) · Bundle cost: the app's main chunk is 141.4 kB gzip after the change
  (limit 170 kB)
- Use: `src/records/second-factor.ts` only (`startRegistration`, `startAuthentication`, `browserSupportsWebAuthn`);
  it talks to the browser's own `navigator.credentials`, makes no network request of its own, and keeps nothing in
  storage

## Unite page: When to sync (M3-19)

- `src/screens/settings/unite-schedule.tsx` (the "When to sync" section of one Unite connection: three modes as a `RadioGroup` with a one-line explanation each, up to eight times as plain 24 hour text fields with Add and Remove, seven weekday `Checkbox`es in a React Aria `CheckboxGroup` (Monday first, as the calendar), Save, the last and next sync, and Sync now; `syncLine` is also the one-line "how it syncs" on the list card). Pure rules (parse and sort times, checks, request body, summary shape, refusal codes) are in `unite-rules.ts`, unit tested in `unite-rules.test.ts`; the two calls are in `unite-data.ts`.
- Source: project code on the existing primitives (`RadioGroup`, `Checkbox`, `Input`, `Button`, `Badge`, `RecordSection`, `FormErrorSummary`, React Aria `CheckboxGroup` and `TextField`); no new package and no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components, as above)
- Dependencies added: none · Bundle cost (gzip): about 4.5 kB in the lazy Unite chunks (`unite-*.js` 8.0 to 11.8 kB, `unite-parts-*.js` 2.2 to 2.9 kB) and about 5.2 kB over all JavaScript chunks (418.6 kB in total against the 420 kB budget; the rest is React Aria's `CheckboxGroup` and the new `lib/format.ts` helpers). Measured with two production builds, with and without the panel
- Also in this change: weekday names, list-in-words and the zone name and offset are in `lib/format.ts` (`weekdayName`, `listWords`, `zoneCity`, `zoneOffset`, unit tested); Sync now is disabled with its reason (paused, sign-in refused, turned off, no Location) tied to the button; the panel says when a schedule makes the CRM's copy older, names the time zone of the bound Locations, and shows "Not saved yet" while the form differs from the saved schedule
- Also in this change: `EnvironmentBadge` is neutral (outline, Building2 or FlaskConical) so a healthy Production connection does not read as a warning; the create sheet words the Sandbox note as the Environment select's description and cautions while Production is chosen; the first token is labelled "First token (optional)".
- Tests: `tests/settings-unite.spec.ts` (both tenants: defaults, set times and days, manual, Sync now and its three refusals, 403, loading, unhealthy, checks in the form, at most eight times and focus, server refusals on their fields, keyboard path, busy state, axe in four schemes, 390 px), `tests/support/unite.ts`

## Top bar: Contact search box (M8-10)

- `src/components/layout/contact-search-box.tsx` (a search field in the top bar: type 2+ characters of a name or 6+ digits of a phone, see who matches with the date of birth and the last four digits of the phone, open the Contact with the arrow keys and Enter or a click). It calls `POST /v1/search` through the existing hook `useContactSearch` (`screens/calendar/contact-search.ts`: debounce, abort of older requests) and words each row with `records/found-text.ts` (shared with the Add person dialog). It is a plain WAI-ARIA combobox with a listbox popup written in React (no library): React Aria's ComboBox was not used because it adds about 11 kB (gzip) to a JavaScript budget that has no room for it. The text typed is kept in component state only (no query key, no storage, no URL) and is emptied by `registerClearable` on logout, tenant switch and lock-and-switch, and after a record is opened.
- Source: project code. Licence: project code (no new package, no 21st.dev component).
- Dependencies added: none. Bundle cost (gzip): about 2.6 kB in its own lazy chunk (`contact-search-box-*.js`) plus a small shared chunk that now holds the search hook, `classify` and the row wording (moved out of the Calendar chunk). Measured with production builds: all JavaScript 417.23 kB before and 420.78 kB after (budget 420 kB: over by 0.78 kB, an open decision, see the M8-10 report); entry chunk 169.82 kB before and 169.98 kB after (budget 170 kB).
- Also in this change: the command palette button is now a compact icon button (its shortcut shows from `sm`, its words from `lg`), and below `sm` the tenant name is hidden and a Location name is cut at 3.5rem, so the box has room at 320 px.
- Tests: `tests/top-bar-search.spec.ts` (what is sent, name and phone, short text, keyboard, click, no match, more matches, searching, 403, failure and retry with Enter, offline, no search text in the address, title, storage or any request address, no third-party request, 320 px, axe in light, dark and right-to-left).

## Shared inbox and quick booking from a Conversation (M4-09)

- `src/screens/conversation/` (a lazy route, `routes.ts` registered in `nav/routes.tsx`): `screen.tsx` (the two panes, offline line, not-permitted state; one pane at a time below `md` with a back control), `list.tsx` (the five filter tabs in a React Aria `Tabs` with manual activation, one `<button>` per conversation, Load more), `thread.tsx` (header with assignment and Resolve or Reopen, the 24-hour window line, the held banner, First contact, messages oldest on top, the composer), `template-dialog.tsx` (a `Dialog` with a `RadioGroup` of the sendable templates), `pick-patient-dialog.tsx` (a `Dialog` with the Calendar's contact search and a single-select `ListBox`), `book-visit.tsx` (a `FormSheet` around the Lead flow's booking form in its new `contact` mode), `data.ts` (the reads, keys of ids and categories only) and `words.ts` (refusals in words, delivery state, time left).
- Source: project code on the existing primitives (`Tabs`, `Dialog`, `RadioGroup`, `DropdownMenu`, `Textarea`, `Field`, `Input`, `Badge`, `Button`, `EmptyState`, `Skeleton`, `Spinner`, `FormErrorSummary`, `ErrorState`, `FormSheet`, React Aria `ListBox`). The status lines (window, held, offline) repeat the look of the page's `Banner`, which is not exported: exporting it from `states.tsx` would put it in the first load. No new package, no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components, as above).
- Dependencies added: none. Native `<dialog>` was not used: the project has one primitive base (React Aria `Modal`), which gives the same focus containment, Escape and focus return.
- Also in this change: `lead/book-form.tsx` takes `mode="contact"` (quick booking for a Contact: the same choices and the one POST /v1/bookings, no attendee link and no pending booking); the Lead flow is unchanged (`tests/lead-book.spec.ts` passes).
- Privacy: the chosen conversation, the draft and the name of the chosen row are React state; the address is always `/inbox`; query keys hold ids, filters and the words `conversations` and `members`; the session's `membership_id` is read through the query cache (`['conversations','me']`), so `clearClientState` empties it with the rest, and the screen draws nothing once the session is cleared.
- Bundle cost (gzip, production builds before and after): all JavaScript 427.23 kB to 445.60 kB (+18.37 kB; the inbox's own lazy chunks are 12.95 kB: screen 8.3, pick patient 2.3, template 1.4, booking wrapper 0.9; the rest is shared React Aria code that the bundler moved into shared chunks). The entry file `index-*.js` reads 170.19 kB before and 137.46 kB after, but that is the bundler moving shared code into chunks the entry imports at once: the entry plus its static imports (the real first load) is 219.57 kB before and 223.06 kB after (+3.49 kB). Over the 420 kB budget by 25.6 kB (it was 7.23 kB): the limit or a cut is the owner's decision.
- Tests: `tests/inbox.spec.ts` and `tests/inbox-a11y.spec.ts` (written first), `tests/support/inbox.ts`, `tests/support/synthetic.ts`.

## Lead forms page: Meta Pages (M5-09)

- `src/screens/settings/lead-forms-meta.tsx` (the Meta Pages section: the connected Pages, each with a health badge and banner, the last successful check, the default Location, and Reconnect, Pause or Resume, Remove and Default Location buttons; the confirm dialog of remove (pause and resume are undoable, so they do not ask first); once a sheet or dialog has finished closing, focus that fell to the page goes to the waiting line while a request runs, then back to a button of the row when it ends (after a remove, to the section's heading; after a connect from the empty state, to the new Page's name); a line "waiting for Meta" while a request runs (announced through one live region of the section), a dismissible notice when one fails or is still open, and a notice that cannot be dismissed when Meta did not confirm a remove (the list shows live Pages only, so it is the only place that is said)), `lead-forms-meta-forms.tsx` (the connect and reconnect sheets with a write-only password field for the access token, and the default Location sheet), `lead-forms-meta-data.ts` (the reads and the writes, one Idempotency-Key per submit; the one-Page read carries the ETag for If-Match; the request is asked about every 1.5 seconds for at most two minutes), `lead-forms-meta-rules.ts` (pure: field checks, health kind and its priority, which actions a status allows, the polling rule, the known error codes; unit tested), `lead-forms-meta-words.ts` (every string, with relative imports only so a plain-node test loads it; a code is never shown, an unknown code gets one general line).
- Source: project code on the existing primitives (`ConfirmDialog`, `FormSheet`, `SheetForm`, `SelectField`, `FormField`, `Input`, `Button`, `Badge`, `Spinner`, `EmptyPlace`, `RecordProblem`, `LoadingState`, the toast); no new package and no 21st.dev component. Licence: project code.
- Dependencies added: none. Bundle cost (gzip, production builds before and after): the entry chunk is unchanged in size (450.16 kB raw; 139.90 to 139.91 kB gzip, the difference is the new file hash in its import list), the lazy `lead-forms-*.js` chunk 11.9 kB to 18.2 kB, all JavaScript chunks 483.2 kB against the 550 kB budget.
- Privacy: the access token is typed into a password field (autocomplete off, no spell check), sent once in the request body and cleared from the form as soon as the send ends, whatever the answer; it is not in the address, storage, a query key, the page title or an error, and is never shown back. A request id and a Page name are React state only. Query keys hold ids and the words `lead-forms-meta` only.
- Tests: `tests/lead-forms-meta.spec.ts` (list, every health kind, empty, error, 403, loading, connect and its checks, every failure code and an unknown one, a request still open, pause, resume, reconnect, remove and a remove Meta did not confirm, the default Location with If-Match, 412 and Reload), `tests/lead-forms-meta-a11y.spec.ts` (axe in light, dark and right-to-left with every state, sheet and dialog, keyboard, phone width, network and privacy), `src/screens/settings/lead-forms-meta-rules.test.ts` (24 unit tests), `tests/support/lead-forms.ts` (the stateful Meta mock).

## Reports screen: funnel, funnel by source, drill-down (M7-13)

- `src/screens/reports/`: `report.tsx` (the `/reports` screen and its month range), `funnel.tsx`, `by-source.tsx` (Activity | Cohort), `drill.tsx` (the records behind a count in a side sheet), `parts.tsx` (the designed states of one section, the scrollable table region, the "Updating" marker), `data.ts` (queries), `range.ts` and `rows.ts` (pure: month range rules, what a row carries, grouping by Location), `words.ts`, `routes.ts` (the one lazy line, spread into `SCREENS`). No new component under `src/components/`.
- Source: project code on the existing pieces (`DashboardSection`, `Table*`, `SegmentedControl`, `SheetContent`, `Input` as a native `<input type="month">`, `Badge`, `LoadingState`, `ErrorState`, `NotPermittedState`, `EmptyPlace`, `LoadMoreFooter`, `RowLink`). Licence: project code. Dependencies added: none.
- Bundle cost (gzip, production build): the screen is one lazy chunk of 5.50 kB (build output); entry chunk 139.99 kB in the build output (138.45 kB as size-limit measures it, against 170), all JavaScript 490.02 kB by size-limit (against 550). The entry chunk is unchanged apart from the one route-table import.
- Rules kept: a section that is refused (403) or fails says so in its own place and the others still draw; a count above zero is a button that opens the Inquiry list of that cell (`GET /v1/reports/funnel/cells`, the same record rules as the Leads list); rows are copied field by field (`rows.ts`), so a `revenue` key in an answer never reaches a component; the address holds `from` and `to` (first-of-month dates) and nothing else, and a value that is not a valid range is ignored; the Location name comes from the Locations lookup and an unknown id reads "Location not listed", never the id; the table scrolls inside a named, focusable region.
- Tests: `src/screens/reports/reports-rules.test.ts` (unit); `tests/reports.spec.ts` with `tests/support/reports.ts` (funnel table, source views, every state of a section, the drill-down sheet with focus return and Load more, the month range and what is sent, privacy, keyboard, axe in light, dark and right-to-left, phone width).
- Used in: `src/nav/routes.tsx` via `src/screens/reports/routes.ts`.

### Reports screen, further sections: outcomes, referral report, queues, workflow runs (M7-14)

- Same screen and the same lazy chunk (`report-*.js`); no new route. New files in `src/screens/reports/`: `outcomes.tsx`, `referrals.tsx` (month field, table per referrer, adjustment lines, "Close this month" with the project's `ConfirmDialog`), `queues.tsx` (a compact table: Queue, Waiting, Oldest, Open, in three groups), `workflows.tsx`, `rows-more.ts` (pure: what each answer carries, referrer numbering, queue order, groups and links, age, workflow grouping), `words-more.ts`, `isolated.tsx` (a sentence whose month names and number lists are wrapped in `<bdi>`, so they keep their own direction in right-to-left text), and small additions to `data.ts`, `range.ts` (the referral month rules) and `parts.tsx` (`ReportBody` takes an optional `empty` and `loading`). No new component under `src/components/`.
- One change outside the Reports folder: the Needs attention screen (`screens/settings/attention.tsx`) reads a fixed `?tab=` search param (its own tab ids only, anything else is the all tab; `tabFromParam` in `attention-rules.ts`) so a queue can link to its tab. No shared component changed.
- Source: project code on existing pieces (`DashboardSection`, `Table*`, `Input` as a native `<input type="month">`, `ConfirmDialog` and `useWrite` for the close, `Badge`, `toast`, `LoadingState`, `ErrorState`, `NotPermittedState`, `EmptyPlace`). Licence: project code. Dependencies added: none.
- Bundle cost (gzip, production build): the screen chunk grew from 5.50 kB to 11.15 kB; entry chunk 138.45 kB by size-limit (unchanged), all JavaScript see the M7-14 report (490.02 before; budget 550).
- Rules kept: every section loads, fails (with a retry) and is refused (403) on its own; rows are copied field by field, so a `revenue` key never reaches a component and no money is shown; referrers have no name in the answer and an id is never shown as a name, so they are numbered in the table ("Referrer 2"); a queue the answer leaves out, or one this version has no name for, is not drawn; a queue that cannot be counted says "Not available yet" in muted words and never shows a zero; a capped count says "At least n"; only the four Unite sync queues link (by queue key, never by the API path) to the Needs attention screen on their own tab, and the other six have no link yet; the address holds `from`, `to` and `month` (first-of-month dates) and an invalid value is ignored; the Close button is shown for a finished, open month to everyone who can read the report (the browser has no permissions source, so a 403 is shown in the dialog and the month stays open); closing sends one POST with an Idempotency-Key and the CSRF token and the report is read again.
- Tests: `src/screens/reports/reports-more-rules.test.ts` (unit); `tests/reports-more.spec.ts` (every state of each section, outcomes values, referral open/closed/running, the close dialog, queues, workflows, privacy and money, keyboard, axe in light, dark and right-to-left, phone width) with the mocks in `tests/support/reports.ts`.

### Team: invite someone, and the /invite page (M10-13b)

- New files: `src/screens/settings/team-invite.tsx` (the "Invite someone" sheet: e-mail, role rows, `POST /v1/memberships/invites`, then the member's ETag from `GET /v1/members`, then `PATCH /v1/members/{id}`), `src/screens/settings/team-role-rows.tsx` (the role rows now shared by the invite form and the role editor), `src/pages/invite.tsx` (the invite link page: token from the URL fragment, cleared at once, `POST /v1/auth/invite`, one "link not valid" state). Changed: `team.tsx`, `team-rules.ts` (`NO_PLACE`, `newRow`, the `place` problem), `api/client.ts`, `api/auth.ts` (`acceptInvite`), `router.tsx`, `main.tsx` (the invite page is outside the redirect to sign-in).
- Source: project code on existing pieces (`FormSheet`, `SheetForm`, `SelectField`, `FormField`, `Input`, `Button`, `toast`, `useWrite`). No new dependency, no licence to record.
- Bundle cost (gzip, production build): all JavaScript 557.51 kB of the 560 kB budget (2.49 kB headroom: the next UI task may need a budget decision); entry chunk 139.93 of 170 kB; CSS 13.59 of 50 kB. `FormErrorSummary` gained an optional `title` line (used by the invite page).
- Rules kept: a new role row has no place and neither form saves until every row has one (the row says so); the address and the token are never in the address bar, title, storage, a query key or a log; the invite form checks everything before the first request.
- Tests: `src/screens/settings/team-rules.test.ts` (unit); `tests/settings-team.spec.ts`, `tests/invite.spec.ts` (run at milestone close).

### Signup pages (M11-16 part C)

- New files: `src/pages/signup.tsx` (the `/signup` page: details, then the 6-digit code, then into the app), `src/pages/signup-rules.ts` (pure: what is missing, how each refusal is read, country names and sort, how long to wait), `src/api/signup.ts` (the three calls, on the generated types), `src/components/patterns/auth-link.ts` (the look of a text link on the public pages), `src/lib/use-seconds-left.ts` (the resend wait, taken out of the sign-in page and shared). Changed: `sign-in.tsx` (a link to `/signup`, the shared wait), `router.tsx` (the lazy route, redirect when signed in), `api/client.ts` (the two signup POSTs take no Idempotency-Key and a 401 on them is a refused code), `api/auth.ts` (`start` exported).
- Source: project code on existing pieces (`FormField`, `FormErrorSummary`, `SelectField`, `Input`, `Button`, `Spinner`, `ErrorState`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Bundle cost (gzip, production build): the page is one lazy chunk of 3.63 kB; room was made first by replacing sonner with the project's own toast (-8.7 kB). All JavaScript 555.90 of 560 kB; entry chunk 137.02 of 170 kB.
- Rules kept: the country names come from `Intl.DisplayNames` over the server's codes, so the client holds no country list; the hosting country is shown in words ("Your data is stored in ..."); the clinic name and the address live in the component's memory only between the two steps (not in the address, title, storage, a query key or a log) and are dropped on success; one answer for every bad code (the server does not say wrong, used or expired), so the message says all three and offers a new code; a rate limit says when to try again from Retry-After; a country the server no longer offers is refused on the field.
- Tests: `src/pages/signup-rules.test.ts` (unit, 12); `tests/signup.spec.ts` (3, run at the milestone close).

### Announcer (M11-16f)

- New file: `src/components/patterns/announcer.tsx` (`useAnnouncer()`: `announce(message)` and the `region` element to place once in the page). A polite live region that is in the page from the first render and is hidden from sight only (`sr-only`); it is emptied before each message, so the same message twice in a row is announced twice.
- Used by `src/pages/sign-in.tsx` and `src/pages/signup.tsx`: a refused or empty code submitted with Enter leaves the focus in the Code input, so nothing else would be read; a button press moves the focus to the input, which reads its own error, so that case is not announced a second time.
- Also changed: `SelectField` takes `isRequired` (a hidden "Required" text tied to the select with aria-describedby; the trigger is a button, which has no `required` of its own), used for the Country select on signup; the toast keeps a held notice in view (see Toast).
- Source: project code. Licence: project code. Dependencies added: none. Bundle cost: under 0.3 kB gzip.
- Tests: `tests/session.spec.ts` and `tests/signup.spec.ts` (the announcement after Enter, focus after a resend); `toast-store.test.ts`.

### Settings > Developers: webhooks and API usage (M12-15)

- New files in `src/screens/settings/`: `webhooks.tsx` (route `/settings/developers/webhooks`: the list, the add sheet), `webhooks-detail.tsx` (one webhook, chosen by `?endpoint=<id>`: health, connection and keys, deliveries, the actions and their confirmations), `webhooks-form.tsx` (the add and edit sheet, the shown-once key panel, the record and change choices), `webhooks-parts.tsx` (`StateBadge`, `Note`, `CopyValue`, `Fact`), `webhooks-data.ts` (queries, writes, `useEndpointWrite` on `useWrite`), `webhooks-rules.ts` and `api-usage-rules.ts` (pure rules, unit tested), `webhooks-words.ts` (all words, through `t`), `api-usage.tsx` (route `/settings/developers/api-usage`: clients and one client's usage by `?client=<id>&days=`). Changed: `nav/config.ts` (the Developers group, two pages), `settings/routes.ts`.
- Source: project code on existing pieces (`SettingsPage`, `RecordSection`, `FormSheet`, `SheetForm`, `ConfirmDialog`, `DataTable`, `LoadMoreFooter`, `useCursorList`, `Select`, `Badge`, `Button`, `toast`, the state components). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Bundle cost (gzip, production build): about 19.9 kB in three lazy chunks (`webhooks` 10.7, shared parts 5.7, `api-usage` 3.5). All JavaScript 557.81 kB against the 560 kB limit (557.04 before the feature; one chunk group for small shared modules in `vite.config.ts` made room, and costs the start page about 7 kB of real first load). Entry chunk 91.36 of 170 kB; CSS 13.94 of 50 kB.
- Rules kept: the signing secret of a `v1` webhook and the public key of a `v2a` one live only in the state of the sheet or dialog that shows them (no query cache, address, storage or log) and are gone when it closes; the address of a webhook and the client's name are never in the page title or the web address (only ids, checked as ids); every state has a word and an icon, never colour alone; the second-factor refusal keeps what was typed and links to the Second factor page in a new tab; the 95th percentile is worded as the contract has it; a delivery shows its last attempt only; Add is disabled at the plan cap, which is read from `GET /v1/usage`; the server's answer decides every permission (a 403 shows the no-permission state).
- Shared pieces touched: `FormSheet` takes `escapeDisabled` (Escape does not close it while a key shown once is on screen) and `SheetContent` passes `isKeyboardDismissDisabled` through; `ScreenFrame` (`nav/frame.tsx`) turns the page crumb into the way back to the list, followed by a plain "Details" crumb, when the address holds `?endpoint=` or `?client=` (an id only, never a name).
- Tests: `src/screens/settings/webhooks-rules.test.ts`, `api-usage-rules.test.ts` (unit); `tests/settings-webhooks.spec.ts` (4 browser tests, run at the milestone close) with the mocks in `tests/support/webhooks.ts`.

### Settings > Developers > API clients: the client's panel, register, new key, roles (M12-25b, M12-25c)

- Files in `src/screens/settings/`: `clients-rules.ts` (the pasted-key check, the roles a client or a person may be offered, the rows of "Change roles", the key state, `isolate` for a date in a sentence), `clients-data.ts` (the reads and writes), `clients-key-field.tsx` (the public-key field and its words, shared), `clients-form.tsx` (the "Register client" sheet), `clients-key.tsx` ("New key"), `clients-roles.tsx` ("Give role" / "Change roles", on the Team screen's `RoleRows`), `clients-panel.tsx` (the client's id, key and roles at the top of its page, with the buttons and the two actions that remove access). `api-usage.tsx` has the Register button and the panel; `team-role-rows.tsx` leaves out the role made for programs.
- Source: project code on existing pieces (`SettingsPage`, `RecordSection`, `FormSheet`, `SheetForm`, `FormField`, `SelectField`, `RoleRows`, `ConfirmDialog`, `CopyValue`, `Note`, `Textarea`, `toast`). No new package and no 21st.dev component.
- Rules kept: a pasted key lives only in its sheet's state (no storage, address, title or log); a private key is refused before it is sent and the field is cleared; the client id and the thumbprint are not secret. A sheet that changes access needs a second factor verified in the last 10 minutes and says so; the two actions that remove access need none.
- Operator program: `tools/ops/register-client.mjs` stays for an operator who is asked to (`ACTION=new-key`, `ACTION=change-role`).
- Bundle cost (gzip, production build): all JavaScript 566.64 kB of the 570 kB limit (559.51 kB before M12-25c; the owner raised the limit from 560 kB on 2026-12-23); entry chunk 91.52 kB of 170 kB.
- Tests: `clients-rules.test.ts` (17, unit); `tests/settings-clients.spec.ts` (10 browser tests, run at the milestone close) with `tests/support/clients.ts`; `test/role-marks-client-register.test.ts` and `test/ops-register-client.test.ts` (backend).

## Side menu: work areas out of Settings (M16-07a)

- New file: `src/nav/legacy.ts` (`LEGACY_PATHS`, `legacyTarget()`: the old Settings addresses and where they lead, keeping the search parameters and the hash). `src/nav/routes.tsx` adds one `MovedPage` route per old address (`<Navigate replace>`, so Back works). Changed: `nav/config.ts` (new top entries Automations and Products in Main, Team and Developers in Admin; pages leave Settings), `screens/settings/routes.ts` (`movedRoutes` at the new addresses, the files stay).
- Addresses: `/automations/workflows`, `/automations/standard-messages`, `/products`, `/team/people`, `/team/roles`, `/team/field-visibility`, `/developers/webhooks`, `/developers/api-clients`.
- Icons (Lucide, ISC): `Workflow`, `Package`, `UserCog`, `CodeXml`. No new component and no new dependency; the sidebar draws the new entries like Integrations.
- Source: project code. Licence: project code. Dependencies added: none. Bundle cost: 0.5 kB gzip (all JavaScript 567.29 kB of 570 kB; 566.77 kB before).
- Tests: `src/nav/config.test.ts` (the new places, the old addresses, no page twice, permissions unchanged); three browser tests in `tests/nav.spec.ts`.
- Fix round 1: collapsed menu (`CollapsedGroup` in `components/layout/sidebar.tsx`, on the existing `DropdownMenu`, React Aria `Menu`/`Popover`; links wrapped in `Focusable` so the tooltip works); current link scrolled into view in the menu only; command palette shows "Entry, Page" and the entry's icon; the People heading; the tab title and `index.html` say "CRM Platform".

## Campaign report, "Qualified" switch and lead visit (M16-09, web part)

- New files in `src/screens/reports/`: `campaigns.tsx` (the section), `campaigns-data.ts` (the two reads, one automatic retry when busy), `campaigns-rules.ts` (the group to show, the left-out rows, busy and rebuilding answers). In `src/screens/lead/`: `visit.tsx` (the "Ad and website" section) and `visit-rules.ts` (which touches to draw, the five usual names). Changed: `reports/report.tsx` (one more section), `settings/stages.tsx` (a "Qualified" column and card switch, read from `qualified-stages`), `settings/choice-list.tsx` (an optional `note` under the table), `lead/detail.tsx` (one more section).
- Source: project code on existing pieces (`DashboardSection`, `TableRegion`, `Note`, `ReportBody`, `Select`, `Switch`, `RecordSection`, `FieldList`, `ErrorState`, `EmptyPlace`, `useWrite`). No new package, no 21st.dev component and no chart: the table says everything the numbers say. The table scrolls sideways in a named region with a sticky first column.
- Rules kept: a click id, visitor id, page or URL value is never in the report; the lead page shows only what the visit answer holds (no click id, no visitor id); the chosen grouping lives in the section's state, never in the address or storage; "qualified" is a dash with words, never 0, while no stage is marked; a refused visit read draws nothing, a failed one has its own retry; a stage mark saves at once with the stage's version and reads the reports again.
- Review repairs (2026-12-25): `useWrite` has one opt-in flag, `refreshOnConflict` (a 412 reads the resource's lists and the `also` keys again; used by the stage switch and by Retire on the choice lists). `ChoiceList` switches between table and cards by the list's own width (container query: `tableFrom: 'compact'` from 42rem, `'wide'` from 56rem; stages are `wide`, so beside the Settings menu on a 1280 px window they are cards). Left-out report rows are drawn only when they hold leads.
- Source: project code. Licence: project code. Dependencies added: none. Bundle cost (gzip, production build): all JavaScript 573.00 kB of 600 kB (569.34 kB before, so 3.7 kB); entry chunk 92.57 kB of 170 kB. The report loads with the Reports page, the visit with the lead page, the switch with the stages page; none of them is in the entry chunk.
- Tests: `campaigns-rules.test.ts` and `visit-rules.test.ts` (unit); `tests/campaign-report.spec.ts` (10 browser tests, run at the milestone close). `tests/support/synthetic.ts` answers `qualified-stages` and `visit` by default, and `tests/support/reports.ts` answers the groups with none, so older specs are not hit by the new reads.

## Tracking script and copied form code (M16-04b)

- New file: `apps/web/public/t/v1.js` (static, served as it is, not part of the app bundle; the service worker does not precache it: `globIgnores: ['t/**']` in `vite.config.ts`). `public/_headers` adds one hour of cache and `Cross-Origin-Resource-Policy: cross-origin` for `/t/*`. Plain JavaScript, no dependency, no build step; about 4 kB gzip.
- Changed: `screens/settings/lead-forms-rules.ts` (`embedSnippet(formKey, origin, websiteKey?)` reads the visit in a `try` and has the script line when a website key is given), `lead-forms-embed.tsx` (the text "is not switched on yet" is gone: the route is mounted in `compose.ts`).
- The staff app cannot read a website key before a route lists websites (M16-03b or M16-07), so the copied code has no script line yet; that criterion of M16-04 stays open.
- Source: project code. Licence: project code. Dependencies added: none. Bundle cost of the app: 0 (the script is outside `dist/assets`).
- Tests: `src/tracking-script.test.ts` (the script on a fake page), `lead-forms-rules.test.ts` (the copied code with and without the script).

## Automation builder (M16-08d, parts B2 and B3)

- Files in `src/screens/automations/` (the old editor in `screens/settings/automations-editor.tsx`, `automations-steps.ts` and its test are removed; the list page, the detail view, the data hooks and the run-history words moved here from `screens/settings/`):
  - pure, no screen: `model.ts` (read and write a definition without losing anything it does not know, ids never reused, limits, a copy standing alone, what the record type allows, what is missing, warnings), `paths.ts` (the text of a `{{lead.x}}` path), `notes.ts` (the server's check placed at its Setup and row), `lookups.ts` (the choices a row offers);
  - words: `words.ts` (builder), `step-words.ts` (steps, messages, tasks), `run-words.ts` (runs and their history);
  - screen: `builder.tsx` (loader, the lazy chunk), `builder-page.tsx` (head, saving, check, conflict, leaving, publish), `builder-parts.tsx` (start card, mistake list, conflict notice, confirm), `setup-tabs.tsx`, `setup-panel.tsx`, `row-card.tsx`, `step-card.tsx`, `condition-row.tsx`, `value-field.tsx` (the value of a field: typed, or a path typed by hand with a suggestion list (ARIA combobox: the focus stays in the field) or picked from the search), `entry.tsx` and `entry-rules.ts` (a typed value is kept as typed, read on every change, and only a text that reads reaches the automation; one that does not keeps its text and its sentence in the provider under row id and field, so a folded row or another tab does not lose it, says so beside it, marks the row and stops the save; `afterPointer` holds a sentence back while a press is going on), `read-only-view.tsx` (the same automation as sentences for a person who may only view), `refresh-failed.tsx` (a read that failed after the page was on the screen: kept page, one sentence, "Try again"; also on the facts view), `publish-dialog.tsx` (a controlled question: the page sends the publish with the version it shows); `lib/use-leave-guard.ts` (leave with unsaved work asks: the router blocker plus `beforeunload`; it reads the session at the moment of the move, so a session that ended is never held). `components/ui/command.tsx` takes a `placeholder`.
- Source: project code on existing pieces (`SettingsPage`, `RecordSection`, `RecordProblem`, `LoadingState`, `ConfirmDialog`, `FormSheet`, `SheetForm`, `SelectField`, `Field`, `Input`, `Checkbox`, `Tabs`, `DropdownMenu`, `Popover`, `Command`, `SegmentedControl`, `TemplateFields`, `useWrite`, `useAnnouncer`, `toast`). No new package and no 21st.dev component. Licence: project code (React Aria components and cmdk as already recorded above).
- Rules kept: the page is keyed on `generation` only and the draft has its own query key outside the automations invalidation, so a rename, a pause or a refetch never rebuilds the page and unsaved work is only given up by "Load the newest version"; a removed row can be put back ("Undo", the focus goes to the next row's head); the guard for leaving goes away with the session; Save and Publish stand in a sticky bar; every save and every publish sends `If-Match` (the version it read); a later read that fails keeps the page and says so quietly; the version comes from the answer of a save, a publish or a rename only (none: the page treats it as a conflict); times are on the clock of the business; a 412 or a 428 keeps what was typed and offers "Load the newest version" and "Keep my work and save over it", each after a question; leaving with unsaved work asks; what the screen does not know (keys, raw steps, old forms) is written back as it was; a path is stored with its braces and in small letters; no typed value, title or path goes into the address, the page title, storage or a log; people in lists are named by the route's label (sign-in e-mail only for those who may manage the team) and else by a short id; a warning never stops a save; a mistake is never shown by colour alone (icon, word, a note in the tab name for a screen reader); the tabs are buttons with `aria-selected` and scroll sideways on a phone; the move, copy, remove and add of a Setup or a row are announced and keep the focus.
- Record words come from the entity labels (`{lead}`, `{task}`, `{booking}`, `{contact}`), none written by hand (`records/words.test.ts`).
- Bundle cost (gzip, production build): the builder is one lazy chunk (`builder-*.js`); numbers in the task report. `components/patterns/states.tsx` now exports `Banner` and `Tone` (the builder's notices use the shared banner). The 'Automations' list chunk shrank as the editor left it.
- Tests: `model.test.ts`, `paths.test.ts`, `words.test.ts`, `notes.test.ts` (unit); `tests/settings-automation-builder.spec.ts` (18 browser tests, run at the milestone close; up to 18 because each one stands for a way typed work could be lost, reason in the task file M16-08d), `entry-rules.test.ts` (typed values) with the mocks in `tests/support/automations.ts`; the old `tests/settings-automations.spec.ts` lost its editor cases.

## Automation builder: Try it panel (M16-08e, screen)

- New: `src/screens/automations/try-panel.tsx` (the panel: pick a lead, one button, the answer per Setup, what a try cannot tell; its own lazy chunk, loaded with `lazy()` from `builder-page.tsx` and never for another screen), `try-notes.ts` (pure: puts the answer at its Setup and row; stays in the builder chunk because the page merges it into its notes), `try-words.ts` (the panel's own sentences, refusals and the four "not checked" codes), `try-notes.test.ts` (unit).
- Changed: `row-card.tsx` (`RowNote` has three more tones, `fits`, `nofit` and `unseen`, each with an icon and a word, never colour alone; Lucide `CircleCheck`, `CircleX`, `EyeOff`, ISC), `run-words.ts` (`reasonWords` exported), `screens/calendar/contact-search.ts` (the search hook takes `entity`: `contact`, the default, or `inquiry`; the Lead search takes a name only, so the panel does not offer a phone number), `api/client.ts` (the try is a POST without an Idempotency-Key, like a search).
- Source: project code on existing pieces (`ListBox`, `Field`, `Input`, `Button`, `Skeleton`, `Spinner`, the shared contact search hook, `RowNotes`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Rules kept: nothing is sent or changed and the panel says so; it judges what is on the page, saved or not; a result is shown only while the automation is still as it was when it was asked (one change and the notes go and the panel says so); what is missing is said at its rows first, as a save says it, and nothing is asked; a start that is not a lead gets a sentence instead of the button; 404, 403, 429, a refusal of the unsaved work and a lost connection each have their words and keep the lead and the work; the lead's name and what is typed live in the panel's state only (not in an address, a page title, storage or a log); record words are placeholders.
- Tests: `tests/settings-automation-try.spec.ts` (4 browser tests, run at the milestone close, with screenshots light, dark and right to left), `try-notes.test.ts` (unit).

## Automations: run history per Setup, examples, "used by", message step for leads and customers (M16-08d B6, M16-08f F3)

- New: `src/screens/automations/example-picker.tsx` ("New automation": a dialog in its own lazy chunk, opened from the list page and its empty state, and only for a person who gets the builder's lists (`workflows.manage`); a radio group with "Start empty" first (a name and what starts it; the draft holds one wait with the id `wait_placeholder`, because the server takes no draft without a step, and the builder calls the Setup empty and warns at that wait until a step that does something is added) and then the examples the server gives for a lead, a name field, and for "Answer a new lead" the template and language through the shared `TemplateFields`; the draft is created with POST `/v1/workflows`, one Idempotency-Key (a double press makes one), then the builder opens on it; the radio is the shared `ui/radio-group` with its visible mark), `failed-condition.tsx` (lazy: the condition that stopped a Setup, said from the version that ran), `src/screens/settings/used-by.tsx` (`useUses`, `UsedByList`, `UsedByNote`, `useRetireGate`: names the automations that use a stage, a field or a choice before it is retired; a failed look-up opens the same dialog and says so), `message-start.test.ts` (unit).
- Changed: `detail.tsx` (a second filter "Show runs of this Setup" when the version has several Setups; the step of a run that stopped on a condition names it), `data.ts` (`useRuns` takes the Setup), `model.ts` (the kind a new message starts with, visit-only settings marked on a lead or customer start, the warnings `changed_while_waiting` and `ad_values_on_new_lead`), `step-card.tsx` (`MessageControls` by record: a visit has recipients and confirm buttons; a lead or customer has the kind "Answer to their request" or "Marketing" (a customer: marketing only), "Add a value" (a name typed and not added holds the save, like a text that does not read) and "Take out the booking settings" after a start changed from a visit), `run-words.ts` (seven duplicate reasons now come from the outcome words; words for the codes of messages to leads), `words.ts`, `step-words.ts`, `notes.ts`, `builder-page.tsx`, `lookups.ts`, `builder.tsx`, `settings/choice-list.tsx` (a stage that an automation uses asks first: "Retire anyway"), `settings/custom-fields.tsx` (the archive dialog and a ticked choice to retire name the automations that use them), `settings/template-fields.tsx` (`about`: the record the message is about, so the texts do not always say "booking"), `screens/conversation/link-lead-dialog.tsx` (one sentence: changing the link does not take back what was filled in), `try-panel.tsx` and `builder-page.tsx` (the Try it panel keeps its own notes; "Show this Setup" moves focus; scroll padding as high as the save bar).
- Source: project code on existing pieces (`Dialog`, `ConfirmDialog`, `Radio`/`RadioGroup` of react-aria, `Field`, `Input`, `Select`, `SelectField`, `TemplateFields`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Rules kept: a warning never blocks (a look-up that fails lets the retire go on; the answer of "used by" is not kept after the dialog; names of automations show only when the server sends them; a paused automation is named "paused"); an example is a draft, so it is off; a look at ad values on "new lead" gets a hint, never a block; record words are placeholders; no value of a record is in a run's condition line.
- Tests: `tests/settings-automation-b6.spec.ts` (5 browser tests, run at the milestone close; the last only takes the dark and right-to-left sample screenshots), one test of `tests/settings-automation-builder.spec.ts` now also covers the message step for a lead (replaces the old one that said a lead cannot send a message; no test added), `message-start.test.ts` (unit).

## Production message step (M16-17)

- New files: `apps/web/build/messages.ts` (a Vite plugin, build only; not shipped), wired in `vite.config.ts`. Tests: `src/lib/production-messages.test.ts` (the code the step writes, read back message by message and compared with the development app in `en` and `ar`; a step that writes nothing turns it red; the stops with file and line; the catalogue step), `tests/production-build.spec.ts` (four pages of the built app; for the milestone close).
- Why: `@lingui/core` compiles an ICU message at run time only outside production. The production build used to show raw `{count, plural, ...}` and `{contact}` text for every message that is not plain. The plugin compiles each message at build time with lingui's own compiler (`@lingui/message-utils`) and writes the compiled form into the code; a plain text stays a plain string. The runtime gets `i18n.setMessagesCompiler((m) => m)` (appended to `lib/i18n.ts` in the build only), so there is no parser in the bundle and no "Uncompiled message" warning. Ids are not changed, so a translation is always found under the id the code uses and a release changes only the files that changed.
- What counts as a message: `t(id, 'text')` with `t` imported from `records/t`; `isolated` imported from `reports/isolated`; a local helper whose first two parameters are `id` and `message` and whose body reaches `i18n._`, another helper, or builds an `{ id, message }` object (the name alone is not enough); `i18n._(...)`; and a `{ id: 'area.name', message: '...' }` object. The step keeps the lines of the source (the source map is right by line).
- The build stops with file and line for a string with an ICU placeholder (`{name}`, `{0}`, `{first-name}`, `{n, plural, ...}`) that is not in one of those places, for a message the compiler refuses, for a catalogue (`src/locales/*/messages.ts`) it cannot read or compile, and when the step itself did nothing (no file written, a file of the build skipped, the hook in `lib/i18n.ts` missing). Two ways out for a string that is not a message: make it one, or put the exact block comment `/* not-a-message */` directly in front of it, on the line where the string starts (a line comment, or a comment that only contains the words, does not count). Addresses and paths (one word starting with `/` or `https://`), `{{ }}`, JSON, CSS and code snippets with plain apostrophes pass without a mark.
- Writing `{{ }}` inside a `t()` text (an automation's field in double braces, for example): quote the braces the ICU way, `t('a.b', "Use '{{'lead.name'}}' here")`, which shows `Use {{lead.name}} here`. A bare `{{lead.name}}` in a `t()` text does not compile, and the build says so with file and line.
- The step also looks, at the end of the build, at every module of the build it did not read as source (a file outside `src`, or a `.js` file in `src`; not `node_modules`, virtual modules or styles): one that holds a message or ICU text stops the build. Move such a file into `src` as `.ts` or `.tsx`. Limit: a quoted text (`''`) inside a helper the step does not know is not noticed, because a plain apostrophe in code would raise too many false alarms; use `t()` for any text that is shown.
- Catalogues: a text message in a translated catalogue is compiled in the build; a catalogue that is compiled already (what `lingui compile` writes) is left as it is.
- Source: project code. Licence: project code. Dependencies added: one development dependency, `@lingui/message-utils` 5.9.5 (already installed through lingui; build time only); `typescript` is used at build time too. Bundle effect: see the task file.

## Ads pages: Websites and URL values (M16-07, part 1)

- New folder `src/screens/ads/`: `rules.ts` (pure: website state, the form's checks, the patch of changed fields, the merge after a 412, which website a form sits on, search above 20 rows), `words.ts` (every sentence and the words of each refusal), `data.ts` (the reads, the writes and `useMayChangeTracking`), `parts.tsx` (state badge, the answer to a refused read, search box, scrolling table region), `websites.tsx` and `websites-form.tsx` (list, one website in place at `?website=<id>`, add and edit sheet), `url-values.tsx` and `url-value-form.tsx` (saved values, new names seen, add and edit label), `routes.ts`.
- Source: project code on existing pieces (`SettingsPage`, `RecordSection`, `FormSheet`, `SheetForm`, `FormField`, `SelectField`, `RadioGroup`, `Table`, `Badge`, `VersionConflict`, `DataAsOf`, `EmptyPlace`, `useWrite`, and `CopyValue`, `Fact` from the Webhooks screen). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Changed: `nav/config.ts` (the Ads entry in Main, with Websites and URL values; icon Lucide `Megaphone`, ISC, added to the right-to-left flip list in `components/ui/icon.tsx`), `nav/routes.tsx`, `settings/lead-forms-embed.tsx` ("Which website is this form on?"), `settings/lead-forms-rules.ts` (`scriptTag()`, the one script line, used by the copied code and the Websites page).
- Rules kept: the website key and a URL name are never in the web address, the page title or browser storage (the address holds `?website=<id>` only); the script line is drawn left to right and copied with its own button; a person who may only read sees no Add, Edit, Pause or Start saving button (the browser has no list of rights, so `useMayChangeTracking` asks the one read that needs `tracking.manage`); a write carries an Idempotency-Key and, on a change, the version as If-Match; a 412 keeps what was typed; every state has words and an icon, never colour alone.
- Bundle cost (gzip, production build of 2026-12-25, after the review repairs): the two pages are lazy route chunks, `websites-*.js` 3.69 kB and `url-values-*.js` 3.75 kB; they share the form sheet and the table already in the app. The main bundle, `index-*.js`, is 93.78 kB (limit 170 kB); all JavaScript is 583.57 kB (limit 600 kB). Measured with `gzip` over `dist/assets/*.js` after `vite build`; not compared with a build without the pages.
- Repairs after the UI review (2026-12-25): a label sheet holds only the name and reads its row from the list, so a 412 and Reload give the next save the new version; opening a website keeps keyboard focus on its heading when the page finishes loading, also after adding one; a row keeps its place when its state changes (the API's order), says what stopping means and, for a click id, warns without blocking; the change buttons are drawn off, not left out, until the page knows the person's right; the state is the badge only, the sentence next to it does not repeat it; "code line" is the one word for the script line, and a website that waits for consent shows `window.crmTracking.consent(true)` with a copy button.
- Tests: `src/screens/ads/rules.test.ts` (unit), `src/nav/config.test.ts`; `tests/ads-websites.spec.ts` (6) and `tests/ads-url-values.spec.ts` (5), run at the milestone close, with the mock in `tests/support/ads.ts`.

## Ads page: Meaning of values, and `OrderButtons` (M16-07, part A3a)

- New pattern part `src/components/patterns/order-buttons.tsx`: `OrderButtons` ("Move up" and "Move down" for one row of an ordered list; no dragging, so a keyboard, a screen reader and a phone use the same two buttons). The list keeps its own order and its own save; the part draws two icon buttons named "Move {name} up" and "Move {name} down", disables the one that cannot move, and puts keyboard focus back on the pressed button after the row has moved (the other one when the row reached an end), and only when the row really changed place (a refused move leaves focus alone). The two buttons use the standard `icon` size of the `Button`, so they follow the density setting. Built on the project `Button` and Lucide `ChevronUp` and `ChevronDown` (ISC). Source: project code. Licence: project code. Dependencies added: none.
- New files in `src/screens/ads/`: `meaning-rules.ts` (pure: moving a row, the checks and the changed-fields patch of the one form), `meaning-words.ts` (every sentence, the four warnings, the words of each refusal), `meaning-data.ts` (the reads of `/v1/tracking/value-maps`, `/source-rules` and `/fields`, the writes, `useMeaningWrite`), `meaning-form.tsx` (one sheet for a meaning and for a rule), `meaning.tsx` (the page: two tabs, the table with order, edit and delete, delete asks first). Source: project code on existing pieces (`SettingsPage`, `RecordSection`, `Tabs`, `Table`, `FormSheet`, `SheetForm`, `FormField`, `SelectField`, `RadioGroup`, `Checkbox`, `ConfirmDialog`, `Badge`, `DataAsOf`, `EmptyPlace`, `useWrite`, `useAnnouncer`, and the Ads `parts.tsx`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Changed: `nav/config.ts` (entry "Meaning of values" in Ads), `screens/ads/routes.ts`, `screens/ads/url-values.tsx` (a link "Give values a meaning"), `screens/ads/rules.ts` (`MEANING_PATH`), `docs/ui/DESIGN_SYSTEM.md` (delete of a meaning or rule is on the confirm list).
- Rules kept: a URL value, a text, a field and a source are never in the web address, the page title or browser storage; a write carries an Idempotency-Key, a change the version as If-Match (a 412 keeps what was typed and offers Reload); ordering sends all the ids and, when another person changed the list, says "The list changed. Please order it again." and reads it again; a warning (looks personal, ignored value, archived field, retired option) is said in words with an icon and never stops a save; a click id can only be asked "is there" in a rule and cannot get a meaning; every state has words, never colour alone; a person who may only read sees no change button (as on the other Ads pages).
- Bundle cost (gzip, production build of 2026-12-25): the page is one lazy route chunk, `meaning-*.js` 7.11 kB (the plan said about 5; it holds two lists and one form, and about 3 kB of it is the words); it shares the form sheet, the table and the confirm dialog already in the app. Entry chunk 92.8 of 170 kB; all JavaScript 593.15 of 600 kB (size-limit, before the page it was about 586).
- Repair round (2026-12-25, after review): the sheet works from the row as it was when it opened and keeps its own base and version (`MeaningForm` state, Reload merges with `mergeReloaded`), so a list read again behind it never undoes a colleague's change; a row deleted by somebody else leaves the sheet open with what was typed and a note; a delete that answers 404 counts as done ("Already deleted."); the order buttons are hidden while a search is typed; the source words come from `lead/source-categories.ts` and `sourceLabel` (no copy); the table has an `aria-label` instead of a repeated caption. Bundle cost after the round: `meaning-*.js` about 7.3 kB gzip; all JavaScript 593.49 of 600 kB.
- Tests: `src/screens/ads/meaning-rules.test.ts` (unit), `src/nav/config.test.ts`; `tests/ads-meaning.spec.ts` (5, one axe check; run 2026-12-25 on the page alone, green), with the mock in `tests/support/ads-meaning.ts`; server `test/tracking-fields.test.ts` (2, the second also with a colleague who holds `sensitive_data.view`).

## Ads page: Waiting for a meaning and Fill older leads (M16-07, part A3b)

- New files in `src/screens/ads/`: `fill-rules.ts` (pure: the per-field counts, where a fill is, which names may be looked at), `fill-words.ts` (every sentence), `fill-data.ts` (the reads and writes of `/v1/tracking/unmapped-values`, `/fill/preview` and `/fill`), `fill-dialog.tsx` (the dialog: count, what will and will not change, running, done, stopped), `waiting.tsx` (the third tab). Source: project code on existing pieces (`DialogContent`, `Button`, `Spinner`, `Table`, `Region`, `SelectField`, `RecordSection`, `EmptyPlace`, `LoadingState`, `SectionProblem`, `DataAsOf`, `useWrite`, `useFallbackFocus`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Changed: `meaning.tsx` (third tab, the button "Fill older leads", the dialog after a meaning is saved), `meaning-form.tsx` (an add may start with a URL value and a text), `screens/lead/visit.tsx` and `visit-rules.ts` (a link when a value has no label), `screens/reports/campaigns.tsx` (two links), `docs/ui/DESIGN_SYSTEM.md` (the fill is on the confirm list as a dialog with its own count).
- Repair round after review (2026-12-26): after a save the count is made quietly and the dialog opens only when some lead would get a value (a 403 is remembered for the page, an error says nothing, the button stays); a run that stopped while the window was closed is told above the next count and by one line near the button; the whole dialog is one live region; `NotPermittedState` takes an optional `description` (the Ads pages now say who can set this up); the lead page and campaign report links stay because the app does not know a person's rights.
- Rules kept: a waiting value, its count and the URL name are never in the address, the page title, browser storage or a log (the list is read again every time, `gcTime` 0); the count stores nothing; the start carries an Idempotency-Key and the `settings_tag` of the count the person saw; a count that went out of date is counted again and said so; a person without the right on every Location (403) is told why in words, never "failed"; the dialog closes without stopping the work, which goes on in the background; colour is never the only signal.
- Bundle cost (gzip, production build of 2026-12-26): the page chunk `meaning-*.js` grew from 7.4 to 11.5 kB (the third tab, the dialog and their words); all JavaScript 656.79 of 700 kB (main before: about 655); entry chunk 93.04 of 170 kB; CSS 14.32 of 50 kB.
- Tests: `fill-rules.test.ts`, `fill-words.test.ts`, `visit-rules.test.ts` (unit); `tests/ads-fill.spec.ts` (9, an axe check on the waiting list, the count and the stopped-fill note; written, runs at the milestone close) with the mock in `tests/support/ads-fill.ts`.

## WhatsApp button of the tracking script, and "Link to a lead" (M16-06c)

- Changed: `apps/web/public/t/v1.js` (the button: a delegated listener for `a[data-crm-whatsapp]`, `crmTracking.whatsapp(url)`; no dependency, about 5 kB gzip, outside the app bundle). Runbook: `docs/runbooks/website-tracking.md` section 5.
- New: `src/screens/conversation/link-lead-dialog.tsx` (a lazy dialog on the existing `DialogContent`, react-aria `ListBox`, `Badge`, `Skeleton`, `Button`, the same pattern as `pick-patient-dialog.tsx`; no new primitive). New entry "Link to a lead" in the thread's More actions menu (`thread.tsx`); `words.ts` has `linkRefusalWords`.
- Reads `GET /v1/contacts/{id}/inquiries` (ids only in the query key, not kept after the dialog closes) and writes `PATCH /v1/conversations/{id}` `{inquiry_id}`.
- Source: project code. Licence: project code. Dependencies added: none. Bundle cost (gzip, production build, measured after the repair): the dialog is its own lazy chunk (`link-lead-dialog-*.js`) of 2.68 kB, loaded only when the menu item is pressed; the entry chunk is 92.06 of 170 kB (the thread screen adds only the item and a `lazy()` import); all JavaScript 568.9 of 600 kB; CSS 14.03 of 50 kB.
- Tests: `src/tracking-whatsapp.test.ts` (the button on a fake page), `test/whatsapp-button.test.ts` (the real script against the real routes), `tests/inbox-link-lead.spec.ts` (written, runs at the milestone close).

## Integrations > Incoming webhooks (M16-07, A4)

- New folder `src/screens/integrations/`: `incoming-rules.ts` (pure: the state of a source, when a refusal is still shown, the rows of the field step, the whole map after one path changes, days a delivery is kept), `incoming-words.ts` (every sentence and the words of each code), `incoming-data.ts` (the reads and writes; the secret is never read, only taken from the answer that makes it), `incoming-parts.tsx` (state badge, the answer to a refused read, the scrolling region, `SecretDialog` that shows a secret once), `incoming-form.tsx` (add and edit sheet), `incoming-map.tsx` (step 3, match the fields), `incoming-stuck.tsx` (the leads that did not arrive: both lists, See, Try again, Dismiss), `incoming-detail.tsx` (one incoming webhook in four steps), `incoming.tsx` (the page: the list, one source at `?source=<id>`). The leads that did not arrive are in one place: the Needs attention page (`settings/attention.tsx`) has a tab "Leads not added yet" (`?tab=leads`) that loads `incoming-stuck.tsx` only when it is open; one incoming webhook's own page lists its own.
- Shared with the lead-form screens, not copied: `src/screens/settings/lead-forms-target.tsx` holds the "where does this answer go" part (`useTarget`, `TargetFields`, `targetSummary`) that `lead-forms-map-form.tsx` used on its own before. A hosted form's question and a field of an incoming webhook now use the same code. The incoming webhook adds one kind, the ad and website details (`visit`: a URL value, a click id, the page, the referring site, the visitor id or the time of the click).
- Source: project code on existing pieces (`SettingsPage`, `FormSheet`, `SheetForm`, `FormField`, `SelectField`, `ConfirmDialog`, `Tabs`, `DialogContent`, `Badge`, `EmptyPlace`, `VersionConflict`, `useWrite`, and `CopyValue`, `Note` from the Webhooks screen). No new package and no 21st.dev component. Licence: project code. Dependencies added: none. New icon uses: Lucide `Webhook`, `Eye`, `RotateCw`, `KeyRound` (ISC).
- Changed: `nav/config.ts` (Incoming webhooks under Integrations, in place at `?source=`), `screens/settings/routes.ts` (the route), `screens/reports/rows-more.ts` (the queue "Leads that need attention" opens that tab, which lists both kinds), `settings/webhooks-parts.tsx` (`CopyValue` takes optional `autoFocus` and `onCopied`), `screens/settings/lead-forms-rules.ts` and `lead-forms-words.ts` (the `visit` kind, URL value names, click id names).
- Rules kept: a secret lives only in the props of the dialog that shows it (not in the query cache, address, title or storage); focus lands on its Copy button and Done asks once when it was not copied; the page stays drawn while its data exists, so a failed re-read shows "We could not refresh this page" and never closes the dialog; the dialog cannot be dismissed by Escape or a click outside. A test's values are in a query that is dropped when the person leaves the page (`gcTime: 0`) and are shown only when the API says so (`values_shown`). The address holds an id only (`?source=<id>`, `?tab=attention`). The page asks for a first test every 5 seconds for 30 minutes, not while the tab is hidden, then offers "Check again". The fields of the last test and the map are read again when a test arrives (the test's count and time are in their keys), and a whole-map save goes against the version of the map's own read. Warnings are shown and never block. Every state has a word and an icon. The server's answer decides every permission: the buttons show for everyone and a 403 is said in words, like the other Integrations pages.
- Bundle cost (gzip, production build): about 22.6 kB more than main (all JavaScript 591.91 kB of the 600 kB limit, 569.34 kB on main before this task): the lazy chunks `incoming` 8.5, `incoming-data` 5.1, `incoming-stuck` 4.6 (loaded only when the "Leads not added yet" tab or a source page opens), `lead-forms-target` 7.1 (shared with the lead forms, whose own chunk is 6.2 smaller), and about 1 kB more in `attention`; entry chunk 92.70 of 170 kB; CSS 14.03 of 50 kB. Measured 2026-12-25 with `size-limit`.
- Tests: `src/screens/integrations/incoming-rules.test.ts` (unit); `tests/incoming-webhooks.spec.ts` (8 browser tests, run at the milestone close) with the mock in `tests/support/incoming.ts`.

## Sharing with ad platforms: the Contact section and the form-map choice (M16-11a, part 2)

- New files in `src/screens/contact/`: `ad-sharing.tsx` (the section; its own lazy chunk, loaded only when a Contact screen opens, like `contact-time.tsx`), `ad-sharing-rules.ts` (pure: since when, a waiting yes, a yes behind an opt-out, which records staff can add, "somebody changed it first"), `ad-sharing-words.ts` (every sentence; the record word is the business's own through `entityLabel`), `ad-sharing-data.ts` (the read, the write; key `['contacts', id, 'ad-sharing']`), `ad-sharing-skeleton.tsx` (the placeholder while the chunk loads). Changed: `contact/detail.tsx` (one lazy section under "When to message"), `settings/lead-forms-rules.ts` (`PickKind`, `pickOf`, `sharingBody`: the pick "Sharing with ad platforms" is sent as a `consent` with the purpose `ad_sharing`, the only form the server takes), `settings/lead-forms-target.tsx` and `lead-forms-words.ts` (the choice in the shared "where does this answer go" part, so a hosted form and an incoming webhook both get it; its summary in a saved mapping), the embed snippet's comment line.
- What the section does: asks "May ad platforms be told?" and answers yes, no or "no choice recorded" (which means they may be told) in a badge with an icon, then why: "No, recorded by staff on <date>." for the person's own choice; "A phone or e-mail of this {contact} is opted out of marketing messages, so nothing is shared."; or "This record is under a hold. Nothing is shared while the hold lasts." (a hold is read only by people who may see holds; for the others the person is not found). A "yes" from a form that waits because of an earlier "no" is told with its source and date; a "yes" on record that does not count behind an opt-out or a hold is said so; all records are in a native `<details>` ("All records (2)"). Staff get "Record a no" and "Record a yes", each with the one sentence of what it does, tied to its button with `aria-describedby`. Under a yes it says when it counts: "It counts once the hold ends.", "It counts once the opt-out from marketing messages ends.", and, when the newest counted record is the "no" kept from a removed phone or e-mail, "It lifts the opt-out kept from a phone or e-mail that was removed, unless another opt-out stands." A record of what the answer already says is not offered. A record only adds a line, so the answer is read again before each press: if it moved, nothing is sent and the latest is shown with "Someone changed this first."; if the read fails, nothing is sent and the section shows its load error with a retry. Focus goes to the answer after a save, because the pressed button may be gone.
- Rules kept: the buttons are drawn only when the read says `can_record` is true (the flag is in the answer to GET only); when it is false one sentence says the person may only look; a 403 on a write from a stale page also takes the buttons away and tells it in words; a 403, 404 or 410 on the read draws nothing; a failed read has its own retry; merged and erased are the server's 409 and 410, shown by the common write path. No code (`own_choice`, `meta_lead_form`) is shown; dates are in the Location's zone and wrapped as bidi isolates. In the map the person must say what a tick means: "A tick allows sharing" (a box like "You may tell ad platforms what came of my enquiry") or "A tick stops sharing" (a box like "Do not use my details for ads"). Nothing is preselected, because a tick that means the wrong thing would stop or allow sharing by mistake. The help says that an unticked box records nothing and that a form's yes waits behind a no on record; a saved mapping reads "Sharing with ad platforms: a tick allows sharing" or "... a tick stops sharing". `records/words.test.ts` lists the one message with the customer's own word "enquiry" (an example of a tick box on a form, not a record type) as allowed.
- Source: project code on existing pieces (`RecordSection`, `Badge`, `Button`, `Skeleton`, `toast`, `useWrite`, `SelectField`, `Icon`, a native `<details>`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none. New icon uses: Lucide `Ban`, `Check`, `CircleHelp` (ISC).
- Bundle cost (gzip, production build, measured 2026-12-26 after the review repairs, with `size-limit`): all JavaScript 657.3 kB of 700 kB (about 653 before, so about 4.3 kB more): the section is its own chunk `ad-sharing` of 3.80 kB, read only on the Contact screen; the rest is the choice in `lead-forms-target` and a few lines in the Contact screen. Entry chunk 93.0 of 170 kB; CSS 14.33 of 50 kB.
- Tests: `ad-sharing-rules.test.ts`, `ad-sharing-words.test.ts` and a block in `lead-forms-rules.test.ts` (unit); `tests/ad-sharing.spec.ts` (6 browser tests, run at the milestone close). `tests/support/synthetic.ts` answers the sharing read with "no record" by default, so older Contact specs are not hit by the new read.

## Ads pages: Connections, What is sent and Log (M16-12b, part 2)

- New files in `src/screens/ads/`: `results-rules.ts` (pure: the state of a connection, the events and the usual names, a rule form checked and cut down to what changed, the log filters), `results-words.ts` (every sentence; a code the screen does not know gets a neutral sentence, never the bare code), `results-data.ts` (the reads of `/v1/ad-results/*`, the writes, `useAdWrite` on `useWrite`), `results-parts.tsx` (state badges with an icon, the list of notes, the step-up line), `connections.tsx` and `connection-form.tsx` (Connections: a card per platform, a row per dataset; connect or replace a token in a sheet; remove asks first), `results.tsx` (What is sent: mode, go live, what is shared, Locations), `results-rules-table.tsx` and `results-rule-form.tsx` (the rules: a table with its own On switch, one sheet to add or change, remove asks first), `results-log.tsx` (the log: filters, table by pages, Send again). Source: project code on existing pieces (`SettingsPage`, `RecordSection`, `Tabs`, `Table`, `Switch`, `RadioGroup`, `FormSheet`, `SheetForm`, `FormField`, `SelectField`, `ConfirmDialog`, `Badge`, `DataAsOf`, `EmptyPlace`, `LoadMoreFooter`, `useWrite`, `SecondFactorLink`, the Ads `parts.tsx`). No new package and no 21st.dev component. Licence: project code. Dependencies added: none.
- Changed: `nav/config.ts` (three entries in Ads, right `ad_results.view`), `screens/ads/routes.ts` (three lazy routes), `docs/ui/DESIGN_SYSTEM.md` (the confirm list).
- Rules kept: a token is typed into a password field in the sheet's own state, sent once, cleared as soon as the send is over and never shown again (the list says only "Set"); no token, name, phone, e-mail, click id or platform id of a person is in an address, a title, a query key or browser storage (the keys hold the three filter codes only); a platform's own rule is a note with words and an icon and never stops a save; Connect, Replace token, Remove, Go live and switching a hashed phone or e-mail on ask for a second factor verified in the last 10 minutes: the sheet or dialog says so, shows the link to the second factor page and keeps what was typed; every write has an Idempotency-Key and a change carries the version as If-Match (a 412 reads the page again and says so); when this system cannot send to a platform yet, the page says "Nothing is sent yet" and every save says "Saved. Nothing is sent yet."; the log row says "Not shown" where the API leaves out the {lead} or the value; a code the page cannot word gets a neutral sentence; every state is a word and an icon, never colour alone.
- The go-live check list for Meta (coordinator's addition, from decision 9 of 13a): four fixed points (the data source category within 60 days, confirming our event names if Meta limits the dataset, the test code is not a sandbox, do not change the dataset later), folded on the Meta card of Connections and open in the Go live dialog; never from the server and never a stop. Three of them link to Meta's own help pages (`facebook.com/business/help`, `developers.facebook.com`), as plain links in a new tab with `noopener noreferrer`; nothing is requested from Meta when the page loads. Words are ready for the 13a part 2 codes `test_dataset_is_live`, `token_not_checked` and the token error `refused_by_meta`; the mock does not send them.
- Review repairs (ui-review of M16-12b part 2): a radio in Mode only chooses and `Save mode` saves (arrow keys never save), leaving Live asks first ("Stop live sending?"); a mode in force whose connection is not `working` shows a warning with a link to Connections (the server's `connection_not_working` is left out so it never shows twice); "cannot send yet" and the hashed phone or e-mail are warnings in the style of the notes; the `Allow` header of `GET /v1/ad-results/platforms` decides the controls (no `PATCH`: no controls, one line says the person can only look; no header: controls as before); the log value says "Not shown" when the lead is hidden from the viewer.
- Not done here: a value from a number field of the {lead} can be kept but not chosen (no field lookup yet); links from the notes to the platforms' own pages (no verified address); the Meta words of 13a; connecting Google (14a); the emergency stop, the daily limit and "nothing accepted" notices of 12a part 2b (an unknown code gets the neutral sentence until then).
- Tests: `src/screens/ads/results-rules.test.ts` and `results-words.test.ts` (unit), `src/nav/config.test.ts`; `tests/ads-results.spec.ts` (browser, run at the milestone close), with the mock in `tests/support/ad-results.ts`.

### Google on Connections (M16-14a, part A)
- `screens/ads/google-form.tsx` (sheet): the Google Ads account number and the manager account number (optional); "Sign in with Google" starts the sign-in (`POST /v1/ad-results/connections/google/sign-in`, no Idempotency-Key needed; a first sign-in sends no If-Match, signing in again sends the connection's version; a fresh second factor is asked for, with the link) and opens the https address the server answers. No token, code or "developer token" is ever typed or shown. Own components: none new; reuses `SheetForm`, `FormField`, `ConfirmDialog` (Remove).
- The way back (`/ads/connections?google=connected|cancelled|failed|lists_refused`): one calm sentence in the Google card (`role="status"`, takes focus, can be dismissed), the parameter is removed from the address at once, the page is read again.
- No Google client on this system (server warning `google_sign_in_not_available`): a sentence and no button. The folded "Before you go live with Google" list (`GoogleChecklist`, shared `Checklist` with the Meta one) holds three facts with a source: a sent value cannot be taken back, hashed phone and e-mail stay off unless wanted, a click with only gbraid or wbraid sends neither. Test: `tests/ads-google.spec.ts` (4 browser tests; part B adds at most one more).
- "Choose from a list" (M16-14c, part B): its own lazy chunk (`google-lists.tsx`, with `google-lists-data.ts` and `google-lists-words.ts`), opened by a button that is drawn only when the platforms answer carries `Ad-Result-Lists: google`. Step 1 says in one sentence what the wider access is and goes to Google (a sign-in with no numbers); `?google=pick` brings the person back and the sheet opens at the accounts. Step 2 lists the accounts (managers and test accounts named, an account below a manager says so), step 3 the conversion actions with their notes and the account that owns them, then "Save account" (second factor, the connection's version). The daily limit (429 with a time, shown at once: the client no longer waits when the time is longer than 30 seconds), 2-step verification, no access, Google not answering, truncated and `google_lists_limit_near` each have words; none blocks typing the numbers. Lists are read live, kept under a key outside the ad-result root, dropped when the sheet closes; Cancel ends the pick (`DELETE .../google/pick`). The routes are typed by hand through one loose client until the generated types of the 14c server branch arrive. Tests: `tests/ads-google.spec.ts` (5 browser tests in all, the limit).

## Operator console (M17-05): its own components, and what it reuses from here

The console (`apps/ops`, PADR-102) imports this app's `components/ui`, `components/patterns` and `lib` through its `@/`
alias and copies none of them; dependency-cruiser keeps it from reaching anything else here, even through indirect
imports (`ops-never-reaches-web-internals`). Its own components live in `apps/ops/src/components/` and are listed here,
so one register holds every component the two apps ship (some console entries were added in `apps/ops/COMPONENTS.md`
by M17-08; folding them into this register is an M17 follow-up). Bundle figures are the console's (`apps/ops`,
`size-limit`, two limits since the owner's decision of 2026-12-27, like the CRM's): first load (entry chunk) 206.7 of
215 kB gzip, all JavaScript 251.8 of 300 kB gzip (it was one 175 kB limit for all chunks; the shared libraries alone,
React, react-aria and the router, are about 150 kB), CSS 10.4 of 15 kB. The CRM's bundle is checked to hold no
console code (`apps/ops/build/check-web-bundle.ts`).

### uqr (library, console only)
- Source: npm `uqr` (QR code encoder) · URL: https://www.npmjs.com/package/uqr · Version: 0.1.3, pulled 2026-12-26
- Licence: MIT (checked 2026-12-26 in its package.json and LICENSE)
- Dependencies added: `uqr` 0.1.3 in `apps/ops` only; it has no dependencies of its own · Bundle cost: about 3.7 kB gzip
  (only `encode`, minified)
- Adaptations: none to the library; `QrCode` draws its grid of squares as SVG in React. The authenticator address is
  never sent anywhere to be drawn (no QR service, no third-party request).
- Gallery: none (console) · Tests: `apps/ops/tests/sign-in.spec.ts` (set-up step)
- Used in: `apps/ops/src/components/qr-code.tsx`

### CodeField
- Source: project (on `FormField` + `Input`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.3 kB gzip
- Adaptations: one field for a 6-digit code (`inputMode="numeric"`, `autocomplete="one-time-code"`, `maxLength` 6,
  `dir="ltr"` so the digits read left to right in Arabic too); its error comes from the form, said once
- Gallery: none (console) · Tests: `apps/ops/tests/sign-in.spec.ts`
- Used in: `apps/ops/src/pages/sign-in.tsx`, `apps/ops/src/components/step-up-dialog.tsx`

### QrCode
- Source: project (on `uqr`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: `uqr` 0.1.3 (above) · Bundle cost: under 0.3 kB gzip besides `uqr`
- Adaptations: an SVG with `role="img"` and a label; dark squares on a white field in both themes (scanners need the
  contrast), the quiet border kept; drawn from the `otpauthUri` on the device only
- Gallery: none (console) · Tests: `apps/ops/tests/sign-in.spec.ts`
- Used in: `apps/ops/src/pages/sign-in.tsx` (authenticator set-up)

### IdleWatch
- Source: project (on `DialogContent` with `role="alertdialog"`, `Button`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.5 kB gzip
- Adaptations: a warning 2 minutes before the 30-minute idle limit, then sign-out; activity in any open tab counts (one
  BroadcastChannel, no personal data); while the warning is open keys and clicks do not count, so only "Stay signed in"
  or Escape keep the session and the keyboard can reach "Sign out now"
- Gallery: none (console) · Tests: `apps/ops/src/session/idle.test.ts`, `apps/ops/tests/screenshots.spec.ts` (local only)
- Used in: `apps/ops/src/components/layout.tsx`

### StepUpDialog
- Source: project (on `DialogContent`, `CodeField`, `Button`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.5 kB gzip
- Adaptations: the one authenticator prompt the fetch client opens on `403 step_up_required`; requests that need it at
  the same time share one prompt; closing it (or the session ending) cancels the waiting request
- Gallery: none (console) · Tests: `apps/ops/src/api/client.test.ts`, `apps/ops/src/session/store.test.ts`
- Used in: `apps/ops/src/main.tsx`

## Operator views (M17-16/17)

### OperatorViewBanner
- Source: project (`src/components/patterns/states.tsx`; lucide `ScanEye`, `Headset`) · URL: n/a · Date: 2026-12-26
- Licence: project code (lucide-react ISC) · Dependencies added: none
- Bundle cost (first load, it is in the shell): about 1 kB gzip, estimated from the sources (the component ~0.5 kB, the
  two icons ~0.4 kB); not measured with a production build
- Adaptations: deliberately not a business `Banner`: a solid bar in the console's own colours from tokens (ink for a
  founder look, accent for a support view, the other colour as a 4px edge), an "Operator console" label, its own icon,
  and "Until 14:30 GMT+4" from the session's `expires_at` in `<bdi>`. The shell keeps its `role="status"` region mounted
  from the first render, so the banner is announced when it appears. No personal data in it.
- Gallery: none · Tests: `tests/operator-view.spec.ts` (milestone close: banner in light, dark, right-to-left and the
  support view, one axe check; screenshots local only)
- Used in: `src/components/layout/app-shell.tsx`

### /handoff page
- Source: project (`src/pages/handoff.tsx`, lazy route) · Date: 2026-12-26 · Dependencies added: none
- Adaptations: takes the one-time code from the address fragment and clears it before anything else, posts it in the
  body, then opens the read-only session; "link not valid" and "cannot reach the server" states
- Tests: `tests/operator-view.spec.ts`
- Used in: `src/router.tsx`

### BusinessAccess, SupportAccessPanel, LookPanel (operator console)
- Source: project (`apps/ops/src/pages/business-access.tsx`, on `Badge`, `Button`, `FormErrorSummary`, `WhyFields`,
  `LabelledSelect`, `CodeField`) · Date: 2026-12-26 · Dependencies added: none
- Bundle cost: a lazy chunk of the console's business page (`React.lazy`), not in its first load
- Adaptations: lists have loading and "could not be loaded" + Try again states; failures of open and end are shown at the
  panel and focused; busy buttons stay focusable (`isPending`, so `aria-disabled`) and only one hand-off code is made at
  a time; Cancel returns focus to "Ask for access" or "Start a look"; a success note is focused and read out; dates in
  `<bdi>`; the blocked-window link is cleared after a minute or once used; ending another owner's look asks first,
  naming the ticket
- Gallery: none (console) · Tests: `apps/ops/tests/access.spec.ts` (one axe check on the two panels),
  `apps/ops/src/lib/access.test.ts`, `apps/ops/tests/access-screenshots.spec.ts` (local only)
- Used in: `apps/ops/src/pages/business.tsx`
### ActionDialog
- Source: project (on `DialogContent` with `role="alertdialog"`, `FormErrorSummary`, `ReasonField`, `TicketField`,
  `Button`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.5 kB gzip
- Adaptations: the confirm step of every People and Our team action: what happens, extra fields, a reason that is never
  chosen for the operator, a ticket (required, optional or not asked); the first wrong field or the refusal summary takes
  focus; the step-up prompt opens over it and the action repeats once; it cannot be closed while sending
- Gallery: none (console) · Tests: `apps/ops/tests/people.spec.ts`, `apps/ops/tests/team.spec.ts`
- Used in: `apps/ops/src/pages/people.tsx`, `apps/ops/src/pages/team.tsx`

### LabeledSelect
- Source: project (React Aria `Select` with the shared `Label`, `FieldDescription`, `FieldError`, `SelectItem` and the
  Select look) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.3 kB gzip
- Adaptations: a real label wired to the list, a help line in the same place as a text field's (so fields in one row
  line up), a placeholder, an error under the list, and a ref to the trigger so a screen can focus it on an error
- Gallery: none (console) · Tests: `apps/ops/tests/activity.spec.ts`, `apps/ops/tests/team.spec.ts`
- Used in: `apps/ops/src/components/why-fields.tsx`, `apps/ops/src/pages/activity.tsx`, `apps/ops/src/pages/team.tsx`

### ReasonField
- Source: project (on `LabeledSelect`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.1 kB gzip
- Adaptations: the reason list of an operator action (short codes in words, never free text); starts empty with "Choose
  a reason" and says "Choose a reason." when sent without one
- Gallery: none (console) · Tests: `apps/ops/tests/people.spec.ts`
- Used in: `apps/ops/src/components/action-dialog.tsx`, `apps/ops/src/pages/people.tsx`

### TicketField
- Source: project (on `FormField`, `Input`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 0.1 kB gzip
- Adaptations: the support ticket reference (like OPS-1234), left to right in both directions, no autocomplete or spell
  check, sent in capitals; required or optional; an input ref so a screen can focus it on an error
- Gallery: none (console) · Tests: `apps/ops/tests/people.spec.ts`, `apps/ops/src/lib/people-rules.test.ts`
- Used in: `apps/ops/src/components/action-dialog.tsx`, `apps/ops/src/pages/people.tsx`

### MoneyAction
- Source: project (on `LabelledSelect`, `FormField`, `FormErrorSummary`, `Button`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: in the lazy money chunks only
- Adaptations: one console money action (record a bundle or a payment, send a link, renewal on or off, provider, keys,
  clear a payment matter): a button opens a short form with the action's fields, a reason (never chosen in advance) and an
  optional ticket; with a preview the first press shows the server's dry run, the second does it; focus goes to the first
  field, the error or the result, and back to the opener on Cancel; buttons are aria-disabled while it works
- Gallery: none (console) · Tests: `apps/ops/tests/money.spec.ts` (milestone close)
- Used in: `apps/ops/src/pages/business-billing.tsx`, `apps/ops/src/pages/platform-payments.tsx`,
  `apps/ops/src/components/payment-issues.tsx`

### PaymentIssues (PaymentIssues, PaymentIssueList)
- Source: project (on `MoneyAction`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 1 kB gzip, lazy
- Adaptations: the payment half of "Needs a decision" (failed charge, wrong amount, paid twice...): reason in words, the
  business as a link by id, the provider and the time with its zone; owner and billing mark one dealt with
- Gallery: none (console) · Tests: `apps/ops/tests/money.spec.ts` (milestone close)
- Used in: `apps/ops/src/pages/money.tsx`, `apps/ops/src/pages/business-billing.tsx`; ready for Home (M17-09)

### HealthSignals (HealthSignals, OldestAge)
- Source: project · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 1 kB gzip, lazy (health chunks only)
- Adaptations: what is in trouble in one business, one line per code: the count as a whole ICU plural sentence and the
  age of the oldest as "3 hours" (Intl.NumberFormat long units) inside `<bdi>`; counts and ages only, nothing about a
  customer, a message or a payload (the API carries nothing else)
- Gallery: none (console) · Tests: `apps/ops/tests/health.spec.ts` (milestone close)
- Used in: `apps/ops/src/pages/health.tsx`, `apps/ops/src/components/business-health.tsx`

### BusinessHealthPanel
- Source: project (on `HealthSignals`, `Button`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: under 1 kB gzip, lazy
- Adaptations: the System health section of a business's page, owner and support only (the page does not load it for
  billing): loading, an error with Try again (focus goes to it) distinct from "Nothing needs a look", the check time with
  its zone, a link to the System health page
- Gallery: none (console) · Tests: `apps/ops/tests/health.spec.ts` (milestone close)
- Used in: `apps/ops/src/pages/business.tsx`

### NoticeForm and the Notices page (console, M17-22)
- Source: project (on `FormField`, `Textarea`, `RadioGroup`, `Checkbox`, `LabelledSelect`, `FormErrorSummary`, `Badge`,
  `PageStates`) · URL: n/a · Date: 2026-12-26
- Licence: project code · Dependencies added: none · Bundle cost: one lazy page chunk (`notices-*.js`)
- Adaptations: a notice from the platform team to businesses: title and plain text (no markup, said under the field),
  start and end in the operator's own zone (the zone is in the label), who sees it (every business, by plan, by country,
  chosen businesses through a search picker), the optional e-mail to business admins and a reason (never chosen in
  advance); the number of businesses it reaches is asked as the audience changes and read out through one live status
  mounted before any number; End now in the edit form; the list is a keyboard-scrollable table with a caption, state
  badges in words and dates in `<bdi>`; focus goes to the first wrong field, the result or the error, and back to the
  opener on Cancel; buttons are aria-disabled while saving. Error and empty states are apart (`PageStates`).
- Gallery: none (console) · Tests: `apps/ops/src/lib/notice-form.test.ts`, `apps/ops/tests/notices.spec.ts` (milestone close)
- Used in: `apps/ops/src/pages/notices.tsx` (route `/notices`, owner and support)

### PlatformNotices (CRM shell, M17-22)
- Source: project (on the shared `Banner`, new tone `platform`; `Button`, `Icon`) · URL: n/a · Date: 2026-12-27
- Licence: project code · Dependencies added: none · Bundle cost: in the shell, under 1 kB gzip
- Adaptations: the platform team's notices for this business above every page, under the standing banners, in the Banner's
  `platform` tone (neutral surface, accent edge, Info icon), so it is never read as the business's own warning or the
  operator-view bar. The area stays small: one notice's text is cut to three lines with Show more; two or more fold into one
  row ("3 notices from the platform team") whose Show all opens a list capped at 40dvh, scrollable and reachable by keyboard.
  Title in `<bdi dir="auto">`, text `dir="auto"`, the end time from `formatDateTime` in `<bdi>`. A polite live region is
  mounted before any notice and says how many came; a failed dismissal is an alert outside it and keeps the notice. Each
  person dismisses a notice for themselves (POST with an Idempotency-Key; nothing in browser storage or the address); focus
  moves to the next notice's Dismiss or to `#main`. A list that cannot be read shows nothing. Usable at 390 px.
- Gallery: none · Tests: `apps/web/tests/platform-notices.spec.ts` (milestone close)
- Used in: `apps/web/src/components/layout/app-shell.tsx`

### TimeZonePicker (M15-S3)
- Source: project code on the existing `ComboBox` (React Aria base); no new package, no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components, as above)
- Files: `src/components/patterns/time-zone-picker.tsx` (the field: label, help, error, the combobox), `src/lib/time-zones.ts` (validation, the choices, the search; no React, no words). Tests: `src/lib/time-zones.test.ts` (matching and validation only)
- What it does: one field for every form that asks for a time zone. Options read "Kolkata, India · GMT+5:30" (city from the zone name, country from `Intl.Locale#getTimeZones` and `Intl.DisplayNames`, offset from `Intl.DateTimeFormat` `shortOffset`). Search matches city, country (also in English), zone id, old names and the offset ("india", "kolkata", "calcutta", "GMT+5", "dubai"). The chosen country's zones come first. A zone is valid when the browser can format with it (the server's check), so the country pack's `Asia/Kolkata` is accepted as it is and is one choice with the browser's `Asia/Calcutta`; the held value is never rewritten. Renamed zones are decided by a table of 14 pairs in both directions (the browser's `resolvedOptions` is only the backup), and a pick sends the modern name. Half-typed text is settled on blur or Enter when it can mean one zone, else the text stays, the value is emptied and the field says "Pick a time zone from the list.". Where the browser has no `getTimeZones` (Firefox) the country is left out of the text and nothing is listed first; nothing else changes. The index is kept once per language; the list of zones and the table of countries are built on first focus or when the browser is idle, and at most 100 zones are shown.
- Dependencies added: none. Bundle cost: the combobox code (about 11 kB gzip) is in the CRM's own lazy chunk (first-run's Location form loads it with `lazy`); in the console it is part of the New business page.
- Accessibility and direction: label, help, required and error are the combobox's own, so tied to the box; arrow keys, Enter, Escape (React Aria; Escape puts the chosen zone's text back); the list opens when typing or with the arrow key or button, not on focus; the text is selected on focus; the offset is isolated so it keeps its order in right-to-left text; logical properties and tokens only.
- Used in: `apps/ops/src/pages/new-business.tsx`, `src/pages/first-run.tsx`, `src/screens/settings/locations.tsx` (M15-DEL-UI)

### DeleteDialog: the one Delete dialog for settings (M15-DEL-UI, PADR-107 point 14)
- Source: project code on the existing `ConfirmDialog` (React Aria base), `SelectField`, `Checkbox`, `RadioGroup`, `Banner`,
  `Skeleton` and `useWrite`; no new package, no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components,
  as above). Dependencies added: none.
- Files: `src/records/delete-dialog.tsx` (the dialog), `src/records/delete-rules.ts` (pure: the counts to one of four views,
  whether the action may go on, the counts of a 409 body; test `src/records/delete-rules.test.ts`), `src/records/delete-words.ts`
  (one line per kind of use, and for a blocker what to do), `src/screens/settings/setting-delete.ts` (the usage, delete and
  move-and-delete calls of the kinds that share one route shape).
- What it does: reads `GET …/{id}/usage` when it opens (never kept, `gcTime: 0`) and shows a plain confirm ("This cannot be
  undone"); or the records that move, per kind, a replacement picker (live items of the same kind, the item left out; a stage:
  the same category) and "Move and delete"; or the blockers with what to do, with the action off; or the refusal of the last
  Location or a built-in item. Warnings (roles that pass on, a Location's visibility, an automation's waiting runs) never block.
  A Location adds "Give the same staff access at …" (off by default). A field with values offers "archive instead"; a choice
  field maps each choice. The server's 409 counts replace the read ones; a 404 leaves Close only.
- Accessibility: an `alertdialog` named by its title; Cancel has the first focus; the refusal message takes focus; a fallback
  focus target when the row (and its button) is gone. Colour is never the only signal (an icon and words on each banner).
- Bundle cost: about 4.9 kB gzip in its own shared chunk (`delete-dialog-*.js`), plus about 6.5 kB across the screens that use it.
- Used in: `src/screens/settings/{choice-list,locations,products,referrers,custom-fields,tags}.tsx`,
  `src/screens/automations/detail.tsx`

### Inbox conversation: window chip, customer panel, composer tools and emoji picker (M15-IX-7)
- Source: project code on the existing primitives (React Aria base): `Badge`, `Button`, `Popover`, `Tooltip`, `Sheet`,
  `Skeleton`, the `CommandInput`/`CommandEmpty` look of `Command`, and React Aria's own `ListBox` (grid layout), `ListBoxSection`
  and `Dialog`. No new package, no 21st.dev component. Licence: project code (Apache-2.0 for react-aria-components, as above).
  Dependencies added: none.
- Files: `src/screens/conversation/window-chip.tsx` (the 24-hour window as a chip beside the name: "22h", "45m", "<1m",
  "Closed"; a screen reader hears the whole sentence), `customer-panel.tsx` (the panel: the Contact's name, phones and e-mails,
  Location, tags, leads and deals through the existing Contact routes and their cache keys; a list the caller may not read is
  left out; "Open contact", "Link to a lead" and, with no Contact, "Link to a contact" through the existing dialogs),
  `composer-tools.tsx` (attach, shown off with "Coming soon" until outbound files exist; emoji; "Send a template"; the caret
  hook that inserts at the cursor), `emoji-picker.tsx` and `emoji-data.ts` (a lazy chunk: 167 common emoji up to Unicode 12 in
  five groups, the system's own characters, a search box over English keywords), `composer-text.ts` (pure: the chip's text
  and the insertion). Test: `composer-text.test.ts` (the chip's formatting and the insertion, nothing else).
- Privacy: no image, font or other file is fetched for the emoji (no third-party request); the search text stays in component
  state; the panel's keys hold ids only; nothing goes to an address, a title or storage.
- Accessibility and direction: the emoji grid is one Tab stop with arrow keys in both directions (React Aria grid layout,
  mirrored in right-to-left), Enter or a click inserts and puts the focus back in the message box at the caret, Escape closes
  and returns to the button. Each emoji is named by the character itself, so a screen reader says its name in the person's
  language. The attach button stays focusable (`aria-disabled`) so its tooltip can be reached. The panel is a labelled
  `aside` on wide screens (88rem and up; the header button hides and shows it, `aria-expanded`) and a drawer from the
  inline-end side below that. Logical properties and tokens only.
- Bundle cost: the inbox chunk 9.56 to 12.9 kB gzip; the emoji picker its own chunk of 2.7 kB gzip, loaded on first open.
- Used in: `src/screens/conversation/thread.tsx`, `src/screens/conversation/screen.tsx`

### Inbox notes, quick replies and photos or files (M15-IX group B)

- Built on what is there: React Aria Components (`ToggleButtonGroup` through `SegmentedControl`, `Button`, `Input`, `TextArea`),
  the shared Delete dialog, `Badge`, `Icon`, the emoji caret hook. No new package, no 21st.dev component. Licence: project code
  (Apache-2.0 for react-aria-components, as above). Dependencies added: none.
- Files: `src/screens/conversation/composer.tsx` (the message box: Reply | Note, the drafts, "@" and "/" lists, the file chip,
  paste and drop, the upload and send), `note-parts.tsx` (a note in the thread: a dashed, tinted bubble with the words
  "Internal note" and a note icon, edit and delete for the author only; the `SuggestList` listbox), `notes-data.ts` (the reads and
  writes: notes, mention mark, quick replies, upload), `notes-rules.ts` (pure: the "@" and "/" triggers, mentions still in the
  text, notes and messages in one time order, quick-reply filter, the quick file check), `composer-tools.tsx` (attach and quick
  reply buttons now work), `settings/inbox.tsx` (the Quick replies section of Inbox setup). Test: `notes-rules.test.ts` (the
  logic only); browser specs `tests/inbox-notes.spec.ts` (3, written, run at the milestone close).
- Privacy: note text, shortcuts and file names are React state and the screen; query keys hold ids only (`conversations`,
  `notes`, the chat's id); nothing goes to an address, a title or browser storage. The file's bytes go to the same-origin API
  only (no file name is sent), and no object address is made for the preview.
- Accessibility and direction: the message box stays a text box; while "@" or "/" is open it names its list with `aria-controls`
  and `aria-activedescendant` (arrow keys, Enter or Tab to pick, Escape to close). A note is marked by words and an icon, not
  colour alone. Reply | Note is a radio-like toggle group (arrow keys). Every text has `dir="auto"`; logical properties and tokens
  only.
- Calm "not available yet" state: each route answers 503 below schema 115; notes, quick replies and uploads then say so in
  plain words, never as an error.
- Bundle cost: all JavaScript 756.51 to 756.90 kB gzip (limit 760). The new code cost about 7 kB; it is paid back by taking
  seven small settings pages (stages, referrers, saved views, erasure review, held records, inactivity, sign-in policy) into the
  one `small-pages.ts` chunk.
- After the UI review: the note has its own tokens (`--color-note`, `--color-note-surface`, light and dark); a note is deleted
  through `ConfirmDialog` (listed in DESIGN_SYSTEM §4 with "delete a quick reply"); the file chip shows in Reply only.
- Used in: `src/screens/conversation/thread.tsx`, `src/screens/settings/inbox.tsx`

### Template dialog: Media and Link buttons tabs (M15-TPL-SEND follow-up, 2027-01-02)
- Source: project (no new package; no 21st.dev or other outside component). Licence: project code; React Aria `Tabs` (Apache-2.0) through the existing `components/ui/tabs.tsx`.
- `src/screens/conversation/template-media-tab.tsx` (the header file of a template with a photo, video or document header: a native file input behind a Button, the file's chip with a remove control, the allowed types and size in words, the file shown in the preview bubble through an object URL that is released when it changes) and `template-advanced-tab.tsx` (the "Link buttons" tab: one required text field per link button that ends in a variable, labelled by the button's own text, with the address as it will open, percent-encoded). `template-dialog.tsx` shows the tabs only for a template that has such a header or button; a template with neither keeps the single Variables panel.
- Reuses: the inbox's upload route (`uploadAttachment`) and limits (5 MB photo, 16 MB other), `Field`, `Input`, `Button`, `Tooltip`, `Tabs`, `FormErrorSummary`, `refusalWords`. Nothing new is stored in the browser; the upload happens when Send is pressed.
- Not on the Link buttons tab on purpose: quick-reply payloads (they carry codes of ours, never typed) and other button values (copy code, form, payment, catalogue), which the template list marks as not supported.
- Bundle cost (gzip, all JavaScript, before and after): 757.31 kB to 758.66 kB (+1.35 kB, after moving the people page into the small settings pages chunk); the limit stays 760 kB.
- Tests: `template-fill.test.ts` (the header file and link rules). Browser spec: see the task file.

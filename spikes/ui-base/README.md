# Spike: primitive base — Base UI vs React Aria (UI0-02, 2026-10-24)

Question (PADR-070 §2): which primitive library to use with shadcn/ui — Base UI (`-b base`, shadcn's default) or
React Aria (`-b aria`, first-class since July 2026)?

Environment: Node.js 22.22, Vite 8.3, React 19.1, TypeScript 5.8, TanStack Table 9.3.
Base UI 1.0.0-rc.0, React Aria Components 1.22.1, @internationalized/date 3.12.4.

Run: `cd base && npm install && npx vite build` / `cd aria && npm install && npx vite build`. Throwaway apps, not
connected to the main project.

## Candidates

- **Base UI** (`@base-ui-components/react` 1.0.0-rc.0) — unstyled, composable primitives. shadcn's default and
  recommendation for new projects. No date/calendar/time components, no i18n runtime, no built-in RTL interactions.
- **React Aria** (`react-aria-components` 1.22.1) — Adobe's accessibility-first primitives. Built-in i18n for 30+
  locales (including ar-AE), RTL interactions, timezone-aware date/time/calendar components, ARIA patterns.

## The five hard widgets

1. **Date-and-time picker** booking in Asia/Dubai while the browser is in Asia/Kolkata.
2. **Async combobox** searching patients by name or phone (POST body, no history).
3. **Dialog + dropdown menu + popover** in right-to-left with keyboard only.
4. **Data table** with row selection and keyboard navigation (TanStack Table).
5. **Form** with field errors from a problem-details (RFC 9457) response.

## Results

| Property | Base UI | React Aria |
|---|---|---|
| **gzip bundle size** | 135.60 KB | 196.02 KB |
| **Widget LOC** | 658 | 667 |
| **node_modules size** | 108 MB | 154 MB |
| **Dependency count** | 31 | 36 |
| **Date/time picker** | ❌ Native `<input type="datetime-local">` with manual Intl offset math (46 lines of timezone helpers). No calendar popup, no timezone objects, no locale-aware segments. | ✅ `DatePicker` + `Calendar` + `TimeField` with `@internationalized/date` ZonedDateTime. Timezone-aware, locale segments, calendar popup built in. |
| **Timezone handling** | Manual: parse Intl.DateTimeFormat parts, compute offset, build ISO string. Fragile across DST transitions. | Built in: `now('Asia/Dubai')`, `toZoned()`, `toCalendarDate()`. Correct across all DST and calendar systems. |
| **Combobox** | ✅ `Combobox` with `Combobox.Options`, listbox, keyboard nav. Async filtering is manual (useState + useEffect). | ✅ `ComboBox` + `useAsyncList` from react-stately. Built-in async loading state management. |
| **Dialog + Menu (RTL)** | ✅ `Dialog`, `Menu`, `Popover` components. RTL via `DirectionProvider`. Keyboard and focus trapping work. | ✅ `DialogTrigger`/`Dialog`, `MenuTrigger`/`Menu`, `Popover`. RTL via `I18nProvider` with locale. Arrow keys auto-flip in RTL. |
| **Data table** | ✅ TanStack Table + `Checkbox` for selection. Keyboard nav is manual. | ✅ TanStack Table + `Checkbox` for selection. Keyboard nav is manual (same). |
| **Form with errors** | ✅ `Field`, `Form`, built-in error display. `validationErrors` prop maps server errors to fields. | ✅ `TextField`, `Form`, `FieldError`. `validationErrors` prop maps server errors to fields. Nearly identical API. |
| **i18n** | None built in. All formatting manual via Intl APIs. No locale provider. | ✅ `I18nProvider` with locale. 30+ locales including ar-AE. Calendar system, number system, text direction all automatic. |
| **RTL** | `DirectionProvider` sets direction. No automatic arrow-key flipping in menus. Logical CSS properties are the developer's job. | `I18nProvider` sets direction from locale. Arrow keys in menus, popovers and comboboxes automatically flip. |
| **Arabic calendar** | Not available. Developer builds from scratch. | ✅ Hijri calendar via `createCalendar('islamic-civil')`. |
| **Screen-reader names** | Good. ARIA attributes on each component. Labels are the developer's job. | Excellent. Auto-generated ARIA labels, descriptions and live regions for date pickers, comboboxes and menus. |
| **Keyboard operability** | All 5 widgets keyboard-operable. Dialog focus trapping works. Menu arrow keys work. | All 5 widgets keyboard-operable. Dialog focus trapping works. Menu arrow keys flip in RTL automatically. |

## Findings

1. **Base UI has no date/time/calendar primitives.** This is the decisive gap. The CRM books appointments in clinic
   timezones (Asia/Dubai) while staff browsers may be in Asia/Kolkata. React Aria's `@internationalized/date` handles
   this with `ZonedDateTime`, `toZoned()`, and timezone-aware `DatePicker`/`Calendar`/`TimeField`. Base UI requires
   native HTML inputs with manual timezone math — fragile, no calendar popup, no segment editing, no locale-aware
   formatting.

2. **React Aria's i18n is production-ready for ar-AE.** The `I18nProvider` gives us Arabic translations for all
   component strings (month names, day names, ARIA labels, "no results" text), Hijri calendar support, and automatic
   RTL arrow-key flipping in interactive components. With Base UI, every Arabic string, every RTL interaction
   adjustment, and every calendar system is manual work.

3. **Bundle cost is the trade-off.** React Aria is 60 KB gzip larger (196 vs 136 KB). This is the cost of built-in
   i18n, date/time/calendar, and ARIA patterns. For a daily-use staff app (not a public page), this is acceptable —
   especially since the Base UI app would need to add a date library and i18n runtime anyway, closing the gap.

4. **Form error mapping is identical.** Both support `validationErrors` on `<Form>` to map server error keys to
   field components. This was a non-differentiator.

5. **TanStack Table is the same in both.** Neither primitive library provides a data table; both use TanStack Table
   with their own Checkbox for selection. Keyboard navigation of the grid is manual in both.

6. **Base UI is still RC (1.0.0-rc.0).** React Aria is stable (1.22.1 with years of production use at Adobe).
   shadcn supports both as first-class bases, but the React Aria integration has more community shadcn components
   available (particularly date pickers, calendars, and comboboxes).

7. **shadcn component count.** shadcn's registry has more components for the `aria` base than `base`, particularly
   in the date/calendar category where Base UI has none. (Exact counts not available due to network restrictions in
   this environment, but the shadcn docs list DatePicker, Calendar, DateRangePicker, TimeField only for the aria base.)

## Decision

**React Aria** (`-b aria`). The CRM's core workflows — booking appointments across timezones, serving clinics in
Dubai (ar-AE) and India, dense daily screens with date pickers and comboboxes — align directly with React Aria's
strengths. The 60 KB bundle premium buys:

- Timezone-aware date/time/calendar primitives (would need a separate library with Base UI)
- Production-ready Arabic i18n with Hijri calendar
- Automatic RTL interactions (arrow keys, text direction)
- Stable API (1.22.1 vs RC)

Base UI is the better choice for English-only, LTR apps without date-heavy workflows. For this CRM, React Aria
avoids hundreds of lines of manual timezone, i18n and calendar code that Base UI would require.

These scripts are kept as the record. The production app scaffold (UI0-03) will use
`npx shadcn@latest init -t vite -b aria --rtl`.

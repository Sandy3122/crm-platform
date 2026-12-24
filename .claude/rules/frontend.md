---
paths:
  - "apps/web/**"
  - "docs/ui/**"
---

# Staff UI (PADR-070) — read `docs/ui/DESIGN_SYSTEM.md` and `docs/ui/COMPONENT_POLICY.md` before UI work

- Components: reuse `apps/web/src/components` first; then shadcn (`npx shadcn@latest add`); then a vetted 21st.dev
  component via `/add-ui-component`; never a CDN, runtime import or second primitive library. Record every imported
  component in `apps/web/COMPONENTS.md`.
- Styling: design tokens only (CSS variables via Tailwind); no hard-coded colours, radii, shadows or fonts; logical
  properties only (`ms-/me-/ps-/pe-/start/end`, never `ml-/mr-/left-/right-`); elevation only for floating layers.
- Strings: every user-visible string through the i18n layer with ICU messages; labels follow the glossary mapping
  ("Patients", "Enquiries", "Bookings"); sentence case; buttons name the action.
- Data: only through the generated API client and TanStack Query; never `fetch` to another origin. Dates, times,
  numbers and phones through the locale helpers with the Location's time zone.
- Privacy: no personal data in URLs, route params other than IDs, `document.title`, localStorage/sessionStorage,
  logs or error reports; no search history; clear caches on lock-and-switch, tenant switch and logout; the service
  worker caches static assets only.
- Permissions: render what the API returns; omitted fields and revenue columns are not shown at all (no blank, no 0,
  no "hidden"); externally owned fields are read-only with the reason.
- Every screen has loading, empty, error and permission states (DESIGN_SYSTEM.md §5), keyboard support and visible focus.
- Before finishing UI work: the static checks, the web build with its size limit and the touched tests, then `/ui-check` and the
  `ui-reviewer` subagent. Look at the screenshots yourself; compare light, dark and right-to-left.
- Never put real patient data in fixtures, screenshots, prompts or the 21st MCP; use the synthetic fixtures.

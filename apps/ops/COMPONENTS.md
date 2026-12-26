# Operator console components register

The console (`apps/ops`) uses the staff UI's primitives from `apps/web/src/components/ui/` as they are (registered in
`apps/web/COMPONENTS.md`). This file lists the console's own components built on them, per `docs/ui/COMPONENT_POLICY.md`.
None adds a dependency.

---

### ActionPanel
- Source: project · File: `src/components/action-flow.tsx` · Date: 2026-12-26 (M17-08)
- Licence: project · Dependencies added: none
- Adaptations: a `section` named by its `h2` (`aria-labelledby`), with an optional lead line; tokens and logical properties only
- Tests: `tests/business-actions.spec.ts` (through the panels)
- Used in: plan, state, move and close panels; `src/pages/plans.tsx`

### ActionFlow
- Source: project · File: `src/components/action-flow.tsx` · Date: 2026-12-26 (M17-08)
- Licence: project · Dependencies added: none
- Adaptations: one flow for every owner action: fields, Preview (the server's dry run), reason and ticket, then the change;
  field problems go to the form's error summary and the first bad field; a refusal is an alert in plain words; the step-up
  code is asked in a dialog and the action repeated once; the preview box takes the focus
- Tests: `src/lib/business-actions.test.ts` (the checks), `tests/business-actions.spec.ts`
- Used in: plan, state, move and close panels; `src/pages/plans.tsx`

### useOpenerFocus
- Source: project · File: `src/components/action-flow.tsx` · Date: 2026-12-26 (M17-08)
- Licence: project · Dependencies added: none
- Adaptations: puts the focus back on the button that opened a flow when the flow is cancelled
- Tests: none (focus only)
- Used in: plan, state, move and close panels; `src/pages/plans.tsx`

### ResultNote
- Source: project · File: `src/components/action-flow.tsx` · Date: 2026-12-26 (M17-08)
- Licence: project · Dependencies added: none
- Adaptations: `role="status"` note that takes the focus when it appears; done and warning tones from tokens
- Tests: `tests/business-actions.spec.ts`
- Used in: plan, state, move and close panels; `src/pages/plans.tsx`

### IdList
- Source: project · File: `src/components/action-flow.tsx` · Date: 2026-12-26 (M17-09)
- Licence: project · Dependencies added: none
- Adaptations: the ids a refusal or a result names (never names), left to right, monospace, first 100
- Tests: none (display only)
- Used in: action flow refusals, state panel results

### CommandLine, CommandList, CommandHelp
- Source: project · File: `src/components/command-line.tsx` · Date: 2026-12-26 (M17-10)
- Licence: project · Dependencies added: none
- Adaptations: a command for the operations host, wrapped (no scrolling box), left to right; a Copy button
  (Async Clipboard API) named after the command, with one `role="status"` line beside it that confirms and clears itself;
  CommandList numbers the commands in run order; CommandHelp says what `<handle>` and `<ticket>` mean. Ids only.
- Tests: `tests/business-actions.spec.ts` (the move commands)
- Used in: move panel, close panel

### Badge (console)
- Source: project, wraps the staff UI Badge · File: `src/components/tone-badge.tsx` · Date: 2026-12-26 (M17-08)
- Licence: project · Dependencies added: none
- Adaptations: the success tone's text is mixed with the ink token so it keeps 4.5:1 on its tinted background over the canvas
- Tests: the axe checks in `tests/business-actions.spec.ts` and `tests/businesses.spec.ts`
- Used in: business page, businesses list, Home, close panel

### PlanPanel, StatePanel, MovePanel, ClosePanel, BusinessActionPanels
- Source: project · Files: `src/components/{plan,state,move,close}-panel.tsx`, `src/components/business-action-panels.tsx`
  · Date: 2026-12-26 (M17-08 to M17-10)
- Licence: project · Dependencies added: none
- Adaptations: the owner's actions on one business, each an ActionPanel with an ActionFlow; BusinessActionPanels shows
  the ones the role may use and is loaded only when a business page opens (`React.lazy`)
- Tests: `tests/business-actions.spec.ts` (business page, 7 tests); screenshots in `tests/business-actions-screenshots.spec.ts`
- Used in: `src/pages/business.tsx`

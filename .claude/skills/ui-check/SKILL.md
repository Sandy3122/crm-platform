---
name: ui-check
description: Check the staff UI visually and for accessibility — run the UI gates, take screenshots in light, dark and right-to-left, and look at them against the design system.
disable-model-invocation: true
argument-hint: "[route or gallery entry, optional]"
---

Check the UI for: $ARGUMENTS (default: everything changed on this branch).

1. If `apps/web` does not exist yet, say so and stop (it is created in UI0-03).
2. Run the UI gates: `npm run test:ui -w apps/web` (axe on every gallery entry and route, keyboard flows, own-origin
   network test, token contrast test) and `npm run build -w apps/web` with the bundle budget.
3. Take screenshots of the changed screens and gallery entries in light, dark and right-to-left, both densities, at
   desktop (1440×900) and phone (390×844) sizes — with Playwright (`npm run screenshots -w apps/web`) or the Playwright
   MCP. Open and look at them.
4. Compare against `docs/ui/DESIGN_SYSTEM.md` §2–§8: tokens, hierarchy, spacing, alignment, states, writing,
   direction. List what looks wrong, starting with what would confuse staff or expose data.
5. Report: gate results, screenshot paths, findings with fixes. Do not change baselines unless the change was intended
   and the owner agrees.

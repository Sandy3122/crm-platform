---
name: add-ui-component
description: Add a UI component the project way — reuse first, then shadcn, then a vetted 21st.dev component — adapted to the design tokens, RTL and accessibility rules, with gallery entry, tests and a register record.
disable-model-invocation: true
argument-hint: "<what the component must do> [shadcn name | 21st.dev URL]"
---

Add a UI component for: $ARGUMENTS

1. **Reuse first.** Search `apps/web/src/components` and `apps/web/COMPONENTS.md`. If something fits or can be
   extended, use it and stop.
2. **shadcn next.** Use the shadcn MCP (or `npx shadcn@latest search -q <words>`, `npx shadcn@latest view <name>`,
   `npx shadcn@latest docs <name>`) to find a component for the project's base. Preview with
   `npx shadcn@latest add <name> --dry-run`, then install with `npx shadcn@latest add <name>` (the owner approves).
3. **21st.dev only if needed.** Find candidates (21st MCP if the developer has it, or the URL given). Before installing,
   run the 10-point checklist in `docs/ui/COMPONENT_POLICY.md` from the component's page and source: licence,
   dependencies, network calls, Next.js-only imports, accessibility, RTL, tokens. Report the result and stop for the
   owner's approval if any check fails or is unknown. Inspect the exact files and dependencies before anything is
   written: `npx shadcn@latest add "<url>" --dry-run` and `--view`. Then install with
   `npx shadcn@latest add "https://21st.dev/r/<author>/<component>?api_key=$API_KEY_21ST"` (key from the environment).
4. **Adapt.** Rewrite onto the project's primitive base if it brought another one; replace hard-coded styles with
   tokens; physical → logical properties; remove unused variants and decorative motion; strings through i18n; no
   personal data in URLs, titles or storage.
5. **Gallery and tests.** Add a gallery entry (light, dark, RTL, both densities, every state); keyboard test; axe test;
   screenshot baseline.
6. **Record** in `apps/web/COMPONENTS.md` (format in COMPONENT_POLICY.md) and note the bundle cost.
7. Run the static checks, the web build with its size limit, the touched tests and `/ui-check`, then ask `ui-reviewer` to review. Fix blockers before finishing.

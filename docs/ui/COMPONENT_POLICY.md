# UI component policy — shadcn/ui and 21st.dev (PADR-070)

## Sources, in order of preference

1. **A component that already exists in `apps/web/src/components`** (ui primitives or project patterns). Reuse first.
2. **shadcn/ui** (`npx shadcn@latest add <name>`), for the project's chosen base (Base UI or React Aria, decided in
   UI0-02). Copied into `apps/web/src/components/ui` and owned.
3. **21st.dev**, vetted (below), for non-core screens or a pattern shadcn does not have. Inspected first with
   `npx shadcn@latest add "<url>" --dry-run` and `--view` (files and dependencies, nothing written), then installed
   only through the shadcn CLI: `npx shadcn@latest add "https://21st.dev/r/<author>/<component>?api_key=$API_KEY_21ST"` (the key comes
   from the developer's environment; never typed into a command or committed).
4. **Built in the project** from shadcn primitives when nothing above fits — often the right answer for dense daily
   screens.

Never: runtime loading of components, CDNs, iframes of third-party widgets, a second primitive library without a
recorded decision, or copying code from a page without its licence.

## Vetting checklist (all must pass; record the answers in `apps/web/COMPONENTS.md`)

| # | Check | How |
|---|---|---|
| 1 | Licence allows commercial use and is recorded (author, source URL, licence) | Component page / repository; no licence → not used until the owner's team clears it |
| 2 | Needed: no existing component or shadcn component does the job | Search the register and `components/` first |
| 3 | Dependencies acceptable | `package.json` diff: no second primitive library (Radix in a Base UI project, or the reverse) unless rewritten onto ours; no animation library on daily screens; no Next.js-only imports (`next/*`); no new dependency without a pinned version |
| 4 | No network or third-party calls | No remote fonts, images, CDNs, analytics, `fetch` to other origins; CI's own-origin test passes |
| 5 | Accessible | Keyboard operable; focus visible and trapped where it should be; screen-reader names; axe zero serious/critical; reduced motion respected |
| 6 | Right-to-left ready | Logical properties only after adaptation; renders correctly in the RTL gallery screenshot |
| 7 | Uses the project's tokens | No hard-coded colours, radii, shadows or font families after adaptation; light and dark themes both correct |
| 8 | Fits the design language | Matches DESIGN_SYSTEM.md (radius tiers, elevation only for floating layers, motion rules, writing rules) |
| 9 | Cost | Bundle size added (gzip) noted; within the budget |
| 10 | Privacy | Renders no personal data into URLs, titles, storage or logs |

## After installing

- Adapt to tokens and RTL; delete unused variants; add the component to the gallery with light, dark, RTL and
  both densities; add keyboard and axe tests; record it in `apps/web/COMPONENTS.md`.
- The `ui-reviewer` subagent reviews the pull request.
- Updates to copied components are deliberate: `npx shadcn@latest add <name> --diff` shows what changed upstream;
  review it like any code, apply, and re-run the gallery checks.

## `apps/web/COMPONENTS.md` entry format

```
### <Component name>
- Source: shadcn | 21st.dev/<author>/<component> | project
- URL: <source URL> · Version / date pulled: <date>
- Licence: <licence> (checked <date>)
- Dependencies added: <packages with versions> · Bundle cost: <KB gzip>
- Adaptations: <tokens, RTL, removed variants, rewritten onto our base, ...>
- Gallery: <route> · Tests: <files>
- Used in: <screens>
```

## Tools

- shadcn MCP (in `.mcp.json`): search and install from the shadcn registry and any registry in `components.json`.
- 21st MCP (per developer, not committed): `claude mcp add --transport http 21st https://21st.dev/api/mcp --header "x-api-key: $API_KEY_21ST"`
  or the 21st plugin (`claude plugin marketplace add 21st-dev/magic-mcp`, then `/plugin install 21st`). Search and
  fetch work with a free key; hosted generation needs 21st's paid AI add-on. Never send real patient data, screenshots
  with real data, or secrets to it.
- Playwright MCP (in `.mcp.json`): lets the agent open the app, take screenshots and compare them to the design.

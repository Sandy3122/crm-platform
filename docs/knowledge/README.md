# Project Knowledge snapshot (byte-exact)

This folder is an exact copy of the claude.ai project "Multi-Tenant CRM — Architecture & Product Design" — the
source of truth for every decision. It is here so Claude Code and other agents have the full context offline.
Snapshot taken 2026-10-16 (Stage 17), extracted byte-for-byte from the project, not retyped. The three documents
updated that day (05 index, 06b, 10b) and the new 05f and 15 are their uploaded versions.

How agents use it (about 1.4 MB in total — never read a document whole):
1. `docs/architecture/PADR_LOCATOR.md` — every decision with the exact line range where it is defined, its 05e §4
   consolidated reading where one governs, its blueprint section and its later changes.
2. `docs/architecture/DOC_MAP.md` — every heading of every document with its line number.
3. Then read only that section (Read with offset/limit), or ask the `context-scout` subagent / `/lookup`.

Precedence where texts differ: 05f > 05e > Part 2 > 05a–05d; for decisions accepted on 2026-10-14 the consolidated
reading in 05e §4 governs; later notes inside a decision refine its original text; the "b" files (06b, 07b, 08b,
10b) are the later records of 06, 07, 08, 10.

| File | Holds | Size |
|---|---|---|
| `claude/00_CRM_PROJECT_INDEX.md` | Direction, scope, commercial model, AI, hosting, stage history | 35 KB |
| `claude/05_CRM_DECISIONS_INDEX.md` | Status of every decision and where it lives | 10 KB |
| `claude/05a…05d`, `claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md`, `claude/05e…`, `claude/05f…` | Decisions PADR-001–069 with notes and amendments | 540 KB |
| `09_CRM_ARCHITECTURE_BLUEPRINT.md` | The current design in readable form (written from accepted decisions) | 117 KB |
| `claude/14_CRM_LAUNCH_BUILD_PLAN.md` | Proofs (§2), shared components (§3), milestones (§4), cutover, automations, import, onboarding | 64 KB |
| `claude/12_CRM_AI_REGION_GUARD.md` | AI region guard (files also in `infra/ai-region-guard/`) | 20 KB |
| `claude/15_CRM_CLAUDE_CODE_SETUP_AND_MASTER_PROMPTS.md` | This setup and the master prompts (record copy) | 36 KB |
| `02_CRM_REQUIREMENTS.md`, `03_CRM_GLOSSARY.md`, `04_CRM_DOMAIN_MODEL.md`, `01_CRM_PRODUCT_VISION.md` | Requirements, terms, domain model, vision | 160 KB |
| `06_CRM_ASSESSMENT.md` + `claude/06b…` | Learning assessment, critical gaps, proof results | 125 KB |
| `07_CRM_RESEARCH.md` + `claude/07b…` | Research R-001 onward with sources | 125 KB |
| `08_CRM_OPEN_QUESTIONS.md` + `claude/08b…` | Open questions (Q-052 onward in 08b) | 115 KB |
| `claude/10_CRM_STAGE_STATUS.md` + `claude/10b…` | Stage history, working method, current stage | 91 KB |

Rules:
- Never edit these files to change a decision. Record changes in `docs/decisions/` (`/record-decision`) and send them
  to the project with `/sync-knowledge`.
- When the project changes in claude.ai: download the changed documents into this folder (same names), run
  `node tools/knowledge/build-index.ts`, commit. CI fails if the locator or map is stale.

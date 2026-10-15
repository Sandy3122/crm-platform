# Project Knowledge snapshot

The claude.ai project "Multi-Tenant CRM — Architecture & Product Design" is the source of truth. Claude Code on a
developer machine cannot read it, so keep a snapshot here and refresh it after every stage.

How to fill it (one time, then after each stage):
1. In claude.ai, open the project → Project knowledge.
2. Download each file below and save it here with the same path (create `claude/` for the ones that start with it).
3. Commit: `git add docs/knowledge && git commit -m "Refresh Project Knowledge snapshot (<date>)"`.

| Save as | Why Claude Code needs it |
|---|---|
| `claude/00_CRM_PROJECT_INDEX.md` | Project index, direction, current stage |
| `claude/05_CRM_DECISIONS_INDEX.md` | Status of every decision and where it is |
| `claude/05a_CRM_DECISIONS_001-018.md` … `claude/05d_CRM_DECISIONS_049-053_SCOPE.md` | Decisions 001–053, scope, testing additions |
| `claude/05_CRM_ARCHITECTURE_DECISIONS_PART2.md` | Decisions 054–059 |
| `claude/05e_CRM_DECISIONS_STAGE15-16.md` | Decisions 060–068 and the Stage 15–16 records |
| `claude/05f_CRM_DECISIONS_STAGE17-.md` | Stage 17 decisions (also in `docs/decisions/`) |
| `claude/06b_CRM_ASSESSMENT_STAGE15-.md` | Assessment, critical gaps, proof results |
| `claude/07b_CRM_RESEARCH_R025-.md` | Research R-025 onward |
| `claude/08b_CRM_OPEN_QUESTIONS_STAGE15-.md` | Open questions Q-052 onward |
| `claude/10b_CRM_STAGE_STATUS_STAGE15-.md` | Stage scope and current stage |
| `claude/12_CRM_AI_REGION_GUARD.md` | AI region guard (also in `infra/ai-region-guard/`) |
| `claude/14_CRM_LAUNCH_BUILD_PLAN.md` | Proofs, shared components, milestones |
| `09_CRM_ARCHITECTURE_BLUEPRINT.md` | The development blueprint |
| `02_CRM_REQUIREMENTS.md`, `03_CRM_GLOSSARY.md`, `04_CRM_DOMAIN_MODEL.md` | Requirements, terms, domain model |

Rules: never edit these copies to change a decision — record changes in `docs/decisions/` with `/record-decision`
and send them to the project with `/sync-knowledge`. Where a copy here and the claude.ai project differ, the
project wins.

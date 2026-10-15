---
name: sync-knowledge
description: Prepare updates for the claude.ai Project Knowledge from the repository's status and decision files, as files the owner uploads.
disable-model-invocation: true
---

Claude Code on a developer machine cannot write to the claude.ai project, so prepare the updates for the owner.

1. Compare `docs/status/PROOFS.md`, `docs/status/STAGE17.md` and `docs/decisions/05f_*.md` with the snapshot in
   `docs/knowledge/claude/` (06b proof table, 10b current stage, 05 index, 08b questions, 00 index).
2. Write the full updated text of each document that changed to `docs/knowledge-updates/<same file name>`
   (whole documents, because the project tool replaces documents; keep every earlier section unchanged; add new
   sections at the end; say "explicit change, not silent" for any structural change).
3. Write `docs/knowledge-updates/README.md`: which files to upload to the claude.ai project, replacing which, and a
   one-line summary each.
4. After the owner confirms the upload, copy the updated files into `docs/knowledge/` (same paths), run
   `node tools/knowledge/build-index.ts`, delete `docs/knowledge-updates/`, and commit.

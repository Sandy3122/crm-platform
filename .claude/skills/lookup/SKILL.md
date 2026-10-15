---
name: lookup
description: Look up what the project decided about a decision number or topic, with exact sources and the governing text.
argument-hint: "<PADR-NNN | topic>"
---

Look up: $ARGUMENTS

Delegate to the `context-scout` subagent. Return:
- the governing rule in plain words (applying precedence 05f > 05e > Part 2 > 05a–05d, and the 05e §4 consolidated
  reading for decisions accepted on 2026-10-14);
- where it is defined and every later change, as `path:line`;
- how it shows up in code today (grep `src/`, `migrations/`, `test/`), or "not built yet";
- open questions or conflicts.
Do not paste long passages.

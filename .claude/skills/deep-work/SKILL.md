---
name: deep-work
description: Use only for hard tasks: bugs with unclear causes, multi-file refactors, changes to shared logic, forms, auth, payments or data handling, performance problems, or after a fix attempt has failed. Do not use for small edits, styling, copy changes, or simple questions.
effort: high
---

Work carefully:
1. Investigate before changing anything: read the relevant files and reproduce the problem if you can.
2. State the root cause or plan in 2-3 lines.
3. Make the change, then verify it: run the build, type check, lint or tests that apply.
4. Check the edge cases the change could break.
5. If you're still unsure after investigating, consult the advisor before committing to an approach.
# Running tasks in a Claude Code cloud session

Status: NOT TESTED. Written 2026-10-23 from the official docs (code.claude.com: claude-code-on-the-web, cloud-environments).
Update this file with what really happened after the first throwaway session.

## What the repository already gives a cloud session
`CLAUDE.md`, `AGENTS.md`, `.claude/settings.json`, hooks, rules, subagents, skills and `.mcp.json` are in git, so they apply.
Not available: anything in `~/.claude` (including the owner's memory notes; the rules that matter are copied into
`AGENTS.md`), `.env.local`, `.claude/settings.local.json`, the 21st.dev key.

## Setup (environment settings on claude.ai/code)
1. Install the Claude GitHub App on the private repository (`Sandy3122/crm-platform`).
2. Create an environment. Network access: Trusted is not enough for `apt.postgresql.org`; use Custom (Trusted defaults plus
   `apt.postgresql.org` and `www.postgresql.org`) or Full. Not verified in the docs.
3. Setup script: `sh tools/cloud/setup.sh`. The cloud image has Node 22 and PostgreSQL 16; the project needs Node >= 22.18
   (`package.json` engines; CI uses 24) and PostgreSQL 18.
4. Services do not survive between sessions. Start PostgreSQL at the start of each session: `pg_ctlcluster 18 crm start`,
   then `npm run setup:dev` (creates `.env.local`, roles, dev databases, migrations).

## First test (throwaway, do this before real work)
Ask the session to: run `sh tools/cloud/setup.sh`, then `npm run setup:dev`, then `npm run ci`. Record in this file:
PostgreSQL and Node versions, time taken, which gates failed (known red: dependency audit S17-20 and the A5 flake).
If the setup takes much longer than about 5 minutes the environment is not cached.

## Git in the cloud
- A cloud session pushes its own branch; merging into `main` is done on GitHub (pull request) or locally. The docs do not
  say a cloud session can merge.
- The CLAUDE.md "no force-push" rule is advice only; enforce it on GitHub (ruleset: block force pushes to `main`).
- Check the author of the first commit; it must be Seeram Sandeep <seeram87@gmail.com>.
- One agent per task. Do not start a task in the cloud that a local session has in progress.
- Billing: cloud sessions use the plan's usage limits. Whether a separate credit pays for them is NOT confirmed; check
  claude.ai/settings/usage.

## WhatsApp locally (Gallabox)

WhatsApp works only when three settings are set together; the API and the worker log `messaging.config_incomplete`
at start when one is missing, and connecting a number answers 503 until all three are there.
- `CRM_WEBHOOK_PARK_KEY`: turns the Gallabox webhook receiver (`/webhooks/gallabox/:token`) on; at least 32 characters.
  `npm run setup:dev` adds a random one to `.env.local`.
- `CRM_DEV_SECRETS_DIR`: the development secret store that keeps a connection's key pair (development and test only);
  `setup:dev` sets it to `.local/dev-secrets` (git-ignored).
- `CRM_PUBLIC_BASE_URL`: the public https address Gallabox calls (no trailing slash). A laptop has none, so run a tunnel
  to the local API (for example a Cloudflare or ngrok tunnel to port 3000) and put its https address here; `setup:dev`
  only writes a commented placeholder. Both `npm run dev:api` and `npm run dev:worker` must be started with the same
  `.env.local` (the worker makes the provider calls).
Use a Gallabox test number only, never a clinic's live number, and synthetic patients only.

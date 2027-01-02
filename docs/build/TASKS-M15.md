# Tasks — M15 part 1: the first empty, safe environment on AWS

Status: **CREATED 2026-12-26 from the approved plan "first empty, safe environment on AWS (M15, part 1)".** Started side by side with the end of M16: A1 (`dep-a`), C1 to C3 (`dep-c`), C4 and B1 are being built, each in its own
worktree and branch from `main`. Nothing runs on AWS yet, and no AWS account exists. One task = one branch from the latest `main` = one pull request. Format follows `docs/build/TASKS-M16.md`. Next decision number: PADR-102.
Decisions this part works inside: PADR-055 (hosting, deployment, recovery), PADR-069 (Node.js and the stack), PADR-058 (backups), PADR-094 (mail sender). None of them is changed here.

## What part 1 is, in plain words

- All code and Terraform can be written and tried today without an AWS account. A running environment cannot be promised for a date: it waits for the AWS accounts, the domain, and one database-role problem
  that can only be tried on a real RDS (A1).
- **First the non-production account**, with the same Terraform and `NODE_ENV=production`. Then production from the same code. The deploy runbook (A0) asks for a dry run on RDS before a production bootstrap anyway.
- **"Empty and safe" means:** made-up data only, `CRM_SIGNUP_DAILY_CAP=0`, no Unite, WhatsApp, Meta or webhook connection, the database not reachable from the internet, backups on.

Marks: **[repo]** read in the repository; **[AWS]/[GitHub]** read in their documentation on the day of the plan; **[CHECK]** not verified: look it up before relying on it.

## This repository is public

`gh repo view` says PUBLIC, and so are the workflow logs. Never commit or print an account number, a Terraform plan, a state file, an address of a real database or a secret. AWS never trusts a pull request.
(05f §7.3 still speaks of making the repository public "after a review". Whether that review was done is a question for the owner.)

## Findings that shaped the plan (read in the code, 2026-12-26)

| Finding | Where | What it means |
|---|---|---|
| The bootstrap is expected to stop half-way on RDS, whose master user is no superuser | `tools/db/bootstrap.ts`, M12-29-F2 in `docs/build/TASKS-M12.md` | Task A1; the main technical blocker |
| The web app calls the API on its own address | `apps/web/src/api/client.ts` | One address: the load balancer sends the API's paths to the API, everything else to the `web` container (fits PADR-055 D) |
| One worker process runs every pool; PADR-055 A wants one deployment per pool | `src/app/worker.ts` | Task C4 adds the pool setting |
| The API refuses to start in production without `CRM_OPERATOR_ISSUERS` (an https address), and there is no Keycloak | `src/platform/config/index.ts` `assertApiProductionConfig` | The owner names one (owner list, item 9) |
| A customer-managed KMS key is needed from the first minute | [AWS] copies to another account need it; the key of an existing RDS database cannot simply be changed [CHECK] | D4, D5 |
| The S3 removal in 05e §2.5 is about database exports only | 05e §2.5 | The files bucket is still needed (C2, D4) |

## Rules for every task

- `infra/`, `.github/`, AWS, money and every deployment need the owner's yes (AGENTS.md). Each `terraform apply` and each deployment is approved one by one.
- Made-up data only outside production; no real person, clinic or number in a test, a log or a screenshot.
- Secrets never pass through Git, an image, a build argument, Terraform state or a log. Terraform makes empty secret entries; the owner's operator puts the values in. RDS makes its own master password (`manage_master_user_password`).
- No long-lived AWS key in GitHub or on a laptop: GitHub reaches AWS only by OIDC, with short-lived roles.
- Migration as its own step before the new version, with the schema number checked (runbook B6, B7).
- Every change to the order of a deployment also changes `docs/runbooks/deploy-release.md` in the same pull request.
- Facts marked [CHECK] stay marked until somebody reads the official page and writes the page and the date next to them.

## Order

A, B1, C and D1 start together now. Then D2 to D6 (written side by side, applied in order), D7, then B3.
**First run:** apply → bootstrap on an empty RDS → migrate → schema number → worker → API → `/readyz` → certificate test (runbook A0) → one made-up clinic → its sign-in code arrives → restore one snapshot.
Correct the runbook the same day.

---

# Lane A — repairs that must be in the first release

## M15-A1 Bootstrap with an RDS master user that is no superuser (M12-29-F2)
Status: in progress (worktree `dep-a`) · Depends on: nothing · Migration: no · Decisions: PADR-003, 019, 055
Steps: (1) the bootstrap works with a master user that has only `CREATEDB CREATEROLE` and no superuser: the database is made with an owner the master user may `SET ROLE` to, and a second run does not try
to change role attributes it may not touch; (2) a test with a stand-in user with just these rights in a PostgreSQL 18 container; (3) the last proof on an empty RDS test database (needs D5).
- [ ] First run with the stand-in user: `created` and `roles ready`; second run: `kept` and `roles ready`, no `permission denied`.
- [ ] Nothing gives the program the master user as a way around: the API, the worker and the tools never connect as it.
- [x] On an empty RDS database: done 2026-12-30 in the starter (PADR-104), with the real RDS master user (PostgreSQL 18): `crm created`, `roles ready`, then all 106 migrations ran as `crm_owner` and the API, the worker and the operator commands connected with their own roles. The second run (`kept`) was not repeated on RDS.
- [ ] `docs/runbooks/deploy-release.md` A2 and B4 say what was seen.
Safety cases: a run that stops half-way is finished by the next one (M12-29-F1 stays true); two runs at once are still refused or harmless.
Reviewers: isolation-auditor (roles and grants), independent-reviewer.
Needs from the owner: nothing until the RDS proof; then an empty RDS test database (D5 in non-production).

## M15-A2 API and worker refuse to start without their keys (M12-20-F2)
Status: to do · Depends on: nothing · Migration: no · Decisions: PADR-029, 055
Steps: in production the API **and** the worker refuse to start without `CRM_ERASURE_FINGERPRINT_KEY`, and without `CRM_DB_HOST`, `CRM_DB_NAME` or `CRM_DB_PASSWORD` (today they quietly mean `localhost` and
`crm_dev`). The two small gaps of M12-20-F2: `src/app/message-erasure.ts` refuses WhatsApp senders known only by a user id when the key is missing, and a refused erasure names `fingerprint_key_missing`.
Seen on 2026-12-26 with the `app` image (B1): in production the worker already stops without the erasure key, but by an uncaught error of the send path (`SendPortError: recipient_key_required_in_production`)
that does not name the setting; without `CRM_WEBAUTHN_ORIGIN` it also stops with a stack trace (`passkey site required in production`). The API names its missing settings cleanly.
- [ ] Each missing setting stops the start with its name and never its value, as one clear line, not a stack trace; one test per process.
- [ ] Development and tests keep their defaults.
- [ ] `tools/images/try.sh`: its INFO line "worker without CRM_ERASURE_FINGERPRINT_KEY: refused ... but does not name the setting" becomes PASS.
- [ ] Runbook step 3 loses the sentences "the program starts without it" and "not checked by anybody" for these settings.
Reviewers: independent-reviewer.
Needs from the owner: nothing.

## M15-A3 Two privacy repairs (M12-06b-F1 and F2)
Status: to do (worktree `dep-b` exists, no commit) · Depends on: nothing · Migration: probably yes · Decisions: PADR-029, 052
Steps: (F1) the Unite visit-type text (`unite_visit_type_map.raw_value`) is handled at an erasure and in the export so that a name typed there does not outlive the erased person; (F2)
`message_attempts.recipient_hash` no longer gives the same code for the same phone number in two clinics' exports (a key per clinic, or the hash left out of the export).
- [ ] F1: after an erasure the text of that person is gone from the table and from a new export.
- [ ] F2: the same made-up phone number in two clinics gives two different codes in their exports.
- [ ] Export, restore, move and offboarding still work on the changed data, one test each.
Isolation cases: another tenant's export is never readable; the codes of one clinic say nothing about another.
Reviewers: migration-reviewer (if a migration), isolation-auditor, independent-reviewer.
Needs from the owner: `db:commit` of the migration, after the migration review.

---

# Lane B — images and pipeline

## M15-B1 Three container images
Status: in progress (worktree `m15-b1`, branch `m15-b1-container-images`): built and tried 2026-12-26; stays in progress until B2 has scanned the images; **one step open: the checksum of the RDS certificate bundle (the owner's step)** · Depends on: nothing · Migration: no · Decisions: PADR-055 A, C, D; PADR-069 point 1
Steps, as built:
- `Dockerfile` at the repository root, one file with three targets, multi-stage, base images fixed by digest (multi-platform index), the Dockerfile frontend fixed by digest too:
  - **`app`**: one image for API and worker. Compiled with `tsc -p tsconfig.build.json` (`dist/`), production packages only (`npm ci --omit=dev --omit=peer --workspaces=false --ignore-scripts`; npm 11 still leaves some packages of the web workspace and the tools
    behind, so `tools/images/prune-packages.ts` keeps only what the root's `dependencies` reach: 99 MB → 45 MB), on
    `gcr.io/distroless/nodejs26-debian13:nonroot`: no shell, no package manager, user 65532. Node itself is process 1 and gets the stop signal (`ENTRYPOINT ["/nodejs/bin/node"]`).
    API: the default command `dist/app/main.js`; worker: the command `dist/app/worker.js`. `NODE_ENV=production` is set in the image.
  - **`web`**: `vite build` of `apps/web` on `nginxinc/nginx-unprivileged:stable-alpine` (user 101, port 8080). The security headers are made at build time from `apps/web/public/_headers`
    (`tools/images/web-headers.ts`, one source; a block for an unknown path stops the build). A deep link gets `index.html`. The API's paths (`/v1`, `/webhooks`, `/oauth`, `/livez`, `/readyz`) answer 404,
    never the app's page, and nothing is proxied. Only GET and HEAD. Source maps and `_headers` are not served. `index.html` and every other file outside `/assets` (service worker, workbox, icons, a manifest) are asked again every time (`no-cache`); `/assets/*` is kept a year.
    Access log: method, path without query, status, size, time. nginx itself is process 1 (the image's start script is not used).
  - **`ops`**: the full root install (graphile-migrate is a development package), `src/`, `tools/db`, `tools/ops`, `migrations/committed` (never `current.sql`), `.gmrc`; npm, npx, corepack and yarn removed.
    Commands are `node tools/db/bootstrap.ts`, `node node_modules/.bin/graphile-migrate migrate`, `node tools/ops/<tool>.ts`.
- `.dockerignore` is an allow-list: only what the images need is let in; `.env*`, `.git`, `.local`, tests, screenshots, documents, `node_modules` and old `dist` stay out even inside an allowed folder.
- The build stages run on the builder's own platform and the last stages only copy, so linux/arm64 and linux/amd64 both build.
- `tools/images/try.sh` (not CI): builds all three and checks them on this machine (below).
- **A stop with work in hand (review finding, MEDIUM, 2026-12-26).** Before, a stopping worker waited without a limit for the items in hand (`WorkerPool.stop`), the longest timeout of a kind is 300 s, and
  Fargate stops a task hard after its stop time (at most 120 s [CHECK in D7]). Now `stop({ graceMs })`: no new claims; the items in hand get `CRM_WORKER_STOP_GRACE_MS` (default 100 s; only 5 to 115 s
  are accepted, anything else stops the start), counted from the first moment of the stop, and a second stop shares the first; an item still running then is **given back**: its handler's signal is aborted, the process records nothing more for it, and its lease ends at once, so another worker takes it right away (attempt + 1,
  `reclaimed`) instead of after its lease. That is the path of a worker that died, so each kind's present rule holds unchanged: a kind that was speaking to an outside system finds its own record of it on the next
  attempt and answers "unknown outcome" or reconciles (messaging send `reclaimed_while_pending`, Unite write `submitting`), never sends twice. The old attempt is fenced in the process the moment it is given back: `inTenant`, `completeIn`,
  `deliverIn` and `stillClaimedIn` throw `FencedOut`, `heartbeat` and `claimSeenIn` answer false, so it records nothing, also before another worker took the item; if the database refuses the give-back, the item
  keeps its lease, as after a crash. The four mail loops (billing renewal, usage, webhook and ad-result notices) check the item's signal before each mail and stop. Log line
  `work.given_back_at_stop` (pool and kind only). `src/platform/work/index.ts`, `src/platform/runtime/index.ts`, `src/app/worker.ts`, `src/platform/config/index.ts`.
  Tests: `src/platform/work/stop-grace.test.ts` (beside the code: the builder may not write under `test/`; a test-writer may move it unchanged).
Node version: **26** (`node:26.15.1`), because PADR-069 point 1 moves the production image to Node.js 26 at its Active LTS. nodejs.org (read 2026-12-26): 26.x "Lithium" is LTS since 2026-10-28, newest 26.15.1 of
2026-12-17. CI already runs the tests on 24 and 26 (`.github/workflows/ci.yml`); `engines.node` in `package.json` still says `>=22.18` (a later clean-up, not needed for the image).
- [x] `app` starts as API against a local PostgreSQL 18 with production settings (made up) and answers `/livez` 200 and `/readyz` 200 `{"status":"ready"}`. (try.sh)
- [x] The same image starts as worker (`worker.started`). (try.sh)
- [x] API and worker stop on SIGTERM within 25 seconds with exit code 0. (try.sh)
- [x] A slow item finishes inside the grace time; an item over it is given back, taken at once by another worker and runs to its end exactly once; an outside send in flight is not made again (the next attempt
  records "unknown outcome"); the given-back attempt records nothing even before another worker took the item; a database that refuses the give-back leaves the item to its lease; a second stop shares the
  first; the setting takes 5 to 115 s only. (`src/platform/work/stop-grace.test.ts`, real PostgreSQL 18)
- [x] The worker in the image, stopped with one slow made-up item running and a grace of 3 s: stops in about 3 s with exit 0, the item is given back, and a second worker takes it at once (attempt 2,
  `reclaimed`, not after its 10-minute lease) and finishes it. (try.sh, `tools/images/try-slow-stop.mjs`, mounted for the try only)
- [x] Every root dependency loads inside the `app` image; once the AWS SDK is a dependency (C1, C2), its credential provider too. (try.sh)
- [x] All three run as a user other than root; `app` and `web` with a read-only root file system and no Linux capabilities (`web` with `/tmp` as a small in-memory volume). (try.sh)
- [x] The API refuses to start without `CRM_HTTP_TRUST_PROXY_HOPS` or `CRM_OPERATOR_ISSUERS`, and the worker without `CRM_WEBAUTHN_ORIGIN`, each naming the setting. (try.sh. The worker stops without the
  erasure key but does not name it: A2.)
- [x] No `.env`, `.git`, `.local`, test, screenshot, document or source-map file in any image outside the third-party packages; no TypeScript source and no shell in `app`. (try.sh)
- [x] `web` answers a deep link with `index.html` and every header of `apps/web/public/_headers` with exactly its value; the API's paths answer 404. (try.sh)
- [x] The bootstrap and the migration run from the `ops` image, read-only, and the schema number equals the build's `latest` (schema 96 after `main` was merged in). (try.sh)
- [x] `app` and `web` also build for linux/amd64 on an arm64 Mac, and node starts there (`x64 v26.15.1`). (try.sh with `TRY_AMD64=1`)
Sizes measured 2026-12-26 (files in the image / compressed): `app` 232 MB / 68 MB, `web` 58 MB / 28 MB, `ops` 545 MB / 175 MB.
Evidence: `TRY_AMD64=1 sh tools/images/try.sh` on 2026-12-26 (both platforms), then `sh tools/images/try.sh` on `main` `e78f1eaa` with the stop repair: 49 PASS, "try.sh: all checks passed" (one INFO line for A2, below); `src/platform/work/stop-grace.test.ts`, `test/proofs/a3-work-queue.test.ts`, `test/work-telemetry.test.ts` and `test/work-save-failure.test.ts` green.
- [x] **The RDS certificate bundle** (closed 2026-12-30: two downloads over HTTPS, from a desktop in India and from the starter's server in AWS Mumbai, the same sha256 and 114 certificates, each a self-signed Amazon RDS root authority; written into the Dockerfile with the date. The first run on AWS then showed the file was readable by root only: it is now copied with `--chmod=0755`). Before: the `rds-ca` stage downloads `global-bundle.pem` only from AWS's own truststore address with `ADD --checksum`. The checksum is not recorded yet: the download
  was not possible from this session (a guard blocks every command that names an AWS database address), and AWS publishes no checksum for the file [CHECK]. Until it is written, the zeros in the
  Dockerfile stop every build of `app` and `ops`, on purpose; certificate checking is never switched off instead. To close: download the file twice over HTTPS from two networks, compare the two sha256 values,
  read the certificates once (`openssl x509 -noout -subject -enddate` for each: only Amazon RDS root authorities), write the value and the date into the Dockerfile, and say in the commit where it came from.
  try.sh uses a stand-in file for its run (images labelled `crm.try=not-for-release`, never pushed).
- [x] An image scan by hand, 2026-12-30 (Trivy 0.77.0 as in `infra/check.sh`, fixable high and critical): app and ops 0; web had 39 (nginx 1.30.6 itself among them) and edge 21, both 0 after the official nginx 1.30.7 base, Alpine's fixes at build time and Caddy compiled again with Go 1.27.5. B2 still has to run it in CI.
Safety cases: no secret in any layer or build argument (every key comes from the container's environment; try.sh makes made-up keys per run and deletes them); nothing is pushed; no AWS call.
Known and accepted:
- ECS runs `web` with a read-only root only when the task gives `/tmp` a writable volume; the exact form on Fargate is in D7 [CHECK].
- `app` has no shell, so the container health check of D7 uses node: `["CMD", "/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:3000/livez').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]`.
- Whether ECS sends the image's `STOPSIGNAL` (`SIGQUIT` for nginx) or always `SIGTERM` [CHECK]; for static files both are fine.
- The worker that holds a lease may end it early, as built (PADR-049): the give-back only shortens a lease this worker holds itself (for the decision notes).
- Follow-up M15-B1-F1 (older than this change, not caused by it): connecting Gallabox (WhatsApp) should let a second attempt reconcile at once after a stop or crash, instead of only after its own checks.
- The runbook still says `npm run start:api`, `npx graphile-migrate` and `npm run ops:…`; with the images these become the commands above. B3 changes the runbook when the deployment uses the images.
Reviewers: independent-reviewer; isolation-auditor not needed (no tenant data path changed).
Needs from the owner: nothing to build. The recorded checksum is a fact anybody with a normal network can take; the owner only sees it in the review.

## M15-B2 CI: build and scan the images, check Terraform
Status: to do · Depends on: B1, D1 · Migration: no · Changes `.github/`: **owner's yes**
Steps: a CI job builds the three images for linux/arm64 and linux/amd64 without pushing, scans them (fails on high and critical findings that have a fix), runs `terraform fmt -check`, `terraform validate`,
`terraform test` with a mock provider and a policy scan. No AWS rights at all.
- [ ] The job runs on every pull request that touches `Dockerfile`, `.dockerignore`, `tools/images/`, `apps/web/`, `src/`, `package-lock.json` or `infra/`.
- [ ] A secret planted in a test layer is found by the scan (once, by hand).
- [ ] No step of the job has an AWS credential or calls AWS.
Reviewers: independent-reviewer.
Needs from the owner: yes to the `.github/` change; which scanner (recommended: one that runs as a container with a fixed digest).

## M15-B3 Deploy workflow
Status: to do · Depends on: B1, D7 · Migration: no · Changes `.github/`: **owner's yes**
Steps: GitHub OIDC, short-lived role, no stored AWS key. Order: push the image by digest; **stop until a person has migrated**; the worker, then the API. Started by hand, from a release tag,
with a named approver in the protected GitHub environment. One deployment at a time (GitHub concurrency lock).
- AWS trusts only this repository plus the protected GitHub environment; separate roles for "push image", "deploy" and "Terraform". The exact form of the OIDC `sub` claim: see D2 (the roles are in `infra/modules/github-roles`).
  AWS accepts one file per role, each a reusable workflow (`on: workflow_call`): `release-push.yml`, `release-deploy.yml`, `infra-plan.yml`; never reached from `pull_request_target` or `workflow_run` (they run on `main`; only the approval would stop them).
- The stop: the deploy job waits for its approval in the protected environment. The person first applies the new `migrate` task definition, runs `migrate` and checks the schema number (it prints none: B3 settles how to ask), then approves
  (`infra/README.md`, "One owner of the running version"). The job refuses a plan that changes anything but `api`, `web` and `worker`, so a forgotten `migrate` definition stops it; whether the migration ran, only the approver knows.
- Required reviewers work because the repository is public. On Free, Pro or Team they are lost if it becomes private [GitHub]; then the approval needs another way.
- [ ] A pull request cannot assume any of the roles (tried with the trust policy's own test, or by reading the claim) [needs AWS for the real proof].
- [ ] The workflow refuses anything but a `release/*` tag.
- [ ] The log shows no account number, address or plan.
- [ ] `docs/runbooks/deploy-release.md` describes the deployment with the images.
- [ ] The workflow refuses an image that carries the label `crm.try` (made by `tools/images/try.sh` with a stand-in certificate file), and an image whose `/etc/ssl/rds/global-bundle.pem` has another sha256
  than the one written in the `Dockerfile` (checked on the image it is about to push, by digest).
Reviewers: independent-reviewer.
Needs from the owner: yes to the `.github/` change; the two protected environments and the tag ruleset (owner list, items 11 and 12).

---

# Lane C — adapters, independent of Terraform

**Hard timeout (C1, C2):** one total deadline per call, covering all retries, plus short connection limits and few retries. A timeout is an error, never "not found". Do not trust the SDK's `requestTimeout`
alone: it may only warn [CHECK], so use an abort signal. For large files, limit the idle time and not the total time.
Both adapters are wired in **one** shared place for `main.ts`, `worker.ts` and the three tools (`offboard-tenant`, `restore-tenant`, `move-connections`). With different stores the offboarding tool would report 0
and nobody would notice. New settings for the bucket and the secret store; `FILES_ROOT` and `CRM_DEV_SECRETS_DIR` stay refused in production.

## M15-C1 Secret store adapter (AWS Secrets Manager)
Status: done 2026-12-26, against a made-up AWS; not switched on anywhere (needs D4) · Depends on: nothing · Migration: no · Decisions: PADR-079 decision 10, PADR-055 D
Steps: behind `SecretStore` (`src/platform/secrets/index.ts`): name = reference; the tenant is a tag in the same create call; `removeAllOf` reads every page and compares the whole tag (the rules in the port's comment).
- [x] Tested against a fake HTTP server: slow, hanging, throttled, half-failed pages, already gone. (`test/secrets-aws.test.ts`)
- [x] A timeout is an error, never "not found"; one deadline per call. (`test/secrets-aws.test.ts`)
- [x] API, worker and the three tools get the same store from one place (`src/app/stores.ts`). (`test/aws-stores-config.test.ts`)
- [x] Added by the rights audit: each secret carries the id of its deployment and its business; another one's secret answers its own code, never "not found". The start is refused when at least 3 secrets were found and none is ours. A secret no row names is deleted by a person only, with 7 days to undo. (`test/secrets-aws.test.ts`, `test/secret-orphans.test.ts`)
Isolation cases: `removeAllOf` of one tenant never removes another tenant's secret, also with a tag that starts the same.
Reviewers: isolation-auditor, independent-reviewer.
Needs from the owner: nothing to build; Secrets Manager behaviour on immediate delete and on reusing a name is checked in the AWS docs first [CHECK].

## M15-C2 S3 files adapter
Status: done 2026-12-26, against a made-up AWS; not switched on anywhere (needs D4) · Depends on: C3 before it is switched on · Migration: no · Decisions: PADR-055 D, PADR-058
Steps: behind `FilesAdapter` (`src/platform/files/adapter.ts`): multipart upload; "not found" is an own error; `removeTenant` removes every version and every unfinished upload.
- [x] The same contract tests run against the disk adapter and a fake S3. (`test/support/files-contract.ts`, `test/files-s3.test.ts`)
- [x] A timeout is an error, never "not found"; large files limit the idle time, not the total time.
Isolation cases: `removeTenant` of one tenant leaves every other tenant's files.
Reviewers: isolation-auditor, independent-reviewer.
Needs from the owner: nothing to build.

## M15-C3 Export files get an end date (M12-20-F4)
Status: done 2026-12-26 · Depends on: nothing · Migration: no · Decisions: PADR-058 C
Steps: the files of an export go after a fixed number of days, at most the 35 days of the erasure lag; the export of a clinic that is being deleted stays until the deletion. **Must be in before C2 is switched on.**
- [x] An old export answers 404. (`test/export-files-end.test.ts`)
- [x] A clinic being deleted keeps its export until the deletion. (`test/export-files-end.test.ts`)
Reviewers: isolation-auditor, independent-reviewer.
Needs from the owner: nothing.

## M15-C4 Worker setting: which pools a process runs
Status: done 2026-12-26, in `main` (#353) · Depends on: nothing · Migration: no · Decisions: PADR-049, PADR-055 A
Steps: a setting names the pools one worker process runs; a wrong name stops the start. Unset in development: every pool, as today.
- [x] A worker with pool (b) only claims nothing of pool (a). (`test/worker-pools.test.ts`)
- [x] A wrong pool name stops the start and names the setting. (`test/worker-pools.test.ts`)
Reviewers: independent-reviewer.
Needs from the owner: nothing. One worker service per pool is due before real clinics, or the owner records a change to PADR-055 A.

---

# Lane D — Terraform

For all of D today: write, `terraform validate`, `terraform test` with a mock provider, a policy scan. Terraform is not installed on this Mac (Docker is): run it from a container with a fixed digest.
A real `plan` needs an account. Everything is made by Terraform; by hand only: the accounts, the first sign-in, the secret values. Every apply needs the owner's yes. Changes go under `infra/`: **owner's yes**.

## M15-D1 Folders, versions, state, names, tags, budget
Status: files written and tested with a mock provider 2026-12-26 (`infra/`, `infra/envs`, `infra/modules/state`, `budget`); not applied, nothing ran on AWS · Depends on: the owner's yes to start · Migration: no
Steps: folder layout per account; Terraform and provider versions fixed; one state bucket per account (encrypted, versioned, locked, private); names and tags; a budget alarm.
- [x] `terraform validate` and `terraform test` pass with a mock provider; the policy scan has no high finding but two accepted in the files (public load balancer, outgoing calls). (`infra/check.sh`, 2026-12-26)
- [x] No account number, address or secret in the repository (the account ids come from the environment or a git-ignored file).
As built: `infra/README.md` (first run, secret values, one owner of the running version), `infra/check.sh` (containers with fixed digests, no network), Terraform 1.17.3, AWS provider 6.75.0. The state's lock is a file beside it:
DynamoDB locking is deprecated ([S3 backend](https://developer.hashicorp.com/terraform/language/backend/s3), read 2026-12-26). `envs/nonproduction` and `envs/production` differ in `settings.tf` only.
Reviewers: independent-reviewer.
Needs from the owner: the monthly budget limit (owner list, item 1).

## M15-D2 Organization rules and OIDC roles
Status: files written and tested with a mock provider 2026-12-26 (`infra/modules/organization`, `github-roles`), changed after the independent review the same day; **not done**: nothing was applied, AWS has judged none of these rules · Depends on: D1 · Migration: no
Steps: only the two Indian regions (exceptions for global services), CloudTrail, no leaving the organization, the OIDC roles of B3.
- [ ] The region rule is tried in non-production first (`region_rule_on` starts with non-production only).
- [x] The exceptions for global services are listed with their page: `infra/modules/organization/main.tf`, the part we need of the AWS example ([region deny](https://docs.aws.amazon.com/controltower/latest/controlreference/primary-region-deny-policy.html), read 2026-12-26).
As built: CloudTrail for all accounts and regions in the main account; no leaving, no work as root, no access keys but those of the two named SMTP users, who can do nothing but send mail; in the backup account only the break-glass role removes copies, the lock or the key; the switch for backup copies between accounts. The rules do not bind the main account itself.
Three GitHub roles (push, deploy, plan), each only for a job of this repository's number, in the protected environment, from a `release/*` tag (`plan`: `main`) and from its own workflow file. This repository uses GitHub's `sub` form with numbers (asked GitHub 2026-12-26;
[OIDC](https://docs.github.com/en/actions/reference/security/oidc)); AWS checks the claims `ref`, `environment` and `job_workflow_ref` too ([condition keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html), read 2026-12-26).
The deploy role applies new image digests through Terraform and nothing else; it reaches `api`, `web` and `worker` only.
**Decision (coordinator, 2026-12-26, after the re-check):** GitHub neither registers nor runs `migrate` and cannot pass its roles; a person runs the migration, as `ops` and `bootstrap`. Neither deploy nor plan reads a task log. Reason: who may
start or register `migrate` can replace its environment or its image and so run any code as the owner of the tables, who can switch off row security. Price: every release needs a person with an AWS sign-in between push and deployment.
- [ ] To be seen on AWS, unproven today: a pull request, another workflow file and another branch are refused each role; a deployment goes through with the deploy role's narrow rights (two AWS pages disagree on whether
  `ecs:RegisterTaskDefinition` can be limited to named tasks; if not, it is refused); an administrator of the backup account cannot remove a copy, while AWS Backup still removes expired ones.
Reviewers: independent-reviewer.
Needs from the owner: the organization and the three accounts (items 2 to 4), items 11 to 13.

## M15-D3 Network
Status: files written 2026-12-26 (`infra/modules/network`), nothing applied · Depends on: D1 · Migration: no
Steps: 3 zones; public, private and database subnets; one NAT gateway with a fixed IP; security groups; S3 gateway endpoint.
- [x] (in the files, with a test; look again after the first apply) No database port is open to anybody but the API, worker and ops tasks; no jump server.
Reviewers: independent-reviewer.
Needs from the owner: nothing beyond the accounts.

## M15-D4 Keys, secret entries, image registry, files bucket
Status: files written and tested with a mock provider 2026-12-26 (`infra/modules/keys`, `backup-key`, `secrets`, `registry`, `files-bucket`); not applied, nothing ran on AWS · Depends on: D1 (beside D3) · Migration: no
Steps: customer-managed KMS keys; empty secret entries; ECR; the files bucket (lifecycle: old versions removed, total life at most 35 days for exports); ECR and secrets copied to Hyderabad.
- [x] Terraform never holds a secret value (`check.sh` refuses the resources that would).
- [x] (in the files, with a test; look again after the first apply) The backup account has its own key, which production cannot use.
- [ ] The copy into the backup account works with the database key opened to that account only through AWS Backup and RDS (`kms:ViaService`) [CHECK in the first drill]. That the key must be shared: [copies](https://docs.aws.amazon.com/aws-backup/latest/devguide/create-cross-account-backup.html), read 2026-12-26.
As built: one key per kind of data. Removed files are gone 5 days later, so an export lives at most 35 days in all. The repositories in Hyderabad are made by Terraform, because one that replication makes has changeable tags and AWS's own encryption
([templates](https://docs.aws.amazon.com/AmazonECR/latest/userguide/repository-creation-templates.html), read 2026-12-26).
Reviewers: independent-reviewer.
Needs from the owner: who keeps the keys (item 10).

## M15-D5 The database (RDS PostgreSQL 18)
Status: files written 2026-12-26 (`infra/modules/database`), nothing applied · Depends on: D3, D4 · Migration: no
Steps: private; encrypted with our own KMS key; forced TLS with certificate check (`rds.force_ssl` 1); deletion protection; 35 days of backups; log settings without row values (as `compose.yaml`);
the first database name left empty; RDS manages the master password (no read replica possible with it [AWS]: switch it off before the later Hyderabad replica); a second zone in production from the start, in
non-production only for the drill.
- [ ] PostgreSQL 18 with db.t4g.medium in both regions [CHECK, still open]: the AWS table of instance classes names PostgreSQL 13 to 17 for it and says nothing about 18, for any class
  ([page](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.DBInstanceClass.Support.html), read 2026-12-26). Per region AWS only names a command: run `describe-orderable-db-instance-options` for both regions at the first sign-in.
- [x] Exact minor version: 18.7, on RDS since 26 November 2026 ([release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html), read 2026-12-26).
- [ ] `log_parameter_max_length` and `log_parameter_max_length_on_error` are not in the RDS list of parameters ([page](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Appendix.PostgreSQL.CommonDBATasks.Parameters.html), read 2026-12-26): the first apply shows whether RDS takes them.
- [ ] A1's proof runs here on an empty test database first.
Reviewers: isolation-auditor (roles), independent-reviewer.
Needs from the owner: approval of the apply; the limits of a new account (item 8).

## M15-D6 Load balancer, certificate, WAF
Status: files written and tested with a mock provider 2026-12-26 (`infra/modules/edge`); not applied, nothing ran on AWS · Depends on: D3, the domain · Migration: no
Steps: HTTPS only; ACM certificate; WAF with managed rules and a rate per IP. Path rules (read in `src/app` and `src/platform/http`, 2026-12-26):

| Path | Goes to | Note |
|---|---|---|
| `/v1/*` | API | Includes the public form, lead-source, website-tracking and WhatsApp-tap routes under `/v1/public/...` and the token endpoint `/v1/oauth/token` |
| `/webhooks/meta`, `/webhooks/gallabox/*` | API | Inbound webhooks; one rule `/webhooks/*` |
| `/oauth/google/callback` (exactly, GET) | API | M16-14a, in `main` since 2026-12-26 (#351; `src/modules/adresult/routes.ts`). Its query string carries a one-time code: **the load balancer and WAF logs must leave out query strings** |
| `/livez`, `/readyz` | API, but **not routed from the internet** | The target-group health check asks `/readyz` on each copy directly; the container check asks `/livez` (runbook B9) |
| everything else | `web` | The staff app, deep links and `/t/v1.js` (the tracking script). The web image answers 404 for every API path above, never the app's page |

The API serves no other path outside `/v1` today (searched: every route constant and every literal route registration). API documentation is a separate static build (`tools/api-docs`), not served by the API;
its public address is an open owner item.
- [ ] Load-balancer and WAF logs off, or on without query strings.
- [ ] A request to `/v1/...` never reaches `web`, a request to `/` never reaches the API (checked with `curl` after the apply).
As built: port 443 only (no port 80, not even a redirect); the certificate first, the listener after its DNS record (`certificate_validated`). Managed rule groups only count (`waf_blocking_rule_groups` moves one to blocking); one address may send
10,000 requests in 5 minutes, then 429; `/webhooks/` is outside every WAF rule. Logs and samples off, and WAF replaces the query string in all it puts out.
Read 2026-12-26: the load balancer's log holds the whole request line and is off by default ([access logs](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-access-logs.html)); path rules see the path without the query and
are case-sensitive ([rule conditions](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/rule-condition-types.html)); the common rule set refuses bodies above 8 KB, so that rule only counts ([baseline groups](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html));
data protection works for every output of WAF ([data protection](https://docs.aws.amazon.com/waf/latest/developerguide/data-protection-masking.html)).
Reviewers: independent-reviewer.
Needs from the owner: the domain and who changes its DNS (item 6).

## M15-D7 ECS Fargate services
Status: files written and tested with a mock provider 2026-12-26 (`infra/modules/services`); not applied, nothing ran on AWS · Depends on: B1, D4 to D6 · Migration: no
Steps: 2 API, 2 web, 1 worker (one per pool later, C4), the `ops` image as a one-off task; one IAM role per task; the load balancer asks `/readyz`, the container check `/livez`; stop time above 25 seconds;
automatic rollback. Settings: `CRM_HTTP_HOST=0.0.0.0`, `CRM_HTTP_TRUST_PROXY_HOPS=1`, `CRM_API_COPIES=2`, `PGSSLMODE=verify-full`, `NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem`, `CRM_SIGNUP_DAILY_CAP=0`.
The identity-remover password goes to the ops task only. Read-only root for every task; `web` gets a small writable volume for `/tmp` [CHECK the Fargate form]. ARM (Graviton) if Fargate on ARM is in Mumbai, else x86 [CHECK].
- [ ] The worker's stop time (`stopTimeout`) is at least `CRM_WORKER_STOP_GRACE_MS` (default 100 s) plus 10 s for the give-back; the Fargate maximum is 120 s [CHECK].
- [ ] Secrets come from Secrets Manager at container start; after a change of a secret the service is restarted [CHECK: ECS reads them only at start].
- [ ] The certificate test of runbook A0: without `NODE_EXTRA_CA_CERTS` `/readyz` says 503.
As built: `services_enabled` = false first (cluster, roles, task definitions), then secrets, bootstrap, migration, then true. One-off tasks: `migrate` (fixed entry point, only the password of the table owner, `CRM_DB_OWNER_PASSWORD`), `ops` (operator commands, no owner password) and `bootstrap` (the only one with the RDS master user; it also gets the owner's and the identity-remover's password, because it sets them). All three are started
by a person only; `ops` and `bootstrap` use `operator_image_digest`, so a release does not touch them. A failed deployment goes back by itself; the order is worker, API, web. **Needs C1 and C2 in the image** (`CRM_SECRET_STORE`, `CRM_FILES_S3_BUCKET`): without them the API and the worker stop at the start on `FILES_ENCRYPTION_KEY`.
[CHECK] answered, read 2026-12-26: ARM on Fargate is missing only in one zone of us-east-1, so it is there in Mumbai ([ARM](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-arm64.html)); `stopTimeout` at most 120 s
([ContainerDefinition](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html)); ECS sends the image's own stop signal ([task lifecycle](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-lifecycle-explanation.html));
secrets are read only at the start, a change needs new tasks (`secrets_revision`) ([secrets](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)); Fargate has no `tmpfs`
([Fargate differences](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html)), and an empty task volume belongs to root with 0755 unless the image declares it ([bind mounts](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/bind-mounts.html)):
a first container of the `web` task therefore runs `chmod 1777 /tmp` once. To try in the dry run: `web` starts; a missing file answers "not found" with the `s3:prefix` condition on the bucket listing.
Reviewers: independent-reviewer.
Needs from the owner: approval of the apply and of the first deployment.

## M15-D8 Mail (SES)
Status: files written and tested with a mock provider 2026-12-26 (`infra/modules/mail`); not applied, nothing ran on AWS · Depends on: the domain · Migration: no
Steps: SES domain and DNS records; a sending-only SMTP user, kept in Secrets Manager and changed on a schedule. If SES production access is late, PADR-094 allows any SMTP provider with TLS; no new decision.
- [ ] Until production access: mail only to verified addresses, 200 a day [AWS] — enough for the empty environment.
As built: domain, DKIM, own MAIL FROM, TLS required, an SMTP user that may only send as our one sender, and an empty secret. Terraform makes no access key (it would stand in the state): the operator makes it, turns it into the SMTP
password and stores `username` and `password`. "Changed on a schedule" is therefore a calendar task of the operator, not automatic.
Read 2026-12-26: 200 mails a day, 1 a second, verified addresses only until production access ([sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)); the address in Mumbai is `email-smtp.ap-south-1.amazonaws.com` ([endpoints](https://docs.aws.amazon.com/general/latest/gr/ses.html));
the SMTP password is made from the access key for one region ([SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html)).
Reviewers: independent-reviewer.
Needs from the owner: the sender address (item 9); the request for SES production access (item 7).

## M15-D9 Logs and first alarms
Status: files written and tested with a mock provider 2026-12-26 (`infra/modules/observability`); not applied, nothing ran on AWS · Depends on: D5, D7 · Migration: no
Steps: logs with an end date; first alarms (API 5xx, `/readyz` unhealthy, worker stopped, `worker.schema_not_usable`, `reason_code = fingerprint_key_missing`, the database's CPU and storage); a message to a person.
- [ ] No personal data in any log group (the privacy scan's rules).
As built: four log groups, 30 days (longer than 30 is refused), our key; alarms on 5xx, `/readyz` unhealthy, no healthy copy, worker stopped, the schema line, a missing or wrong erasure key, secrets of another deployment, a deployment that went back,
the database's CPU, storage and credits. The alarm on logins of the master user is written but waits for the database's log in CloudWatch.
Read 2026-12-26: ECS sends no number for a service without a running task, so silence is the alarm ([metrics](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/available-metrics.html)); the failed-deployment event
([deployment events](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs_service_deployment_events.html)); an encrypted topic needs the key opened to EventBridge ([troubleshooting](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-troubleshooting.html)).
Reviewers: independent-reviewer.
Needs from the owner: who gets the alarms (item 10).

## M15-D10 Backup copies
Status: files written 2026-12-26 (`infra/modules/backup`), nothing applied · Depends on: D2, D5 · Migration: no
Steps: copy of the automated backups to Hyderabad; a daily AWS Backup copy to the backup account (Vault Lock in governance mode first, PADR-058 B).
- [ ] Automated backup copy to Hyderabad with our own key **and** an RDS-managed master password, and whether 35 days are kept there. Read 2026-12-26: Mumbai to Hyderabad is supported
  ([page](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ReplicateBackups.html)), with a key in Hyderabad ([page](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/AutomatedBackups.Replicating.Enable.html)). The limits of the managed password
  ([page](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html)) do not name this copy, but none of these pages says that both work together or gives the longest time a copy is kept [CHECK in the first drill].
- [x] One copy step to another account **and** another region for an RDS instance: yes, also Multi-AZ ([page](https://docs.aws.amazon.com/aws-backup/latest/devguide/backup-feature-availability.html), read 2026-12-26).
- [x] Vault Lock on copies: "backup and copy jobs" outside the allowed days fail ([page](https://docs.aws.amazon.com/aws-backup/latest/devguide/vault-lock.html), read 2026-12-26). The page does not speak of copies from another account by name: see it once in the drill.
- [ ] The management account switches cross-account backup on (in the files: `infra/modules/organization`; [page](https://docs.aws.amazon.com/aws-backup/latest/devguide/create-cross-account-backup.html), read 2026-12-26).
- [ ] First drill: expired copies in the backup account are deleted on time, although the policy of the vault refuses deletion to everybody but the break-glass role and the service role of AWS Backup.
- [ ] First drill: the guard rule in the backup account (`<prefix>-vault-guard`) receives the events of the organization's trail: one refused call there, and the mail arrives.
- [ ] Before the first real clinic: one restore from each copy, really done.
Reviewers: independent-reviewer.
Needs from the owner: the backup account (item 3).

---

## What the owner must do, in this order

| # | Action | Waiting time outside our control |
|---|---|---|
| 1 | Say yes to: non-production first, a monthly budget limit, M15 starts now | none |
| 2 | Open the main AWS account with a company e-mail and card, **paid plan**. MFA on root; recovery codes on paper. A free plan closes by itself and may lack services [AWS] | **Yes:** card and account check. Length [CHECK] |
| 3 | Create the organization and three accounts: production, non-production, backup. Each needs its own e-mail address. The main account runs no programs | Usually short; account limit [CHECK] |
| 4 | Switch on Hyderabad (ap-south-2, off by default [repo]) in production, non-production and backup | **Yes**, some time [CHECK] |
| 5 | Personal sign-ins with MFA (IAM Identity Center) for the owner and one operator. No shared user, no access keys | none |
| 6 | Give the domain and say who can change its DNS. Choose names, for example `app.<domain>` and `staging.<domain>` | **Yes:** DNS and certificate check; longer if the domain must be bought |
| 7 | **Ask for SES production access in Mumbai as soon as the domain is verified**, in the account that will send. Type: transactional. A website address is needed | **Yes:** first answer within 96 hours, can take longer [AWS] |
| 8 | Look at the Fargate and RDS limits; ask for more if a new account is low [CHECK] | **Yes**, if a request is needed |
| 9 | Name the operator address for `CRM_OPERATOR_ISSUERS` and the sender address | none |
| 10 | Decide who keeps the keys and who gets the alarms | none |
| 11 | Create the protected environments `nonproduction` and `production` in GitHub, each with the approver, open to `release/*` tags and `main` only | none |
| 12 | Create a tag ruleset in GitHub for `release/*`: only named people create such a tag, nobody moves or deletes one | none |
| 13 | Make the break-glass role in the backup account before the organization rules are applied: named people, MFA, only for emergencies and changes of the vault. The first apply of `envs/backup` runs as this role | none |
| 14 | Approve each `terraform apply` and each deployment | our own speed |

**Who keeps the keys:** two named people, not one. Values live in Secrets Manager; the operator makes them with a tool and never sends them by chat or e-mail. The keys for identity (two), second factor, erasure and files
are **not** in a database backup, so keep a sealed offline copy. **Never change the erasure key later.** The backup account has its own key and sign-in, which production cannot use.

## What may wait, and what must never wait

**May wait until after the first empty environment:** C1 to C4 switched on (without them: no webhooks, no Unite, no exports, no deletion of a clinic; all needed before the first real clinic); an own outgoing
address and network rules for the webhook worker (before webhooks run); one worker service per pool (before real clinics, or the owner changes PADR-055 A); the second database zone in non-production; full
dashboards, proofs B1 to B13, load test, Hyderabad drill, compliance-mode Vault Lock, recovery replica, AI.

**Must never wait, also not in the empty environment:** separate accounts, MFA, CloudTrail, no long-lived AWS key; the database private, encrypted with our own key, forced TLS with certificate check, deletion
protection, 35 days of backups, logs without row values, first database name empty; secrets outside Git, images, Terraform state and logs; the erasure key set before the first start; WAF, HTTPS only,
load-balancer and WAF logs off or without query strings; made-up data only outside production; signup closed; the migration as its own step with the schema number checked.

**Before the first real clinic:** production's backup copy to Hyderabad from day one; the daily copy in the backup account; one restore from each, really done; lane A finished.

## Monthly cost drivers (names only)

Mostly fixed: RDS instance (double with a second zone), Fargate containers (API, web, worker), load balancer, NAT gateway, public IPv4 addresses, WAF rules, KMS keys. Grows with use: RDS storage and backups,
the Hyderabad copy and transfer between regions, NAT traffic, logs and metrics, S3, ECR, SES. Grows with clinics: Secrets Manager charges per secret, and every connection has its own. Each full environment
costs the fixed part again. PADR-055 H has an estimate from 2026-10-12; recalculate it in the AWS Pricing Calculator before owner item 1.

## Risks

| Risk | What we do |
|---|---|
| The bootstrap fails on RDS | A1 now; try it on an empty RDS first. Never give the program the master user as a way around |
| Hurry leads to clicking by hand in the console | Everything from Terraform. By hand only: accounts, first sign-in, secret values |
| The public repository shows too much | No plans or numbers in logs; secret scan; the AWS role refuses pull requests |
| Old secrets after a change | ECS is expected to read secrets only at container start [CHECK]: restart after each change |
| SES needs a long-lived SMTP password | Sending-only user, kept in Secrets Manager, changed on a schedule |
| The region rule blocks a global service | Try the rule in non-production first |
| Expired files stay as old versions | Lifecycle removes old versions; total life at most 35 days |
| M16 merges change the release each hour | Cut one release tag; deploy only that |
| Two migrations at once | One deployment at a time (GitHub concurrency lock) |
| An image is built with the stand-in certificate file | Only try.sh uses it; those images are labelled `crm.try=not-for-release`; B2 and B3 build without the override, so the checksum stops them until it is recorded |

## Check in the AWS documentation before use

- PostgreSQL 18 with db.t4g.medium in both regions, and the exact minor version.
- Automated backup copy to Hyderabad with our own key **and** an RDS-managed master password, and whether 35 days are kept there.
- AWS Backup: one copy step to another account **and** another region for RDS; Vault Lock on copies from another account (already open in PADR-058 B).
- Fargate on ARM in Mumbai (else x86); a read-only root with a writable `/tmp` on Fargate; whether ECS uses the image's stop signal. Secrets Manager: deleting at once, and reusing a name.
- Region-deny exceptions; Hyderabad activation; new-account limits.
- Whether AWS publishes a checksum or signature for the RDS certificate bundles.

## M15-S1 The starter for Magnum's own use (PADR-104)
Status: applied 2026-12-30 (branch `m15-starter-infra`); **waiting for three owner steps** before the web address works · Depends on: D1, the owner's yes to the setup (2026-12-30) · Migration: no · Changes `infra/`, `.claude/hooks/`: **owner's yes, given 2026-12-30**

The owner chose a lean start instead of the full design for the internal stage: one account, one region, one server. What it is and why: PADR-104 and `infra/README.md`, "The starter".
The four programs run in ECS on one EC2 server (m6g.medium: on 2026-12-30 Mumbai had no t4g.small or t4g.medium in any zone; the owner chose m6g.medium), RDS PostgreSQL 18 in one zone, HTTPS by
the `edge` image (Caddy).

- [x] `infra/envs/starter` and `tools/images/edge.Dockerfile`: tests with a mock provider (3 runs), the database module's tests (7), format and policy scan pass; a plan after the apply shows no change.
- [x] The bootstrap, the 106 migrations and the four programs on AWS: API ready (`/readyz` 200 on the server), web 200, worker started with pools a to d; the edge answers on the server (plain HTTP sends to HTTPS). From outside (HTTPS, health addresses 404) not checked yet: needs the DNS.
- [x] Secrets: made by a script, put in from files deleted afterwards, never printed; one offline copy for the owner; three different database passwords. The RDS master password was changed by RDS after the bootstrap.
- [x] The first owner of the operator console (`create-first-owner`, ticket OPS-0001): the address came from a secret entry, never a flag, an override or a log.
- [ ] **Owner:** the 4 NS records of the CRM's name at the domain's registrar. Until then no certificate, no web address, no DKIM for the mail domain.
- [ ] **Owner:** the confirmation link in the alarm e-mail (AWS notifications), and the verification link of AWS mail for the owner's address (the account's mail is in the SES sandbox).
- [ ] After the DNS: HTTPS on both names, sign-in with the e-mailed code, the console's first sign-in (authenticator app), Magnum made from the console's "New business".
- [ ] The database from a desktop client: the tunnel is ready (`infra/README.md`); a read-only login of its own is not made yet (a new role needs a migration and the catalog check: owner's yes).
- [ ] Found on the way, for the owner: `infra/check.sh` can report "all checks passed" without running the Terraform steps when Docker runs in a VM that does not share the system's temporary folder (Colima): its helper scripts are written to `mktemp -d`. Format and policy scan run; init, validate and test did not. To repair in `infra/check.sh` (owner's yes).
- [x] Independent review of the branch (2026-12-30): no high finding. Medium, fixed in the branch: a new `secrets_revision` now starts the services again (`force_new_deployment`, `triggers`, as
  `infra/modules/services`); Caddy's own error log keeps no address, query string, headers or client address (tried: a planted code in a query string does not reach the log); PADR-104 recorded (`05f` §54).
  Low, fixed: the health block now runs (`/livez`, `/readyz` 404 on both names, tried), the README's server size. Found while recording PADR-104 and fixed: the payment callbacks `/ops-hooks/*` reach the
  API in both edges (the Caddyfile and `infra/modules/edge`, with its test).
- [ ] Low, left for later (the review's items): a new server's first start can stop when `dnf install` fails before its address is attached (the "down" alarm rings), and a change to the user-data
  template stops and starts the server without running the script again (`user_data_replace_on_change`); the first owner's address reaches every ops task (empty the entry and drop it from the ops
  task after the first owner exists); the Bash guard can be gone round by rebuilding a database address in the shell (true before the exception too: the guard is best effort); a swap metric in the
  heartbeat (PADR-104 trigger 2).


## M15-S2: Unite addresses live from the ops console (no restart)
Status: built and reviewed 2026-12-30 (branch `m15-unite-live-hosts`, from `m15-starter-infra`) · Migration: 000107 (expand only), committed 2026-12-30 · Owner's rule (2026-12-30): no setting may ever need a server restart

Today the Unite API hosts were server settings read once at start (`UNITE_SANDBOX_URL`, `UNITE_PRODUCTION_URL`); on AWS neither was set, so a Unite connection saved but its polls held quietly. Now the host in
force is found on every Unite call: the value an owner set on the console's Platform settings page, else the server setting, else the built-in host (sandbox only:
`https://ucexternalapiprod.uniteuae.care`, `docs/status/UNITE-CONTRACT-GAPS.md` L1; production has none until Unite gives it). The API and every worker read the console value with a 30-second cache,
so a change applies without a restart (the API at once, the workers within the window).

- [x] `src/platform/settings/unite-hosts.ts`: the check (https only; a host on `uniteuae.care` or `uniteemr.org` or a subdomain; no user, password, port, path, query or fragment; stored as its
  origin; empty clears), the live resolver and the write. A stored value is checked again when read. A failed read (schema 106 has no `value_text`) falls back to the server or built-in host.
- [x] `uniteClients` takes the resolver; the client cache key already has the host, so a changed host makes a new client. `apiFor` / `readerFor` may now answer a promise (poll, write, watch, restore read).
- [x] Ops route `PUT /ops/v1/platform/settings/unite-hosts/{environment}` (owner only, `settings.change`, reason and optional ticket; activity-log action `settings.unite_sandbox_url` /
  `settings.unite_production_url`, a refusal logged with its code, never the typed value); `GET /platform/settings` answers `uniteHosts` with the source of each. Contract: `api/ops-openapi.yaml`, types regenerated.
- [x] Console: "Unite addresses" section on Platform settings (Sandbox, Production): the address in use and where it comes from, save, clear, field errors; the same check as the server.
- [x] Migration in `migrations/current.sql`: `platform.platform_setting.value_text` (nullable), `value_int` drops NOT NULL, checks "exactly one of the two" and "an https origin", `grant update (value_text)`
  and `grant delete` (clearing removes the row) to crm_app. On commit it is schema 107: `SUPPORTED_SCHEMA.latest` moves to 107; `min` may stay 106 (the code tolerates 106).
- [x] Tests: `test/unite-hosts-live.test.ts` (precedence, a live change after the cache window, a new client for a new host, refusals of a foreign host / http / credentials / port / path /
  query / fragment, the database check, owner can set, support refused, log rows). `test/restore-unite-cli.test.ts`: "Unite down" is now a local address that answers nothing (with no host set the sandbox
  has a built-in one). `test/unite-poll.test.ts`: two casts.
- [x] Migration committed as `migrations/committed/000107-m15-s2-unite-hosts-as-live-platform-settings.sql` (owner's db:commit, 2026-12-30, after the migration-reviewer);
  `SUPPORTED_SCHEMA` is `{ min: 106, latest: 107 }` (this build still runs on 106: the host read falls back).
- [x] Owner approved on 2026-12-30 the proof A1 change: crm_app gets update on `value_text` and delete on `platform.platform_setting` (`test/proofs/a1-m17-platform.test.ts`).
- [x] Review fixes: a read in flight is dropped on a change (no old host kept); Unite calls refuse redirects (`redirect: 'error'`); the restore and move tools log a failed host read (code only);
  a foreign host written around the code is never used (test). Each set and clear writes the log line `ops.unite_host_changed` after the commit, through the one logger: environment, old origin
  (or `none`), new origin (or `cleared`), operator id and the correlation id of the activity rows (`ops_action_id`). Origins only, never personal data.
- Review status (2026-12-30): migration-reviewer H1 fixed, H2 owner-approved; isolation-auditor M1 fixed, M2 handled by the log line (the column is a follow-up below); L1, L6 and L8 fixed; the
  rest are follow-ups.
- [ ] Follow-up: the old and new origin in the activity record itself: a nullable `detail jsonb` on `platform.operator_action`, written only for the two Unite host actions through
  `recordOperatorAction` (a migration: owner's yes). Until then the log line above is the record.

## M15-S7: WhatsApp tracking for websites (PADR-105)
Status: **PLAN APPROVED by the owner 2026-12-30** ("Yes, build it"); **S7-1 built 2026-12-30** (tests written, not run; migration not committed); **S7-2 built 2026-12-30** (script, tests written, not run); **S7-3, S7-5 and S7-4 built 2026-12-30** (tests written, not run); **review fixes and the owner's answers of 2026-12-31 built** (tests written, not run; see "Review fixes of 2026-12-31") · Branch `m15-whatsapp-visitor-id` (from `m15-unite-live-hosts`) · Migration: yes, one, expand only (schema 108) · Contract: yes
· Owner's scope of 2026-12-30: a product feature under Integrations → WhatsApp, for any business on any website (kinds A, B and C below). No code is written before the owner says yes.

### Step 1: what is there today (read in the code, 2026-12-30)

| What | Where | Today |
|---|---|---|
| The script | `apps/web/public/t/v1.js` (486 lines), guide `docs/runbooks/website-tracking.md` | Loads its settings (`GET /v1/public/websites/{key}/tracking` → consent mode, kept URL names, kept click ids), keeps one `localStorage` record `crm_tracking` (random visitor id, first and latest touch, click ids). Sends nothing about a visitor until a form or a WhatsApp tap. |
| `window.crmTracking` | `v1.js` `init()` | `version` (1), `getVisit()` (copy of the visit or null; never throws), `whatsapp(url)` (the address with a code, else the same address), `consent(true/false)`. |
| WhatsApp tap | `v1.js` `onTap`, `tap`, `addRef`; `src/modules/integration/whatsapp-tap-route.ts`; `src/platform/inbound/whatsapp-taps.ts` | Only links marked `data-crm-whatsapp` (capture-phase `click` and `auxclick`). The browser makes `XXXXX-XXXXX` (10 Crockford signs, 50 bits), adds `Ref: XXXXX-XXXXX` as the message's last line, gives the link its own address back at once, and sends `{code, visit}` to `POST /v1/public/websites/{key}/whatsapp-taps` (`keepalive`, `text/plain`, no cookie, no Referer). The server keeps SHA-256 of the code + the cleaned visit in `inbound.whatsapp_tap` for 7 days (limits: 20 a minute per source, 600 stored a minute and 20,000 waiting per website); `tap-purge.ts` deletes unused ones hourly. |
| Inbound WhatsApp | `src/platform/http/routes/gallabox-webhook.ts` → raw message stored → work item → `src/platform/inbound/process.ts` | One transaction: platform conversation row, staff thread and Contact (`src/app/inbound-identity.ts`), keyword, message on the thread, then `joinTap`: a code in the text takes its row (`delete … returning`, sent time before expiry) and `joinConversationVisit` (`src/modules/conversation/commands.ts`) writes `conversation.conversation_visit`; a thread that names an open lead fills the lead's empty places. In a savepoint, skipped from the 3rd attempt: a message is never lost. |
| Leads from WhatsApp | same | **A WhatsApp chat does not make a lead today.** It makes a Contact and a thread. A lead comes from a form, Meta, a webhook, staff ("Link to a lead" in the inbox, which fills the lead from the chat), or an automation. |
| Forms | `src/platform/inbound/visit-envelope.ts`, `form-submission-route.ts`, `hosted-form-public-route.ts` | The optional `visit` beside the answers. Unknown keys are dropped, so new keys are backward compatible both ways. |
| Website settings | `inbound.website` (000085: name, public key, allowed origins, consent mode, status, last seen); `src/platform/inbound/websites.ts`; staff API `/v1/tracking/websites`; screen Ads → Websites (`apps/web/src/screens/ads/websites.tsx`, `websites-form.tsx`) | No WhatsApp setting. `last_seen_at` moves at most hourly when the script loads its settings. |
| Integrations → WhatsApp | `apps/web/src/screens/settings/whatsapp.tsx` (+ `-sections`, `-data`, `-rules`, `-words`), route `/integrations/whatsapp` | Gallabox connections, checklist, locations, templates, contact time. No website part. |
| Erasure | `src/modules/inquiry/commands.ts` (erasure deletes `inquiry.first_touch_identifier`, touches, click ids); `src/modules/conversation/commands.ts` (deletes `conversation_identifier`, `conversation_visit`) | A value stored in those rows is erased with the person without new erasure code. |
| Who uses it | — | Nobody yet: the script is deployed on the starter but on no customer page, and no Gallabox number is connected. Magnum's site runs Ledsak and puts `v_…` at the START of every message, with no label. So nothing live needs migrating; v1.js must still stay backward compatible (cached copies, the guide). |

### Decisions (each with its reason)

1. **Three kinds, one setting per website, `whatsapp_mode`:** `marked` (today, the default: only `data-crm-whatsapp` links), `auto` (kind A), `site_id` (kind B). Kind C is not a mode: the JS API works in every mode. Reason: a website is one setup; the default keeps every existing page as it is.
2. **A, which links:** in `auto`, every `wa.me/<number>`, `api.whatsapp.com/send?phone=`, `web.whatsapp.com/send?phone=` and `whatsapp://send?phone=` link, found at click time by one capture-phase listener on the document (so links added later by code and single-page apps need nothing more), plus `window.open` of such an address. A link with no number (a "share on WhatsApp" link) is never touched. If the business lists its numbers, only those numbers. Reason: works with no code on the site, and never changes a share link or somebody else's number.
3. **A, code format and place: unchanged, `Ref: XXXXX-XXXXX` as the last line.** Reason: the server already finds it, cached v1.js copies keep working, 50 bits cannot be guessed, the label tells the customer what it is, and the last line is the place people do not edit (the cursor is at the end, the code is on its own line). A shorter code was weighed: it saves 6 signs and costs guessing safety and a second format.
4. **`window.open`:** the script wraps `window.open` once; for a WhatsApp address it does what a click does (A: code; B: record), then calls the original with the same arguments. Any fault calls the original with the original arguments. A page that sets `location.href` to WhatsApp cannot be seen: the guide says to use `crmTracking.whatsapp(url)`. Reason: covers most chat widgets without touching page code; never breaks the page.
5. **B, where the ID is read: fully set per website**: `local_storage` key, `session_storage` key, `cookie` name, or `global` (a dotted page variable such as `myTracker.visitorId`, a string or a function with no arguments, called inside try/catch). Name at most 100 characters. Reason: the owner's point that the key differs per website; covers the trackers we know without code on the site.
6. **B, when it is read:** at the click (capture phase), again at the end of the same click (a bubble listener on `window`, after the other tracker's own click code), and once more 0 ms later; sent once per click. At `pagehide` and `visibilitychange` the ID is read only into our own browser record (nothing sent), so the next click has it even if the other tracker is slow. Reason: the other tracker may make the ID in its own click handler, which runs after ours.
7. **B, nothing in the message or link changes, not even `data-crm-whatsapp` links.** Reason: the owner's rule for Magnum: no `Ref:` line.
8. **B, the pattern: a small safe language, plus named presets.** Allowed: plain signs, `\b`, `\d`, `\w`, sets like `[0-9a-z_]` (no negation), and counts `{m}`, `{m,n}`, `{m,}`, `?` (an open count is capped at 64). Not allowed: groups, `|`, `*`, `+`, back references, look-arounds, flags. At most 200 characters and 8 counted parts; **two counted parts must be separated by a plain sign neither can match** (as `_` in the example); a match is 6 to 100 characters. The server compiles it, the browser gets the checked text. Presets: "`v_` + letters/digits + `_` + letters/digits" (the first customer's shape, `\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\b`), "UUID", "custom". Reason: the pattern runs on every message in the worker; this language cannot backtrack badly (each counted run ends at a fixed sign), needs no new dependency (RE2 is a native module), and still takes the real-world pattern as written. Checked by one function on the server; the page's "test this pattern" box asks the server.
9. **The time limit: 7 days, and the visit must be recorded before the message was sent (2 minutes' grace for clocks).** Reason: a WhatsApp message follows the click within minutes; 7 days is the existing tap limit and purge; the grace covers a phone clock a little ahead.
10. **Matching order in the inbox:** codes first (last line, first line, then anywhere; at most 3), then for each website of the business in `site_id` mode its pattern (start of the message, end, then anywhere; at most 3 candidates; the text read is at most 4,096 characters). The first candidate with a stored visit wins. Reason: a code is per click and exact; an ID is per browser.
11. **B on the server:** stored under SHA-256 of (website id, ID) in a new table `inbound.whatsapp_site_visit`, never the raw ID; up to 3 visits per fingerprint for 7 days (the oldest goes). A message joins the newest one recorded before it and deletes every one of that fingerprint up to that time ("taken once"); later ones stay for a later message. Earlier visits are history in the joined visit itself (its `first` and `latest` touch) and on the lead's first touch, which never changes. Reason: privacy (no raw ID in a public-fed table), the same 7-day purge, and a second click after the message cannot steal the join.
12. **One public route, one join path.** `POST /v1/public/websites/{key}/whatsapp-taps` takes `{code, visit}` (today) or `{site_id, visit}` (new; the website must be in `site_id` mode and the ID must fully match its pattern, else the same 204 and nothing stored). The same admission, origin check and limits. The inbox uses the same `joinTap` → `joinVisit` port → `joinConversationVisit`. Reason: one path per concern.
13. **The code or ID shown on the chat and the lead.** Two nullable columns on the identifier rows that erasure already deletes: `conversation.conversation_identifier` and `inquiry.first_touch_identifier`: `site_visitor_id` (the ID as matched) and `whatsapp_ref` (the used code). Filled once, never changed into another value (the existing trigger rule), copied to the lead with the rest of the chat. Shown to people who may see the lead's ad data (the same field visibility as click ids), with a copy button. Never in logs, metrics, the change feed, webhooks, events, audit data or addresses. Reason: staff need it to find the person in the other tracker; reuses the erasure and the visibility rule that exist.
14. **`getVisit()` carries it, so forms do too:** new optional keys `site_visitor_id` (read fresh at each call, B) and `whatsapp_ref` (this page's code after a tap, A). The server's visit reader accepts both (checked: 6-100 signs of `[A-Za-z0-9._:-]`; a code in its normal form) and the lead from the form stores them in the same columns. Old servers drop unknown keys; old pages never send them. Reason: forms and WhatsApp share one visit; the public form body stays backward compatible.
15. **Consent: exactly as taps today.** In "wait" mode without consent: no code, nothing sent, nothing read into our record, `getVisit()` null. Reading the other tracker's value is a read, but sending it waits for consent like everything else. Reason: one consent rule for the whole script.
16. **Nothing is sent for a visitor who never clicks WhatsApp or sends a form** (the owner's rule, kept). The live check uses what is already sent: `last_seen_at` (script loaded its settings, hourly), plus new `last_whatsapp_click_at` (a click stored) and `last_whatsapp_match_at` (a chat joined), each written at most once a minute per website. Reason: proves the setup end to end without any new send.
17. **Settings data model: new columns on `inbound.website`**, not a new table: `whatsapp_mode`, `whatsapp_numbers` (up to 10, digits only, 7-15), `site_id_source`, `site_id_name`, `site_id_pattern`, `last_whatsapp_click_at`, `last_whatsapp_match_at`. Edited through the existing website routes (same version, If-Match, audit with codes only). The settings answer gets an optional `whatsapp` part; v1.js of today ignores it. Reason: one record, one version, one cache, one audit path.
18. **The page: Integrations → WhatsApp → "Website tracking"** (`/integrations/whatsapp/websites`), in plain words: (1) pick the website (link to Ads → Websites to add one); (2) "How does your site open WhatsApp?" with three choices: "Find my WhatsApp buttons by itself (most websites)", "My site already adds its own visitor ID", "My developer will connect it"; (3) the tag to copy, with the key filled in; (4) steps for HTML, WordPress, Shopify, Wix, Webflow, Google Tag Manager and React/Next.js (`async`; Next.js `next/script` `afterInteractive`); (5) for B: where the ID is (choice + name), the pattern (preset or custom) with a "test this pattern" box (paste a sample message, see what is found), and the business's numbers; (6) live check: script last seen, last WhatsApp click, last chat matched, and a test link (the website's address with `?utm_source=crm_test`, so the chat arrives marked "crm_test"); (7) troubleshooting: ad blocker, third-party chat widget, edited message, no consent, the page's address not in allowed origins, content security policy. Reason: the owner's list; one place a non-technical person can finish.
19. **The JS API for developers (C):** `crmTracking.whatsapp(url)` (A: the address with the code; B: records the visit; else the same address), `crmTracking.getVisit()`, `crmTracking.consent(yes)`, plus new `crmTracking.ready(callback)` (called once the settings are known, at once if they are; never throws) so a custom button knows the mode. A page must guard with `window.crmTracking ?` as today; every method answers the original address or null on any fault. Reason: the existing API, one small addition for timing.
20. **No personal data in the console, ever**: the script writes nothing to the console. Reason: the owner's rule; the page's live check replaces console debugging.

### The build, in 5 tasks

| Task | What | Who / runs | Depends on |
|---|---|---|---|
| **S7-1** Contract and migration | `api/openapi.yaml` (website `whatsapp` part and read-only check times; settings answer `whatsapp`; tap body `code` or `site_id`; `POST /v1/tracking/websites/pattern-check`; `site_visitor_id` and `whatsapp_ref` on the lead's and the chat's identifiers; visit keys), types regenerated; `migrations/current.sql` (below); the pattern checker and compiler `src/platform/inbound/site-id-pattern.ts`; the website settings write and read. | backend, alone (owns `current.sql`) | owner's yes |
| **S7-2** The script | `v1.js`: modes, auto-detect (decision 2), `window.open` (4), B read (5, 6), `getVisit()` keys (14), `ready()` (19); stays v1 (backward compatible); guide `docs/runbooks/website-tracking.md`. Script tests in `apps/web/src/tracking-whatsapp.test.ts` / `tracking-script.test.ts`. `modern-web-guidance` first. | frontend-builder (script only) | S7-1 contract |
| **S7-3** Server: store and match | Tap route takes `site_id`; `inbound.whatsapp_site_visit` store and take; matching order (10); marker to chat and lead (13); purge extended (same work kind); check times (16); visit reader keys (14). Tests: setting off changes nothing; only a fingerprint stored; newest before the message wins, once; no match as before; another tenant's never joins; erasure removes the ID. | backend | S7-1 |
| **S7-4** A lead from a WhatsApp chat | **Depends on the owner's answer to question 1.** A business setting on the WhatsApp page; a new chat (no open lead for the Contact) makes a lead in the same processing transaction, after the join, through the lead-intake path; no visit → source "WhatsApp – source unknown". In a savepoint like the join: never loses the message. | backend | S7-3 (same files: `process.ts`, `inbound-identity.ts`) |
| **S7-5** The page | Integrations → WhatsApp → Website tracking (18), the lead's and chat's ID display (13). `modern-web-guidance` first, ui-reviewer after. | frontend-builder | S7-1 contract |

In parallel after S7-1: S7-2, S7-3 and S7-5. S7-4 after S7-3. Reviews: isolation-auditor (S7-1, S7-3, S7-4), migration-reviewer (S7-1, before the owner's `db:commit`), ui-reviewer (S7-5), independent-reviewer at the end.

### Migration outline (one `current.sql`, expand only, ends with schema 108)
- `inbound.website`: add `whatsapp_mode text not null default 'marked'` (check in `marked`, `auto`, `site_id`), `whatsapp_numbers text[] not null default '{}'` (at most 10, each `^[1-9][0-9]{6,14}$`), `site_id_source text` (check in `local_storage`, `session_storage`, `cookie`, `global`), `site_id_name text` (1-100, no control sign), `site_id_pattern text` (1-200), check "`site_id` mode has all three", `last_whatsapp_click_at`, `last_whatsapp_match_at`; `grant update` on the new columns to crm_app. Adding columns with a constant default changes the catalogue only.
- New `inbound.whatsapp_site_visit` (`tenant_id`, `id` uuidv7, `website_id`, `id_hash bytea` 32 bytes, `visit jsonb` ≤ 16 KiB, `created_at`, `expires_at` ≤ 7 days): `platform.protect_tenant_table` (RLS enable + force, the standard policy), PK `(tenant_id, id)`, indexes `(tenant_id, id_hash, created_at)`, `(tenant_id, expires_at)`, `(tenant_id, website_id, created_at)`; FK to the website `on delete cascade`; crm_app select, insert, delete (no update); not exported; offboarding deletion order.
- `conversation.conversation_identifier` and `inquiry.first_touch_identifier`: add `site_visitor_id text` (check `^[A-Za-z0-9._:-]{6,100}$`) and `whatsapp_ref text` (check the code form); the existing "fill an empty place, empty a value, never change one into another" trigger rule covers them; grant update on them.
- `platform.schema_version()` → 108. `SUPPORTED_SCHEMA = { min: 107, latest: 108 }`: the new reads go through one function that falls back to `marked` and no ID on schema 107 (as M15-S2 did), so a worker of the new build still runs on 107 during a release.
- S7-4's business setting (question 1) adds one more column or row; it goes in the same `current.sql` only if the owner answers before S7-1 is committed, else a second migration.

### Contract changes (`api/openapi.yaml`)
- Website (`GET/POST/PATCH /v1/tracking/websites…`): optional `whatsapp: { mode, numbers, site_id: { source, name, pattern } }`; read-only `last_whatsapp_click_at`, `last_whatsapp_match_at`.
- `GET /v1/public/websites/{key}/tracking`: optional `whatsapp: { mode, numbers, site_id: { source, name, pattern } }` (additive).
- `POST /v1/public/websites/{key}/whatsapp-taps`: body `oneOf` `{code, visit}` | `{site_id, visit}` (additive).
- New `POST /v1/tracking/websites/pattern-check` (`tracking.manage`): `{ pattern, sample? }` → `{ valid, problem?, found? }`. No sample is logged or stored.
- Lead and conversation reads: `site_visitor_id`, `whatsapp_ref` under the ad-data visibility.
- Form `visit`: optional `site_visitor_id`, `whatsapp_ref` (additive).

### Questions only the owner can answer (answered 2026-12-30, below)
1. **A WhatsApp chat makes no lead today.** Your words were "no match still creates the lead". Should every new WhatsApp chat make a lead? Recommended: yes, as a switch on the WhatsApp page that is on by default, for a chat from a number that has no open lead (an open lead gets the chat linked instead, so a customer asking about an appointment does not become a second lead).
2. Kind B never changes any link, also not a link marked `data-crm-whatsapp`. Recommended: yes (Magnum gets no `Ref:` line in any case).
3. Time limit 7 days with 2 minutes' grace. Recommended: yes.
4. A form lead and a WhatsApp chat with the same visitor ID: show "same website visitor as lead …" on both instead of joining them to one Contact automatically (the platform never guesses identity, PADR-014/028). Recommended: the hint, as a follow-up after S7-5.
5. Kind B may call a page function to get the ID (decision 5, `global`). Recommended: yes, inside try/catch, no arguments, a string answer only.

### The owner's answers (2026-12-30, multiple choice, each "Recommended")
1. **Leads from chats: yes**, a switch on the WhatsApp page, **on by default**. A new chat from a number with no open lead makes a lead (the matched source, or "WhatsApp – source unknown"); a number with an open lead gets the chat linked to it, so there are no duplicates. Stored as a tenant parameter through the one parameter component (as `messaging.contact_time_default`): no table, no column.
2. Kind B never changes any link, marked links included: **yes**.
3. Time limit **7 days**, with 2 minutes' grace for clocks.
4. Same visitor id on a form lead and a chat: a **hint only**, never an automatic join.
5. Kind B may call a page function: **yes**, once, with no arguments, inside try/catch.

### New or returning (owner-requested 2026-12-30)
Every lead from a WhatsApp chat or a form gets one label, decided when the lead is made, from the phone number and the website visitor id together, inside the tenant only:
- **Returning: known number**: the phone already belonged to a Contact of this business before this chat or form (the existing phone matching). The strong signal.
- **Returning: same website visitor**: the phone is new, but the visitor id (the site's own id of kind B, or the visitor id of the visit a code brought) was seen on an earlier lead or chat of this business. Shown as a hint with a link to that earlier lead ("same website visitor as lead …"). Never merged.
- **New**: neither.
The label and its reason are shown on the lead and on its conversation (the conversation shows its lead's label). Stored on the lead's identifier row (`inquiry.first_touch_identifier.returning_kind`, `same_visitor_lead_id`), so it is erased with the lead and never in logs, the change feed, webhooks or audit text. The look-up uses four partial indexes (below). Built in S7-4 (decide and store) and S7-5 (show); the columns and indexes come with S7-1.

### Migration outline, final for S7-1 (adds to the outline above)
- `inquiry.first_touch_identifier`: also `returning_kind text` (check in `new`, `known_number`, `same_visitor`) and `same_visitor_lead_id uuid` (no foreign key: an erased earlier lead simply no longer shows).
- `conversation.conversation_visit`: `visitor_id text` (the script's visitor id of the joined visit, as `inquiry.touch.visitor_id`), written with the visit (S7-3).
- Partial indexes for the look-up: `first_touch_identifier (tenant_id, site_visitor_id)`, `conversation_identifier (tenant_id, site_visitor_id)`, `conversation_visit (tenant_id, visitor_id)`, `inquiry.touch (tenant_id, visitor_id)`, each `where … is not null`.
- Export, as built: while `SUPPORTED_SCHEMA.min` is 107 the new columns are in `NOT_EXPORTED` (`whatsapp_tracking`), because the export names its columns and would fail on 107. They move to `EXPORTED_SINCE` with format 19 in the change that raises min to 108 (follow-up, with the owner's `db:commit`). `inbound.whatsapp_site_visit` is a `NOT_CLINIC_RECORDS` table (7 days, as `inbound.whatsapp_tap`); the two check times are `NOT_CLINIC_COLUMNS` (health).

### S7-1, as built (2026-12-30)
- [x] `migrations/current.sql`: schema 108, expand only; applied to the local dev database (`npm run db:watch`); db-catalog OK. **Not committed: the owner runs `npm run db:commit` after migration-reviewer.**
- [x] `SUPPORTED_SCHEMA = { min: 107, latest: 108 }`; the website reads fall back to `marked` on 107 and a WhatsApp change is 503 there.
- [x] `src/platform/inbound/site-id-pattern.ts`: the safe pattern language, `compileSiteIdPattern`, `isSiteId`, `siteIdsIn`, `isSiteIdName`, `isWhatsappNumber`, presets.
- [x] Website settings (`websites.ts`, `tracking-routes.ts`): `whatsapp {mode, numbers, site_id}` on POST/PATCH/GET, `last_whatsapp_click_at`/`_match_at`; `POST /v1/tracking/websites/pattern-check`; `siteIdWebsites`, `markWebsiteWhatsapp`, `whatsappForScript` for S7-3.
- [x] The script's settings answer carries `whatsapp` only when the mode is not `marked`.
- [x] The chat-lead switch: parameter `messaging.whatsapp_chat_leads` (default on), `chatLeadsOn`, `GET/PUT /v1/integrations/whatsapp/chat-leads`.
- [x] Contract and types (`npm run api:types`); changelog points and `api/published-surface.json` (`npm run api:changelog`).
- [x] Tests written, NOT run (owner's rule): `npx vitest run test/site-id-pattern.test.ts test/whatsapp-tracking-settings.test.ts test/restore-stopped.test.ts test/offboarding.test.ts`.
- [x] Review fixes (migration review and isolation audit, 2026-12-30): the pattern language matches only `A-Z a-z 0-9 . _ : -`; a varying part with another after it must be followed directly by a fixed part sharing no sign; the test box is limited to 30 a minute per person; page objects (`window`, `document`, ...) refused as a global name's start; the website block last in `current.sql`; size and validity guards on the three identifier and touch indexes; the label may only be emptied, and erasing a lead empties the labels naming it.
- [ ] Re-apply `current.sql` (`npm run db:watch`) and re-run `node tools/checks/db-catalog.ts`: Docker was down at the fix.
- [ ] Tests to run when asked: also `test/lead-returning-label.test.ts`.
- [ ] Reviews before merge: isolation-auditor, migration-reviewer re-check (then the owner's `db:commit`).

### S7-2, as built (2026-12-30, branch `m15-wa-script` from `m15-whatsapp-visitor-id`)
- [x] `apps/web/public/t/v1.js`, still `v1` and backward compatible: reads the settings' optional `whatsapp {mode, numbers, site_id}`; absent or another shape: `marked`, exactly as before (`window.open` not wrapped, `getVisit()` without the new keys).
- [x] `auto`: every unmarked `wa.me/<n>`, `api.whatsapp.com/send?phone=`, `web.whatsapp.com/send?phone=`, `whatsapp://send?phone=` link with 7-15 digits gets today's `Ref:` code (one capture listener on the document, so later links and single-page apps are covered); only the listed numbers when there are any; links without a phone never change; marked links as before; `window.open` wrapped once (any fault: the original with the original arguments).
- [x] `site_id`: no link or text changes, marked links included. The id is read from `local_storage`, `session_storage`, `cookie` or `global` (dotted path of at most 5 names; a function is called once, no arguments, in try/catch; never from the browser's own objects, never a built-in function, per the isolation audit) at the click, at the end of the click (bubble listener on `window`) and 0 ms later; the last read may use the id kept in the browser's record. Accepted only when it matches `^(?:pattern)$` (`u`) and `[A-Za-z0-9._:-]{6,100}`. Sends `{site_id, visit}` once per click (`keepalive`, no cookie, no Referer); the visit never carries the raw id. At `pagehide` / hidden: read into the record (`sid`) only, never sent.
- [x] `getVisit()` adds `site_visitor_id` (site_id, read fresh) and `whatsapp_ref` (auto, this page's code); `crmTracking.ready(cb)` → `cb({loaded, whatsapp})`; consent exactly as taps; nothing written to the console.
- [x] Guide `docs/runbooks/website-tracking.md` (section 5: the three setups, 5.2 auto, 5.3 site_id, 5.4 the JS calls; getVisit keys).
- [x] Tests written, NOT run (owner's rule), in `apps/web/src/tracking-whatsapp.test.ts` (harness `tracking-harness.ts`: window listeners, `sessionStorage`, `window.open`, page hide, unmarked links). Command: `npx vitest run apps/web/src/tracking-whatsapp.test.ts apps/web/src/tracking-script.test.ts` (from the repo root). Also re-run the server-side real-script test `test/whatsapp-button.test.ts`.
- [x] Static checks green: lint (no errors), typecheck (root and `apps/web`), boundaries, check:repo.
- [ ] ui-reviewer not needed (no screen); independent review with the rest of S7.

### S7-3, as built (2026-12-30)
- [x] Tap route (`whatsapp-tap-route.ts`): `{site_id, visit}` beside `{code, visit}`, same admission and limits (own waiting count). Stored only for an active website in `site_id` mode whose pattern matches the id as a whole; both keys, another mode, schema 107 or no erasure key: the same 204, nothing stored. A stored click notes `last_whatsapp_click_at`.
- [x] `src/platform/inbound/whatsapp-site-visits.ts`: `id_hash` = HMAC-SHA256 under the tenant's erasure fingerprint key (isolation audit; not a plain SHA-256), every key version tried; 7 days (`expires_at` = `created_at` + 7 days, clock time); the 3 newest per fingerprint kept.
- [x] Inbox (`process.ts` `joinTap`): codes first, then each `site_id` website's ids (`siteIdsIn`); the newest visit recorded up to the message + 2 minutes and not expired at the sent time; one `delete … returning` takes every visit of that fingerprint up to then (once). Same savepoint, same join port (`joinVisit` → `joinConversationVisit`, now with `marks`); `last_whatsapp_match_at` noted. `joinTap` answers a `JoinedVisit` (website, `code`/`site_id`, visitor id, site id, ref): **the seam for S7-4**.
- [x] Chat marks: `conversation_identifier.site_visitor_id` / `whatsapp_ref` (empty places only; a value outside `[A-Za-z0-9._:-]` or not a code is skipped, never a 23514) and `conversation_visit.visitor_id`, written only with the visit join; copied to the lead's `first_touch_identifier` together with the visit group (`fillFromChat`).
- [x] Purge: the same kind (`inbound.purge_whatsapp_taps`) also deletes expired `inbound.whatsapp_site_visit` rows.
- [x] Erasure: the identifier rows already go with the person; a new first hook (`siteVisitErasureHook`, compose.ts) also deletes the person's unused site visits (their chats' and leads' ids, hashed for every website of the business).
- [x] Tests written, NOT run (owner's rule): `npx vitest run test/whatsapp-site-visit.test.ts test/whatsapp-tap-join.test.ts test/whatsapp-tap-route.test.ts test/whatsapp-tap-erasure.test.ts test/whatsapp-tap-lead.test.ts`.
- [x] Known test conflict fixed in S7-4: `test/whatsapp-tap-join.test.ts` now expects the code join's identifier row (`whatsapp_ref`).
- [ ] Not in S7-3: the visit reader keys of forms (decision 14) and the `website_match` read on lead and chat answers (S7-5 or a follow-up).
- [ ] Reviews before merge: isolation-auditor (again, for the HMAC and the erasure hook).

### S7-5, as built (2026-12-30, branch `m15-wa-page`, not yet reviewed by ui-reviewer)
- [x] Page `Integrations > Website tracking` at `/integrations/website-tracking` (nav item after WhatsApp, `integrations.view`; a link on the WhatsApp page). The decision-18 address `/integrations/whatsapp/websites` was not used: the side menu marks an item by address prefix, so WhatsApp and the new page would both show as open. Files: `apps/web/src/screens/settings/website-tracking*.ts(x)` (page, form, guide, live check, rules, words, data).
- [x] Steps on one page: 1 pick the website (`?website=<id>`, id only; link to Ads > Websites, or an empty state when there is none), 2 how the site opens WhatsApp (three plain choices, numbers, for `site_id` the place of the ID, the pattern presets and the "Test this pattern" box with a sentence for each problem code, one PATCH with If-Match, only what changed, 412 Reload keeps typing), 3 the script line with the key and seven platform disclosures (Next.js with `afterInteractive`), 4 live check (script, last click, last chat; Check again; data as of; test link with `?utm_source=crm_test` and the four steps), 5 the "Make a lead from new chats" switch (GET/PUT chat-leads), then troubleshooting (seven items).
- [x] Lead page and conversation header show "Website visitor ID", "WhatsApp ref" and "New / Returning (reason)" only when `website_match` / `returning` are in the answer (`apps/web/src/records/website-match.tsx`). The conversation answer has no `returning` yet: the header reads it if S7-4 adds it.
- [x] Tests written, not run: `apps/web/src/screens/settings/website-tracking.test.ts` (2 tests: the words for every pattern problem; the form rules and the presets kept equal to the server's) and `apps/web/tests/website-tracking.spec.ts` (6 browser tests, milestone close). Commands: `npx vitest run apps/web/src/screens/settings/website-tracking.test.ts`; `cd apps/web && npx playwright test tests/website-tracking.spec.ts`.
- [x] `apps/web/build/message-codes.json` got the 168 new message ids (`node apps/web/build/update-message-codes.ts`); `tests/support/ads.ts` `website()` carries the new fields.
- [x] All-JavaScript-chunks budget raised from 700 kB to 730 kB gzip (`apps/web/package.json`): **owner's decision 2026-12-30**, for the lazy Website tracking page (709.43 kB measured) and the coming Lead log.
- [x] UI review fixes (2026-12-30): the switch moved to Integrations > WhatsApp (`whatsapp-chat-leads.tsx`; the tracking page keeps one pointer line); a refused change (403) makes it read-only with a line saying who may change it (the GET now sends `Allow`, see S7-4; the page still turns read-only after a 403); "Recommended" on "Just add the script"; a copyable marked-link example and a live-check line for the `marked` mode; step numbers inside their messages; mode and source errors go to the form message; axe check added to the browser spec (not run); the low points (wording, paused warning, `summary` padding, `size="icon"`, one heading class `HEADING` in `ads/parts.tsx`, repeated strings removed, neutral phone example, "Returning" badge neutral). The four copy buttons were not merged (their labels and live regions are asserted by other specs): the lead section reuses `CopyValue`, the conversation line keeps a small icon button.
- [x] ui-reviewer ran 2026-12-30 (ship after fixes; fixes in).
- [ ] Open: the Arabic catalogue has no translation of the new strings yet (English fallback shows).

### S7-4, as built (2026-12-30, on `m15-whatsapp-visitor-id`)
- [x] The first message of a NEW thread (the sender's first, or a thread made again after an erasure) from a phone, attached to one Contact, when `chatLeadsOn` (default on): the person's newest OPEN lead gets the chat linked (`updateConversation` with the fill), else a lead is made through THE lead intake (`createLead`, channel `whatsapp`; `src/app/chat-lead.ts`), then the thread is linked (the chat's WhatsApp ad goes by `fillFromChat`). Not for a redelivered message, a STOP, a thread held for staff or detached.
- [x] Source: `whatsapp_ad` for a click-to-WhatsApp ad, `website` with the joined visit (the business's source rules may change it, as for a form), else `unknown`. The joined visit (`JoinedVisit.visit`, in memory) goes with the lead; `site_visitor_id` / `whatsapp_ref` are written with it.
- [x] Erasure and holds as the intake: an erased number makes nothing (`lead_outcome` `erased`); a missing erasure key holds the entry. `inbound.inbox.lead_outcome` = `created` for a made lead; a linked chat leaves it empty (the column has no "linked" value; adding one needs a migration).
- [x] No duplicates: the entry is locked and processed once, the sender is locked (two messages of a new sender run one after the other; the second finds the thread and its lead), a retry starts from nothing. A fault: thrown on attempts 1-2 (the whole entry retries), from the 3rd said by a code (`inbound.chat_lead_failed`) and the message goes on without a lead.
- [x] Label, written with the lead (schema 108 only): `known_number` (the Contact existed before this message: `ThreadAnswer.newContact`), else `same_visitor` (the site's own id or the script's visitor id on an earlier lead, else on another chat; `same_visitor_lead_id` that lead or the chat's lead, may be null), else `new`. Inside the tenant only (RLS); erased leads and chats have no rows left to match.
- [x] Answers: `Inquiry` gets `website_match` and `returning`; `Conversation` gets `website_match` and `returning` (contract: `returning` added, additive). `same_visitor_lead_id` only when the reader may see that lead, its person is active and not held from them (review L-C); else null, the kind stays. Left out on schema 107. Not in logs, the feed, webhooks or audit rows.
- [x] Also: the visit join of a thread already linked to an open lead now copies the marks with the visit (`joinConversationVisit`); `GET /v1/integrations/whatsapp/chat-leads` sends `Allow: GET, PUT` with `integrations.manage`, else `GET` (contract and changelog).
- [x] Migration re-review lows (comments and order only): the size guard and the `inquiry.touch` index first, the lock wording, the label header, "keyed HMAC-SHA-256".
- [x] Static checks green: lint (no errors), typecheck (root and `apps/web`), boundaries, check:repo.
- [x] Tests written, NOT run (owner's rule): `npx vitest run test/whatsapp-chat-lead.test.ts test/whatsapp-tap-join.test.ts`.
- [x] (2026-12-31) The tests that counted leads, events or versions with chats on by default: chat leads switched off in their setup (they are about the join, the fill, erasure or other flows): see "Review fixes" below.
- [x] (2026-12-31) The label of form leads: built (review M6, below). Still not built: a request channel `whatsapp` (needs a migration).
- [ ] Re-apply `current.sql` (`npm run db:watch`); reviews: isolation-auditor (chat lead, label look-up, presenters, form marks), migration-reviewer re-check, ui-reviewer (the two page warnings).

### Owner's answers of 2026-12-31 (multiple choice, each "Recommended"; PADR-105 amendments A and B)
- **A. When a chat makes a NEW lead: "No open lead = new lead".** A customer whose lead is closed (won or lost) and who writes again gets a new lead, labelled "Returning: known number"; one with an open lead gets the chat linked to it. This holds for any message that starts a conversation turn without an open lead, not only the first thread ever, and never makes one lead per message.
- **B. The visitor id with no recorded click: "Still use the ID".** The id in the message is written on the chat and the lead (`site_visitor_id`) and used for the label even when no website click was recorded; only the visit and ad details are missing.

### The first customer's website, as read on 2026-12-31 (facts for M4 and S7-2)
- The visitor id is `v_${Date.now().toString(36)}_${Math.random().toString(36).substr(2,9)}`, a plain string in `localStorage` under `_ldsak_vid`.
- It is put at the START of the WhatsApp text, on `api.whatsapp.com/send?phone=<the business number>`.
- The site wraps `window.open` AND rewrites link addresses in its own click code. So in mode `site_id` the script also watches `window.open` to WhatsApp: it sends the tap, never changes the arguments, and works whichever wrapper came first (it wraps again at a click when the page replaced it, and the end of the click counts a link the page made a WhatsApp one). One click sends once.
- The random tail can be shorter than 9 signs (a random number with few base-36 digits); the `v_two_parts` preset (`[0-9a-z]{1,9}` tail) takes 1 to 9. A random value of exactly 0 gives no tail and no id (about 1 in 2^53). Tested in `test/site-id-pattern.test.ts`.
- Setup for this site: mode `site_id`, place `localStorage` / `_ldsak_vid`, preset `v_two_parts`, the business's number in the numbers list.

### Review fixes of 2026-12-31 (NOT READY list; tests written, not run)
- [x] Owner A and B in the inbox processor (`src/platform/inbound/process.ts`) and the chat lead (`src/app/chat-lead.ts`): a thread linked to an open lead is skipped; otherwise linked to the person's open lead or a new lead is made (a closed link replaced); a thread from before the message is `known_number`; the ad and visit go to the lead only when they are this message's. The id with no visit is marked by `markConversationSiteVisitor` (conversation module, new port method `markSiteVisitor`) and fills the open lead's empty place (`fillFromChat`, marks alone when the chat has no visit).
- [x] H1: `test/proofs/a1-m15-site-visit.test.ts` (A1 for `inbound.whatsapp_site_visit`: RLS, the key, crm_app select/insert/delete and no update, no right for router, dispatcher, eraser, connector; the deletion role's delete only; two businesses).
- [x] H2: `/v1/integrations/whatsapp/chat-leads` in `VALUES` of `test/proofs/a1-m12-contract.test.ts`, compared by a two-business case in `test/whatsapp-tracking-settings.test.ts` (also the `Allow` header).
- [x] H3: chat leads off (rig option `chatLeads: false`, or `setChatLeads` / the HTTP switch in setup) in whatsapp-tap-lead, whatsapp-tap-lead-rights, chat-fill-mapping, whatsapp-tap-join, whatsapp-tap-repairs, whatsapp-tap-erasure, m16-part-a-end-to-end, ad-meta-paths-end-to-end, erasure-raw-messages, m4-composition, m11-exit-signup-to-first-message, and in `world()` of `test/support/workflow-lead.ts` (workflow-contact-message, workflow-lead-message and the other workflow files: none is about chat leads). `test/whatsapp-site-visit.test.ts` keeps them on and its two "no marks" checks now expect the id alone (owner B).
- [x] M1: the chat lead runs after the suspension check (PADR-098): nothing while suspended. Test in `test/whatsapp-chat-lead.test.ts`.
- [x] M5/L2: `website_match` and `returning` only on `GET /v1/inquiries/{id}` and `GET /v1/conversations/{id}` read by a person; a chat's only with `bodiesVisibleTo` at its Location; never in lists, stored replays or API-client answers. Contract descriptions and changelog updated.
- [x] M6: `readVisitEnvelope` keeps `site_visitor_id` (6-100 of `A-Za-z0-9._:-`) and `whatsapp_ref` (the code's normal form); `toLeadVisit` passes them; a website-form or webhook lead stores them and gets the label by the same rule as a chat (`src/app/returning-label.ts`, used by both). Fixes guide claim L5. The tap and site-visit stores still never keep the raw id (`keepChosenNames` drops it).
- [x] Audit M1 tests: an erased number makes no lead (`erased` noted); STOP as the first message makes no lead.
- [x] Migration: the app's lock order restored (the identifier columns, then the `inquiry.touch` index; the guard, a catalogue read, stays first); `conversation.conversation_visit_visitor` added to the size and validity guard; a nullable `inbound.website.last_whatsapp_refused_at` (L6) in the same uncommitted schema 108, granted to crm_app, not exported.
- [x] L2/L3 + audit L7: a join the port refuses is undone in its savepoint (`NotJoined`): the visit is not used up and `last_whatsapp_match_at` is not set.
- [x] L4 tests: a visit within the 2 minutes' grace after the message joins; one 3 minutes after does not; an expired visit is never joined; two messages with one id at once: one joins (repeated).
- [x] L6: the live check warns when a click was refused by the pattern after the last saved one (the tap route notes the time, at most once a minute); the test box shows `warnings` for a valid pattern that accepts IDs shorter than 8 signs (`short_ids`) or of digits alone (`digits_only`, audit L1). Warnings only.
- [x] L7: PADR-105 text matches the code (keyed HMAC-SHA-256; the pattern compiled per message, not cached); "draft" dropped from the heading; amendments A-E added to PADR-105.
- [x] Audit L8: a Location-scope test for the conversation's marks and label, and a test for a held earlier lead.
- [x] Audit L4, decided NOT to add the foreign key `(tenant_id, same_visitor_lead_id)` -> `inquiry.inquiry` `on delete set null`: a lead is never deleted while the business lives (erasure keeps the row and empties the pointer itself, offboarding deletes every row of the business), so the key would never act; `on delete set null` on a composite key would also null `tenant_id` unless written as `set null (same_visitor_lead_id)`, and it would fight the `returning_empty_only` trigger and make restore and move order-dependent (the pointer may name a lead restored later). The presenter already hides an erased or invisible lead (`pointerShown`).
- [x] Accepted and noted: audit L3 (the erasure empties the label's pointer without a version bump of the later lead: the label is a hint, and no reader caches it by version); audit L6 (a page variable of kind `global` is a function call on the page, set by a trusted admin of the business, called once without arguments in try/catch); audit L9.
- [x] Final reviews (2026-12-31), migration L1/I1: the `conversation_visit` column comes before the two identifier ALTERs (the lock order of `joinConversationVisit`); the header says the new table's foreign key locks `inbound.website` early.
- [x] Final reviews, UI: the saved pattern's warnings come with the website read and write answers (`pattern_warnings`, additive contract) and show under a saved custom pattern, also to read-only viewers; a weak pattern's test result never shows the green tick ("The pattern works. Before you use it:"); the refused-click note shows its time, is hidden when older than the website's last save, and points to the test link; the 8 is the value `{n}` (`SITE_ID_SHORT_BELOW`, mirrored in the web rules and compared with the server's in `website-tracking.test.ts`); `website-match.tsx` says the record must come from the single read.
- [x] Isolation audit lows: L1 a transaction advisory lock on tenant + Contact before the open-lead look-up (two numbers of one person: one lead; test); L2 a form keeps `site_visitor_id` only when it is an id of one of the business's `site_id` websites (`isSiteId`; test); L3 test: a refused id moves only `last_whatsapp_refused_at` and is in no table, another mode notes nothing; L4 tests: erasure leaves no id of a chat without a click, its lead, or a form lead. Read and tested: a person who sent STOP and later writes gets a lead (amendment A), and the send path refuses an automated message at send time (`saidStopAnywhere`, `stopForAll`). N1 kept as PADR-105 says (lead readers see the id with the ad data).
- [ ] Not done: the `modern-web-guidance` skill could not be run from this agent (no skill tool); the v1.js change uses no new web API. ui-reviewer for the two warnings. Meta form leads get no label (no visit).
- Test command (nothing run): `npx vitest run test/whatsapp-chat-lead.test.ts test/whatsapp-site-visit.test.ts test/site-id-pattern.test.ts test/whatsapp-tracking-settings.test.ts test/proofs/a1-m15-site-visit.test.ts test/proofs/a1-m12-contract.test.ts test/whatsapp-tap-lead.test.ts test/whatsapp-tap-lead-rights.test.ts test/chat-fill-mapping.test.ts test/whatsapp-tap-join.test.ts test/whatsapp-tap-repairs.test.ts test/whatsapp-tap-erasure.test.ts test/m16-part-a-end-to-end.test.ts test/ad-meta-paths-end-to-end.test.ts test/erasure-raw-messages.test.ts test/m4-composition.test.ts test/m11-exit-signup-to-first-message.test.ts test/workflow-contact-message.test.ts test/workflow-lead-message.test.ts` and, for the script, `cd apps/web && npx vitest run src/tracking-whatsapp.test.ts src/screens/settings/website-tracking.test.ts`.

## M15-S3 Simple time zone picker
Status: built on branch `m15-timezone-picker`, waiting for review and the owner's checks · Depends on: M15-S1 · Migration: no · Changes `infra/`: no

The owner could not use the New business form: choosing India filled `Asia/Kolkata`, then the form said "Pick a time zone from the list", because the form checked the zone against `Intl.supportedValuesOf('timeZone')` (Chrome lists `Asia/Calcutta`), and the field was a plain list of 420 raw ids.

- [x] One shared `TimeZonePicker` (`apps/web/src/components/patterns/time-zone-picker.tsx`, logic in `apps/web/src/lib/time-zones.ts`): options "Kolkata, India · GMT+5:30"; search by city, country, zone id, old name and offset; the country's zones first; renamed zones are one choice; a zone is valid when the browser can format with it (the server's check). No new package, no data file.
- [x] Used in the operator console's New business (`apps/ops`) and the CRM's first-run Location form (`apps/web`, lazy). The `supportedValuesOf` check is gone from `apps/ops/src/lib/business-form.ts`.
- [x] Static checks: lint, typecheck (root, web, ops), boundaries, check:repo. One small unit test file for the matching and validation (`apps/web/src/lib/time-zones.test.ts`); no browser test (owner, 2026-12-30: no test runs unless asked).
- [ ] Owner: try New business with India, UAE and a typed search ("india", "calcutta", "GMT+5"), and the first-run Add Location form.

## M15-S6: Today shows no made-up data
Status: built 2026-12-30 (branch `m15-today-no-samples`, from `m15-unite-live-hosts`) · Owner's rule (2026-12-30): a business must never see invented customers or numbers · No migration, no API change

`apps/web/src/pages/today.tsx` was a static preview: sample customers ("Aisha K.", "Rahul M."), sample counts, a sample pipeline and sample lead sources, with a subtitle that said so. The owner saw it on the live CRM.

- [x] Every hardcoded person, count, pipeline row, source row and list is removed. The six stat cards, the lead pipeline and the lead sources are gone (the Reports screen is where totals belong).
- [x] What stays: the heading, the first-run checklist (it reads real data) and four sections: Recent conversations, Follow-ups due, New leads, Automation activity. Each has the designed empty state ("Not shown here yet" with one plain sentence) and a link in its header to the screen where that work happens (`/inbox`, `/activities`, `/leads`, `/automations`). Record words come through `entityLabel`, so a business's own words show.
- [x] No live read was wired on purpose: each section needs names from a second lookup (the conversation list carries no name) and its own permission handling; that is a follow-up, not a small change. No new API route.
- [x] Strings go through i18n (`today.*`); tokens and logical properties only. No test (a looks and reads change).
- [ ] Follow-up: wire real reads one section at a time (unread conversations from `/v1/conversations?needs_reply=true`, due activities from `/v1/tasks`, new leads), each with its loading, error and permission-omitted state, and one test each.

## M15-S4: Clearer error logs (owner, 2026-12-30)
Status: built 2026-12-30 (branch `m15-error-logs-gallabox`, from `m15-unite-live-hosts`) · No migration · No API change

On the live server two failures were logged without their cause. Now every failure line carries a safe cause code, never a message text, an address or a name.

- [x] Mail: `mailErrorCode` (`src/platform/mail/delivery.ts`) is the one way to turn a failed send into a code (the sender's `EAUTH`, `ETLS`, `ESOCKET`, ... or `error`). Every `onMailFailure`
  callback now gets it, and every `*.mail_failed` line logs it as `cause_code`: `ops.mail_failed` (operator code, sign-in notice, operator invite), `identity.mail_failed`, `signup.mail_failed`,
  `invite.mail_failed`, `second_factor.mail_failed`.
- [x] Making a business (`POST /ops/v1/businesses`, `/businesses/test`): `ops.business_create_failed` logs `step` (`activity_log`, `provision`, `invite`, or `provision.<step>` for a
  half-made tenant: `audit`, `admin`, `plan`, `finish`, `claim`, `sample_data`) and `cause_code` from `causeCodeOf` (`src/platform/ops/activity.ts`): an OpsProblem refusal code, a PostgreSQL
  SQLSTATE as `pg_<code>`, a system code (`ECONNREFUSED`, ...) or an error class name, read along the error's `cause` chain. `ProvisioningIncomplete` and `BusinessIncomplete` keep the step and the cause.
- [x] Log allow-list (`src/platform/log/fields.ts`): `cause_code` and `step`.
- No new tests (log wording; the owner's rule). The existing mail and ops tests still pass a callback with no argument.

## M15-S5: Gallabox connect check (owner, 2026-12-30)
Status: built 2026-12-30, review fixes H1, H2 (redesigned in round 3), M1, M-3, L1-L5 the same day; final-review fixes 2026-12-31 (H-1, M-1 to M-3, L-1, L-2, L-4 to L-6) (branch `m15-error-logs-gallabox`) · No migration · Contract: additive (one optional response field)

"Connect WhatsApp" answered `keys_refused` for every failure. The owner's real keys get 401 "Invalid apiKey or apiSecret" from Gallabox's template list; Gallabox's team confirmed the
cause is on their side (owner, 2026-12-30).

- [x] `health()` of the Gallabox client (`src/platform/messaging/gallabox.ts`) gives a `problem` when not ok: `auth_failed` (401/403), `not_found` (404, or the keys see only templates that name
  another channel or account), `unavailable` (timeout, dropped connection, 5xx, 429, or a list of only unreadable entries), `no_templates` (the keys work, but no template NAMES this channel: none at all, or only templates
  that name no channel). `ok` needs a template that names the channel (top-level or nested).
  `ChannelHealth.problem` is optional; other adapters are unchanged.
- [x] The connect (`checkKeys` in `src/platform/messaging/connection.ts`) maps them to the EXISTING request codes: `keys_refused`, `not_found`, `provider_failed`. A new code would need a
  migration (the `inbound.connection_request.error_code` check of 000039) and a new value in the `WhatsAppConnectionRequest.error_code` response enum: left for the owner (see below).
- [x] `parseTemplate` is tolerant: `id` or `_id`, `name` and `language` are needed. The channel and account come from the top-level `channelId` / `accountId`, else from the nested records every
  listed template carries (`channel.id` / `channel._id`, `channel.accountId`, `account.id`: our fake and the docs example; facts file section 13 item 10, to confirm live). A template that names
  none is listed as the account's but proves nothing; one that names another channel or account is not ours. A malformed entry is skipped and counted (review H1).
- [x] **Owner's decision record.** (1) 2026-12-30, asked as multiple choice: "Connect, confirm on 1st message": a connect whose keys see no template is saved and the first WhatsApp
  message confirms the channel. (2) The review then showed that a message can be forged by anyone who holds a webhook token, and that held messages could stay stuck, so the design was
  replaced by the template proof below. (3) 2026-12-31, asked again as multiple choice: the owner CONFIRMED the template proof ("Yes, template proof + accept") and ACCEPTED one leftover: a
  business that already knows another business's opaque Gallabox channel id can tell that the channel is held on this platform (its messages for it are parked and its sends fail
  `no_connection`); it cannot claim, block or read it. Recorded in `docs/status/STAGE17.md`, owner-decision list item 161.
- [x] **The channel proof (owner, confirmed 2026-12-31; review H2, redesigned in round 3).** The proof is a template that names the channel, read with the connection's OWN
  keys. A message never counts as proof (anyone holding a webhook token could forge one). Keys that work but see no such template: the connect is saved and its webhook registered, but the channel
  is NOT claimed in the global channel route (`gallabox_channel`, the M4-03 ownership claim). The card says "Add one approved template in Gallabox to finish connecting"
  (`waiting_for_template: true`). The claim is made out of band by `claimProvenChannel` (`connection.ts`), called through the `claimChannel` port by the health check after a good reading and by
  the template sync (one `health()` call while waiting), both with the connection's own keys. A claim another business holds is refused quietly (an operations log line with codes and the
  connection id only, at most once an hour per connection, review L-5): the connection keeps waiting, and its card looks the same as when no claim was tried. A waiting connect never touches
  the global route, so it cannot block another business's channel, and the connect never answers `channel_unavailable` for another tenant. It is not invisible: the accepted leftover above
  (parked messages, refused sends) tells a business that knows the channel id that it is held here.
- [x] Messages: a waiting connection's messages are stored and processed in its own tenant as usual. The exception: a `Message.Received` naming a channel that ANOTHER tenant holds is never
  stored in the tenant: it is PARKED as `wrong_channel` with keyed hashes only, as rule 5 of the webhook says (the router reads the claim before the tenant transaction; review L-4). The held-message
  gating is gone: resume enqueues what waits on the route and on the previous route of a rotation in progress, so nothing stored under the old design stays stuck.
- [x] Sends (round 4): a connection whose tenant does not hold its channel's claim never sends while ANOTHER tenant holds it. The send item asks the router (`channelHeldElsewhere`
  port, `activeChannelClaim`) in its own transaction before the attempt is marked pending, and the attempt FAILS `no_connection` (the existing refusal, no new Problem code); the card keeps
  "waiting for template". A send request cannot ask the router (it runs inside the caller's transaction), so the refusal is at run time, before any provider call.
- [x] Same-tenant reconnect (round 4, final review L-1 and L-2; code done, tests written, not run): connecting a channel again while the business's own WAITING connection exists replaces it. The check runs under the
  tenant-and-channel lock; the old connection is removed only after the new one is fully registered (a failed connect leaves it as it was), as a disconnect does (routes, then the row, under
  the same lock), but the tenant's channel claim stays for the new connection. Its unprocessed messages are queued again, and the processing hands a removed Gallabox connection's messages to
  the live connection of the same channel (`connectionOf` in `src/platform/inbound/process.ts`); the replaced row keeps the route of a rotation in progress, so what arrived there finds it
  too. Its webhook and secret go last, best effort. A live connection whose channel the business holds still refuses (`channel_unavailable`). Removing a connection releases the channel claim
  only when no other live connection of the business uses the channel, so a live sibling's claim is never stripped.
- [x] Final review M-2: a claim takes the tenant-and-channel lock, then reads the connection row again `for update` and claims only a live one; a removal (`markRemoved`) takes the same lock.
  A removal racing a claim leaves no orphan claim (code done; the test holds the lock from a second session so the removal lands between the claim's read and its claim; written, not run).
- [x] Review L-2: the same-tenant duplicate check and the claim run under a transaction advisory lock on tenant + channel; a failed waiting connect releases only its own routes, never a channel
  claim it did not make. Review L-5: one helper (`activeChannelClaim(s)` in `src/platform/inbound/index.ts`) for "the active claim of channel X", used by the connect, the claim, the settings
  card, the health check and the webhook. Review L-1: the move-connections check names `no_templates` (`keys: 'no_templates'`, refusal `keys_no_templates`) and still never moves an unproven channel.
- [x] Amendment note to the M4-03 audit condition (item 1, "keys that work but do not own the channel are refused before any claim"): the condition stays. No channel is claimed without proof;
  the proof is a template seen with the connection's own keys, and messages never count as proof. Keys that see only another channel's templates are still refused (`not_found`). The only change
  is that a connect without proof is saved unclaimed instead of refused. This amendment is an owner decision (confirmed 2026-12-31) and is on the owner-decision list in
  `docs/status/STAGE17.md` (item 161); no accepted PADR changes.
- [x] The periodic health check (review M1, then the owner's rule "warn, don't block"; `readHealth` and `applyHealth` in `templates.ts`): an account with no template (`no_templates`) is
  NEUTRAL while the connection was never proven good (reviews M-3 and H-1; existing columns only): a Gallabox connection is proven only by holding its channel claim, so one that still
  WAITS is never paused or alerted for `no_templates`, whatever templates it synced; another adapter's connection is proven by a quality, tier or limit baseline. Neutral neither counts toward
  the pause nor resets a running streak or the unhealthy flag; no alert. Once proven it counts as one error step (templates that were there have gone). A refused key, `not_found`, an outage and an
  all-malformed list (`unavailable`) count as before.
- [x] Web: plain words per code for a connect (`whatsapp-words.ts`): wrong keys; account or channel not found, in neutral words because the same code also means the requester lost
  `integrations.manage` (review L1); Gallabox not reachable. The template list warns when no template of the number is approved; the connection card says when it waits for a template.
  Message codes appended (`apps/web/build/message-codes.json`).
- [x] Contract: the connect description names the causes and the waiting connect; `waiting_for_template` (optional boolean) on `WhatsAppConnection` and `WhatsAppConnectionDetail`; types
  regenerated. Adding an optional response property is not a breaking change for oasdiff.
- [x] Test: `test/gallabox-connect-check.test.ts` (the three causes and nothing kept; keys whose templates name another channel, top-level or nested, cannot claim it; a forged message naming B's
  channel never claims and never changes A's card; B connecting with a template later succeeds; A's messages for B's channel are then parked as `wrong_channel` (the parked row is checked); A's health check is refused quietly and A's card is
  unchanged; the health check, and the template sync, claim a waiting channel once a template naming it appears; a waiting connection cannot send once another business holds the
  channel; a reconnect replaces a waiting connection and a claimed one still refuses; templates that name no channel and several health checks pause and alert nothing; a removal racing a
  claim leaves no orphan claim; a replaced connection's unprocessed message is processed on the new connection; a reconnect whose webhook registration fails leaves the waiting
  connection live and waiting; removing one connection never strips a live sibling's claim). Not run (owner's rule):
  `npx vitest run test/gallabox-connect-check.test.ts test/gallabox-client.test.ts test/gallabox-connection.test.ts test/whatsapp-settings-api.test.ts test/messaging-templates.test.ts test/move-connections.test.ts test/move-connections-cli.test.ts`
  (`test/messaging-templates.test.ts`: "an account with no template is neutral" and "after a good reading ... counts as an error step".)
- [x] For the test-writer: `test/whatsapp-settings-api.test.ts` line 327 expects `not_found` for keys that do not own the channel (commit 22175a42).
- [ ] Owner's choice: dedicated request codes (for example `account_not_found`, `provider_unreachable`) need a migration of the request check and a response-enum value (oasdiff may warn).

## M15-S8: Gallabox region for UAE accounts (owner, 2026-12-31)
Status: built 2026-12-31 (branch `m15-gallabox-region`, from `m15-batch-deploy`) · No migration · Contract: additive (one optional request field, one response field, one new PATCH)

Gallabox support told the owner that accounts on its UAE servers must send `x-region: AE` on every API call, or Gallabox refuses them (the earlier 401s). Other regions need no header.

- [x] The region (`default` or `ae`) is stored inside the connection's secret (the Gallabox key pair), so no column and no migration. A pair stored before reads as `default`.
- [x] `src/platform/messaging/gallabox.ts`: every call (send, status, templates and health check, webhooks, contacts) sends `x-region: AE` for `ae` and no region header otherwise. The connect check reads the stored pair, so it uses the chosen region too.
- [x] API: `region` (optional, default `default`) on `POST /v1/integrations/whatsapp/connections`; `region` on `WhatsAppConnection` and `WhatsAppConnectionDetail`; new `PATCH /v1/integrations/whatsapp/connections/{id}` (`integrations.manage`, body `{region}`, answers 200 with the connection; it only rewrites the stored pair, with no call to Gallabox). Existing Problem codes only.
- [x] Web: "Gallabox region" select (Standard, UAE (United Arab Emirates)) with the hint in the connect form; the region on the connected card, with "Change region" for a manager. Message codes appended.
- [x] Tests: `test/gallabox-client.test.ts` (the header for `ae`, none for `default` or an older pair) and `test/whatsapp-settings-api.test.ts` (saved and read back, the next Gallabox call carries the header; another business's connection answers 404; a viewer gets 403).
- [ ] Not covered: the restore tool's key file (`src/platform/restore/release-connections.ts`) has no region yet; a restored UAE connection needs the region set again on its card.


## M15-DEL1: Delete for settings, phase 1 (PADR-107, owner 2026-12-31)
Status: built on branch `m15-delete`, waiting for review, the migration review and the owner's `db:commit` · Migration: yes
(`current.sql`, schema 110) · Changes `infra/`: no. (Named DEL1: the name M15-D1 is already the Terraform folders task above.)

What it does, in plain words: a business admin can rename, delete, or "move and delete" a Location, and delete an automation.
Nothing current uses the item: it is erased. Something does: the answer is 409 `in_use` with counts per kind; "move and delete"
moves every current record to a replacement and then erases the item, in one transaction. History keeps the old name.

Built:
- One helper, `src/platform/deletion/index.ts`: `usageOf`, `deleteIfUnused`, `moveAndDelete`. Each kind declares its references
  once with a role: `move`, `repoint` (text inside a draft, a saved view, a form map), `block`, `remove` (`listed`: shown first),
  `history` (label column + NULL reference). Lock the item first, count again inside the lock, 15 s statement timeout, 10,000
  moved rows at most (`too_many_to_move`), batches of 1,000, feed entries with origin `settings_move`, no business event. Foreign
  keys stay NO ACTION: an undeclared reference fails as `in_use` (kind `other`). Phase 2 kinds plug in the same way.
- Routes: `PATCH /v1/locations/{id}` (name, time zone; If-Match), `GET /v1/locations/{id}/usage`, `DELETE /v1/locations/{id}`,
  `POST /v1/locations/{id}/move-and-delete` (`replacement_location_id`, `grant_same_access`), `DELETE /v1/workflows/{id}`.
  Permissions: `locations.manage`, `workflows.manage` (+ `workflows.publish` to archive a published one).
- Problem codes: `in_use`, `target_invalid`, `last_location`, `built_in`, `too_many_to_move` (oasdiff line for the owner).
- Starter seeding skips a starter the business deleted (its template code is in the delete's audit row).

Location references (`src/app/deletion.ts`; a test compares it with every foreign key to `platform.location`):
- move: contacts, leads (`inquiry.inquiry`, `platform.inquiry`), deals, tasks, conversations, lead sources, Facebook pages and
  page requests, ad result rules, booking resources and their hours, past or cancelled bookings (keep the old name in
  `booking.location_name`); repoint: draft automations, saved views, form field maps.
- block: future bookings, published automations naming it, the Unite binding (`location_booking_connection`,
  `unite_window_state`, `sync_attention_item`), the WhatsApp channel (`connection_location`), a booking resource name that
  already exists at the replacement; the last Location.
- remove: access rights at the Location (listed; re-granted at the replacement on request through `assignRole`), locale,
  hours, closures, booking rule, notification-type Locations, contact time windows, ad result switches, report rollups (a full
  rebuild is queued after a move).
- history: sent messages (`message_attempt.location_name`). No foreign key, kept as old ids: referral adjustments, queued
  deliveries, operator access requests.

Automation references: notification types (block), runs (history: `workflow_run.workflow_name`, id NULL; the automation
report shows the name with an empty id; the run list leaves them out), versions (go with it), built-in = `built_in`.

Open, for the owner:
- Closed 2026-12-31 (owner: "Yes, let delete remove them"): `platform.workflow_version` is NO_UPDATE (44d16ec9), the
  migration grants DELETE, and a published automation is archived, its waiting runs ended (`workflow_deleted`), its versions
  and the automation deleted; runs keep the name.
- `test/http-operator-access-locations.test.ts` asserts no Problem code contains "location"; `last_location` (PADR-107)
  contradicts it. Needs the test-writer.

Tests: `test/deletion-locations.test.ts` (10), `test/deletion-workflows.test.ts` (5).

## M15-DEL2: Delete for settings, phase 2 (PADR-107, owner 2026-12-31)
Status: built on branch `m15-delete`, waiting for review, the migration review and the owner's `db:commit` · Migration: yes
(`current.sql`, still schema 110) · Changes `infra/`: no.

What it does, in plain words: a business admin can delete stages, lost reasons, sources, Referrers, products, contact tags,
custom fields and field options. Unused: erased (a custom field: `purged`, its key stays taken). Used: 409 `in_use` with
counts; "move and delete" moves every current record to another item of the same kind first. History keeps the old name.

Built (the phase 1 helper, extended, no second mechanism):
- Helper (`src/platform/deletion`): a row key for tables without `id`, a kind's own move (`moveWith`), roles that pass to
  the replacement (`roles` + `afterMove`), `beforeMove`, history labels honour a condition, `historyLabel`, a `deleted` feed
  entry (`feed`), and small pieces for kinds that are not erased (`beginDeletion`, `countUses`, `repointUses`).
- Routes: one registrar (`src/platform/http/routes/setting-deletion.ts`) gives each kind `GET {base}/{id}/usage`,
  `DELETE {base}/{id}`, `POST {base}/{id}/move-and-delete {replacement_id}` for `/v1/inquiry-stages`,
  `/v1/inquiry-lost-reasons`, `/v1/inquiry-sources`, `/v1/referrers` (`inquiry_settings.manage`), `/v1/products`
  (`deals.manage`), `/v1/contact-tags` (`contacts.manage`). Fields (`custom_fields.manage`, + the tier permission):
  `GET|DELETE /v1/custom-field-definitions/{id}[/usage]`, `POST .../{id}/move-values-and-delete {replacement_id, option_map}`,
  `GET|DELETE .../{id}/options/{option_id}[/usage]`, `POST .../options/{option_id}/move-and-delete`. Tags list:
  `GET /v1/contact-tags?include_counts=true` (needs `contacts.manage`); rename was already `PUT /v1/contact-tags/{id}`.
- Audit `<kind>.deleted` / `<kind>.moved_and_deleted` (`inquiry_stage`, `inquiry_lost_reason`, `inquiry_source`, `referrer`,
  `product`, `contact_tag`, `field_definition`, `field_option`), ids and counts only. No business event.

Classification (`src/app/deletion-settings.ts`; a test compares each list with the foreign keys):
- Stage: move leads, ad result rules; repoint drafts, saved views; block published automations, running bulk changes;
  history stage changes (from/to), finished bulk changes, ad results sent. Replacement: live, same category. The initial
  stage and inactivity target pass on. Each moved lead gets a stage change row with origin `settings_move`; ad result facts
  and `rv_activity_origin` skip it.
- Lost reason: move leads; history stage changes, finished bulk changes; block running bulk changes.
- Source: the first touch is written once, so it is history (`source_label`, a guard trigger allows only emptying the
  reference). A form names a source category, not a source: there is no form default source to hand over.
- Referrer: move leads (+ the reporting copy), with a referrer change row (`settings_move`); history keeps `contact:<id>` or
  `company:<id>` (never a name); referral periods keep their ids (no foreign key); feed `referrer` `deleted`, id only.
- Product: move open and lost Deals; a won Deal is history (`product_name`).
- Tag: move as a merge (the union, `mergeTagInto`), contacts get a version and a `settings_move` feed entry.
- Custom field: no values: `purged` at once. Values: move into a live field of the same entity and type (not unique), each
  option mapped, or archive. A record holding both fields, or a value the replacement refuses, blocks with a count.
- Option: values move to another live option of the same field; the option is marked `retired` + `deleted`, keeps its
  label, and leaves the settings list.

Migration additions (expand only, re-runnable, checked twice on a scratch copy, `check:db` OK): labels on
`inquiry.stage_change` (3), `inquiry.bulk_job` (2), `adresult.ad_result`, `inquiry.first_touch`, `inquiry.referrer_change`
(party, 2), `deal.deal.product_name`; DROP NOT NULL on `stage_change.to_stage_id`, `bulk_job.stage_id`; the first-touch guard
trigger; DELETE on the six settings tables (+ `platform.workflow_version`, DEL1); column UPDATE grants for exactly the
history columns; count indexes on bulk jobs and `platform.inquiry.referrer_id`; `rv_activity_origin` skips `settings_move`.

Open:
- Existing tests that pin the old rules and now fail (test-writer; they contradict PADR-107 points 8, 11 and the
  migration's Operational Impact): `test/contact-tags.test.ts` ("nothing deletes a definition"),
  `test/contact-tags-api.test.ts` ("there is no delete route", the tag path list), `test/proofs/a1-m6-tables-coverage.test.ts`
  (tag definition delete "permission denied"), `test/proofs/a1-m9-product.test.ts` ("delete never", the column grants),
  `test/inquiry-bulk-stage.test.ts` (bulk job column grants; and the Problem code count, from DEL1),
  `test/custom-field-definitions-api.test.ts` (the Problem code enum, from DEL1).
- `test/api-docs.test.ts`: 3 failures that are not from this task (the word "Gallabox" in the changelog, `PADR-105` in the
  published contract, a WhatsApp route the changelog names).
- `InquiryStageChange.to_stage_id` became nullable: the oasdiff gate will flag it with the new paths (owner approves).
- Not done: deal and ad result reads do not show `product_name` / `stage_label` yet; referrer history reads do not resolve
  the party label yet; the shared Delete dialog (UI) for every screen.

Tests: `test/deletion-settings.test.ts` (10), `test/deletion-fields.test.ts` (5); DEL1's `test/deletion-workflows.test.ts`
updated for published automations (5).


## M15-DEL3: Delete for settings, phase 3 (PADR-107, owner 2026-12-31)
Status: built on branch `m15-delete`, waiting for review, the migration review and the owner's `db:commit` · Migration: yes
(`current.sql`, still schema 110) · Changes `infra/`: no.

What it does, in plain words: a business admin can delete booking services, booking resources and resource types, create,
edit and delete custom roles, and cancel an invite that was not used yet. History screens show the old name of a deleted
item. The same helper and the same three routes as phases 1 and 2; no second mechanism.

Built:
- Scheduling (`src/app/deletion-settings.ts`, `scheduling.manage`): `/v1/scheduling/services`, `/v1/scheduling/resources`,
  `/v1/scheduling/resource-types` each with `GET .../{id}/usage`, `DELETE .../{id}`, `POST .../{id}/move-and-delete`.
  A resource fixed to a Location needs `scheduling.manage` there (`authorizeResourceDeletion`, a new optional `authorize`
  on the registrar); the replacement passes the same check. Feed `booking_service`, `bookable_resource`, `resource_type`
  `deleted`, id only; webhooks offer the `deleted` change type.
- Service: a booking still to come blocks (`future_bookings`); past and cancelled bookings move to the replacement and keep
  `service_name` (as Location bookings keep `location_name`); Unite visit type / fallback block (`booking_system`); its own
  eligibility goes with it.
- Resource: any booking (past ones too) and any slot hold block: their slot rows are the double-booking guard (proof A8:
  the app may never move or delete them). Eligibility passes to the replacement (removing it would open a service to every
  resource); working hours, breaks, time off and relationship links go with it. Resource type: resources and eligibility move.
- Roles (`src/platform/http/routes/roles.ts`, `roles.manage`): `POST /v1/roles`, `PATCH /v1/roles/{id}` (If-Match on the new
  `Role.etag`), `GET /v1/roles/{id}/usage`, `DELETE /v1/roles/{id}`, `POST /v1/roles/{id}/move-and-delete`. The escalation
  rule and its mirror on every change and every holder a move touches (`editRole`, `moveHoldersDecision` in
  `src/platform/policy/roles.ts`); the last-admin guard; the Tenant admin system role answers 409 `built_in`; the role's
  permission rows go with it.
- Invite cancel: `DELETE /v1/memberships/invites/{id}` (`members.manage`, staff session): erases the unused invites (the
  link then answers like an unknown one) and removes the person who never joined, with the member-removal rules. Audit
  `membership.invite_cancelled`, ids and counts only.
- History reads: `Deal.product_name`; `InquiryStageChange.*_deleted`; `AdResult.stage_label` / `stage_deleted`.
- API docs: the 3 old `test/api-docs.test.ts` failures fixed in the wording (no decision numbers, no provider name).

Migration review fixes (sha1 7c1262e6 review): H1 a finished Facebook page request may change only `default_location_id`
(and 23514 maps to `in_use`); H2 label columns listed in `NOT_EXPORTED` (`deleted_setting_names`) and a fallback name on
insert when id and label are both empty; M3 one `platform.history_ref_guard()` on stage changes, referrer changes, bulk jobs,
message attempts (an id may only be emptied, a label written once) and in move mode on bookings, Deals and ad results; M4
`stage_change.from/to_stage_qualified`, `rv_inquiry_qualified` uses them; L5-L8 done (`workflow_run_workflow_known` added).
Phase 3 additions: `booking.service_name`, DELETE on booking services, resources and invites, an index on
`booking_resource.resource_id`.

Changed from the plan: a service's past bookings move to the replacement (with `service_name`) instead of an emptied
reference, so no booking reader has to handle a null service. A resource with any booking cannot be deleted (A8), so
"child rows go with the item" holds only for an unbooked resource.

Open:
- `test/members-api.test.ts` "no new Problem code" expects 67 codes; DEL1 added 5 (72): test-writer.
- Invite cancel: the e-mail lives on the global identity, which only `withIdentityRemover` may erase; it is not erased here.
- Referrer history reads and message-attempt reads: no API read today, nothing changed.
- Owner: oasdiff (new paths, `deleted` in a webhook enum); `db:commit`.

Tests: `test/deletion-booking.test.ts` (6), `test/deletion-roles.test.ts` (4), `test/deletion-review-fixes.test.ts` (3).


## M15-DEL-UI: Delete for settings, the staff screens (PADR-107 points 3, 4, 6, 10 and 14, owner 2026-12-31)
Status: built on branch `m15-delete`, waiting for the `ui-reviewer` · Migration: no · Changes `infra/`: no.

What it does, in plain words: every settings screen of phases 1 and 2 has a Delete button that opens ONE shared dialog. It
reads what uses the item; nothing does: a plain confirm ("This cannot be undone"); records do: the counts per kind, a
replacement of the same kind and "Move and delete"; something blocks: the blockers with what to do, and the action is off.
Warnings never block. Locations can now be added, renamed and given another time zone; there is a new Tags screen.

Built (`apps/web`):
- `src/records/delete-dialog.tsx` on the shared `ConfirmDialog`; `delete-rules.ts` (pure: usage to view, test
  `delete-rules.test.ts`); `delete-words.ts` (a line per kind; for a blocker what to do). A 409 `in_use` shows the server's
  counts; `last_location` and `built_in` show their refusal; 404 leaves Close only. Location: "Give the same staff access at
  <replacement>" (off by default) and the visibility warning. Automation: "N waiting runs end, so their messages will not be
  sent". Stage: replacements of the same category only; the first-stage and inactivity roles are warnings.
- Screens: Locations (add, edit with `If-Match`, delete); Delete next to Rename/Retire on stages, sources, lost reasons
  (`choice-list.tsx`); Delete next to Deactivate on products; Delete on Referrers (named by type and the start of the id:
  the list carries no names); custom fields (move values with a choice map, or archive instead) and each choice; automations
  (in the "More actions" menu, drafts and archived ones too); Tags at `/settings/customisation/tags` (`contacts.manage`).
- `src/screens/settings/setting-delete.ts`: the usage, delete and move calls of the kinds that share one route shape.
- Existing browser specs that pinned the old rules were updated (two assertions each, no new test):
  `tests/settings.spec.ts` (Locations were read-only), `tests/settings-custom-fields.spec.ts` (archived field had no button).

Open, for the owner:
- Bundle: all JavaScript chunks 739.08 kB gzip against the 730 kB limit (baseline before this task 727.75 kB; this task adds
  about 11.3 kB: the dialog chunk 4.9 kB, the rest across the screens). The size limit is a release gate: raising it (for
  example to 750 kB, with phase 3 still to come) is the owner's decision. Until then the size check is red.
- Not built (phase 3, backend in progress): booking services, resources, resource types, custom roles, invite cancel.

Browser specs to run at the milestone close: `tests/settings.spec.ts`, `tests/settings-custom-fields.spec.ts`,
`tests/settings-referrers.spec.ts`, `tests/settings-automation-b6.spec.ts`, the products and automations specs.


## M15-DEL-UI3: Delete for settings, the phase 3 staff screens (PADR-107 points 5, 10 and 15, owner 2026-12-31)
Status: built on branch `m15-delete`, waiting for the `ui-reviewer` · Migration: no · Changes `infra/`: no.

What it does, in plain words: a new Booking setup page lists the booking services, resources and resource types, with add,
edit and the shared Delete dialog. Roles can now be created, edited and deleted. A pending invite can be cancelled. History
shows a deleted stage or lost reason as "<name> (deleted)".

Built (`apps/web`):
- Settings > Workspace > Booking setup (`/settings/workspace/booking-setup`, `scheduling.manage`, lazy):
  `booking-setup.tsx` (services: add, edit with `If-Match`, delete), `booking-resources.tsx` (resources: add with a
  Location or none, edit name and type; types: add and delete, the API has no rename), `booking-data.ts` (lists under the
  `scheduling` cache root, so the calendar reads again after a change). The dialog explains the blockers: future bookings
  (rebook or cancel first), a resource that was ever booked (cannot be deleted; there is no retire switch in the API, so it
  suggests a rename), time holds, and the Unite link.
- Roles (`roles.tsx`, `role-editor.tsx`, `role-rules.ts` + one test `role-rules.test.ts`): a role list with Edit and Delete
  (the built-in role shows neither) above the read-only matrix. The editor offers only the permissions the caller holds for
  the whole workspace (from `GET /v1/auth/session` + its own row in `GET /v1/members`, `useMyAssignments`); permissions the
  role has that the caller does not hold stay ticked and locked; a role the caller holds keeps its permissions (name only).
  Each area is a `fieldset` with a `legend`. Delete moves the holders to another role, with the last-admin warning.
- People (`team.tsx`): "Cancel invite" with a small confirm ("The invite link stops working.").
- History: `screens/lead/history.tsx` (stage and lost reason), `screens/ads/results-log.tsx` (stage), via `deletedName()` in
  `records/delete-words.ts`. No screen shows a Deal's product today, so `Deal.product_name` has no reader yet.
- Shared: `setting-delete.ts` gained the services, resources, types and roles calls; `delete-words.ts` new kinds
  (`service_eligibility`, `members`, `service_clients`, blockers `past_bookings`, `slot_holds`) and a generic Unite line.
- Size budget raised to 760 kB gzip (owner, 2026-12-31): all JavaScript chunks now 748.55 kB.

Open:
- Cancel invite: closed in M15-DEL-F (`Member.invite_pending`; the button shows only where an invite waits).
- A booked resource "is retired" (point 15), but the API has no retire switch for resources yet. Closed 2027-01-01, owner:
  "No, keep the rename hint" (no retire switch, no schema 111 column). The dialog keeps suggesting a rename.

Browser specs: none new. Screens touched whose specs run at the milestone close: `tests/settings.spec.ts`,
`tests/invite.spec.ts`, the team and roles specs, `tests/ads-results.spec.ts`, the lead history spec.


## M15-DEL-F: Delete follow-ups (PADR-107, owner 2027-01-01)
Status: built on branch `m15-del-followups` (from `m15-delete` @ 6b0f4647), merged into `m15-delete` (4a74fb10) · Migration: no ·
Changes `infra/`: no.
**Deployed 2027-01-01** (image `de8dc3dea63f`, task definitions revision 12). Follow-up (e) was done in schema 111 (M15-S111);
(d) was skipped there (a restore needs the trigger); (a) stays open.

What it does, in plain words: the People screen shows "Cancel invite" only for a person whose invite is still waiting; the
review's small points of the delete work are fixed where no migration is needed, and the rest is written down below.

Built:
- `Member.invite_pending` (boolean, required, additive) on `GET /v1/members` (`src/platform/http/routes/members.ts`,
  `api/openapi.yaml`): an invite of that Membership that is not used, not voided and not expired (`iam.membership_invite`),
  the same test as `DELETE /v1/memberships/invites/{id}`. Always false on the caller's own row (that route answers 404 for
  it). No migration. People (`apps/web/src/screens/settings/team.tsx`) shows the button only when it is true; a 404 in the
  meantime is still said in words.
- Booked resources: owner 2027-01-01 "No, keep the rename hint": no retire switch, no migration (see M15-DEL-UI3).
- Review LOW points:
  - a. `Deal.product_name` after a reopen. Cause: the kept name is written once (the schema 110 guard `history_ref_guard`,
    move mode, refuses to change or empty it) and the history step keeps an existing one (`coalesce`). A won Deal whose
    product was deleted, then reopened and given another product, kept the old name next to the new `product_id`. Fixed in
    the read (`src/modules/deal/commands.ts`): the name is answered only while `product_id` is null. Left open (needs a
    migration): if that Deal is won again and the new product is deleted too, it keeps the FIRST product's name; and a
    reopened Deal whose product is cleared again shows the old name. The fix is a later migration that lets move mode empty
    the kept name when the reference takes a new value, and `updateDeal` emptying `product_name` when the product changes.
  - b. The database placeholders "(deleted stage)" and "(deleted automation)" go through i18n: `apps/web/src/records/kept-name.ts`
    (`storedName`, `deletedName`; `deletedName` moved here from `delete-words.ts`, which re-exports it) maps them to
    `delete.keptName.stage` / `delete.keptName.automation`; lead history, the ads results log and the automation report read
    kept names through it (2 new message codes).
  - c. A 23514 turned into `in_use` logs `deletion.refused_by_guard` with `error_code`, `ref_type` (the kind) and
    `reason_code` (the constraint name, or the trigger function that raised it, as a code; never the message or a value):
    `src/platform/deletion/index.ts` (`guardName`).
  - d. The fallback trigger is `platform.history_label_fallback`, in committed schema 110 on three tables:
    `inquiry.stage_change`, `inquiry.bulk_job` and `platform.workflow_run`. Narrowing it to `stage_change` means dropping
    the other two triggers, which is a migration: written follow-up, not done. No application code depends on the two.
  - e. `change_entry_origin_check` was added NOT VALID in schema 110 (it only widens the validated check it replaced).
    Follow-up: a later migration runs `alter table platform.change_entry validate constraint change_entry_origin_check`
    (a scan of the change feed under SHARE UPDATE EXCLUSIVE, no write lock). Not written here.
- ui-reviewer on the phase 3 screens (Booking setup, custom Roles, People Cancel invite, Tags) and this People change, with
  screenshots light, dark and right-to-left (local, git-ignored): SHIP AFTER FIXES, no blocker; axe WCAG 2.2 AA: no serious
  or critical finding on 17 states; privacy, tokens, logical properties and i18n clean. Fixed:
  - M1 a resource that was ever booked: the dialog said "cannot be deleted yet" and "after that, these move"; a permanent
    blocker (`past_bookings`) now says "It cannot be deleted:" and hides the move list; the hint no longer says "yet"
    (`records/delete-dialog.tsx`, `records/delete-words.ts`).
  - M2 focus fell to the page after Cancel invite: `fallbackFocus` to "Invite someone" (`team.tsx`).
  - M3 a person who never joined showed only "Active": an "Invite waiting" badge when `invite_pending` (`team.tsx`).
  - M4 permission groups showed raw module keys ("Inquiries", "Platform"): `screens/settings/permission-words.ts` maps them
    to the tenant's record words and translated area names, in the role editor and the roles table.
  - L5 "1 people": an ICU plural (roles, field visibility); L6 "Started in A deleted stage": lower-case placeholder word;
    L7 Length and Group size aligned to the end; L8 "Cancel invite for {who}" as the button's name.
  Left as polish (not in this task): L9 the Booking tables scroll sideways at phone width; L10 Tags has no "un-retire"
  (shared ChoiceList, older); L11 a resource at a Location the caller cannot see shows an empty cell; Deactivate has no
  per-person name (older).

Tests (written, not run: owner rule 2026-12-30): `test/deletion-roles.test.ts` +2 (invite_pending true only while an invite
waits; 403 without `members.manage`, never listed across tenants).
Static checks: lint (0 errors), typecheck (server and web), boundaries, check:repo OK; web build OK; size 748.65 kB of 760 kB
(11 new message codes).

For the owner:
- oasdiff: `Member.invite_pending` is a new required property of a response (additive, not breaking); the `Deal.product_name`
  description changed (no shape change).
- The follow-ups a, d and e above need a migration slot (schema 111) and your `db:commit` when they are taken up.


## M15-WA-M: WhatsApp media and other message types (owner, 2027-01-01)
Status: parser and processing built 2027-01-01 (branch `m15-wa-media`, from `m15-delete` @ 6b0f4647), merged into `m15-delete` (6be4d458) ·
No migration of its own · Contract unchanged · the chat line ("Photo", "Voice note") and the saved files came with schema 111 (M15-S111)
**Deployed 2027-01-01** (image `de8dc3dea63f`, task definitions revision 12). Still unverified: the real Gallabox media payload, until
the first live photo or voice note.

Why: on 2026-12-31 the live Gallabox connection (UAE) parked 2 incoming items as `unsupported_type` and 1 as `wrong_channel`.
The owner does not remember what was sent. **Owner's decision (2027-01-01): build media support as a safe default.**

### What the code did before this task (read 2027-01-01)
- `parseGallaboxInbound` (`src/platform/messaging/gallabox-inbound.ts`) ALREADY accepted `text`, `image`, `video`, `document`, `audio`,
  `sticker`, `location`, `contacts`, `interactive` and `button` since M4-05 (test `test/inbound-hardening.test.ts`). Such a message made
  the thread, the Contact and the lead exactly as a text does (the lead rule in `process.ts` does not look at the type). Only its
  body was dropped: the thread got a message with no body, and the staff screen drew an empty bubble ("From the customer" and a time).
- So the 2 parked `unsupported_type` items were NOT photos, voice notes, videos, files, stickers, locations or contact cards. The parser
  parks a `whatsapp.type` outside that list, or none: a reaction (`reaction`), an edited message or a poll (Meta sends these as
  `unsupported`), an order, a system notice, or a body with no type. The parked row keeps only a reason and keyed hashes, so which one it
  was cannot be read back. Those stay parked on purpose (they are not messages a person wrote).

### Gallabox's payload shapes (read 2027-01-01, nothing called live)
Sources: the Gallabox Postman collection (`https://api-docs.gallabox.com/`, collection 17087523/Tzz7QJTJ, `latest`), the help page
`https://docs.gallabox.com/settings/webhooks`, and Meta's webhook references for each message type
(`https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/<type>`).
- **Verified (Gallabox):** `Message.Received` carries `id`, `accountId`, `channelId`, `channelType`, `whatsapp:{id, from, time, status, type,
  context, <type object>}` and `contact:{id, name}`. Its ONLY documented example is an `interactive` flow reply (`nfm_reply`). The help page
  says the event name comes in the `x-event-name` header, not in the body. Gallabox's SEND bodies use Meta's type names (`image`, `video`,
  `document`, `audio`, `sticker`, `contacts`, `interactive`) with its own media fields (`caption`, `path`, `mimeType`).
- **Verified (Meta; Gallabox's `whatsapp` object follows Meta's message object):** `image` / `video` `{caption?, mime_type, sha256, id, url}`;
  `document` adds `filename`; `audio` `{mime_type, sha256, id, url, voice: true|false}` (a voice note has `voice: true`); `sticker`
  `{..., animated}`; `location` `{latitude, longitude, name?, address?, url?}`; `contacts` `[ {name, phones, ...} ]`; `button`
  `{text, payload}`; `interactive` `{button_reply|list_reply: {id, title}}`; a reaction is type `reaction`; an edit, a poll and other types
  Meta cannot show are type `unsupported` with `unsupported.type`. The media `url` is a signed link that needs the access token.
- **NOT verified:** Gallabox documents no inbound photo, voice note, video, file, sticker, location or contact card. Whether its inbound
  media object uses Meta's names (`mime_type`, `filename`, `id`, `url`) or its own send names (`mimeType`, `path`, `fileName`), and whether it
  passes `voice`, is unknown. The parser reads only `caption`, `filename` or `fileName`, and `voice`; a missing field just gives the plain kind
  ("Audio" instead of "Voice note", "File" without a name). Confirm on the first real photo and voice note (question 17 in
  `docs/status/GALLABOX-CONTRACT-FACTS.md`).

### Built
- [x] `parseGallaboxInbound` gives a received message a `content` (`MessageContent`, provider-neutral, in `src/platform/messaging/inbound.ts`):
  the kind (`image`, `voice`, `audio`, `video`, `document`, `sticker`, `location`, `contacts`, `reply` for a button or list tap), the
  caption of a photo, video or file, and a file's name (cleaned like a profile name, at most 255 characters). No media id, link, hash, size,
  place or contact card is read. The list of accepted types is unchanged: anything else is still parked as `unsupported_type`.
- [x] Processing (`src/platform/inbound/process.ts`): the caption of a photo, video or file is the message body on the thread (the customer's
  own words: the same health-data visibility, audit and erasure as a text). A caption is never read as STOP or START and never as a website
  tap code (those stay text-only). The thread, the Contact, the lead, the opt-out handling and the gates are exactly as for a text message.
- [x] Tests (written, NOT run, owner's rule 2026-12-30): `test/gallabox-inbound-media.test.ts` (one per type family; no link or media id in
  the event; reaction, `unsupported`, order, system, no type still parked); `test/whatsapp-chat-lead.test.ts` "a message that is not text"
  (a photo as the first message makes the lead and its caption is the message; the signed link and media id are in no table but the raw
  inbox entry; a voice note with no caption still makes the lead). Rig: `test/support/chat-join-rig.ts` takes `media`.
  Run: `npx vitest run test/gallabox-inbound-media.test.ts test/inbound-hardening.test.ts test/gallabox-inbound-fields.test.ts test/whatsapp-chat-lead.test.ts`

### `wrong_channel`, explained (no bug found)
A `Message.Received` is parked as `wrong_channel` in two cases: (1) its `channelId` is not the channel id saved on this connection
(`checkInbound` in `src/platform/messaging/inbound.ts`), or (2) another business on this platform holds the claim of that channel (M15-S5,
`gallabox-webhook.ts` rule 7). A Gallabox webhook belongs to the whole Gallabox ACCOUNT, not to one number (facts file section 14), so a
message to ANY other channel of the same account (a second WhatsApp number, a test or demo number) reaches our webhook and is parked as
`wrong_channel`. For a business with one tenant here, case (1) is the likely one: the account has another channel and a message went to it.
This is the safe behaviour (a message for a number we were not connected to is never put in this business's inbox), so nothing was changed.
If the owner wants that second number in the CRM, it is connected as its own WhatsApp connection.

### Waits for the owner: the chat line needs one migration (schema 111; NOT written, no `db:commit`)
The kind is not stored anywhere today (`conversation.message_stub` has `body` only), so the screen cannot say "Photo" or "File: report.pdf" in
the reader's language. What is needed, expand only:
1. `conversation.message_stub.content_kind text null check (content_kind in ('image','voice','audio','video','document','sticker','location',
   'contacts','reply'))`. Not personal data; written once on insert (crm_app already has INSERT; no UPDATE grant needed).
2. `conversation.message_stub.attachment_name text null check (char_length(attachment_name) between 1 and 255)`: a file's name is the
   customer's words, so it is health data like the body: the erasure hook clears it with the body, the guard trigger
   `message_stub_guard` is extended so it can only be cleared, crm_app gets `UPDATE (attachment_name)`, the export and the "not exported" list
   (`src/platform/export/not-exported.ts`) name it.
3. Then: `recordInboundMessage` writes both (from `event.content`); `MessageStub` in `api/openapi.yaml` gets `content_kind` (optional enum)
   and `attachment_name` (optional, the same visibility rule as `body`). Adding optional response properties is additive, but the owner approves
   the oasdiff result as usual.
4. Web (`apps/web/src/screens/conversation/thread.tsx`, `Message`): one i18n line per kind ("Photo", "Voice note", "Audio", "Video",
   "File: {name}", "Sticker", "Location", "Contact card", "Reply"), then the caption. Message codes appended.
Until then: a photo, video or file WITH a caption shows the caption; without one, the bubble is still empty (as before).

### Follow-ups (not in this task)
- Media download and storage (the bytes, through the one files helper), a thumbnail on the screen. The media link in the webhook is signed
  and short-lived: it is never copied out of the raw inbox entry (which the 30-day clearing blanks, `raw-purge.ts`).
- A reaction: Gallabox sends it as `Message.WA.Interaction.Received`, which we do not subscribe to; one arriving inside `Message.Received` is
  parked.
- Confirm the inbound media shape on the first real photo and voice note (see "NOT verified").

## M15-L5: Lead log gaps (PADR-106, follow-up of M15-L1 to L4)
Status: built on branch `m15-leadlog-gaps` (from `m15-delete` @ 6b0f4647), merged into `m15-delete` (a0c4f0de) · Migration: no ·
Changes `infra/`: no · API: additive (three response fields; oasdiff approval by the owner, still owed).
**Deployed 2027-01-01** (image `de8dc3dea63f`, task definitions revision 12). The Meta ad names it left open came with schema 111
(M15-S111; owner "Yes, add ad names too").

What it does, in plain words: when a person is erased, the Lead log no longer links their lead. A Meta lead that was already in
the CRM now links to that lead, like a new one does, for a viewer who may see it. The detail shows the ad campaign, ad set and ad
of a lead where the lead keeps them.

1. **Erasure vs `inbox.inquiry_id`.** Cause: the inbox entry kept `inquiry_id` (no foreign key) and `contact_new` after the
   person was erased, so the log still linked the erased person's (anonymised) lead. Fix: `clearLeadLogLinks` in
   `src/platform/inbound/lead-outcome.ts` empties `inquiry_id` and `contact_new` of the entries that name the erased leads; the
   Inquiry module's erasure hook (`inquiryErasureHook`) calls it in the erasure's transaction, as the M1-13 hook clears a
   conversation's `inquiry_id`. The outcome and the field NAMES stay (they say nothing about the person; the kept body was already
   deleted when the lead was made). The update uses the column grant of schema 109; on 108 it does nothing. Counted as
   `lead_log_links` in the erasure's counts. No index on `inquiry_id` (the update reads the log's partial index by tenant; an
   erasure is rare and one business is small): an index would need a migration, only if measured.
2. **The Meta "already here" link.** Cause: the intake answered `already_here` without the lead it found
   (`hasLeadOfMetaLead` gave only yes or no), so `recordLeadOutcome` wrote no `inquiry_id`. Fix: `leadOfMetaLead` (Inquiry module)
   gives the lead's id; the intake answers `{ outcome: 'already_here', inquiryId }` (`src/platform/inbound/port.ts`,
   `src/app/lead-intake.ts`); Meta processing (`lead-processing.ts`) notes it. The route already shows `lead_id` only to a viewer
   who may see the lead (`visibleLeads`, the rule of `visibleInquiryIds`). Entries noted before this build stay without a link.
3. **Campaign names.** Cause: the detail's `campaign_name`, `ad_set_name` and `ad_name` were always null, and a Meta lead ad
   showed "No campaign or ad information came with it" though its lead keeps the ad ids. No campaign NAME is kept anywhere
   (the Meta lead read asks for ids only, `src/platform/leadads/graph.ts`). Fix: `LeadLogDetail.attribution` adds
   `campaign_id`, `ad_set_id` and `ad_id` from the made lead's first touch (`leadAttributionOf`), only for a viewer who may see
   the lead; the sheet shows the name where there is one, else the id, under the same labels (no new message). A website lead's
   campaign name was already shown (`utm_campaign`, "Campaign").
   NOT built (needs a schema change, owner's decision): real Meta campaign, ad set and ad NAMES. What it needs: add
   `campaign_name,adset_name,ad_name` to the fields of the existing Meta lead read (`LEAD_FIELDS` in `graph.ts`, no new call),
   carry them in `Lead` and the intake's attribution, and keep them on the lead: three nullable text columns on
   `inquiry.first_touch` (`campaign_name`, `adset_name`, `ad_name`, each at most 400 characters, written once by the intake like
   the ids), a `grant insert` on them, and schema gating (`SUPPORTED_SCHEMA`). Then `leadAttributionOf` returns them and the
   log shows names. Older leads keep ids only.

Files: `src/platform/inbound/lead-outcome.ts`, `src/platform/inbound/lead-processing.ts`, `src/platform/inbound/port.ts`,
`src/platform/inbound/lead-log.ts`, `src/app/lead-intake.ts`, `src/modules/inquiry/commands.ts`, `src/modules/inquiry/index.ts`,
`src/modules/inquiry/lead-log-read.ts`, `src/modules/integration/lead-log-routes.ts`, `api/openapi.yaml`, the two generated type
files, `docs/api/CHANGELOG.md`, `apps/web/src/screens/settings/lead-log-sheet.tsx`.

Tests (synthetic data, real PostgreSQL 18): `test/lead-log-gaps.test.ts` (erasure clears the link and keeps another person's;
"already here" links for a viewer at the lead's Location and not for a viewer elsewhere; the ad ids in the detail), and one added
check in `test/tracking-intake.test.ts` (the intake's `already_here` carries the lead). Command:
`npx vitest run test/lead-log-gaps.test.ts test/tracking-intake.test.ts test/lead-log-api.test.ts`.

Owner: approve the additive oasdiff lines (`LeadLogDetail.attribution`: `campaign_id`, `ad_set_id`, `ad_id`); decide whether to
keep Meta ad names (the schema change above). Reviewers due: `isolation-auditor` (erasure path, a route's answer).
Browser specs: none new; the Lead log spec runs at the milestone close.

## M15-IB: three inbox fixes (owner, 2027-01-01)
Status: built 2027-01-01 (branch `m15-inbox-fixes`, from `m15-delete` @ a0c4f0de), merged into `m15-delete` (3cada196, then
24d41b50 after the isolation fix) · No migration · Contract unchanged
**Deployed 2027-01-01** (image `de8dc3dea63f`, task definitions revision 12).

Why: in the live staff inbox a WhatsApp chat said "WhatsApp is not connected for this conversation." on Send, the bubble said
"From the patient", and the customer's text began with the website's own visitor id (`v_…`).

1. **No sending number, said plainly and before typing.** Cause: the chat's Location has no row in `inbound.connection_location`
   (no number chosen under Integrations > WhatsApp > "Which number each Location sends from"). The refusal `no_connection` now says
   that and tells who can fix it. A new warning line in the thread (`screens/conversation/sending-number.tsx`) shows it before anyone
   types, with a link to Integrations > WhatsApp; it reads the list the settings page reads (same query key, `integrations.view`),
   so a person without that right gets nothing extra and still sees the refusal in words. A warning only: nothing is blocked.
2. **"customer", not "patient".** The inbox's person word (`inbox.word.patient`, the words seam of `nav/labels.ts`) now defaults to
   "customer"/"customers"; the ids stay, so a tenant's own word keeps working. Every inbox sentence uses it ("From the customer",
   "Pick the customer", ...). `apps/web/tests/inbox.spec.ts` follows the new words.
3. **The website's visitor id is hidden.** New messages: the visit join now runs BEFORE the message is written (it reads the raw
   text, so the match works exactly as before), in one savepoint with the write; a redelivery (nothing written) undoes the join, so
   only a new message ever joins. The text is then saved without the EXACT id a joined visit vouches for, at its very start, as a
   whole word, text messages only (`src/platform/inbound/staff-body.ts`, pure, no read). An id that only fits a pattern (amendment B,
   no click recorded) is not cut: a loose pattern such as `\d{6,12}` must never cost a customer's first word (isolation review,
   2027-01-01, medium). Captions are never cut. A text that would be left empty stays as it came. Messages saved before:
   `screens/conversation/message-body.ts` hides the chat's matched id (`website_match.site_visitor_id`) at the start of an incoming
   bubble. An id in the middle or at the end is left. Our own `Ref: XXXXX-XXXXX` line stays: PADR-105 decision 1 puts it in the
   text on purpose and nothing calls it internal.

Tests (synthetic data, real PostgreSQL 18), five added in `test/whatsapp-site-visit.test.ts`: a leading id that joined is cut and
the visit still joins; a body without a leading id (or with one in the middle) is saved as it came; isolation (another business's
click of the id never cuts this one's text); a loose pattern keeps an ordinary first word; a redelivery joins nothing and is saved once. Command: `npx vitest run test/whatsapp-site-visit.test.ts`.
Items 1-2 are wording: no tests. Browser spec: `apps/web/tests/inbox.spec.ts` (runs at the milestone close).

Review (2027-01-01): `isolation-auditor` SAFE TO MERGE on the merged `src/platform/inbound/process.ts` (inbox fixes and media
together), three LOW notes, kept as follow-ups (not done):
- a. A redelivery's visit join is undone, but the "joined" log line is still written for it (a log that says more than happened).
- b. Optional test: a redelivered photo queues one `conversation.media_fetch`, not two.
- c. A redelivered text still does the join work before it is undone (extra work only, nothing is written).

## M15-S111: schema 111 (WhatsApp media shown in the chat, Meta ad names, two delete follow-ups)
Status: built on branch `m15-schema111` (from `m15-delete` @ a0c4f0de), merged into `m15-delete` (22215a33) · Migration: yes,
committed as `migrations/committed/000111-m15-s111-whatsapp-media-saved-and-shown-meta-ad-names-change.sql` (de8dc3de; the owner
approved `db:commit` 2027-01-01) · Changes `infra/`: no
**Deployed 2027-01-01:** image tag `de8dc3dea63f`, task definitions revision 12, migration 000111 ran on the live database,
services stable, edge checks passed, no errors in the api and worker logs. The owner approved the CSP change (`blob:` for media).
Touched tests run locally with the owner's OK: 16 files, 340 tests passed.
(the web app's CSP in `apps/web/index.html` and `apps/web/public/_headers` adds `blob:` for images and media) · API: additive (one new route, four optional `MessageStub` fields; oasdiff approval by the owner).

Owner decisions (2027-01-01): "Add it now, deploy once"; "If we have any images we should show"; "Yes, add ad names too";
booked resources: "No, keep the rename hint" (no retire column).

What it does, in plain words: a WhatsApp photo, voice note, video, sticker or file now shows in the chat. The CRM saves a copy
when it arrives (in the business's own file store, at most 16 MB, only common photo, sound, video and office types), and staff
who may read messages see it in the thread: the photo inline, a player for sound and video, a download link for a file. Until
it is saved the bubble says "Photo", "Voice note" or "File: name"; if it could not be fetched it says so. The Lead log shows the
Meta campaign, ad set and ad names of a lead ad's lead instead of the ids.

1. **Kind and name on the message** (M15-WA-M). `conversation.message_stub` gets `content_kind`, `attachment_name` and the media
   columns `media_status`, `media_mime`, `media_bytes`, `media_key`, with checks (a stored file always has key, type and size;
   nothing else has them). The guard lets the app only clear a name, move a status from `pending` to a final one, and set key,
   type and size once. Both written on save (`recordInboundMessage`, from schema 111 only). `MessageStub` gives `content_kind`
   to every viewer; `attachment_name`, `media_status` and `media_mime` only with body visibility.
2. **Save and show.** The inbound write enqueues `conversation.media_fetch` (ids only, pool d) in the same transaction. The work
   reads the signed link from the raw inbox entry (never copied), downloads it through a new egress GET (`createMediaDownloader`:
   the webhook guard, https only, public addresses, no redirects, 60 s), refuses over 16 MB (`too_big`) and types outside the
   list (`failed`), stores it with the one files helper under `conversation-media/<message id>` and marks it `stored`, fenced.
   `GET /v1/conversations/{id}/messages/{messageId}/media` streams it (`private, no-store`, `nosniff`, sandbox CSP; audit
   `conversation.media_read`); another business, no body right or nothing stored answer 404. Erasure clears the columns in the
   erasure transaction and enqueues `conversation.media_delete` for each stored file; a business's deletion removes its whole
   file folder. Web: `apps/web/src/screens/conversation/media.tsx` in the thread: a photo loads when its bubble comes on screen,
   sound and video after a click on Play, a file on Download (so a long thread does not pull every file, and the read audit
   names only files a person opened); a blob address made from the API answer, revoked when the bubble goes; the service
   worker never caches `/v1`.
3. **Meta ad names** (M15-L5). `campaign_name`, `adset_name`, `ad_name` asked in the same Graph lead call, kept on
   `inquiry.first_touch` (1 to 400 characters, once), returned by `leadAttributionOf`; the Lead log sheet already shows the name
   where there is one, else the id. Both sides wait for schema 111. The names can never stop a lead: a read with them that
   Meta refuses as a permission error (#10, #200-#299) or an invalid request (#100, an unknown field) is asked once more
   without them and the lead comes in with ids only; the log line `leadads.ad_names_refused` carries the error code only.
4. **Delete follow-ups.** (e) `change_entry_origin_check` is validated. (d) NOT done: `inquiry.bulk_job` and
   `platform.workflow_run` are exported and restored, their kept names are not exported, and their checks need a name when the
   reference is empty; without `history_label_fallback` a restore would fail. It stays until the export carries the names.
5. **Export.** The new columns are in `NOT_EXPORTED` under `message_media` (file and names are the customer's content, like the
   message bodies); the schema 110 export is unchanged.

Not proven: Gallabox's inbound media shape (the link field `url` / `link` / `path` and `mime_type`) is not documented; if the
link is a Meta link that needs a token the download answers 401 or 403 and the message is marked `failed` (the line still
shows). Meta's ad name fields are from the UserLeadGenInfo reference, not tried on Graph v27.

Tests (run 2027-01-01 with the owner's OK, in the 16 files above): `npx vitest run test/whatsapp-media.test.ts test/media-download.test.ts test/whatsapp-chat-lead.test.ts test/conversation.test.ts
test/leadads-contract.test.ts test/lead-log-gaps.test.ts test/tracking-intake.test.ts test/lead-log-api.test.ts
test/http-health.test.ts test/webhook-egress.test.ts test/outbound-boundary.test.ts`.

Reviews (2027-01-01): `migration-reviewer` COMMIT AFTER FIXES, `isolation-auditor` MERGE AFTER FIXES, `ui-reviewer` SHIP AFTER
FIXES; every medium fixed: the erasure queues a file delete for every message that had or was fetching a file (a file stored
just before the erasure was left behind), a fetch that finds its message erased deletes the file; the feed VALIDATE runs first
(it no longer holds the message table locked); a new check ties a stored key to its own message; the test rig sets NODE_ENV for
the files folder; a lead with no ad names reads as before; downloader tests added; files load only when seen or asked for, a
fixed-size placeholder, an error with Try again, a larger download target. Left as low: one scan per VALIDATE (small tables);
the route reads the file inside its tenant transaction; during the rollout a schema 110 copy's erasure does not clear the new
columns (clear afterwards: inbound messages with no provider id and a file name or status).

Owner: `npm run db:commit` for schema 111 (done 2027-01-01); approve the additive oasdiff lines (new route
`getConversationMessageMedia`, `MessageStub.content_kind`, `attachment_name`, `media_status`, `media_mime`), still owed.
Browser specs: none new; the inbox spec runs at the milestone close.

Review round 2 (2027-01-01): `migration-reviewer` commit after fixes (fixed, then committed); `ui-reviewer` ship after fixes
(code only, no screenshots; fixed); `isolation-auditor` SAFE TO MERGE on the merged `process.ts` (its three LOW notes are in
M15-IB).

Still open after the deploy:
- The real Gallabox media payload and the real Meta ad name fields are unverified until the first live photo or voice note
  and the first Meta lead.
- A UI design review with screenshots of the chat media and the inbox fixes.

## M15-TPL: an approved WhatsApp template can be used at once (owner, 2027-01-01)

Status: built on branch `m15-tpl-auto`, not merged.

The owner's words: "whatever templates got approved we should be able to use it, why do we need another setup here?"
Live, Integrations → WhatsApp showed all 20 Gallabox templates as "Disabled" and "Blocked", "Waiting for you to set its
category". "Disabled" was our placeholder, not Gallabox's answer: the sync registered every new template as DISABLED and
MARKETING and applied the real status only after staff picked a category. That was an extra step the owner's standing rule
(2026-12-23, "do not restrict") does not want.

What changed:
- The template sync (`applyTemplates`) registers a new template with Gallabox's real status and category at once. Its
  platform category comes from WhatsApp's: UTILITY and AUTHENTICATION are transactional; MARKETING and anything unknown are
  marketing. It does not wait for staff. An APPROVED template is sendable right after the sync.
- A template an earlier sync left waiting settles on the next sync by the same rule, through one shared write
  (`settleTemplateCategory` in `src/platform/inbound`), which the staff action uses too. No migration.
- The move of a clinic's connections keeps the category staff gave each template in the old clinic (passed into the sync);
  only a template with no such choice takes WhatsApp's.
- Unchanged safety: the effective category is still the stricter of the two; a marketing template still needs marketing
  opt-in; opt-out and the 24-hour window are unchanged; only APPROVED is sendable; a template Meta makes stricter is still
  held and alerts once.
- Screen: the "Waiting for you to set its category" wording is gone; the category picker (shown while a template still waits)
  is worded as optional. The API shape is unchanged (description only).

Not done: staff cannot change the category of a template that is already settled. The database trigger of committed
migration 000039 allows a platform-category change only while the template waits; loosening it needs a migration and the
owner's decision.

Tests: `test/messaging-templates-fixes.test.ts` (item 7, two new tests), `test/messaging-templates.test.ts`,
`test/m4-simulated-day.test.ts`, `test/m11-exit-signup-to-first-message.test.ts`, `test/move-connections.test.ts`; browser
spec `apps/web/tests/whatsapp.spec.ts` (wording only, runs at the milestone close).

## M15-TPL-E: staff can change a template's CRM category at any time (owner, 2027-01-01)

Status: built on branch `m15-tpl-edit`, not merged. The migration is in `migrations/current.sql`, not committed (the
owner's `db:commit`, after `migration-reviewer`).

The owner decided on 2027-01-01 to fix the "Not done" of M15-TPL in today's deploy.

What changed:
- Migration: `inbound.whatsapp_template_category_guard` (`create or replace`) no longer refuses a platform-category change
  on a template that is not waiting. It still refuses putting the waiting flag back to true. The effective category is
  still the generated column of 000010 (the stricter of the CRM's and WhatsApp's), so a template WhatsApp calls MARKETING
  is never effective transactional. Safe for a rolling deploy: the old code only changes waiting rows.
- `settleTemplateCategory` takes `onlyAwaiting` (default true, the sync keeps it so a later sync never undoes a staff
  choice); the staff action (`setTemplatePlatformCategory`, `POST /v1/integrations/whatsapp/templates/{id}/platform-category`)
  writes any template. It still audits (`integration.whatsapp.template_category_set`) and queues the sync; nothing is
  re-sent; sends read the effective category when they go out, so a change to marketing needs opt-in from then on.
  The 400 `not_awaiting_category` is no longer answered (the screen keeps its words for an old server during the deploy).
- Screen: the "Category in the CRM (optional)" picker shows on every template, starting at the current category. A
  warning shows when staff pick Transactional on a template WhatsApp calls Marketing (it is then held, not sent).
- OpenAPI: description only; types regenerated.

Tests: the four existing tests that asserted the old rule (three in `test/whatsapp-settings-api.test.ts`, one in
`test/proofs/a10-recategorization.test.ts`) and the new criterion tests need the test-writer (the builder does not edit
`test/`); drafts are with the orchestrator.

## M15-IX (group A): assign chats to people and teams, folders, preview, pins, chat tags, automatic sharing (owner, 2027-01-01)

Status: built on branch `m15-ix-assign` (from `m15-delete` @ b9e328b5), not pushed, not merged. The migration is in
`migrations/current.sql` (schema 114), not committed (the owner's `db:commit`, after `migration-reviewer`).

The owner's decisions of 2027-01-01 (PADR-109, being drafted, reverses the old "a list row never shows message text" and
"no totals" rules):
- assign chats to salespeople and to teams; share new chats automatically;
- folders with counts: Unassigned, Assigned to me, Mentions, Pinned, Open, Resolved;
- a last-message preview in the list, on by default, that a business setting can turn off;
- tags on chats (a closed list per business, managed in Settings).

What changed:
- Migration (schema 114): seven tenant tables in the `conversation` schema, each with forced row level security and the
  standard policy, `tenant_id` first in the key, composite foreign keys: `team`, `team_member`, `conversation_pin`,
  `chat_tag`, `conversation_tag`, `auto_assign_rule`, `agent_availability`; and `conversation.assignee_team_id`
  (composite FK to the team). Grants column by column; `chat_tag` and `agent_availability` have no delete. `SUPPORTED_SCHEMA`
  latest 114, min stays 108 (every new path waits for 114; the new tables are `NOT_EXPORTED` until min reaches 114).
- IX-1 Teams: `GET/POST /v1/teams`, `PUT/DELETE /v1/teams/{id}`, `PUT/DELETE /v1/teams/{id}/members/{membership_id}`;
  `POST /v1/conversations/{id}/assign` takes `team_id` (alone: the chat waits in the team; with a person: the person must be
  in the team and see the Location); unassign clears the team. New permission `inbox.manage` (the Tenant admin role gets it
  by itself).
- IX-3: per-person pins (`PUT/DELETE /v1/conversations/{id}/pin`), the list's `folder`, `team_id` and `tag_id` filters,
  `GET /v1/conversations/counts` (the caller's own Locations, capped at 999, held customers left out without
  `retention_hold.view`), and `last_message_preview` on each row (photo, voice note, file... as a kind; text only for a person
  who may read the chat; nothing when the business turned it off: `PUT /v1/inbox/settings/message-preview`).
- IX-2 Automatic sharing: one rule per Location (`PUT /v1/inbox/auto-assign/{location_id}`, off or round robin, optionally
  among one team), the availability switch (`GET /v1/inbox/availability`, `PUT /v1/inbox/availability/{membership_id}`), and
  the work kind `conversation.auto_assign` (pool b, ordering key = the chat), queued in the same transaction that records a
  NEW chat's first inbound message. It never overrides a person's choice, takes turns by the audit of earlier turns, and when
  nobody may take the chat it leaves it unassigned and counts `conversation_auto_assign_no_assignee_total` (no personal data).
- IX-4 Chat tags: `GET/POST /v1/conversation-tags`, `PUT /v1/conversation-tags/{id}` (rename, retire),
  `PUT/DELETE /v1/conversations/{id}/tags/{tag_id}`.
- Screens: the inbox has a folder column with counts and the chat tags as filters; rows show initials, name, time, channel,
  preview and pin; the thread header has Pin, "Share with a team…", the tags with "Add tag". Settings > Inbox > Inbox setup
  holds the preview switch, availability, automatic sharing per Location, teams with their people, and chat tags.
- No new Problem code. OpenAPI additive only; types regenerated; changelog points added.

Tests: `test/inbox-assign.test.ts` (9) and `test/proofs/a1-m15-inbox.test.ts` (17), both new files.

Not done (follow-ups):
- The Mentions folder is always 0 until internal notes with @mentions exist (group B).
- The inbox browser specs were not run (milestone close); new specs for the folder column and the Inbox setup page are for
  the test-writer.

### Follow-ups after the owner accepted PADR-108 to 111 (2027-01-01)

The owner's decisions: PADR-108 to 111 accepted, with one change: the message preview (and later the search in message text)
is visible to everyone who can see the chat in the list. AI auto-reply may be switched on as soon as its safety tests pass
(no two-week wait); nothing is built for it yet (group D).

What changed:
- Preview: its text goes to every caller who sees the row in a list (`conversations.view` in the chat's Location, holds as
  for the row), no longer only to readers of message bodies. The business switch still turns it off. Lists only: the read
  of one thread carries no preview; its full messages keep the body rule (`health_data.view` or `clinical_record.view`) and
  their `conversation.messages_read` audit row. A list page that carries preview text writes ONE audit row
  `conversation.previews_read` with the chats' ids and a count (never the text). Still read live, never stored, never in a
  URL, a log or a page title.
- `GET /v1/conversations/{id}/assignable` (schema `ConversationAssignable`): the people (id and `display_name`, today the
  sign-in address, read after the transaction) who may see the chat's Location, and the teams with one of them. Needs
  `conversations.manage` at that Location, like assigning; at most 500 people checked. The "Assign to…" and "Share with a
  team…" pickers use it, so a salesperson with `conversations.manage` can assign without `members.manage`. No new Problem code.
- The Clinic admin role template holds `inbox.manage` (and a new top-up wave for businesses made before).
- PADR-108 point 8: when a Membership is removed (the member route and the cancelled invite), its OPEN chats go back to
  their team's queue in the same transaction: the person is cleared, the team kept, nothing is shared again by itself.
  Each chat gets a new version and an audit row `conversation.released_on_removal` (ids only). Below schema 114 nothing
  happens. It rides the one "Membership removed" hook the composition root already sets for the automations notice.

Tests the test-writer owes (these are red or missing until then):
- `test/inbox-assign.test.ts` "the last message preview": a reader without the body permission now gets the text; add the
  one `conversation.previews_read` row check.
- `test/inbox-api.test.ts`: the "never message text" rule of the list no longer holds for the preview.
- `test/role-templates.test.ts`: the Clinic admin matrix and its top-up waves now include `inbox.manage`.
- New: `GET /v1/conversations/{id}/assignable` works for a `conversations.manage` holder without `members.manage`, lists only
  people who may see the Location, and answers 404 for another business's chat and 403 without `conversations.manage`.
- New: removing a Membership clears it from its open chats (team kept, closed chats untouched, no auto-assign item queued).
- Browser: `apps/web/tests/inbox.spec.ts` and `apps/web/tests/support/inbox.ts` mock `GET /v1/members` for "Assign to…";
  they need `GET /v1/conversations/{id}/assignable` instead.

## M15-IX group B: internal notes, quick replies, sending photos and files (backend and API)

Status (2027-01-02): built on branch `m15-ix-b`, reviewed (isolation audit and migration review, fixes in), carried into
`m15-ix-c-web`. The migration is committed as `migrations/committed/000115-m15-ix-group-b-...sql` (commit `9147edc9`), schema
115 (`SUPPORTED_SCHEMA` 108..116 on `m15-ix-c-web`; every new route answers 503 `schema_out_of_range` below 115). Not yet in
`m15-delete`, not deployed, not in `main`. No new Problem code. See "Migrations 000115 and 000116 committed" at the end of
this file for the review, what comes next and the open follow-ups.

What was built:
- IX-8 internal notes. Tables `conversation.note` (text 1-4000, author Membership, edited and deleted marks; a deleted note
  stays deleted, a trigger guards it) and `conversation.note_mention`. Routes: `GET/POST /v1/conversations/{id}/notes`,
  `PUT/DELETE /v1/conversations/{id}/notes/{note_id}` (the author only), `POST /v1/conversations/{id}/mentions/read`. Reading
  needs what reading the chat needs; writing needs `conversations.manage` at its Location and a staff member. The text follows
  the message-body rule (see the review fixes below). A mention must name an active staff member who may read the note
  (400 `mention_cannot_view` on `mention_ids`). The Mentions folder and its count now work (no per-row
  `mentioned` flag: a new response field would trip the OpenAPI check). Audit rows hold ids and counts only (`conversation.note_added/edited/deleted`, `conversation.notes_read`).
  No notice is sent to the mentioned person: the platform has no in-app notice path yet (a follow-up).
- IX-9 quick replies. Table `conversation.quick_reply` (shortcut unique per business and Location, optional Location, plain
  text). `GET/POST /v1/quick-replies`, `PUT/DELETE /v1/quick-replies/{id}`. Listing needs `conversations.view` (or
  `inbox.manage`); managing needs `inbox.manage`. Plain text only: there is no shared variable helper for free text.
- IX-10 photos and files (PADR-111). `POST /v1/conversations/{id}/attachments` takes the raw bytes with their own
  Content-Type (WhatsApp's types; 5 MB photos, 16 MB others; a photo and a PDF must start as one). Stored encrypted through
  the files helper at `conversation-media/<upload id>`; table `conversation.attachment` until sent (older than a day: deleted
  by the next upload, the file by the media_delete item). `POST .../reply` takes `attachment_id` (caption in `text`) and sends
  it through the one send path as the new content kind `media`, refused `outside_window` like text. The send item makes a
  short-lived link at run time (`inbound.media_link`, hashed token; 60 minutes and 5 fetches, both live ops-console settings
  `PUT /platform/settings/media-links`). Public `GET /v1/media-links/{token}`: the same 404 for unknown, expired or used up;
  no-store, nosniff, sandbox CSP, rate limited; the token is never logged. The token carries the business id (16 bytes), 32
  random bytes and a server tag, so the route opens that business's transaction and finds the link under row-level security.
- Gallabox media payload from the public API collection behind https://api-docs.gallabox.com/ (Postman collection
  17087523/Tzz7QJTJ), read 2027-01-01: `whatsapp: { type, <type>: { caption?, path, mimeType } }`; audio has no caption.
  Never called live.
- Erasure: note texts cleared and mentions deleted; unsent uploads deleted with their files; media links of cleared files
  deleted. Removing a Membership deletes its mentions. Export: notes, mentions and quick replies are on the not-exported
  list until `SUPPORTED_SCHEMA.min` reaches 115 (like group A); uploads and media links are not business records.

Tests: `test/inbox-notes.test.ts` (6), `test/inbox-quick-replies.test.ts` (3), `test/inbox-media-send.test.ts` (6), all new;
the A1 contract world seeds a note and a quick reply per business.

Not done (follow-ups):
- A notice to the person mentioned (needs an in-app notice system).
- The staff app screens: built on `m15-ix-b-web` (see "M15-IX group B: the staff screens" below).
- (Resolved by the merge of `m15-delete`: the pin routes are on LEFT_OUT in `tools/api-docs/surface.ts`.)

Review fixes (2027-01-02, isolation-auditor and migration-reviewer findings, backend-builder; branch `m15-ix-b`, not merged):
- H1 note texts follow the message-body rule: text only to a staff member's own session that passes `bodiesVisibleTo` at the
  chat's Location (`health_data.view` or `clinical_record.view`); no text to a service client, an operator's hand-off session
  or a person without the body permission (and no `conversation.notes_read` audit row then). Writing or editing a note needs
  the same (403). A mentioned person must pass the same check, and on a held Contact's chat hold `retention_hold.view`
  (else 400 `mention_cannot_view`).
- M1 no file without a row: the upload route deletes the written file when anything after it fails (row, audit, idempotency
  record, commit); the original error is answered. A failed delete is ignored (the file stays, encrypted, with no row).
- M2 unsent uploads end after a day: each upload queues `conversation.attachment_expire` (pool d, P3, no ordering key, never
  expires, holds in maintenance, runs while suspended, 10 tries, lease 60 s > timeout 30 s, platform operations) for 24 hours
  later; it deletes the row if still unsent and queues the file's media_delete. The purge on the next upload stays. Media link
  rows need no item: they hold only a token hash, the file key and the type, die within an hour, and are purged by the
  business's next link and by erasure (harmless).
- L1 `GET /v1/media-links/{token}` has no HEAD route (404), so a HEAD uses up no fetch.
- L2/L3 the token is now 64 bytes (86 characters): business id (16, readable by anyone who decodes it; the old test and
  comments that said "no tenant" were wrong), 32 random bytes and a 16-byte HMAC-SHA256 tag. The key is derived (HKDF, own
  label) from the files encryption key, which the API and the worker both hold: no new secret, no config or infra change.
  A forged or changed token is refused before any database work. The link fetches have their own rate-limit bucket per
  source address (default 1200 a minute, `mediaLinkPerMinute`; the pre-auth bucket is 6000).
- L4 every allowed type is checked by its first bytes (MP4/3GPP `ftyp` at 4, OGG, MP3, AMR, AAC, old and new Office); text
  has no NUL and is valid UTF-8.
- L6 a business that is not active (suspended, offboarding, deleted) gets the same 404 from a media link, before the fetch
  is counted (one read of `platform.tenant` in the same transaction).
- Migration review M-1 (rolling deploy): a staff file goes through the new work kind `messaging.send_media` (the send kind's
  handler and every declaration, the one send path with its gates and holds), so a worker of the schema-114 release never
  claims it. L-1 the media link route answers 404 below schema 115. L-2 `note_mention` has a foreign key
  `(tenant_id, note_id, conversation_id)` to `note` (`unique (tenant_id, id, conversation_id)`), re-runnable over the earlier
  draft. L-4 `note_guard()` revoked from public. L-5 the guard also keeps a deleted note's `edited_at`. current.sql applied
  twice on a copy of the earlier-draft template, catalog check OK.
- Deploy note (migration review L-3): during the rollout an erasure run by an old (schema-114) worker does not clear the new
  note texts, mentions, uploads or media links (it does not know them). Run the erasure again after every worker is on the
  new release, or hold erasures during the deploy window.
- Follow-up (L7): notes, mentions and quick replies join the export when `SUPPORTED_SCHEMA.min` reaches 115.

Tests after the fixes: `test/inbox-notes.test.ts` (9), `test/inbox-media-send.test.ts` (9), `test/inbox-upload-types.test.ts`
(18, new, no database); `test/inbox-quick-replies.test.ts`, `test/inbox-api.test.ts`, `test/inbox-assign.test.ts`,
`test/proofs/a1-m12-contract.test.ts` and `test/api-docs.test.ts` still green.

## M15-IX-5 and IX-6: inbox search and saved views in the inbox (owner, 2027-01-01)

Status: built on branch `m15-ix-search` (from `m15-ix-assign` @ c7ba7cb9), not pushed, not merged. No migration: the two new
platform settings are rows of `platform.platform_setting` (its name check is a pattern), and `conversation` was already a
saved-view entity type. Schema stays 114.

What changed:
- IX-5 `POST /v1/conversations/search` (PADR-109 point 5). The words travel in the JSON body only: never in the URL, a log, a
  metric, an audit row or the change feed. It searches the customer's name, the phone digits (the Contact's phone points and
  the chat's WhatsApp number) and, for a staff member only, message text of the last 180 days. It is a bounded scan: the
  caller's `conversations.view` Locations, the statement timeout of search, at least 3 characters, 50 per page with a cursor,
  ILIKE with the LIKE wildcards escaped (PADR-080). A name or phone match needs `contacts.view` reaching the Contact (the
  chat's WhatsApp number too, unless the chat has no Contact yet). With the business's message preview off, message text is
  searched only where the caller may read message bodies. A search stopped at its time limit is the retryable 503. Held
  customers follow the list's rule; the rows are the list's rows with the list's preview rules. A staff member's text hit
  carries a snippet of at most 80 characters, built live from the message. A service client matches by name and phone only
  and never gets text. Each page writes one audit row `conversation.searched` (ids and a count). It spends the search bucket
  and slot like `/v1/search`, works in maintenance (a read-only POST) and is refused to operator sessions (it writes audit).
  Too few characters answer the existing `bad_request` with `errors[] text/too_short`.
- Live limits: the window (1 to 730 days, default 180) and the minimum length (3 to 20, default 3) are platform settings read
  on every search, set in the operator console (Platform > Settings > Inbox search, `PUT /platform/settings/inbox-search`,
  owner with `settings.change`, with a reason and ticket like the other settings). No restart.
- IX-6 saved views: the inbox uses the existing saved-view routes. An inbox view stores the list route's own keys only
  (`folder`, `team_id`, `tag_id`, `status`, and `mine` / `unassigned` / `held` / `needs_reply` = `true`), so running one is
  calling `GET /v1/conversations` with them; free text is refused.
- Screens: a search box (a `search` landmark, labelled field, 300 ms debounce) at the top of the inbox list, with the states
  too short, searching, no results, results with "Load more", and error. The words live in React state only (never the
  address, a query key, the page title or browser storage) and go when the session ends. The folder column lists the
  business's teams as a filter and the saved views (own and shared); pressing a view applies it, "Save view" names the
  filters applied now, and the owner of a view renames, shares or deletes it from its menu. The save, edit and delete forms of
  a view are now one shared module (`apps/web/src/records/saved-view-forms.tsx`) used by Leads, Settings and the inbox.
- OpenAPI additive only (`searchConversations`, `ConversationSearchRequest/Hit/Page`), no new Problem code; types, changelog
  and `api/published-surface.json` renewed. The ops API gained `opsSetInboxSearch`.

Tests: `test/inbox-search.test.ts` (9, new): finds by name, phone and text with a snippet, skips old text and escapes
wildcards; without `contacts.view` no name, phone or WhatsApp-number match; a held customer's chat is left out; with the
preview off a caller without the body permission gets no text match; a caller of another Location and another business get nothing; cursor paging; a service client never matches text
and gets no snippet or preview text; the minimum is refused and read live from the setting; the audit row has ids and a count
and no word reaches a log line, the audit, the change feed or the idempotency store; an inbox saved view keeps only the list's
keys, a shared view is listed for a colleague who cannot change it, and another business's view answers 404. Browser:
`apps/web/tests/inbox-search.spec.ts` (2, written, not run: milestone close).

Review: `isolation-auditor` (2027-01-01) found no cross-business path; its two medium findings (the WhatsApp number could be
matched without `contacts.view`; the text search ignored the preview switch) and two low ones (a timeout answered 500; the body
accepted unknown keys) are fixed, with tests. Left open (low): the search reads the contact module's tables directly instead
of through `src/platform/search` (the one search layer); to be moved or recorded as an exception in PADR-109.

Not done:
- The browser spec runs at the milestone close.
- `ui-reviewer` with screenshots was not run (the app was not started in this session).
- Known red on the base branch (group A, not this change): `test/proofs/a1-m12-contract.test.ts` needs contract-world rows for
  `/v1/conversations/counts`, `/v1/conversation-tags`, `/v1/teams` and `/v1/inbox/availability`, and
  `test/proofs/m17-operator-view-read-only.test.ts` sees the list's `conversation.previews_read` audit as a write on read.

## M15-IX group B: the staff screens (notes, quick replies, photos and files)

Status (2027-01-02): built on branch `m15-ix-b-web` (after merging `m15-delete`); `ui-reviewer` run and its fixes are in
(the "UI review fixes" point below); carried into `m15-ix-c-web`. Not yet in `m15-delete`, not deployed, not in `main`.

- Notes: a Reply | Note toggle above the message box; notes sit in the thread by time as dashed, tinted "Internal note" bubbles;
  edit and delete on your own notes only (delete asks inline); "@" in a note lists the people of `GET .../assignable`; opening a
  chat with unread mentions calls `POST .../mentions/read` once and reads the lists again (the Mentions folder fills).
- Quick replies: "/" at the start of a reply, or the new button in the tools row (a search box and the same list); picking puts
  the text in the box. Settings > Inbox > Inbox setup has a Quick replies section (add, change, delete through the shared Delete
  dialog, for every Location or one).
- Photos and files: the attach button opens a picker (paste and drop also work), a chip shows name, size and remove, the box is
  the caption; Send uploads (once, kept if the send is refused) and replies with `attachment_id`. Type, size and window refusals
  are said in plain words. An outbound photo shows in the thread like an inbound one.
- 503 below schema 115 is a calm "not available yet" in each place.
- Bundle: all JavaScript 756.90 kB gzip (limit 760, unchanged); seven small settings pages joined `small-pages.ts` to pay for it.
- Tests: `notes-rules.test.ts` (logic), `tests/inbox-notes.spec.ts` (3 browser specs, written, not run); the inbox scene
  (`tests/support/inbox.ts`) answers the new routes with empty defaults.
- Not done: screenshots (light, dark, right-to-left) and the browser run (milestone close); no notice to a mentioned person
  (backend follow-up).
- UI review fixes (2027-01-02): contrast of the "Mentions you" badge, the active option scrolls into view, a chat whose newest
  item is a note opens at the bottom, a file attached in Reply is shown in Reply only, placeholders, own note tokens, delete
  of a note through the confirm dialog, drag and paste rules, the mention list leaves out the signed-in person and says when
  the people could not be loaded.
- Backend follow-up (not changed here): a person without `conversations.manage` cannot read `GET .../assignable` or the members
  list, so the names of note authors show as "a colleague" for them. The notes read should carry the author's display name
  (like `AgentAvailability.display_name`) for a staff caller.

## M15-IX-11 core: the one AI gateway and the auto-reply safety rules (PADR-110, owner 2027-01-01)

Status: built on branch `m15-ix-ai` (from c7ba7cb9), not pushed, not merged. **No migration**: the business's settings sit
behind a storage interface with an in-memory implementation; the tables below are a proposal for the agent that writes
the migration. Auto-reply is NOT wired into the inbox yet, and no route or screen exists yet (follow-ups below).

What was built (`src/platform/ai`, the only place that calls a model vendor):
- `providers/`: adapters for Anthropic (Messages API), OpenAI (Chat Completions), Google Gemini (generateContent) and
  OpenRouter (OpenAI-compatible), plain `fetch`, no vendor SDK. Each has `listModels(key)` and
  `complete({model, system, messages, maxTokens, temperature})` answering `{text, usage:{in,out}, stopReason}`. Endpoints,
  headers and versions were read from each vendor's own documentation on 2027-01-01; the URLs are in each file's header.
  Anthropic uses API version `2026-10-21`, which removes `temperature` (a request with it is a 400), so it is never sent there.
- `http.ts`: one call helper: a deadline per attempt (default 30 s, body included; a timeout is not retried), at most 2
  retries on 429/500/502/503/504/529 and on a failed connection (400 ms, 800 ms; a Retry-After over 8 s ends the retries),
  a size cap on answers, no redirects, the key only in a header. Errors are `AiGatewayError` codes (`key_refused`,
  `quota_exhausted`, `rate_limited`, `model_not_found`, `bad_request`, `vendor_error`, `timeout`, `network`,
  `invalid_answer`, `blocked`, ...) with the HTTP status only, never a URL, body, key or prompt.
- `gateway.ts`: `createAiGateway(...).run({tenant, job, input})` for the jobs `summary`, `reply_draft`, `assist`,
  `auto_reply`. Order, each failing closed: input caps (output tokens per job: 1024 / 1024 / 2048 / 600) -> platform-wide
  switch -> the business's own kill switch -> the job's provider and model, switched on -> the provider switch -> the key ->
  the vendor (an empty answer or the vendor's safety stop is `blocked`). A settings read that throws is
  `config_unavailable`. Also `canRun` (the same checks without a call, for a queued auto-reply right before it is sent),
  `listModels` (with the stored key), `checkKey` (PADR-110 point 4) and `modelWarning` (a model not on the vendor's list
  is a warning, never a refusal). One log line per call: `ai_provider`, `ai_model` (a plain code or `other`), `ai_job`,
  `status_class`, `tokens_in`, `tokens_out`, `duration_ms`, `error_code` (new allow-listed log fields). An
  `onInteraction` hook gets the same facts for the metering record (no content).
- `config-store.ts`: the interface `AiTenantConfigStore.forTenant(id)` with `getKey(provider)`, `getJobConfig(job)` and
  `getSwitches()` (`aiEnabled`, off by default; `disclosure`, on by default), and `InMemoryAiConfigStore` (keys through the
  secret store, last 4 characters kept).
- `keys.ts`: the one file of the gateway that reads a key's value (`revealAiKey`), added to `test/secrets-boundary.test.ts`.
- `platform-switches.ts`: the operator's switches as rows of `platform.platform_setting` (no migration: the table takes
  any name of its pattern; names `ai_platform_enabled`, `ai_provider_anthropic`, `ai_provider_openai`,
  `ai_provider_gemini`, `ai_provider_openrouter`; 1 = on). Read live with a cache of at most 30 s (so a kill switch acts
  within the minute of point 8); no row is OFF; a failed read is all OFF. `setAiPlatformSwitch(tx, ...)` for the console.
- `safety.ts` (pure) and `auto-reply.ts`: the prompt builder (each chat message between markers carrying a random word;
  the customer cannot close them; last 20 messages; the business's approved instructions and knowledge in the system
  prompt), the output validator (no link unless the business allows the host; a length cap, default 1,000, at most
  4,096; no phone number or e-mail the business did not supply, in any digit script; the forbidden categories marketing,
  payment details and medical advice, English and Arabic; the business's own forbidden words; a leaked prompt or marker;
  control and direction characters), urgent words and "asking for a person" (English and Arabic defaults plus the
  business's own list), the cap of 10 AI replies per chat per hour, two-bots detection (repeated turns, an echo of our
  reply, answers within 4 s three times, 8 messages in a minute), the "Automated assistant:" words (locale component,
  `aiDisclosurePrefix`), and `planAutoReply` / `composeAutoReply`: only a free-form `reply` to the customer's own last
  message inside the 24-hour window, never to a shared or unresolved contact point; STOP (the one keyword list) and any
  opt-out (`readAutoReplyStop` = `saidStopAnywhere`) stop it with no holding reply; every gateway error and every validator
  hit is a hand-off, never a send. A bot loop gets no holding reply (the loop is not fed).

Tests (run 2027-01-01, all green): `test/ai-gateway.test.ts` (35: each adapter's request and parsing against a stubbed
fetch, retries and timeouts, every switch and every missing setting refused with no vendor call, no key/prompt/output in
log lines or the metering record, the platform switches on PostgreSQL), `test/ai-safety.test.ts` (37: the AI proof's
auto-reply safety tests of PADR-110 point 8), `test/secrets-boundary.test.ts` (3, extended). Static checks green: lint,
typecheck, boundaries, check:repo, gitleaks on the new files.

### Proposed tables for the later migration (each with ENABLE + FORCE row level security and exactly the standard policy)

A new schema `ai`, every table with `tenant_id uuid not null default platform.current_tenant_id()` first in its key,
uniques including `tenant_id`, composite foreign keys, grants column by column, no delete unless said.
- `ai.provider_key` (the brief's `ai_provider_key`): `id uuid default uuidv7()`, `provider text` (check: the four),
  `secret_ref text not null` (the secret store's reference, pattern as `platform.platform_key.secret_ref`; listed in
  `src/app/secret-references.ts`), `key_last4 text not null` (1 to 4 characters), `disclosure_accepted_by uuid not null`
  (the admin's Membership) and `disclosure_accepted_at timestamptz not null` (gate 1, PADR-110 point 5),
  `checked_at timestamptz`, `check_result text` (`ok` or a gateway code), `created_at`, `changed_at`, `changed_by`.
  PK `(tenant_id, id)`, unique `(tenant_id, provider)` and `(tenant_id, secret_ref)`. Delete allowed (removing a key; the
  store value is removed after the row, as `savePlatformKey` orders it). Export: `key_last4` and the provider only, never
  the reference.
- `ai.job_config` (`ai_job_config`): `job text` (check: the four), `provider text` (check: the four), `model text`
  (pattern `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$`), `enabled boolean not null default false` (gate 4),
  `model_listed boolean` (the warning of point 3), `changed_at`, `changed_by`. PK `(tenant_id, job)`.
- `ai.settings` (`ai_settings`), one row per business: `ai_enabled boolean not null default false` (the business kill
  switch), `disclosure boolean not null default true` (point 11), `instructions text` (at most 8,000), `knowledge text` (at
  most 20,000), `reply_max_length int default 1000` (1 to 4,096), `reply_cap_per_hour int default 10` (1 to 10),
  `link_hosts text[]`, `allowed_emails text[]`, `urgent_words text[]`, `urgent_include_defaults boolean default true`,
  `person_words text[]`, `forbidden_words text[]`, `changed_at`, `changed_by`. PK `(tenant_id)`. The business's own phone
  numbers come from the Location settings, not stored twice.
- `ai.reply_log` (`ai_reply_log`), ids, counts and times only (PADR-054 F, the cap of point 8, metering of point 10):
  `id uuid default uuidv7()`, `conversation_id uuid` (composite FK to the conversation, null for staff jobs), `job`,
  `provider`, `model` (the code), `outcome text` (`sent`, a hand-off reason or a gateway code; pattern), `tokens_in int`,
  `tokens_out int`, `duration_ms int`, `at timestamptz not null`. PK `(tenant_id, id)`, index
  `(tenant_id, conversation_id, at desc)` for the cap. Insert and select only; a retention job removes rows after 90 days
  (PADR-054 F); `NOT_EXPORTED` (no business value, no content).

### Proposed repository rule (NOT added: `tools/checks` and `.dependency-cruiser.cjs` need the owner's approval)

`ai-vendor-only-in-platform-ai` (PADR-054 B's CI check, kept by PADR-110 point 2): no file under `src/` or `apps/` outside
`src/platform/ai/` may name a vendor host (`api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`,
`openrouter.ai`) or import a vendor SDK (`@anthropic-ai/sdk`, `openai`, `@google/genai`, `@google/generative-ai`,
`@openrouter/*`); and a dependency-cruiser rule: `src/platform/ai/providers/*` and `src/platform/ai/http.ts` are imported
only from `src/platform/ai/`. Until then `test/secrets-boundary.test.ts` keeps the key reads to `src/platform/ai/keys.ts`.

### Follow-ups (not in this task)
- The migration above and the database `AiTenantConfigStore` (reads inside the business's transaction, keys through
  `revealAiKey`); `reply_log` writes through `onInteraction`.
- Routes: the ops console switches (`settings.change`, activity-log row, `invalidate()` on the process that changed it);
  the business's key card (enter with the disclosure, check, replace, remove; audited with ids only), the model per job,
  the job switches and `ai.settings` (permission `ai.assistant.manage`, PADR-054 C); `ai.usage.view` for the counts.
- Wiring auto-reply into inbox processing: a work kind in pool (e), P0, `drop_after` 15 minutes, `canRun` again before
  the send, the send through the one send path as a `reply`, the "Sent by AI" marker, the emergency holding reply text
  (the business's phone and the Location country's emergency number, 05e §2.2) and the flagged hand-off.
- Staff jobs (summary, reply draft, assist) as the requesting user under their own scope.
- The per-business per-minute AI rate of point 10 (not built: needs a shared counter).
- A native speaker checks the Arabic word lists and "مساعد آلي: ".
- The owner's team checks Meta's own text on AI chatbots (PADR-110 Risks; unverified).

## M15-IX group C: AI in the inbox (backend and API; PADR-110, PADR-054)

Status (2027-01-02): built on branch `m15-ix-c` (backend-builder), from `m15-ix-b`; isolation audit and migration review
done, fixes in; carried into `m15-ix-c-web`. The migration is committed as
`migrations/committed/000116-m15-ix-group-c-...sql` (commit `b7fbae48`, after 000115), `SUPPORTED_SCHEMA` 108..116; every new
route answers 503 `schema_out_of_range` below 116 (`aiReady`). Not yet in `m15-delete`, not deployed, not in `main`. No new
Problem code. The staff screens are the frontend task (below).

What was built:
- Tables `ai.provider_key` (the secret store's reference, the last 4 characters, the check; never the key), `ai.job_config`,
  `ai.settings` and `ai.reply_log` (ids, codes, counts and times only: never a prompt or an answer; select and insert only).
  Standard RLS on each, composite foreign keys to the Membership and the chat, `conversation.message_stub.sent_by_ai`
  ("Sent by AI", outbound only).
- `dbAiConfigStore` (the gateway's per-business configuration, read in the business's own transaction; keys through
  `revealAiKey`) and `createAiService` (one per process: the API and the worker), one `reply_log` row per gateway call.
- Permission `ai.assistant.manage` (Tenant admin by the sync; Clinic admin by the fifth top-up wave). Staff routes, a staff
  member's own session only: `GET/PUT /v1/ai/settings`, `PUT/DELETE /v1/ai/keys/{provider}` (checked once through the gateway;
  a refused key is saved with the warning), `GET /v1/ai/keys/{provider}/models`, `PUT /v1/ai/jobs/{job}` (a model the
  provider does not list is saved with `model_not_listed`). Ops console: `GET /platform/ai`,
  `PUT /platform/ai/switches/{platform|anthropic|openai|gemini|openrouter}` (owner; applied at once in that process, the others
  within the resolver's cache window).
- Inbox actions `POST /v1/conversations/{id}/ai/summary | reply-draft | assist`: the chat and its bodies visible to the caller,
  text back only, nothing sent or stored but the AI log row and an audit row with the job and a count; 20 per person and 60 per
  business per minute (per process); a gateway refusal is 400 with `errors[{field:'ai', code}]`.
- Work kind `conversation.ai_auto_reply` (pool e, P1, 15 minutes, held in maintenance and suspension, 3 tries, lease 180 s,
  timeout 120 s, dead letters to platform operations), queued in the inbound message's transaction. Every rule before the
  vendor and again before the send; the send through the one send path as a `reply`, marked "Sent by AI"; hand-off with the
  holding or emergency reply once, then quiet until a person writes; a switch that is off sends nothing.
- Offboarding removes every key from the secret store (outside step `ai_keys`); the new data is on the not-exported list.

Tests: `test/ai-settings-api.test.ts`, `test/ai-inbox-actions.test.ts`, `test/ai-auto-reply.test.ts` (fake provider, never a
live vendor); updated role-template, backfill, stage-06, secret census and proof A1 tests.

Settled 2027-01-02: the oasdiff line for the optional `sent_by_ai` on messages is in `api/oasdiff-ignore.txt` (commit
`5adad49f`; the owner approved all oasdiff lines on 2027-01-01); 000115 then 000116 are committed (`9147edc9`, `b7fbae48`).

### Review fixes (isolation audit of 1695f84b, 2027-01-02)
- PADR-110 point 11 note (main session's decision, under the owner's "complete without approvals" goal, the safe side):
  `ai.assistant.manage` alone no longer opens message text indirectly. Saving or replacing a key, turning on the automatic
  reply and turning on any job also need the message bodies for the whole business (`health_data.view` or
  `clinical_record.view` as a business-wide grant; one list, `MESSAGE_BODY_PERMISSIONS` in `src/platform/policy`, which the
  chat's own `bodiesVisibleTo` reads too). Otherwise 403 `forbidden` with `errors[{field:'permission',
  code:'message_bodies_required'}]` (no new Problem code). Reading the set-up and turning things off need only
  `ai.assistant.manage`.
- A retention hold on the customer stops the automatic reply before any vendor call (`skip_held`), and again before the send.
- PADR-110 point 10: the automatic replies' vendor calls per business and minute, counted from the AI log (rows with a
  provider), default 30, a live platform value (`PUT /platform/ai/auto-reply-limit`, owner, `ai_auto_reply_per_minute`, no
  migration: the setting table takes any name of its pattern). Over it, and over the day's cap: the holding reply and the
  hand-off, with no model call (`handoff_business_rate`, `handoff_day_cap`).
- A shared or unresolved number gets no reply and no holding reply (PADR-110 point 9).
- Before a send: the sender's lock first, then the chat's row (the order of an erasure and the inbound processor); the STOP and
  the opt-out read again (`skip_opted_out`).
- The business reads name the business (`platform.tenant` where `id` is the transaction's tenant).
- A model id with `@` is logged and stored as `other`. A key shorter than 20 characters is refused (`AiKeyNew.key` minLength 20,
  new in this branch, so no oasdiff line).
- The AI log keeps 13 months: work kind `conversation.ai_log_purge` (pool b, daily, armed by the worker's hourly check) deletes
  older rows. `ai.reply_log` now grants DELETE to `crm_app` (never UPDATE) in the group C block of `migrations/current.sql`.
- Tests: the body rule, the short key and the ops limit (`test/ai-settings-api.test.ts`); the hold, the business limit, the day
  cap, a shared number and an item naming another business's chat (dead `conversation_missing`, no vendor call)
  (`test/ai-auto-reply.test.ts`); a founder look and a support session get none of the AI set-up or actions
  (`test/proofs/m17-operator-view-read-only.test.ts`); `test/worker-hourly.test.ts` lists the new hourly check.

### Follow-ups (not in this task)
- Owner (needs `tools/checks/`): add `ai.reply_log` to `NO_UPDATE` in `tools/checks/db-catalog.ts` (never rewritten, deleted by
  its purge item), like `platform.mail_delivery`. Not `APPEND_ONLY`: the purge deletes.
- The hand-off marks the chat only through the AI log (the stop rule); no "flagged for staff" flag or in-app notice yet.
- The staff actions' per-minute limits count per process, not across processes (a shared counter is a scale feature); the
  automatic replies' limit counts in the database, so it holds across workers.
- `ai.usage.view` and a usage screen; a native speaker checks the Arabic word lists.

## M15-IX group C: the AI screens (staff web and operator console)

Status (2027-01-02): built on branch `m15-ix-c-web` (from `m15-ix-b-web`, with `origin/m15-delete` @ 179a6889 and `m15-ix-c` merged in); `ui-reviewer` run and its fixes are in (the "ui-reviewer fixes" point below); not pushed, not in `m15-delete`, not deployed, not in `main`.

- Settings > AI assistant (`/settings/ai/assistant`, `ai.assistant.manage`, one lazy page inside `settings/small-pages.ts`): the business's master switch; a card per provider (allowed or switched off by the platform; a password field, a tick box that must be ticked, Save; the field is emptied when Save is pressed and the key is never in state afterwards; only the last 4 characters and the check show; Remove key through the confirm dialog); a provider, model (from `GET /v1/ai/keys/{provider}/models`) and switch per job, with the answer's warnings; the automatic reply with every field of `GET /v1/ai/settings` in plain words. A warning never blocks a save.
- Inbox: an AI menu under the message box (Try AI reply; rewrite, make shorter, make friendlier, translate). The text goes into the box to change, an Undo line gives the typed text back, nothing is sent. Summarise in the thread header shows the summary in a panel that can be closed. Words for 503 ("not available yet"), a missing key or switch ("an admin can set this up in Settings > AI assistant") and every gateway code. A message with `sent_by_ai` carries "Sent by AI".
- Operator console: Platform > Settings > AI providers: the platform switch and one switch per provider, a reason required and a ticket optional; and the automatic-reply limit per business per minute (`PUT /platform/ai/auto-reply-limit`, 1 to 10000, read from `autoReplyPerMinute`).
- After the isolation audit (m15-ix-c @ ec005923): a key must have 20 or more characters; a 403 `message_bodies_required` on saving a key or turning a job or the automatic reply on says "Only people who can read customer messages can save a key or turn this on" (turning off stays allowed).
- The client adds no Idempotency-Key to the three AI actions and to `PUT /v1/ai/keys/{provider}` (the idempotency store must not keep a fingerprint of a key); the key delete sends its own.
- Bundle: all JavaScript 769.6 kB with the first AI screens, 752.5 kB after fourteen more small settings pages joined `small-pages.ts` (limit 760, unchanged). The price: the first of those pages opened downloads the whole group (about 65 kB gzip instead of 14 kB).
- ui-reviewer fixes (2027-01-02): one Automatic reply section (provider and model with its rules, one state, a question before it is turned on, a leave guard); "Saves at once" on the business switch; a key needs 20 characters and is sent from a button, not a form; a calm hint and quiet controls after the first setup refusal; an AI answer never overwrites text typed meanwhile; summary panel capped and announced, not focused; the template dialog shows "Utility · English" and "Variable 1".
- Tests: `ai-words.test.ts` (refusal words), a client test that a key carries no Idempotency-Key, `tests/inbox-ai.spec.ts` (3 browser specs, written, not run: milestone close). The nav test now reads permission keys with two dots.
- Not done: screenshots (light, dark, right-to-left) and the browser run (milestone close); two low ui-review points, L4 and L9.

## M15-IX groups B and C: migrations 000115 and 000116 committed (2027-01-02)

Status: on branch `m15-ix-c-web`, not pushed, not in `m15-delete`, not deployed, not in `main`. `migrations/current.sql` is
empty again; the newest committed migration is 000116, so the latest schema is 116.

- 000115 (group B: notes, mentions, quick replies, attachments, media links), commit `9147edc9`.
- 000116 (group C: AI keys, AI jobs, AI settings, the AI reply log and "Sent by AI" on messages), commit `b7fbae48`.

The `migration-reviewer` said "commit after fixes" for both. The fixes, before the commits:
- `d9211897`: the group C block sets `lock_timeout` 5 s, like the other migrations; the VALIDATE of the "Sent by AI" check is
  removed (in the same transaction as ADD COLUMN it would hold the table lock while it reads the whole table). The check stays
  NOT VALID on purpose: every new row is checked, and every old row passes (the column is new and false by default).
- `154566c8`: below schema 116 the automatic reply (`skip_schema`) finishes quietly and writes no AI log row (the table does
  not exist there).
- `57ebb82e`: the AI log purge (`conversation.ai_log_purge`) may run in a business that moved out (the fifth kind allowed,
  a purge that removes old data); `src/platform/ai/http.ts` may call out, only to the four fixed vendor hosts
  (api.anthropic.com, api.openai.com, generativelanguage.googleapis.com, openrouter.ai).
- `c953a4c1`: new proof `test/proofs/a1-m15-inbox-b.test.ts` (13 tests) for the five group B tables; the restore test's list of
  what an export leaves out now has `inbox_notes_and_quick_replies` and `ai_assistant`.

The isolation audits and UI reviews of groups B and C were done and fixed earlier on this branch (see the sections above).

Next, in this order: merge `m15-ix-c-web` into `m15-delete`; the GitHub run on PR #368; deploy with the migrate task (it runs
every committed migration the live database does not have yet, up to 000116).

Open follow-ups:
- Owner (needs `tools/checks/`): add `ai.reply_log` to `NO_UPDATE` in `tools/checks/db-catalog.ts`.
- The export does not carry the AI set-up or the "Sent by AI" marks yet (declared in `not-exported.ts` as `ai_assistant`).
  So a restore loses the "Sent by AI" marks on messages.
- The template dialog: done on branch `m15-fu-templates` (2027-01-02), see "M15-TPL-SEND follow-up: the template dialog" at the end of this file.
- UI review points L4 and L9 are not done.
- Scratch databases `crm_rvc_*` and `crm_test_template_m15cfix` can be dropped.

## M15-L6: Lead log like an API log, with the UTM values shown (owner, 2027-01-02)

Status: done; live on AWS from `a7456598` (task definitions revision 17), merged by PR #369 · Migration: no ·
Changes `infra/`: no · API: additive (one new route `POST /v1/lead-log/search`, new optional fields, two new enum values; the
owner approved the 14 oasdiff lines on 2027-01-02).

The owner's words: "Lead logs means it should clearly like this what we are getting and everything. we are tracking the UTM
params right those should also show properly." Then: show it like the Ledsak "Api Logs" screen, and make it responsive.

What it does, in plain words: the Lead log now lists everything that came in (WhatsApp messages and delivery notices, website
forms, website tracking visits, server forms, incoming webhooks and Meta leads), newest first, as "All logs (N)". Each row shows
the type, the date and time ("10 minutes ago"), a status pill with the HTTP code we answered, a one-line response message and a
View button. Where a UTM source or campaign is known, the row shows it. View opens "Log details": the status pill, a Timestamp card,
the Message as it arrived (pretty JSON that scrolls inside its own box), Where it came from (all five UTM values, the ad ids and
names, landing page and referrer, which click ids came), Where each field went, and the Updates timeline ("Step 1 of 3", each
with its job id and tries). On a phone the rows become cards, the filters fold behind a Filters button, and the details fill the
screen; from a tablet up the details are a 44rem side sheet.

The gap, measured first:
1. The list never showed UTM values.
2. **The real UTM cause:** the detail of an incoming-webhook entry that did not make a lead never read its attribution, so "What
   arrived" showed `utm_source` but "Where it came from" said none. Fix: `webhookTracking` in `src/platform/inbound/lead-log.ts`
   reads the kept body (`readLeadSourceBody`, the form map, `splitDelivery(...).visit`) and builds the attribution for the list and
   the detail.
3. `attributionOfVisit` let the latest touch override the first, unlike the lead's own first touch. Now the first touch wins.
4. A made lead's attribution shows only to a viewer who may see the lead (unchanged, by design, PADR-106).
5. Wording: a tracking visit showed as "Placed" and `no_mapping` fell to the general text. Fixed.

Choices made (the owner could not be reached; each is the safe default):
- Every incoming item is shown by default. The Result filter narrows it (new result `no_lead`: "Received, no lead needed", for a
  WhatsApp message or notice that was processed and a tracking visit). No "show all" switch.
- Website tracking = the site visits (`inbound.whatsapp_site_visit`, kept 7 days). The WhatsApp taps are left out: they have no id
  column and their hash must never go into an address.
- The HTTP code is the fixed answer of each door (website form, webhook and server form 202; Meta and WhatsApp 200; a tracking
  visit 204; refusals 400, 401, 403, 413, 429), not a stored value.
- The list row's preview shows field NAMES, ids and the landing page only, never a value (the PADR-106 list promise). Values are in
  the detail, field by field, with a restricted field, a click id, a visitor id, a secret or a link shown as `[hidden]`.
- A WhatsApp message's text shows only to a viewer who may read message bodies at every Location (`messageBodiesEverywhere`,
  the one list `MESSAGE_BODY_PERMISSIONS`); others see "hidden". An erased message says so. Secret-named keys and URLs are hidden.
- Search: the text goes in the body of `POST /v1/lead-log/search` (2 to 100 characters), never in the address, the query key or
  the log; non-personal filters stay in the address. A phone number or a name is found through the one search layer
  (`findCandidates`, `inquirySearchEntity`) and then only the leads the viewer may see; campaign and source text through
  `leadIdsByTracking`. The answer is `no-store`.
- Pages: 25 rows a page over the cursor, "Showing 1 to 25 of N", Previous / Page n / Next. The total is on the first page. It
  counts rows (an hourly count row is one row and says its own count inside the row) and stops past 10,000: the server answers
  10001 and the screen says "All logs (10,000+)" and "of more than 10,000".
- `SheetContent` and `FormSheet` take an optional `wide` (full width on a phone, `min(44rem, 100%)` from `md` up). A wide
  `FormSheet` has a close button (X) at the top end, as the owner asked ("There should be a cancel button at the top right
  corner"); focus goes back to the View button. Close at the bottom, Escape and a click outside close a wide sheet (a form
  sheet still never closes by a click outside). A wide sheet is 100dvh high at the inline end; its header (title and X) stays at
  the top and only its body scrolls, so "What you can do", Send again, Dismiss and Close are always reachable (the owner's bug at
  about 1280 px, 2027-01-02: the bottom was cut off; checked at 1280x720, 1440x900, 768x1024 and 375x667, scrolled to the end).

Files: `src/platform/inbound/lead-log.ts`, `src/modules/inquiry/lead-log-read.ts`, `src/modules/inquiry/index.ts`,
`src/modules/integration/lead-log-routes.ts`, `api/openapi.yaml`, the two generated type files,
`apps/web/src/screens/settings/lead-log*.ts(x)`, `apps/web/src/components/ui/sheet.tsx`, `apps/web/src/records/form-sheet.tsx`,
`apps/web/src/api/client.ts`, `apps/web/build/message-codes.json`.

Review fixes (2027-01-02, after `isolation-auditor` "merge after fixes" and `ui-reviewer` "ship after fixes"):
- Isolation: a website visit shows only its `utm_*` values and pages without their query (other values and the click-id names
  are `[hidden]` and counted), and search reads only those kept UTM values; the 90-day period is checked and clamped before the
  person search; the search spends the search limits (`runSearch`, 429); a WhatsApp message shows an allow-list of keys, the
  phone numbers and names only with `contacts.view`, and hides `eyJ...`, `sk_...` and `Bearer ...` values and `//` links;
  expired site visits are left out and `whatsapp_ref` is hidden; a body is shown only while the entry is not placed.
- Screen: a try that will be repeated is "Will retry" (warning), queued and running are "In progress", only failed and dropped
  are "Failed"; a refused or failed list shows only that state under the title; larger tap targets on touch screens; field names
  and UTM values read left to right in a right-to-left page; a search of one sign says "Type at least 2 characters." under the
  box; separators come from messages (`Intl.ListFormat` for the field names); no 2px focus line on the sheet's start edge; one
  line of response message from `@3xl`; one panel radius in the sheet.

Tests (synthetic data, real PostgreSQL 18), in `test/lead-log-api.test.ts`: the search keeps another business's entries out and
answers 403 without `integrations.view`; the search text is never in the log and the list reads no search text from its address;
a WhatsApp message's text shows only with a body permission and a token in it never shows; another business's website visit and
WhatsApp entry answer 404; a web address's click ids, e-mail and tokens never show in the list, the detail or a search, and its
UTM value is found; a phone number finds an entry only for a viewer who may see the person, and a held person is never found,
not even by an admin. Browser spec (written, run at the milestone close): `apps/web/tests/lead-log.spec.ts` (4 tests: axe on the
list and the open sheet, Enter and Escape with focus back on View, no search text in the address); the screen is in the
`a11y.spec.ts` route list. `test/stage-06-contract.test.ts`: the
search route is a read without an idempotency key, like `/v1/conversations/search`. Command:
`npx vitest run test/lead-log-api.test.ts test/lead-log-gaps.test.ts` (18 passed), the contract files
`test/stage-06-contract.test.ts test/api-samples.test.ts test/api-docs-routes.test.ts test/proofs/a1-m12-contract.test.ts`
(223 passed), and the web `npx vitest run src/screens/settings src/records src/components/ui` (339 passed).
Checks: biome, typecheck, boundaries, `check:repo`, web tsc: green. Web build: all chunks 757.31 of 760 kB (not raised), first
load 93.77 of 170 kB.
Screenshots (local, git-ignored): `apps/web/screenshots/leadlog-v2/after-*.png`, `fix-*.png` (375, 768, 1440, right-to-left,
dark, the refused state) and `sheet-bottom-*.png` (the sheet scrolled to its end at four sizes).

Owner: approved the 14 additive oasdiff lines ("Continue", 2027-01-02); committed in `a7456598`, `npm run api:changelog` run
(no change). GitHub run green on `a7456598`; deployed with no migration; edge test passed and the api and worker logs had no errors.

Follow-ups:
- Search does not read the kept webhook bodies (a word that only came in a webhook's body is not found).
- WhatsApp taps are not in the log (no id column).
- An index on all inbox rows `(tenant_id, received_at desc, id desc)`: the partial `inbox_lead_log` index no longer covers the
  WhatsApp rows. A migration, only if measured.
- A history per try is not kept: the timeline shows the work items and their last try only.
- The `masked` count slightly over-counts a page address that was only tidied (its query or fragment removed).
- A page path itself may carry an id or a name (`/thank-you/jane`); only the query and fragment are removed today.
- No test yet that expired website tracking visits are left out (the code filters `expires_at > now`).
- **Owner decision:** the older rule, already in `main`, that the contact values of a lead not made yet (a website form's or a
  webhook's answers) show in "Log details" without `contacts.view` (they are shown field by field under the log's rules). Keep it,
  or ask for `contacts.view` business-wide as a WhatsApp message now does.
- Reviewers: `isolation-auditor` ran twice and `ui-reviewer` once. Every high and medium finding is fixed. The second isolation
  pass found one more medium: a WhatsApp message's phone numbers and names showed with `contacts.view` at any one Location.
  It is fixed: they need a business-wide `contacts.view`, with a test. Its three lows are fixed too: camelCase secret names
  (`appKey`, `authKey`, `pinCode`), the same value check for the UTM values in the list and "Where it came from", and every
  filter checked before the search looks for a person.

## M15-TPL-SEND follow-up: the template dialog, `buttonValues`, Media and Advanced tabs (2027-01-02, branch `m15-fu-templates`)

Built by Claude Code (Sonnet). `isolation-auditor` and `ui-reviewer` reviewed it; their findings are fixed (see "After the reviews" below). No migration.

What was wrong: the adapter sent `buttonValues` as an object keyed `"1"`, `"2"`. That was a guess, marked as such in M6-13.
Gallabox's own published collection ("Send WhatsApp Template": "Button Message", "Button Message with Url", "Image Message",
"PDF Message"; https://documenter.getpostman.com/view/17087523/Tzz7QJTJ, read 2027-01-02) shows a LIST:
`buttonValues: [{ index: 0, sub_type: "quick_reply", parameters: { type: "payload", payload } }, { index: 1, sub_type: "url",
parameters: { type: "text", text: "<what replaces {{1}}>" } }]`, `index` counted from 0 over all the template's buttons, and a
header file as `headerValues: { mediaUrl, mediaName }`. The adapter now sends exactly that. The pages of `docs.gallabox.com` do
not carry the API body, only the collection does. The live Gallabox API was never called; the first live send of a booking
reminder with buttons (the only send that uses `buttonPayloads`) should be watched once.

What it does now:
- The template sync also keeps each link button that ends in a variable (`url_buttons`: its position and address). A photo, video
  or document header no longer makes a template "not supported"; a header variable, another kind of header, a button with
  another kind of value (copy code, form, payment, catalogue) or a carousel still does. Rows synced before today keep saying
  `media_header` until the next sync.
- `POST /v1/conversations/{id}/reply` takes `attachment_id` together with a template (the header file, uploaded first through the
  inbox's own upload route, with its type and size checks) and `button_values` (`[{ index, text }]`). A template that needs a
  file without one is refused `attachment_id`/`required`; a file of the wrong kind, or a document that is not a PDF,
  `header_type`; a missing link text `button_values.<index>`/`required`. The file goes out as the same one-time link as a staff
  photo (`mediaUrl`), and the thread shows the filled body with the file.
- The dialog has a Media tab (choose, check, preview, remove; the file is uploaded when Send is pressed) and a Link buttons tab (one
  required text per link button, named by the button's own label, with the address as it will open). It was "Advanced" in the first
  cut; it is renamed because only link texts belong there. A template with neither keeps the single Variables panel. A tab
  that lacks something shows a mark and words, and Send opens it and focuses the field.
- Left out on purpose: quick-reply payloads are never typed by staff (the booking replies read codes of ours), so the Link buttons
  tab holds only link texts. "Pick a file" from earlier uploads is not offered: the inbox keeps no library of files.

Tests: `test/booking-reply.test.ts` (the adapter's request body has the confirmed shape: quick reply, link text, header file),
`test/inbox-media-send.test.ts` (the route: the refusals, the one-time link, the filled body on the thread),
`apps/web/src/screens/conversation/template-fill.test.ts` (the file and link rules; passed), the browser spec in
`apps/web/tests/inbox-notes.spec.ts` (written, runs at the milestone close). The two database tests were written but not run
on this Mac (no test database here); GitHub's run is the gate. Static checks green: biome, typecheck, boundaries, `check:repo`,
web tsc and build. Bundle: all chunks 758.66 of 760 kB after the review fixes (was 757.31; not raised; see below). No screenshots: no browser tool was available.

API change (additive, for `oasdiff`): two optional request fields (`button_values`, and `attachment_id` now also with a template),
one optional response field (`url_buttons`), new 400 codes. `npm run api:types` run. The oasdiff check runs on GitHub only.

Follow-ups:
- Watch the first live send of a template with buttons, a header file or a link text on Gallabox (the shape is from its
  published collection, never tried against the live API).
- The bundle has 1.34 kB left: the next screen must lazy-load or group pages.
- A header of another kind (location), a header variable and the other button values are still shown as not supported.

After the reviews (2027-01-02):
- **Isolation (fixed).** Wrong-caller tests on the template-with-header path (`test/inbox-media-send.test.ts`): a colleague's upload,
  the same person's upload from another chat, and another business's agent with this business's upload id each answer 404 and
  send nothing; a viewer gets 403; the privacy scan finds no link text, link token, body value or phone number in the logs, the
  audit rows, the change feed or the business events. A link ending may not hold a space, a control character or a backslash, and
  the full address must keep the template's own origin (`button_values.<index>`/`invalid`, the text is never repeated).
  The quick-reply codes of a booking reply now go on the template's real quick-reply positions, which the sync stores in the
  template's record (`quickReplies`); with no such record, or fewer positions than codes, no code is sent (confirm-by-reply is
  then off for that send, as it is for an adapter without the capability), and two values for one button position are refused.
  Templates synced before this change have no positions until the next template sync, so their booking replies go without codes
  until then. The decision is recorded as PADR-112 (proposed, `05f` section 62, owner list item 168), including that a document
  that is not a PDF is warned about, not refused.
- **Link text is percent-encoded** by the screen, because Meta's own page says so: "If your URL button parameter values contain
  special characters, you must percent-encode them before including them in your send template message request"
  (https://developers.facebook.com/docs/whatsapp/cloud-api/guides/send-message-templates, read 2027-01-02; the Gallabox collection
  shows no encoding either way). The preview shows the encoded address; the server checks what it receives.
- **UI (fixed).** Focus moves on every press of Send and a later edit cancels a pending move; the preview is inside the message
  bubble (a dashed placeholder while no file is chosen); the file's allowed types and its refusal are tied to the Choose button
  with `aria-describedby`, and only a refusal made while the tab is open is read out at once; an uploading state ("Uploading ...",
  then "Sending ...", on the file's line and on the Send button); the server's refusals land on the tab they belong to (a file on
  Media, a link text on Link buttons, with that field marked and focused; never "This template changed" for those); the
  wrong-type words follow the header's kind; a refused replacement says the earlier file is kept; the tab strip and a minimum
  panel height match the settings pages; the remove control is 44 px in comfortable density (also in the composer). The two
  reworded English texts got new ids (`inbox.template.needsFileAfterSync`, `inbox.refusal.templateNotSupported`). One axe check on
  the send step was added to `apps/web/tests/inbox-a11y.spec.ts` (not run). The locale catalogues in `src/locales` are empty
  stubs for every screen (the open UI0-09 item), so there was nothing to extract into.
- **Bundle.** The review fixes cost about 1.3 kB, which would have passed the limit; the people page (`team.tsx`) now joins the
  small settings pages chunk, as other small pages did before it, and all chunks read 758.66 of 760 kB.
- **Not code, noted.** (L1) During a rolling deploy an old worker may still take a send item that carries the new template fields
  and ignore them; the send then goes out as a plain template. (L5) A header file is fetched by Meta or Gallabox at their own
  time, possibly later than a chat photo; if a fetch is late, raise `media_link_minutes` or `media_link_fetches` in the ops
  console (applied live, no code change).
- oasdiff against `main` (colima): one ERR line, `response-optional-property-added` for `GET /v1/conversations/{id}/templates`,
  `data/items/url_buttons`. No ignore line was added; the owner decides.
- **GitHub run on PR #370, fixed (2027-01-02).** (1) The origin rule compared the address with a letter put in place of `{{1}}`, which
  changed the host name itself when the variable sits right after it (`https://example.invalid{{1}}`), so a good ending such as
  `/orders/1234` was refused. The rule now takes the origin from the part of the address before the variable; an ending with no
  slash that would extend the host name is still refused. (2) The three new tests of `test/inbox-media-send.test.ts` had two set-up
  faults: the simulated provider had not been told the new templates (so the send failed and nothing was recorded as sent), and
  business B was made before an earlier test moved the clock a day on, so its session had ended (401). (3) `test/gallabox-client.test.ts`
  now states the new truth for the template list (link buttons and quick-reply positions kept, a photo header no longer
  unsupported) and keeps the cases that stay unsupported (two variables in one link, a location header, a copy-code button).
  (4) `docs/api/CHANGELOG.md` names the new fields and `api/published-surface.json` is renewed. All of them ran locally against
  the test database: 10 files, 274 tests passed.


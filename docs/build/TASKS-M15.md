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
  `no_connection`); it cannot claim, block or read it. Recorded in `docs/status/STAGE17.md`, owner-decision list item 160.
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
  `docs/status/STAGE17.md` (item 160); no accepted PADR changes.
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

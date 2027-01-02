# infra: the AWS environments as Terraform files

**Nothing here was ever applied.** The files were checked without an AWS account (`sh infra/check.sh`): form, validity, tests against a made-up provider, a policy scan. That does not
prove that AWS accepts them. Every `terraform apply` needs the owner's yes, one by one. Tasks: `docs/build/TASKS-M15.md`, lane D.

**This repository is public.** Account numbers, domains, e-mail addresses, plans, state files and secret values never go into Git, a workflow log, an issue or a pull request. Real values stand in
`terraform.tfvars` and `backend.hcl`, which Git ignores; the `.example` files show them with made-up values.

## What is where

| Folder | Account | What it makes |
|---|---|---|
| `envs/bootstrap` | each of the four, once | State bucket, budget, and in the two accounts with programs the roles for GitHub |
| `envs/organization` | main | Rules for all accounts, audit trail, the switch for backup copies between accounts |
| `envs/nonproduction`, `envs/production` | the two with programs | Everything else. The two are the same but for `settings.tf`; `check.sh` compares them |
| `envs/backup` | backup, Hyderabad | The locked vault with a key production cannot use |
| `modules/<name>` | | One part each. Environments only put them together |

Name prefixes: `crm-org`, `crm-np`, `crm-live`, `crm-bak`. Versions: `versions.md`.

## Checks

```
sh infra/check.sh                  # everything; needs Docker, no AWS
sh infra/check.sh modules/keys     # one folder
sh infra/lock.sh                   # only after a change of the provider version
```

## Before the first apply

1. The owner's items 1 to 6 in `TASKS-M15.md` (accounts, Hyderabad switched on, personal sign-ins with MFA, domain).
2. Ask AWS which database sizes exist for our PostgreSQL version. It only reads. Do it for both regions; `db.t4g.medium` with PostgreSQL 18 is **not confirmed**:
   ```
   aws rds describe-orderable-db-instance-options --engine postgres --engine-version 18.7 --db-instance-class db.t4g.medium \
     --region ap-south-1 --query 'OrderableDBInstanceOptions[].[DBInstanceClass,MultiAZCapable,StorageType]' --output text
   ```
   An empty answer means: not offered. Then choose another size in `database_instance_class`.
3. Ask GitHub how it names this repository in its tokens (`github_subject_prefix`). It carries numbers, so nobody can take the name over later:
   `gh api repos/<owner>/<name>/actions/oidc/customization/sub`
4. In GitHub (owner's items 11 and 12): protected environments called exactly `nonproduction` and `production`, both with an approver, open to `release/*` tags and to `main` only (`main` is for the role that compares);
   and a tag ruleset for `release/*`: only named people may create such a tag, nobody may move or delete one. Without the ruleset everybody who can push to the repository can make a release tag.
5. In the backup account, the break-glass role (owner's item 13), by hand and **complete before `envs/organization` is applied**: from then on only the role itself can change its trust, its rights or delete it. Its trust names the
   people who may use it, with MFA, never the whole account. Its value goes into `break_glass_role_arn` in `envs/organization` and `envs/backup`.

## First run

Order: `bootstrap` in every account, then the break-glass role (above, 5), then `organization`, then `nonproduction`. Later `backup`, then `production`. The first apply of `backup` runs **as the break-glass role**: AWS refuses a key policy that locks out its caller.

**The state bucket (`envs/bootstrap`).** It cannot hold its own state before it exists, so the first time the state lies on the operator's machine:

```
cd infra/envs/bootstrap
printf 'terraform {\n  backend "local" {}\n}\n' > local_override.tf   # git-ignored
terraform init
terraform apply -var-file=crm-np.tfvars
rm local_override.tf                    # and write backend.hcl from the two outputs
terraform init -migrate-state -backend-config=backend.hcl
rm -f terraform.tfstate terraform.tfstate.backup
```

For the next account start with a clean folder: `rm -rf .terraform`, another `.tfvars`, another `backend.hcl`.

**The organization (`envs/organization`).** The owner made it by hand, so Terraform takes it over first: `terraform import module.organization.aws_organizations_organization.this <organization id>`. Read the plan: it must
not remove a service that is switched on (for example `sso.amazonaws.com`, the sign-ins). The region rule holds for non-production only. After a week of work there add `production` and `backup` to `region_rule_on`.

**An environment.** `terraform init -backend-config=backend.hcl`, then in steps:

1. `certificate_validated = false`, `services_enabled = false`: apply. This makes keys, empty secret entries, registry, files bucket, network, database, load balancer without a listener, cluster and task definitions. Give the output `dns_records` to whoever changes the DNS.
2. When the certificate is issued: `certificate_validated = true`, apply.
3. Put the secret values in (below). Push the images. Write their digests into `image_digests`, and the one of `ops` into `operator_image_digest` too, apply.
4. Run the `bootstrap` task once (it makes the database and its roles), have RDS change the master password, then run the `migrate` task and check the schema number (output `run_task`; runbook
   `docs/runbooks/deploy-release.md`, A2 and A3).
5. `services_enabled = true`, apply.

For production, `envs/backup` comes first: its output `backup_vault_arn` is a value of production.

## Secret values

Terraform makes empty entries and never sees a value. The operator makes each value and puts it in with `aws secretsmanager put-secret-value --secret-id <prefix>/<NAME> --secret-string file://<file>`, from a file that is
deleted afterwards: never typed in the command, never sent by chat. Output `secret_names_to_fill` lists them; `<prefix>/smtp` is JSON with `username` and `password`.

- **Never change `CRM_ERASURE_FINGERPRINT_KEY`.** Keep a sealed offline copy of it, of the two identity keys, the second-factor key and `FILES_ENCRYPTION_KEY`: they are not in a database backup.
- `CRM_DB_OWNER_PASSWORD`, `CRM_DB_IDENTITY_REMOVER_PASSWORD` and `CRM_DB_PASSWORD` are three different values. The first reaches only the `migrate` and `bootstrap` tasks (its role can switch off row security), the second only `ops` and `bootstrap`.
- Programs read secrets only when they start. After a change: another text in `secrets_revision`, apply.
- A later feature (Meta, Google): first `optional_secret_entries`, apply, put the value in, then `optional_secret_names`, apply. A program does not start while an entry it reads is empty.

## GitHub's roles

| Role | Job started from | Workflow file | May |
|---|---|---|---|
| `<prefix>-github-push` | `release/*` tag, protected environment | `release-push.yml` | push the three images |
| `<prefix>-github-deploy` | `release/*` tag, protected environment | `release-deploy.yml` | apply new image digests to `api`, `web` and `worker` (task definitions and services); write the state of this environment |
| `<prefix>-github-plan` | `main`, protected environment | `infra-plan.yml` | compare files and account; read no secret, file or task log |

AWS gives a role only to a job in that one file under `.github/workflows/`, and GitHub names the file only for **reusable workflows**: each of the three is `on: workflow_call`, called from this repository. None may be reached from
`pull_request_target` or `workflow_run`: those run on `main` and could call the file there, so neither the check of the branch nor that of the file stops them, **only the approval in the protected environment does**. A plain `pull_request` runs on `refs/pull/...` and gets nothing.

Everything but a new version is applied by a person: the deploy role is refused any other change. The tasks `migrate`, `ops` and `bootstrap` are started by a person; no GitHub role can register or start
them or hand out their roles, and none reads the log of any task. Reason (decided 2026-12-26 after the independent review): whoever may start or register `migrate` can run any code as the owner of the tables, who can switch off row security.
Both deploy and plan read the Terraform state, and the addresses in `alarm_email_addresses` stand in it: a workflow must never print a plan or the state.

## One owner of the running version

**The image digests change only through Terraform's variable `image_digests`**, by the workflow and by hand alike. Never change a service or a task definition with the AWS console or `aws ecs`: the next apply would put the
old images back. A deployment (the workflow of B3 is not written yet) is:

1. Push the images; note their three digests.
2. **The workflow stops here** and waits for the approval of the deploy job in the protected environment. Meanwhile a person, with their own sign-in and not through GitHub, runs
   `terraform apply -target='module.services.aws_ecs_task_definition.this["migrate"]'` with the new digests: only the migration gets the new version. Before applying, the person compares each new digest, above all `ops` (it runs as the owner of the tables), with the digests of the release that was built: the role that pushes images also supplied them.
3. The same person runs the `migrate` task, waits for exit code 0, reads its log and checks the schema number. **It prints no schema number**, so step B7 of the runbook needs another way to ask `select platform.schema_version()`; B3 has to settle it, nothing here does it yet.
4. Only then the deploy job is approved. It makes a plan first and stops if the plan changes anything but the task definitions and services of `api`, `web` and `worker`: a change of `migrate` in it means that step 2 was left out.
   It cannot see whether step 3 was done; the approver answers for that.
5. The full `terraform apply` of that plan, by the deploy job: worker, then API, then web. A version that does not become healthy goes back by itself, and the apply ends with an error.

**Before an apply by hand** take the digests from the state, or an old local value brings old images back:
`terraform output -json image_digests | jq '{image_digests: .}' > images.auto.tfvars.json` (Git ignores the file). After a failed deployment the state holds the digests that failed: give the good ones.

`operator_image_digest` stays as it is in a deployment; `ops` and `bootstrap` run with it, and GitHub's role never has to touch them. After a release a person sets it to the new digest of `ops` and applies, or operator commands
run with the old version on the new schema.

## What Terraform refuses to delete

Database, its copy in Hyderabad, buckets, keys and secret entries carry `prevent_destroy`. To remove one on purpose: a change of the file, reviewed, with the owner's yes.

**The final snapshot of a removed database has no end date.** RDS makes it (`<prefix>-postgres-final`) and never deletes it. The person who removes the database deletes this snapshot by hand within 35 days and notes the
date in the ticket: no copy may live longer, or erased people stay in it (PADR-058 C).

**The locked vault and its key** (`envs/backup`) can be weakened only by the role in `break_glass_role_arn`. Make that role first and do every apply that changes the vault, its lock, its policy or its key as that role, the first apply included.
Everybody in `alarm_emails` gets a mail about each such call, also about a refused one.

## The starter (`envs/starter`, PADR-104)

The internal stage before the full design: one account, one region, one server. The same images, task definitions, roles and secrets as above; what is left out waits for its trigger
(PADR-104). Prefix `crm-st`. Its own `bootstrap` (`crm-st.tfvars`) makes the state bucket and the budget.

| Part | Here | Full design |
|---|---|---|
| Programs | ECS on one EC2 server (`m6g.medium`, ARM; `t4g.small` when AWS has room), bridge network, one role per task | Fargate behind a load balancer |
| HTTPS | the `edge` container: Caddy with Let's Encrypt (`tools/images/edge.Dockerfile`), certificates on the server's disk | ACM certificate on the load balancer, WAF |
| Database | RDS PostgreSQL 18, `db.t4g.micro`, one zone (`single_zone_accepted`), 35 days of backups, deletion protection | Multi-AZ, backup vault in Hyderabad |
| Keys | one customer key for everything | one key per purpose, recovery copies |
| Network | public subnets for the server (ports 80 and 443 only), database subnets with no route out; no NAT | private subnets, NAT, endpoints |
| Watching | alarms by e-mail; a heartbeat metric from the server every minute | the observability module |

**Apply.** As above, steps 1 to 5, without the certificate steps. The server needs no DNS for its first apply; Caddy fetches the certificates when the names point at its address.
`server_zone` moves the server when AWS has no capacity for its type in a zone (replaces the server; nothing is lost but the certificates, which are fetched again).

**A deploy.** New digests in `image_digests`, apply. One copy of each program: the API is away for 10 to 30 seconds while the new one starts.

**The database from a desktop client (DBeaver or psql).** The database has no public address. A tunnel through the server, with Session Manager (no SSH key, no open port), needs the
`session-manager-plugin` on the desktop:

```
terraform output -raw database_tunnel | sh      # keeps running; localhost:15432 is the database
```

Then connect to `localhost:15432`, database `crm`, SSL mode `require`, with a login of its own (never the master user: its login rings an alarm). Every table has row security: a login
sees a business's rows only inside that business's context.

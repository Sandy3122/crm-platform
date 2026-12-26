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
4. In GitHub, protected environments called exactly `nonproduction` and `production`, with an approver, open to `release/*` tags (and `main` for the role that only compares).

## First run

Order: `bootstrap` in every account, then `organization`, then `nonproduction`. Later `backup`, then `production`.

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
3. Put the secret values in (below). Push the images. Write their digests into `image_digests`, and the one of `ops` into `bootstrap_image_digest` too, apply.
4. Run the `bootstrap` task once (it makes the database and its roles), have RDS change the master password, then run the migration as an `ops` task and check the schema number (output `run_task`; runbook
   `docs/runbooks/deploy-release.md`, A2 and A3).
5. `services_enabled = true`, apply.

For production, `envs/backup` comes first: its output `backup_vault_arn` is a value of production.

## Secret values

Terraform makes empty entries and never sees a value. The operator makes each value and puts it in with `aws secretsmanager put-secret-value --secret-id <prefix>/<NAME> --secret-string file://<file>`, from a file that is
deleted afterwards: never typed in the command, never sent by chat. Output `secret_names_to_fill` lists them; `<prefix>/smtp` is JSON with `username` and `password`.

- **Never change `CRM_ERASURE_FINGERPRINT_KEY`.** Keep a sealed offline copy of it, of the two identity keys, the second-factor key and `FILES_ENCRYPTION_KEY`: they are not in a database backup.
- `CRM_DB_IDENTITY_REMOVER_PASSWORD` differs from `CRM_DB_PASSWORD` and reaches only the `ops` and `bootstrap` tasks.
- Programs read secrets only when they start. After a change: another text in `secrets_revision`, apply.
- A later feature (Meta, Google): first `optional_secret_entries`, apply, put the value in, then `optional_secret_names`, apply. A program does not start while an entry it reads is empty.

## GitHub's roles

| Role | Job started from | May |
|---|---|---|
| `<prefix>-github-push` | `release/*` tag, protected environment | push the three images |
| `<prefix>-github-deploy` | `release/*` tag, protected environment | apply new image digests: four task definitions, three services, the state of this environment; run the migration task |
| `<prefix>-github-plan` | `main`, protected environment | compare files and account; read no secret, log or file |

A pull request gets none of them, also when it names the environment: it runs on `refs/pull/...`. Everything but a new version is applied by a person: the deploy role is
refused any other change. The `bootstrap` task is the only one with the master user of the database: a person starts it, and no GitHub role can start it or hand out its roles.

## One owner of the running version

**The image digests change only through Terraform's variable `image_digests`**, by the workflow and by hand alike. Never change a service or a task definition with the AWS console or `aws ecs`: the next apply would put the
old images back. A deployment (the workflow of B3 is not written yet) is:

1. Push the images; note their three digests.
2. `terraform apply -target='module.services.aws_ecs_task_definition.this["ops"]'` with the new digests: only the operator task gets the new version.
3. Run the migration as an `ops` task; check the schema number.
4. The full `terraform apply` with the same digests: worker, then API, then web. A version that does not become healthy goes back by itself, and the apply ends with an error.

**Before an apply by hand** take the digests from the state, or an old local value brings old images back:
`terraform output -json image_digests | jq '{image_digests: .}' > images.auto.tfvars.json` (Git ignores the file). After a failed deployment the state holds the digests that failed: give the good ones.

`bootstrap_image_digest` stays as it is in a deployment. Only a person changes it, so GitHub's role never has to touch the task that gets the master user.

## What Terraform refuses to delete

Database, buckets, keys and secret entries carry `prevent_destroy`. To remove one on purpose: a change of the file, reviewed, with the owner's yes.

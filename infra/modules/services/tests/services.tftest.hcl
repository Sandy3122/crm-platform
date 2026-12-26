mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }
  mock_resource "aws_iam_role" {
    override_during = plan
    defaults        = { arn = "arn:aws:iam::111111111111:role/made-up" }
  }
  mock_resource "aws_ecs_task_definition" {
    override_during = plan
    defaults        = { arn = "arn:aws:ecs:ap-south-1:111111111111:task-definition/made-up:1" }
  }
}

variables {
  name_prefix      = "crm-test"
  environment      = "production"
  services_enabled = true
  image_digests = {
    app = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    web = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    ops = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  }
  repository_urls      = { app = "registry.example/app", web = "registry.example/web", ops = "registry.example/ops" }
  repository_arns      = { app = "arn:aws:ecr:ap-south-1:111111111111:repository/app", web = "arn:aws:ecr:ap-south-1:111111111111:repository/web", ops = "arn:aws:ecr:ap-south-1:111111111111:repository/ops" }
  private_subnet_ids   = ["subnet-1", "subnet-2", "subnet-3"]
  security_group_ids   = { api = "sg-api", web = "sg-web", worker = "sg-worker", ops = "sg-ops" }
  target_group_arns    = { api = "arn:aws:elasticloadbalancing:ap-south-1:111111111111:targetgroup/api/1", web = "arn:aws:elasticloadbalancing:ap-south-1:111111111111:targetgroup/web/2" }
  log_group_names      = { api = "/crm-test/api", web = "/crm-test/web", worker = "/crm-test/worker", ops = "/crm-test/ops", migrate = "/crm-test/migrate" }
  domain_name          = "app.example.com"
  deployment_id        = "crm-test-mumbai"
  operator_issuers     = "https://operators.example.com"
  service_token_key_id = "test-1"
  database_address     = "db.example.com"
  database_name        = "crm"
  master_secret_arn    = "arn:aws:secretsmanager:ap-south-1:111111111111:secret:rds-master-aaaaaa"
  secret_arns = { for n in [
    "CRM_DB_PASSWORD", "CRM_DB_OWNER_PASSWORD", "CRM_DB_IDENTITY_REMOVER_PASSWORD", "CRM_IDENTITY_HMAC_KEY", "CRM_IDENTITY_ENCRYPTION_KEY",
    "CRM_SECOND_FACTOR_ENCRYPTION_KEY", "CRM_ERASURE_FINGERPRINT_KEY", "CRM_SERVICE_TOKEN_SIGNING_KEY", "CRM_WEBHOOK_PARK_KEY",
    "FILES_ENCRYPTION_KEY", "CRM_META_APP_SECRET", "CRM_META_VERIFY_TOKEN",
  ] : n => "arn:aws:secretsmanager:ap-south-1:111111111111:secret:crm-test/${n}-aaaaaa" }
  key_arns        = { secrets = "arn:aws:kms:ap-south-1:111111111111:key/secrets", files = "arn:aws:kms:ap-south-1:111111111111:key/files" }
  bucket_name     = "crm-test-files"
  bucket_arn      = "arn:aws:s3:::crm-test-files"
  smtp_secret_arn = "arn:aws:secretsmanager:ap-south-1:111111111111:secret:crm-test/smtp-aaaaaa"
  smtp_host       = "email-smtp.ap-south-1.amazonaws.com"
  sender_address  = "no-reply@mail.example.com"
}

run "the_identity_remover_password_stays_with_the_operator_tasks" {
  command = plan

  assert {
    condition = alltrue([for t in ["api", "web", "worker", "migrate"] :
      !strcontains(aws_ecs_task_definition.this[t].container_definitions, "IDENTITY_REMOVER") &&
      !strcontains(aws_iam_role_policy.execution[t].policy, "IDENTITY_REMOVER")
    ])
    error_message = "api, web and worker must neither get the identity-remover password nor be able to read it."
  }
  assert {
    condition     = strcontains(aws_ecs_task_definition.this["ops"].container_definitions, "CRM_DB_IDENTITY_REMOVER_PASSWORD")
    error_message = "ops needs it."
  }
}

run "the_master_user_is_for_the_bootstrap_only" {
  command = plan

  assert {
    condition = alltrue([for t in ["api", "web", "worker", "ops", "migrate"] :
      !strcontains(aws_ecs_task_definition.this[t].container_definitions, "rds-master") &&
      !strcontains(aws_iam_role_policy.execution[t].policy, "rds-master")
    ])
    error_message = "Only the bootstrap task may read the master secret."
  }
}

run "containers_are_closed" {
  command = plan

  assert {
    condition = alltrue(flatten([for t in aws_ecs_task_definition.this : [for c in jsondecode(t.container_definitions) :
      c.readonlyRootFilesystem && !c.privileged && c.linuxParameters.capabilities.drop == ["ALL"] && can(regex("@sha256:[0-9a-f]{64}$", c.image))
    ]]))
    error_message = "Every container: read-only root, no capability, image by digest."
  }
  assert {
    condition = alltrue([for t, d in aws_ecs_task_definition.this :
      length(flatten([for c in jsondecode(d.container_definitions) : [for m in c.mountPoints : m if m.containerPath != "/tmp" || t != "web"]])) == 0
    ])
    error_message = "Only web has a writable place, and only /tmp."
  }
  assert {
    condition = alltrue(flatten([for s in [aws_ecs_service.api[0], aws_ecs_service.web[0], aws_ecs_service.worker[0]] : [
      s.network_configuration[0].assign_public_ip == false, s.enable_execute_command == false,
    ]]))
    error_message = "No public address and no shell into a running task."
  }
}

run "no_secret_is_written_down" {
  command = plan

  assert {
    condition = alltrue(flatten([for t in aws_ecs_task_definition.this : [for c in jsondecode(t.container_definitions) : [for e in c.environment :
      !can(regex("PASSWORD|_SECRET$|_KEY$|VERIFY_TOKEN", e.name)) && !can(regex("://[^/@]*:[^/@]*@", e.value))
    ]]]))
    error_message = "A secret is a plain setting of a container."
  }
  assert {
    condition = alltrue(flatten([for t in aws_ecs_task_definition.this : [for c in jsondecode(t.container_definitions) : [for s in c.secrets :
      startswith(s.valueFrom, "arn:aws:secretsmanager:")
    ]]]))
    error_message = "Every secret is named by its ARN."
  }
}

run "stop_times_and_rollback" {
  command = plan

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.this["worker"].container_definitions)[0].stopTimeout == 120 &&
      one([for e in jsondecode(aws_ecs_task_definition.this["worker"].container_definitions)[0].environment : e.value if e.name == "CRM_WORKER_STOP_GRACE_MS"]) == "100000"
    )
    error_message = "The worker needs its 100 seconds and time to give work back."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.this["api"].container_definitions)[0].stopTimeout > 25
    error_message = "The API finishes its requests in up to 25 seconds."
  }
  assert {
    condition = alltrue([for s in [aws_ecs_service.api[0], aws_ecs_service.web[0], aws_ecs_service.worker[0]] :
      s.deployment_circuit_breaker[0].enable && s.deployment_circuit_breaker[0].rollback && s.deployment_minimum_healthy_percent == 100
    ])
    error_message = "A failed deployment goes back by itself, and old copies stay until new ones work."
  }
}

run "settings_that_must_hold" {
  command = plan

  assert {
    condition = alltrue([for t in ["api", "worker", "ops", "migrate", "bootstrap"] :
      { for e in jsondecode(aws_ecs_task_definition.this[t].container_definitions)[0].environment : e.name => e.value }["PGSSLMODE"] == "verify-full" &&
      { for e in jsondecode(aws_ecs_task_definition.this[t].container_definitions)[0].environment : e.name => e.value }["NODE_EXTRA_CA_CERTS"] == "/etc/ssl/rds/global-bundle.pem" &&
      { for e in jsondecode(aws_ecs_task_definition.this[t].container_definitions)[0].environment : e.name => e.value }["NODE_ENV"] == "production"
    ])
    error_message = "Every task that speaks to the database checks its certificate."
  }
  assert {
    condition = alltrue([for name, value in { CRM_HTTP_HOST = "0.0.0.0", CRM_HTTP_TRUST_PROXY_HOPS = "1", CRM_API_COPIES = "2", CRM_SIGNUP_DAILY_CAP = "0" } :
      { for e in jsondecode(aws_ecs_task_definition.this["api"].container_definitions)[0].environment : e.name => e.value }[name] == value
    ])
    error_message = "The API settings of TASKS-M15 D7."
  }
  assert {
    condition     = aws_ecs_service.worker[0].desired_count == 1
    error_message = "One worker: its limits are counted in one process."
  }
}

run "rights_of_the_programs" {
  command = plan

  assert {
    condition     = toset(keys(aws_iam_role_policy.task)) == toset(["api", "worker", "ops"])
    error_message = "web, migrate and bootstrap have no right in AWS."
  }
  assert {
    condition = alltrue(flatten([for p in concat(values(aws_iam_role_policy.task), values(aws_iam_role_policy.execution)) : [
      for s in jsondecode(p.policy).Statement : [for a in flatten([s.Action]) :
        !endswith(a, "*") && (!contains(flatten([s.Resource]), "*") || contains(["secretsmanager:ListSecrets", "ecr:GetAuthorizationToken"], a))
      ]
    ]]))
    error_message = "No action with a star, and * as resource only where AWS offers nothing narrower."
  }
  assert {
    condition = alltrue(flatten([for p in values(aws_iam_role_policy.task) : [for s in jsondecode(p.policy).Statement :
      s.Condition.StringEquals["secretsmanager:ResourceTag/crm:deployment"] == "crm-test-mumbai" if contains(flatten([s.Action]), "secretsmanager:GetSecretValue")
    ]]))
    error_message = "A program reads only the secrets of its own deployment."
  }
  assert {
    condition     = !strcontains(aws_iam_role_policy.task["api"].policy, "RestoreSecret") && !strcontains(aws_iam_role_policy.task["worker"].policy, "RestoreSecret")
    error_message = "Only operator commands bring a removed secret back."
  }
}

run "nothing_runs_before_the_database_is_ready" {
  command = plan

  variables {
    services_enabled = false
  }

  assert {
    condition     = length(aws_ecs_service.api) + length(aws_ecs_service.web) + length(aws_ecs_service.worker) == 0
    error_message = "No service before it is switched on."
  }
}

run "production_needs_a_second_zone" {
  command = plan

  variables {
    private_subnet_ids = ["subnet-1"]
  }

  expect_failures = [var.private_subnet_ids]
}

run "a_secret_as_plain_setting_is_refused" {
  command = plan

  variables {
    extra_environment = { CRM_META_APP_SECRET = "made-up" }
  }

  expect_failures = [var.extra_environment]
}

run "a_tag_instead_of_a_digest_is_refused" {
  command = plan

  variables {
    image_digests = { app = "latest", web = "latest", ops = "latest" }
  }

  expect_failures = [var.image_digests]
}

run "zeros_are_no_image" {
  command = plan

  variables {
    image_digests = {
      app = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
      web = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
      ops = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    }
  }

  expect_failures = [aws_ecs_service.worker]
}

run "a_release_moves_migrate_but_not_ops_or_bootstrap" {
  command = plan

  variables {
    operator_image_digest = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  }

  assert {
    condition = alltrue([for t in ["ops", "bootstrap"] :
      jsondecode(aws_ecs_task_definition.this[t].container_definitions)[0].image == "registry.example/ops@${var.operator_image_digest}"
    ])
    error_message = "The tasks a person starts use operator_image_digest."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].image == "registry.example/ops@${var.image_digests.ops}"
    error_message = "migrate goes with the release."
  }
}

run "without_an_operator_image_all_three_use_the_ops_image" {
  command = plan

  assert {
    condition = alltrue([for t in ["ops", "bootstrap", "migrate"] :
      jsondecode(aws_ecs_task_definition.this[t].container_definitions)[0].image == "registry.example/ops@${var.image_digests.ops}"
    ])
    error_message = "null means image_digests.ops."
  }
}

run "the_owner_of_the_tables_is_for_migrate_and_bootstrap_only" {
  command = plan

  assert {
    condition = alltrue([for t in ["api", "web", "worker", "ops"] :
      !strcontains(aws_ecs_task_definition.this[t].container_definitions, "OWNER_PASSWORD") &&
      !strcontains(aws_ecs_task_definition.this[t].container_definitions, "crm_owner") &&
      !strcontains(aws_iam_role_policy.execution[t].policy, "OWNER_PASSWORD")
    ])
    error_message = "api, web, worker and ops must neither get the owner's password nor be able to read it."
  }
  assert {
    condition     = strcontains(aws_ecs_task_definition.this["bootstrap"].container_definitions, "\"CRM_DB_OWNER_PASSWORD\"")
    error_message = "The bootstrap sets the owner's password."
  }
}

run "migrate_does_one_thing_with_one_secret" {
  command = plan

  assert {
    condition = (
      jsonencode(jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].entryPoint) == jsonencode(["node", "node_modules/.bin/graphile-migrate", "migrate"]) &&
      length(jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].command) == 0
    )
    error_message = "The command of migrate is fixed in its entry point."
  }
  assert {
    condition = jsonencode({ for s in jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].secrets : s.name => s.valueFrom }) == jsonencode({
      PGPASSWORD = var.secret_arns["CRM_DB_OWNER_PASSWORD"]
    })
    error_message = "migrate gets the owner's password and no other secret."
  }
  assert {
    condition = jsonencode(flatten([for s in jsondecode(aws_iam_role_policy.execution["migrate"].policy).Statement :
    s.Resource if contains(s.Action, "secretsmanager:GetSecretValue")])) == jsonencode([var.secret_arns["CRM_DB_OWNER_PASSWORD"]])
    error_message = "The role that starts migrate reads that one secret."
  }
  assert {
    condition = (
      aws_ecs_task_definition.this["migrate"].family == "crm-test-migrate" &&
      aws_iam_role.execution["migrate"].name == "crm-test-migrate-start" &&
      aws_iam_role.task["migrate"].name == "crm-test-migrate-task" &&
      jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].logConfiguration.options["awslogs-group"] == "/crm-test/migrate"
    )
    error_message = "The deploy role is written for these names, and reads only this log."
  }
}

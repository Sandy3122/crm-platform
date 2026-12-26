# The programs on ECS Fargate (M15-D7, PADR-055): api, web, worker, and three one-off tasks:
#  * migrate    the migration of a release, as the owner of the tables. Started by a person only;
#  * ops        operator commands, with the application roles. Started by a person only;
#  * bootstrap  makes the database and its roles, with the master user of the database. Started by a person only.
# The password of the owner (crm_owner) goes to migrate and bootstrap, to nothing else: whoever has it can switch off row security.
# No command in tools/ops signs in as the owner (read 2026-12-26: all use loadConfig, which knows the application roles only).
#
# Every task has two roles of its own: the execution role starts it (image, log, exactly its secrets), the task role is what the
# program itself may do. All root file systems are read-only.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  account   = data.aws_caller_identity.current.account_id
  partition = data.aws_partition.current.partition
  region    = data.aws_region.current.region
  origin    = "https://${var.domain_name}"

  images = {
    app = "${var.repository_urls["app"]}@${var.image_digests.app}"
    web = "${var.repository_urls["web"]}@${var.image_digests.web}"
    # migrate goes with the release; ops and bootstrap do not, so a deployment makes no new version of a task a person starts
    ops      = "${var.repository_urls["ops"]}@${var.image_digests.ops}"
    operator = "${var.repository_urls["ops"]}@${coalesce(var.operator_image_digest, var.image_digests.ops)}"
  }

  tasks = {
    api       = { image = "app", repository = "app", cpu = 512, memory = 1024, log = "api" }
    web       = { image = "web", repository = "web", cpu = 256, memory = 512, log = "web" }
    worker    = { image = "app", repository = "app", cpu = 512, memory = 1024, log = "worker" }
    migrate   = { image = "ops", repository = "ops", cpu = 512, memory = 1024, log = "migrate" }
    ops       = { image = "operator", repository = "ops", cpu = 512, memory = 1024, log = "ops" }
    bootstrap = { image = "operator", repository = "ops", cpu = 256, memory = 512, log = "ops" }
  }

  # --- settings that are no secret -------------------------------------------------------------------------------------------
  database_environment = {
    NODE_ENV    = "production"
    CRM_DB_HOST = var.database_address
    CRM_DB_PORT = tostring(var.database_port)
    CRM_DB_NAME = var.database_name
    # the certificate and the name of the database are checked; the file is in the image
    PGSSLMODE           = "verify-full"
    NODE_EXTRA_CA_CERTS = "/etc/ssl/rds/global-bundle.pem"
  }

  # the same on api, worker and ops: another store or deployment id there would lose secrets and files (runbook)
  program_environment = merge(var.extra_environment, local.database_environment, {
    CRM_AWS_REGION         = local.region
    CRM_DEPLOYMENT_ID      = var.deployment_id
    CRM_SECRET_STORE       = "aws"
    CRM_SECRETS_KMS_KEY_ID = var.key_arns.secrets
    CRM_FILES_S3_BUCKET    = var.bucket_name
    CRM_PUBLIC_BASE_URL    = local.origin
    CRM_WEBAUTHN_ORIGIN    = local.origin
    CRM_SIGNUP_DAILY_CAP   = tostring(var.signup_daily_cap)
    CRM_SMTP_HOST          = var.smtp_host
    CRM_SMTP_PORT          = tostring(var.smtp_port)
    CRM_SMTP_TLS           = var.smtp_port == 465 ? "implicit" : "starttls"
    CRM_SMTP_FROM          = var.sender_address
  })

  api_environment = {
    CRM_HTTP_HOST                     = "0.0.0.0"
    CRM_HTTP_PORT                     = "3000"
    CRM_HTTP_TRUST_PROXY_HOPS         = "1"
    CRM_API_COPIES                    = tostring(var.api_count)
    CRM_OPERATOR_ISSUERS              = var.operator_issuers
    CRM_SERVICE_TOKEN_ISSUER          = local.origin
    CRM_SERVICE_TOKEN_ENDPOINT_URL    = "${local.origin}/v1/oauth/token"
    CRM_SERVICE_TOKEN_SIGNING_KEY_KID = var.service_token_key_id
  }

  environment = {
    api    = merge(local.program_environment, local.api_environment)
    web    = {}
    worker = merge(local.program_environment, { CRM_WORKER_STOP_GRACE_MS = "100000" })
    # the operator commands read the same settings as the API
    ops = merge(local.program_environment, local.api_environment)
    # the address holds no password: the database package takes it from PGPASSWORD (runbook A3)
    migrate = {
      NODE_ENV            = local.database_environment.NODE_ENV
      PGSSLMODE           = local.database_environment.PGSSLMODE
      NODE_EXTRA_CA_CERTS = local.database_environment.NODE_EXTRA_CA_CERTS
      DATABASE_URL        = "postgres://crm_owner@${var.database_address}:${var.database_port}/${var.database_name}"
    }
    # the master user and its password come as PGUSER and PGPASSWORD from the secret RDS made
    bootstrap = merge(local.database_environment, {
      ROOT_DATABASE_URL = "postgres://${var.database_address}:${var.database_port}/postgres"
    })
  }

  # --- secrets: setting name => what ECS reads at the start ("<arn>" or "<arn>:<json key>::") ----------------------------------
  worker_secret_names = [
    "CRM_DB_PASSWORD", "CRM_IDENTITY_HMAC_KEY", "CRM_IDENTITY_ENCRYPTION_KEY", "CRM_ERASURE_FINGERPRINT_KEY",
    "CRM_WEBHOOK_PARK_KEY", "FILES_ENCRYPTION_KEY",
  ]
  api_secret_names = concat(local.worker_secret_names, ["CRM_SECOND_FACTOR_ENCRYPTION_KEY", "CRM_SERVICE_TOKEN_SIGNING_KEY"])
  # the previous signing key only checks tokens, which the worker never does
  worker_optional = [for n in var.optional_secret_names : n if n != "CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS"]

  smtp_secrets = {
    CRM_SMTP_USER     = "${var.smtp_secret_arn}:username::"
    CRM_SMTP_PASSWORD = "${var.smtp_secret_arn}:password::"
  }

  secrets = {
    api    = merge({ for n in concat(local.api_secret_names, tolist(var.optional_secret_names)) : n => var.secret_arns[n] }, local.smtp_secrets)
    web    = {}
    worker = merge({ for n in concat(local.worker_secret_names, local.worker_optional) : n => var.secret_arns[n] }, local.smtp_secrets)
    ops = merge({ for n in concat(local.api_secret_names, tolist(var.optional_secret_names)) : n => var.secret_arns[n] }, local.smtp_secrets, {
      # never for api or worker: this role can remove the identity of a person
      CRM_DB_IDENTITY_REMOVER_PASSWORD = var.secret_arns["CRM_DB_IDENTITY_REMOVER_PASSWORD"]
    })
    migrate = {
      PGPASSWORD = var.secret_arns["CRM_DB_OWNER_PASSWORD"]
    }
    # it sets the passwords of all roles, so it needs all of them
    bootstrap = {
      CRM_DB_OWNER_PASSWORD            = var.secret_arns["CRM_DB_OWNER_PASSWORD"]
      CRM_DB_PASSWORD                  = var.secret_arns["CRM_DB_PASSWORD"]
      CRM_DB_IDENTITY_REMOVER_PASSWORD = var.secret_arns["CRM_DB_IDENTITY_REMOVER_PASSWORD"]
      PGUSER                           = "${var.master_secret_arn}:username::"
      PGPASSWORD                       = "${var.master_secret_arn}:password::"
    }
  }

  # the bare ARN: the first seven parts, without the json key
  secret_arns_of = { for task, s in local.secrets : task => distinct([for v in values(s) : join(":", slice(split(":", v), 0, 7))]) }

  # --- container definitions --------------------------------------------------------------------------------------------------
  base_container = {
    for name, t in local.tasks : name => {
      name                   = name
      image                  = local.images[t.image]
      essential              = true
      readonlyRootFilesystem = true
      privileged             = false
      environment            = [for k in sort(keys(local.environment[name])) : { name = k, value = local.environment[name][k] }]
      secrets                = [for k in sort(keys(local.secrets[name])) : { name = k, valueFrom = local.secrets[name][k] }]
      mountPoints            = []
      volumesFrom            = []
      portMappings           = []
      systemControls         = []
      linuxParameters        = { initProcessEnabled = false, capabilities = { drop = ["ALL"] } }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = var.log_group_names[t.log]
          awslogs-region        = local.region
          awslogs-stream-prefix = name
        }
      }
    }
  }

  tmp_mount = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]

  containers = {
    api = [merge(local.base_container.api, {
      command      = ["dist/app/main.js"]
      portMappings = [{ containerPort = 3000, hostPort = 3000, protocol = "tcp" }]
      # above the 25 seconds the API gives its open requests
      stopTimeout = 40
      # is the process there; whether it may get traffic is /readyz, asked by the load balancer. No shell in this image.
      healthCheck = {
        command = ["CMD", "/nodejs/bin/node", "-e",
        "fetch('http://127.0.0.1:3000/livez').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
        interval    = 30
        timeout     = 5
        retries     = 3
        startPeriod = 60
      }
    })]

    worker = [merge(local.base_container.worker, {
      command = ["dist/app/worker.js"]
      # the most Fargate allows: 100 s for the work in hand (CRM_WORKER_STOP_GRACE_MS), the rest to give back what is left
      stopTimeout = 120
    })]

    # nginx writes its pid and temporary files to /tmp. Fargate has no tmpfs; an empty task volume belongs to root with 0755, so
    # a first container makes it writable for nginx's user. It runs for a moment, with no network use, no secret and no capability.
    web = [
      merge(local.base_container.web, {
        name       = "tmp-writable"
        essential  = false
        user       = "0"
        entryPoint = ["chmod"]
        command    = ["1777", "/tmp"]
        # a volume of its own: nothing else of the image can be written
        mountPoints = local.tmp_mount
      }),
      merge(local.base_container.web, {
        portMappings = [{ containerPort = 8080, hostPort = 8080, protocol = "tcp" }]
        mountPoints  = local.tmp_mount
        dependsOn    = [{ containerName = "tmp-writable", condition = "SUCCESS" }]
        stopTimeout  = 30
        healthCheck = {
          command     = ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/index.html"]
          interval    = 30
          timeout     = 5
          retries     = 3
          startPeriod = 10
        }
      }),
    ]

    # The command stands in entryPoint, so that nobody has to type it. That is no protection: who starts the task can replace its
    # environment. Therefore only a person may start it (modules/github-roles).
    migrate = [merge(local.base_container.migrate, {
      entryPoint  = ["node", "node_modules/.bin/graphile-migrate", "migrate"]
      command     = []
      stopTimeout = 120
    })]

    # The command is given when it is run, for example ["tools/ops/create-tenant.ts", ...]. Alone it does nothing.
    ops = [merge(local.base_container.ops, {
      command     = ["--version"]
      stopTimeout = 120
    })]

    bootstrap = [merge(local.base_container.bootstrap, {
      command     = ["tools/db/bootstrap.ts"]
      stopTimeout = 120
    })]
  }
}

# --- cluster and task definitions ---------------------------------------------------------------------------------------------
# Container Insights is off: it writes a log group of its own, and the alarms do not need it.
resource "aws_ecs_cluster" "this" {
  name = var.name_prefix

  setting {
    name  = "containerInsights"
    value = "disabled"
  }

  tags = var.tags
}

resource "aws_ecs_task_definition" "this" {
  for_each = local.tasks

  family                   = "${var.name_prefix}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn
  container_definitions    = jsonencode(local.containers[each.key])

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  dynamic "volume" {
    for_each = each.key == "web" ? ["tmp"] : []
    content {
      name = volume.value
    }
  }

  # the version before stays, so that a rollback finds it
  skip_destroy = true
  tags         = var.tags
}

# --- services -----------------------------------------------------------------------------------------------------------------
# New copies start before old ones stop; when they do not become healthy, ECS goes back to the version before by itself, and the
# apply ends with an error. Order (runbook B8): the worker first, then the API, then the web app that calls it.

resource "aws_ecs_service" "worker" {
  count = var.services_enabled ? 1 : 0

  name            = "${var.name_prefix}-worker"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.this["worker"].arn
  launch_type     = "FARGATE"
  # one copy only: the places per pool, business and endpoint are counted in the memory of one process (runbook)
  desired_count                      = 1
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  availability_zone_rebalancing      = "DISABLED"
  enable_execute_command             = false
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  wait_for_steady_state              = true
  force_new_deployment               = true
  triggers                           = { secrets_revision = var.secrets_revision }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [var.security_group_ids.worker]
    assign_public_ip = false
  }

  tags       = var.tags
  depends_on = [aws_iam_role_policy.execution, aws_iam_role_policy.task]

  lifecycle {
    precondition {
      condition     = !anytrue([for d in values(var.image_digests) : can(regex("^sha256:0{64}$", d))])
      error_message = "image_digests still holds the placeholder of zeros: push the images first."
    }
  }
}

resource "aws_ecs_service" "api" {
  count = var.services_enabled ? 1 : 0

  name                               = "${var.name_prefix}-api"
  cluster                            = aws_ecs_cluster.this.id
  task_definition                    = aws_ecs_task_definition.this["api"].arn
  launch_type                        = "FARGATE"
  desired_count                      = var.api_count
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 60
  enable_execute_command             = false
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  wait_for_steady_state              = true
  force_new_deployment               = true
  triggers                           = { secrets_revision = var.secrets_revision }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [var.security_group_ids.api]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = var.target_group_arns.api
    container_name   = "api"
    container_port   = 3000
  }

  tags       = var.tags
  depends_on = [aws_ecs_service.worker]
}

resource "aws_ecs_service" "web" {
  count = var.services_enabled ? 1 : 0

  name                               = "${var.name_prefix}-web"
  cluster                            = aws_ecs_cluster.this.id
  task_definition                    = aws_ecs_task_definition.this["web"].arn
  launch_type                        = "FARGATE"
  desired_count                      = var.web_count
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 30
  enable_execute_command             = false
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  wait_for_steady_state              = true

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [var.security_group_ids.web]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = var.target_group_arns.web
    container_name   = "web"
    container_port   = 8080
  }

  tags       = var.tags
  depends_on = [aws_ecs_service.api]
}

# The programs, as ECS tasks on the one server (bridge network; fixed host ports, so a new version replaces the old one: a
# deployment has a pause of some seconds). Settings, secrets and roles follow modules/services (the Fargate design) task by
# task, so the step to Fargate changes where the tasks run, not what they are.
#   edge     Caddy: HTTPS for both names, the API's paths to the API, the rest to the web app; the operator console's files
#   api      the API (also the operator console's /ops/v1 on its own host name)
#   worker   every pool in one process (CRM_WORKER_POOLS unset), PADR-049
#   web      the staff web app's files (nginx)
#   migrate, ops, bootstrap   started by a person only: aws ecs run-task (outputs)

locals {
  digests = var.image_digests == null ? {
    app  = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    web  = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    ops  = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    edge = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  } : var.image_digests
  images = { for name, repo in aws_ecr_repository.this : name => "${repo.repository_url}@${local.digests[name]}" }

  tasks = {
    edge      = { image = "edge", log = "edge" }
    api       = { image = "app", log = "api" }
    worker    = { image = "app", log = "worker" }
    web       = { image = "web", log = "web" }
    migrate   = { image = "ops", log = "migrate" }
    ops       = { image = "ops", log = "ops" }
    bootstrap = { image = "ops", log = "ops" }
  }
  services  = toset(["edge", "api", "worker", "web"])
  log_names = toset(["edge", "api", "worker", "web", "migrate", "ops"])

  # the Docker bridge's address on the host: where the published ports of api and web answer for the edge
  host_address = "172.17.0.1"

  # --- settings that are no secret (modules/services) ---------------------------------------------------------------------------
  database_environment = {
    NODE_ENV            = "production"
    CRM_DB_HOST         = module.database.address
    CRM_DB_PORT         = tostring(module.database.port)
    CRM_DB_NAME         = local.database_name
    PGSSLMODE           = "verify-full"
    NODE_EXTRA_CA_CERTS = "/etc/ssl/rds/global-bundle.pem"
  }
  program_environment = merge(local.database_environment, {
    CRM_AWS_REGION         = local.region
    CRM_DEPLOYMENT_ID      = local.deployment_id
    CRM_SECRET_STORE       = "aws"
    CRM_SECRETS_KMS_KEY_ID = aws_kms_key.main.arn
    CRM_FILES_S3_BUCKET    = module.files.bucket_name
    CRM_PUBLIC_BASE_URL    = local.origin
    CRM_WEBAUTHN_ORIGIN    = local.origin
    CRM_SIGNUP_DAILY_CAP   = tostring(var.signup_daily_cap)
    CRM_SMTP_HOST          = module.mail.smtp_host
    CRM_SMTP_PORT          = "587"
    CRM_SMTP_TLS           = "starttls"
    CRM_SMTP_FROM          = local.sender_address
    # the operator console (M17): its sign-in is the operators' only way in, so CRM_OPERATOR_ISSUERS stays unset
    CRM_OPS_HOST = local.ops_host
  })
  api_environment = {
    CRM_HTTP_HOST                     = "0.0.0.0"
    CRM_HTTP_PORT                     = "3000"
    CRM_HTTP_TRUST_PROXY_HOPS         = "1" # Caddy
    CRM_API_COPIES                    = "1"
    CRM_SERVICE_TOKEN_ISSUER          = local.origin
    CRM_SERVICE_TOKEN_ENDPOINT_URL    = "${local.origin}/v1/oauth/token"
    CRM_SERVICE_TOKEN_SIGNING_KEY_KID = var.service_token_key_id
  }
  task_environment = {
    edge = {
      CRM_DOMAIN       = var.domain_name
      CRM_OPS_HOST     = local.ops_host
      CRM_UPSTREAM_API = "${local.host_address}:3000"
      CRM_UPSTREAM_WEB = "${local.host_address}:8080"
    }
    api    = merge(local.program_environment, local.api_environment)
    worker = merge(local.program_environment, { CRM_WORKER_STOP_GRACE_MS = "100000" })
    web    = {}
    ops    = merge(local.program_environment, local.api_environment)
    migrate = {
      NODE_ENV            = "production"
      PGSSLMODE           = "verify-full"
      NODE_EXTRA_CA_CERTS = local.database_environment.NODE_EXTRA_CA_CERTS
      DATABASE_URL        = "postgres://crm_owner@${module.database.address}:${module.database.port}/${local.database_name}"
    }
    bootstrap = merge(local.database_environment, {
      ROOT_DATABASE_URL = "postgres://${module.database.address}:${module.database.port}/postgres"
    })
  }

  # --- secrets: setting name => what ECS reads at the start ------------------------------------------------------------------
  secret_arn = { for n, s in aws_secretsmanager_secret.entry : n => s.arn }
  worker_secret_names = [
    "CRM_DB_PASSWORD", "CRM_IDENTITY_HMAC_KEY", "CRM_IDENTITY_ENCRYPTION_KEY", "CRM_ERASURE_FINGERPRINT_KEY",
    "CRM_WEBHOOK_PARK_KEY", "FILES_ENCRYPTION_KEY",
  ]
  api_secret_names = concat(local.worker_secret_names, ["CRM_SECOND_FACTOR_ENCRYPTION_KEY", "CRM_SERVICE_TOKEN_SIGNING_KEY"])
  smtp_secrets = {
    CRM_SMTP_USER     = "${module.mail.smtp_secret_arn}:username::"
    CRM_SMTP_PASSWORD = "${module.mail.smtp_secret_arn}:password::"
  }
  secrets = {
    edge   = {}
    api    = merge({ for n in local.api_secret_names : n => local.secret_arn[n] }, local.smtp_secrets)
    worker = merge({ for n in local.worker_secret_names : n => local.secret_arn[n] }, local.smtp_secrets)
    web    = {}
    ops = merge({ for n in local.api_secret_names : n => local.secret_arn[n] }, local.smtp_secrets, {
      # never for api or worker: this role can remove the identity of a person
      CRM_DB_IDENTITY_REMOVER_PASSWORD = local.secret_arn["CRM_DB_IDENTITY_REMOVER_PASSWORD"]
      # read and removed from the environment at once by create-first-owner; every other command ignores it
      CRM_FIRST_OWNER_EMAIL = local.secret_arn["CRM_FIRST_OWNER_EMAIL"]
    })
    migrate = { PGPASSWORD = local.secret_arn["CRM_DB_OWNER_PASSWORD"] }
    bootstrap = {
      CRM_DB_OWNER_PASSWORD            = local.secret_arn["CRM_DB_OWNER_PASSWORD"]
      CRM_DB_PASSWORD                  = local.secret_arn["CRM_DB_PASSWORD"]
      CRM_DB_IDENTITY_REMOVER_PASSWORD = local.secret_arn["CRM_DB_IDENTITY_REMOVER_PASSWORD"]
      PGUSER                           = "${module.database.master_secret_arn}:username::"
      PGPASSWORD                       = "${module.database.master_secret_arn}:password::"
    }
  }
  secret_arns_of = { for task, s in local.secrets : task => distinct([for v in values(s) : join(":", slice(split(":", v), 0, 7))]) }

  base_container = { for name, t in local.tasks : name => {
    name                   = name
    image                  = local.images[t.image]
    essential              = true
    readonlyRootFilesystem = true
    privileged             = false
    environment            = [for k in sort(keys(local.task_environment[name])) : { name = k, value = local.task_environment[name][k] }]
    secrets                = [for k in sort(keys(local.secrets[name])) : { name = k, valueFrom = local.secrets[name][k] }]
    mountPoints            = []
    volumesFrom            = []
    portMappings           = []
    systemControls         = []
    linuxParameters = {
      initProcessEnabled = false
      capabilities       = { add = [], drop = ["ALL"] } # "add" as AWS stores it, else every plan replaces the definitions
      tmpfs              = [{ containerPath = "/tmp", size = 64, mountOptions = ["noexec", "nosuid", "nodev"] }]
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.this[t.log].name
        awslogs-region        = local.region
        awslogs-stream-prefix = name
      }
    }
  } }

  containers = {
    edge = [merge(local.base_container.edge, {
      portMappings = [
        { containerPort = 80, hostPort = 80, protocol = "tcp" },
        { containerPort = 443, hostPort = 443, protocol = "tcp" },
      ]
      # ports below 1024 for Caddy's own user, inside its network namespace only
      systemControls    = [{ namespace = "net.ipv4.ip_unprivileged_port_start", value = "0" }]
      mountPoints       = [{ sourceVolume = "caddy-data", containerPath = "/data", readOnly = false }]
      linuxParameters   = merge(local.base_container.edge.linuxParameters, { tmpfs = [{ containerPath = "/config", size = 8 }, { containerPath = "/tmp", size = 16 }] })
      memoryReservation = 64
      stopTimeout       = 30
    })]

    api = [merge(local.base_container.api, {
      command           = ["dist/app/main.js"]
      portMappings      = [{ containerPort = 3000, hostPort = 3000, protocol = "tcp" }]
      memoryReservation = 384
      stopTimeout       = 40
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
      command           = ["dist/app/worker.js"]
      memoryReservation = 384
      stopTimeout       = 120
    })]

    web = [merge(local.base_container.web, {
      portMappings      = [{ containerPort = 8080, hostPort = 8080, protocol = "tcp" }]
      memoryReservation = 32
      stopTimeout       = 30
    })]

    migrate = [merge(local.base_container.migrate, {
      entryPoint        = ["node", "node_modules/.bin/graphile-migrate", "migrate"]
      command           = []
      memoryReservation = 384
      stopTimeout       = 120
    })]

    ops = [merge(local.base_container.ops, {
      command           = ["--version"]
      memoryReservation = 384
      stopTimeout       = 120
    })]

    bootstrap = [merge(local.base_container.bootstrap, {
      command           = ["tools/db/bootstrap.ts"]
      memoryReservation = 256
      stopTimeout       = 120
    })]
  }

  # --- the stores the programs use: their own secrets (sec_*, tagged with this deployment) and their own files ---------------
  own_secrets = "arn:${local.partition}:secretsmanager:${local.region}:${local.account}:secret:sec_*"
  own_files   = "${module.files.bucket_arn}/${local.deployment_id}/*"
  store_statements = [
    {
      Sid       = "MakeOwnSecrets"
      Effect    = "Allow"
      Action    = ["secretsmanager:CreateSecret"]
      Resource  = local.own_secrets
      Condition = { StringEquals = { "aws:RequestTag/crm:deployment" = local.deployment_id } }
    },
    {
      Sid      = "TagOwnSecrets"
      Effect   = "Allow"
      Action   = ["secretsmanager:TagResource"]
      Resource = local.own_secrets
      Condition = {
        StringEquals         = { "aws:RequestTag/crm:deployment" = local.deployment_id }
        StringEqualsIfExists = { "aws:ResourceTag/crm:deployment" = local.deployment_id }
      }
    },
    {
      Sid       = "UseOwnSecrets"
      Effect    = "Allow"
      Action    = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:DescribeSecret", "secretsmanager:DeleteSecret"]
      Resource  = local.own_secrets
      Condition = { StringEquals = { "secretsmanager:ResourceTag/crm:deployment" = local.deployment_id } }
    },
    {
      Sid      = "ListSecretNames"
      Effect   = "Allow"
      Action   = ["secretsmanager:ListSecrets"]
      Resource = "*"
    },
    {
      Sid      = "OwnFiles"
      Effect   = "Allow"
      Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
      Resource = local.own_files
    },
    {
      Sid       = "ListOwnFiles"
      Effect    = "Allow"
      Action    = ["s3:ListBucket", "s3:ListBucketVersions", "s3:ListBucketMultipartUploads"]
      Resource  = module.files.bucket_arn
      Condition = { StringLike = { "s3:prefix" = "${local.deployment_id}/*" } }
    },
    {
      Sid       = "KeyThroughSecretsAndFiles"
      Effect    = "Allow"
      Action    = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
      Resource  = aws_kms_key.main.arn
      Condition = { StringEquals = { "kms:ViaService" = ["secretsmanager.${local.region}.amazonaws.com", "s3.${local.region}.amazonaws.com"] } }
    },
  ]
  restore_statement = {
    Sid       = "RestoreOwnSecrets"
    Effect    = "Allow"
    Action    = ["secretsmanager:RestoreSecret"]
    Resource  = local.own_secrets
    Condition = { StringEquals = { "secretsmanager:ResourceTag/crm:deployment" = local.deployment_id } }
  }
  # edge, web, migrate and bootstrap call no AWS service: their task role has no right at all
  task_policies = {
    api    = jsonencode({ Version = "2012-10-17", Statement = local.store_statements })
    worker = jsonencode({ Version = "2012-10-17", Statement = local.store_statements })
    ops    = jsonencode({ Version = "2012-10-17", Statement = concat(local.store_statements, [local.restore_statement]) })
  }

  assume_by_ecs_tasks = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account }
        ArnLike      = { "aws:SourceArn" = "arn:${local.partition}:ecs:${local.region}:${local.account}:*" }
      }
    }]
  })

  execution_statements = { for name, t in local.tasks : name => concat(
    [
      { Sid = "RegistryLogin", Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = ["*"] },
      {
        Sid      = "PullItsImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = [aws_ecr_repository.this[t.image].arn]
      },
      { Sid = "ImageKey", Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.main.arn], Condition = { StringEquals = { "kms:ViaService" = "ecr.${local.region}.amazonaws.com" } } },
      { Sid = "WriteItsLog", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = ["${aws_cloudwatch_log_group.this[t.log].arn}:*"] },
    ],
    # a task without secrets gets neither statement
    [for st in [
      { Sid = "ReadItsSecrets", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = local.secret_arns_of[name] },
      { Sid = "KeyOfTheSecrets", Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.main.arn], Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } } },
    ] : st if length(local.secret_arns_of[name]) > 0],
  ) }
}

# --- logs: no row values are written by the programs; 30 days -------------------------------------------------------------------
resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.log_names
  name              = "/${local.name_prefix}/${each.key}"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.main.arn
  tags              = local.tags
}

# --- two roles per task: one to start it (image, log, its secrets), one for what the program may do -------------------------------
resource "aws_iam_role" "execution" {
  for_each           = local.tasks
  name               = "${local.name_prefix}-${each.key}-start"
  description        = "Starts the ${each.key} task: its image, its log, its secrets."
  assume_role_policy = local.assume_by_ecs_tasks
  tags               = local.tags
}

#trivy:ignore:AWS-0057
resource "aws_iam_role_policy" "execution" {
  for_each = local.tasks
  name     = "start"
  role     = aws_iam_role.execution[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = local.execution_statements[each.key] })
}

resource "aws_iam_role" "task" {
  for_each           = local.tasks
  name               = "${local.name_prefix}-${each.key}-task"
  description        = "What the program in the ${each.key} task may do in AWS."
  assume_role_policy = local.assume_by_ecs_tasks
  tags               = local.tags
}

#trivy:ignore:AWS-0057
resource "aws_iam_role_policy" "task" {
  for_each = local.task_policies
  name     = "stores"
  role     = aws_iam_role.task[each.key].id
  policy   = each.value
}

# --- task definitions and services ----------------------------------------------------------------------------------------------
resource "aws_ecs_task_definition" "this" {
  for_each = local.tasks

  family                   = "${local.name_prefix}-${each.key}"
  requires_compatibilities = ["EC2"]
  network_mode             = "bridge"
  execution_role_arn       = aws_iam_role.execution[each.key].arn
  task_role_arn            = aws_iam_role.task[each.key].arn
  container_definitions    = jsonencode(local.containers[each.key])

  dynamic "volume" {
    for_each = each.key == "edge" ? ["caddy-data"] : []
    content {
      name      = volume.value
      host_path = "/var/lib/crm-caddy"
    }
  }

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  tags = merge(local.tags, { secrets-revision = var.secrets_revision })
}

resource "aws_ecs_service" "this" {
  for_each = var.services_enabled ? local.services : toset([])

  name            = each.key
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.this[each.key].arn
  desired_count   = 1
  launch_type     = "EC2"

  # one server and fixed host ports: the old copy stops before the new one starts. A version that fails goes back by itself.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  wait_for_steady_state  = true
  enable_execute_command = false
  # as infra/modules/services: programs read secrets only when they start, so a new secrets_revision starts them again
  force_new_deployment = true
  triggers             = { secrets_revision = var.secrets_revision }

  tags = local.tags
}

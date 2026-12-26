# Two roles per task. Nothing here is shared, so a right given to one task is never a right of another.

locals {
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

  log_group_arns = { for name, t in local.tasks : name =>
    "arn:${local.partition}:logs:${local.region}:${local.account}:log-group:${var.log_group_names[t.log]}:*"
  }

  # The secrets the program makes itself (credentials of a business's connections, src/platform/secrets/aws.ts): names start
  # with sec_, tagged with this deployment. Another deployment's secret is out of reach also when the code has a defect.
  own_secrets = "arn:${local.partition}:secretsmanager:${local.region}:${local.account}:secret:sec_*"
  own_files   = "${var.bucket_arn}/${var.deployment_id}/*"

  store_statements = [
    {
      Sid       = "MakeOwnSecrets"
      Effect    = "Allow"
      Action    = ["secretsmanager:CreateSecret"]
      Resource  = local.own_secrets
      Condition = { StringEquals = { "aws:RequestTag/crm:deployment" = var.deployment_id } }
    },
    {
      # IfExists: a new secret has no tag yet; one that carries another deployment's tag cannot be made ours
      Sid      = "TagOwnSecrets"
      Effect   = "Allow"
      Action   = ["secretsmanager:TagResource"]
      Resource = local.own_secrets
      Condition = {
        StringEquals         = { "aws:RequestTag/crm:deployment" = var.deployment_id }
        StringEqualsIfExists = { "aws:ResourceTag/crm:deployment" = var.deployment_id }
      }
    },
    {
      Sid       = "UseOwnSecrets"
      Effect    = "Allow"
      Action    = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:DescribeSecret", "secretsmanager:DeleteSecret"]
      Resource  = local.own_secrets
      Condition = { StringEquals = { "secretsmanager:ResourceTag/crm:deployment" = var.deployment_id } }
    },
    {
      # AWS offers no narrower form: names and tags only, never a value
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
      Resource  = var.bucket_arn
      Condition = { StringLike = { "s3:prefix" = "${var.deployment_id}/*" } }
    },
    {
      Sid       = "KeyOfTheSecrets"
      Effect    = "Allow"
      Action    = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
      Resource  = var.key_arns.secrets
      Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } }
    },
    {
      Sid       = "KeyOfTheFiles"
      Effect    = "Allow"
      Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
      Resource  = var.key_arns.files
      Condition = { StringEquals = { "kms:ViaService" = "s3.${local.region}.amazonaws.com" } }
    },
  ]

  # bringing back a secret the orphan command removed: operator commands only (runbook)
  restore_statement = {
    Sid       = "RestoreOwnSecrets"
    Effect    = "Allow"
    Action    = ["secretsmanager:RestoreSecret"]
    Resource  = local.own_secrets
    Condition = { StringEquals = { "secretsmanager:ResourceTag/crm:deployment" = var.deployment_id } }
  }

  # web, migrate and bootstrap call no AWS service: their task role has no right at all
  task_policies = {
    api    = jsonencode({ Version = "2012-10-17", Statement = local.store_statements })
    worker = jsonencode({ Version = "2012-10-17", Statement = local.store_statements })
    ops    = jsonencode({ Version = "2012-10-17", Statement = concat(local.store_statements, [local.restore_statement]) })
  }

  execution_statements = { for name, t in local.tasks : name => concat(
    [
      # AWS offers no narrower form for the login to the registry; what may be pulled is the next statement
      { Sid = "RegistryLogin", Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = ["*"] },
      {
        Sid      = "PullItsImage"
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = [var.repository_arns[t.repository]]
      },
      { Sid = "WriteItsLog", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = [local.log_group_arns[name]] },
    ],
    length(local.secret_arns_of[name]) == 0 ? [] : [
      { Sid = "ReadItsSecrets", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = local.secret_arns_of[name] },
      { Sid = "KeyOfTheSecrets", Effect = "Allow", Action = ["kms:Decrypt"], Resource = [var.key_arns.secrets] },
    ],
  ) }
}

resource "aws_iam_role" "execution" {
  for_each = local.tasks

  name               = "${var.name_prefix}-${each.key}-start"
  description        = "Starts the ${each.key} task: its image, its log, its secrets."
  assume_role_policy = local.assume_by_ecs_tasks
  tags               = var.tags
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.tasks

  name   = "start"
  role   = aws_iam_role.execution[each.key].id
  policy = jsonencode({ Version = "2012-10-17", Statement = local.execution_statements[each.key] })
}

resource "aws_iam_role" "task" {
  for_each = local.tasks

  name               = "${var.name_prefix}-${each.key}-task"
  description        = "What the program in the ${each.key} task may do in AWS."
  assume_role_policy = local.assume_by_ecs_tasks
  tags               = var.tags
}

resource "aws_iam_role_policy" "task" {
  for_each = local.task_policies

  name   = "stores"
  role   = aws_iam_role.task[each.key].id
  policy = each.value
}

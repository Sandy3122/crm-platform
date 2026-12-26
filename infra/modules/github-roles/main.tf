# How GitHub Actions reaches this account (M15-D2, B3): no stored key, only a token of the running job, for at most an hour.
#
# A role is given only to a job that (1) belongs to this repository, by its number, (2) runs in the protected GitHub environment
# of this account, so a named person has approved it, and (3) was started from the allowed ref. A pull request runs on
# refs/pull/<number>/merge, so AWS refuses it even when it names the environment.
# Sources, read 2026-12-26: docs.github.com/en/actions/reference/security/oidc (form of `sub`, immutable since 2026-07-15);
# docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html (the claims `ref`, `environment`).

locals {
  issuer = "token.actions.githubusercontent.com"
  region = "ap-south-1"

  subject = "${var.github_subject_prefix}:environment:${var.environment}"
  refs = {
    push   = var.release_refs
    deploy = var.release_refs
    plan   = ["refs/heads/main"]
  }

  ecs      = "arn:aws:ecs:${local.region}:${var.account_id}"
  iam_role = "arn:aws:iam::${var.account_id}:role/${var.name_prefix}"
  cluster  = "${local.ecs}:cluster/${var.name_prefix}"
  # bootstrap is missing on purpose: the task that gets the master user of the database is started by a person
  tasks    = ["api", "web", "worker", "ops"]
  services = ["api", "web", "worker"]
  images   = ["app", "web", "ops"]

  state_object = "arn:aws:s3:::${var.state_bucket_name}/${var.environment}/terraform.tfstate"

  # To compare, Terraform reads every resource. The AWS policy ReadOnlyAccess is attached below; what it would let a role read of
  # data is taken away here. Only the log of the operator tasks stays readable: the migration writes its schema number there.
  reads_no_data = [
    {
      Sid    = "NoData"
      Effect = "Deny"
      Action = [
        "logs:FilterLogEvents", "logs:GetLogRecord", "logs:GetQueryResults", "logs:StartLiveTail", "logs:StartQuery",
        "rds:DownloadDBLogFilePortion", "rds:DownloadCompleteDBLogFile", "secretsmanager:BatchGetSecretValue",
        "secretsmanager:GetSecretValue", "ssm:GetParameter*",
      ]
      Resource = "*"
    },
    {
      Sid         = "NoLogButTheOneOfTheOperatorTasks"
      Effect      = "Deny"
      Action      = ["logs:GetLogEvents"]
      NotResource = "arn:aws:logs:${local.region}:${var.account_id}:log-group:/${var.name_prefix}/ops:log-stream:*"
    },
    {
      Sid         = "NoFilesButTheState"
      Effect      = "Deny"
      Action      = ["s3:GetObject", "s3:GetObjectVersion"]
      NotResource = [local.state_object, "${local.state_object}.tflock"]
    },
    {
      Sid      = "LockTheState"
      Effect   = "Allow"
      Action   = ["s3:DeleteObject", "s3:PutObject"]
      Resource = "${local.state_object}.tflock"
    },
    {
      Sid       = "KeyOfTheState"
      Effect    = "Allow"
      Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
      Resource  = var.state_kms_key_arn
      Condition = { StringEquals = { "kms:ViaService" = "s3.${local.region}.amazonaws.com" } }
    },
  ]

  policies = {
    push = [
      {
        # AWS offers no narrower form for the login; what may be pushed is the next statement
        Sid      = "RegistryLogin"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "PushOurImages"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload", "ecr:DescribeImages",
          "ecr:DescribeImageScanFindings", "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
        ]
        Resource = [for i in local.images : "arn:aws:ecr:${local.region}:${var.account_id}:repository/${var.name_prefix}/${i}"]
      },
    ]

    # A deployment is a `terraform apply` with new image digests: Terraform is the only owner of the running version, so nothing is
    # changed beside it. This role can therefore read what the plan role reads, write the state of its own environment and
    # change the four tasks and three services. Any other change in the plan ends in AccessDenied: a person applies that.
    deploy = concat(local.reads_no_data, [
      {
        Sid      = "WriteTheStateOfThisEnvironment"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = local.state_object
      },
      {
        Sid      = "NewVersionsOfOurTasks"
        Effect   = "Allow"
        Action   = ["ecs:RegisterTaskDefinition", "ecs:TagResource"]
        Resource = [for t in local.tasks : "${local.ecs}:task-definition/${var.name_prefix}-${t}:*"]
      },
      {
        Sid      = "ChangeOurServices"
        Effect   = "Allow"
        Action   = ["ecs:TagResource", "ecs:UpdateService"]
        Resource = [for s in local.services : "${local.ecs}:service/${var.name_prefix}/${var.name_prefix}-${s}"]
      },
      {
        Sid       = "RunTheMigration"
        Effect    = "Allow"
        Action    = ["ecs:RunTask"]
        Resource  = "${local.ecs}:task-definition/${var.name_prefix}-ops:*"
        Condition = { ArnEquals = { "ecs:cluster" = local.cluster } }
      },
      {
        # the number of a task does not say which task it is, so this covers all tasks of our cluster
        Sid      = "StopOurTasks"
        Effect   = "Allow"
        Action   = ["ecs:StopTask"]
        Resource = "${local.ecs}:task/${var.name_prefix}/*"
      },
      {
        Sid       = "GiveTheTasksTheirOwnRoles"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = flatten([for t in local.tasks : ["${local.iam_role}-${t}-start", "${local.iam_role}-${t}-task"]])
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
    ])

    # compares the files with the account and changes nothing
    plan = local.reads_no_data
  }
}

# AWS checks GitHub's certificate against its own list of authorities, so no thumbprint is written here.
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://${local.issuer}"
  client_id_list = ["sts.amazonaws.com"]
  tags           = var.tags
}

resource "aws_iam_role" "github" {
  for_each = local.refs

  name                 = "${var.name_prefix}-github-${each.key}"
  description          = "GitHub Actions, environment ${var.environment}: ${each.key}"
  max_session_duration = 3600
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = "arn:aws:iam::${var.account_id}:oidc-provider/${local.issuer}" }
      Condition = {
        StringEquals = {
          "${local.issuer}:aud"         = "sts.amazonaws.com"
          "${local.issuer}:sub"         = local.subject
          "${local.issuer}:environment" = var.environment
        }
        StringLike = { "${local.issuer}:ref" = each.value }
      }
    }]
  })

  depends_on = [aws_iam_openid_connect_provider.github]
}

resource "aws_iam_role_policy" "github" {
  for_each = local.refs

  name   = each.key
  role   = aws_iam_role.github[each.key].id
  policy = jsonencode({ Version = "2012-10-17", Statement = local.policies[each.key] })
}

resource "aws_iam_role_policy_attachment" "reads" {
  for_each = toset(["deploy", "plan"])

  role       = aws_iam_role.github[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

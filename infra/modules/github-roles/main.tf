# How GitHub Actions reaches this account (M15-D2, B3): no stored key, only a token of the running job, for at most an hour.
#
# A role is given only to a job that (1) belongs to this repository, by its number, (2) runs in the protected GitHub environment
# of this account, so a named person has approved it, (3) was started from the allowed ref, and (4) stands in the one workflow
# file of that role, taken from that ref.
#
# Pull requests: `pull_request` runs on refs/pull/<number>/merge, so (3) refuses it. `pull_request_target` and `workflow_run` run
# on the DEFAULT BRANCH and may call the workflow file of the plan role there, so neither (3) nor (4) refuses them. ONLY (2), the
# approval in the protected environment, does. No workflow with one of those two events may therefore call these files.
#
# GitHub promises the claim job_workflow_ref only for jobs of a reusable workflow, so each of the three files is one
# (`on: workflow_call`), called from this repository.
# Sources, read 2026-12-26: docs.github.com/en/actions/reference/security/oidc (form of `sub`, immutable since 2026-07-15;
# job_workflow_ref); docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows (GITHUB_REF);
# docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html (`ref`, `environment`, `job_workflow_ref`).

locals {
  issuer = "token.actions.githubusercontent.com"
  region = "ap-south-1"

  subject = "${var.github_subject_prefix}:environment:${var.environment}"
  refs = {
    push   = var.release_refs
    deploy = var.release_refs
    plan   = ["refs/heads/main"]
  }
  # one file per role (M15-B3 writes them), so a job that pushes images can never take the role that deploys
  workflow_files = { push = "release-push.yml", deploy = "release-deploy.yml", plan = "infra-plan.yml" }
  # repo:<owner>@<id>/<name>@<id>  ->  <owner>/<name>
  repository = replace(trimprefix(var.github_subject_prefix, "repo:"), "/@[0-9]+/", "")

  ecs      = "arn:aws:ecs:${local.region}:${var.account_id}"
  iam_role = "arn:aws:iam::${var.account_id}:role/${var.name_prefix}"
  cluster  = "${local.ecs}:cluster/${var.name_prefix}"
  # migrate, ops and bootstrap are missing on purpose: a person starts them. Whoever may start or register migrate can run any code as
  # the owner of the tables, who can switch off row security: a fixed command does not help, the environment can be replaced.
  services = ["api", "web", "worker"]
  images   = ["app", "web", "ops"]

  state_object = "arn:aws:s3:::${var.state_bucket_name}/${var.environment}/terraform.tfstate"

  # To compare, Terraform reads every resource. The AWS policy ReadOnlyAccess is attached below; what it would let a role read of
  # data is taken away here. No log of a task is readable either: the person who runs the migration reads its log.
  reads_no_data = [
    {
      Sid    = "NoData"
      Effect = "Deny"
      Action = [
        "logs:FilterLogEvents", "logs:GetLogEvents", "logs:GetLogRecord", "logs:GetQueryResults", "logs:StartLiveTail", "logs:StartQuery",
        "rds:DownloadDBLogFilePortion", "rds:DownloadCompleteDBLogFile", "secretsmanager:BatchGetSecretValue",
        "secretsmanager:GetSecretValue", "ssm:GetParameter*",
        # addresses of people. sns:GetSubscriptionAttributes is not here: Terraform reads every subscription with it, by its ARN
        "ses:GetSuppressedDestination", "ses:ListSuppressedDestinations", "sns:ListSubscriptions", "sns:ListSubscriptionsByTopic",
      ]
      Resource = "*"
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

  # A service gets only its own task. Terraform names the task in every change of the version; a change of a service without a new
  # version (its count, its network) is refused, and a person applies it.
  change_services = [for s in local.services : {
    Sid       = "ChangeOurService${title(s)}"
    Effect    = "Allow"
    Action    = ["ecs:UpdateService"]
    Resource  = "${local.ecs}:service/${var.name_prefix}/${var.name_prefix}-${s}"
    Condition = { ArnLike = { "ecs:task-definition" = "${local.ecs}:task-definition/${var.name_prefix}-${s}:*" } }
  }]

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
    # change the three services and their tasks. Any other change in the plan ends in AccessDenied: a person applies that.
    deploy = concat(local.reads_no_data, local.change_services, [
      {
        Sid      = "WriteTheStateOfThisEnvironment"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = local.state_object
      },
      {
        # Two AWS pages disagree on whether this action takes ARNs (both read 2026-12-26): yes in the Service Authorization
        # Reference (list_amazonelasticcontainerservice.html), no in the ECS guide (security_iam_id-based-policy-examples.html).
        # If the guide is right, AWS refuses the first deployment and nothing is opened: see it in the dry run.
        Sid      = "NewVersionsOfOurTasks"
        Effect   = "Allow"
        Action   = ["ecs:RegisterTaskDefinition", "ecs:TagResource"]
        Resource = [for t in local.services : "${local.ecs}:task-definition/${var.name_prefix}-${t}:*"]
      },
      {
        Sid      = "TagOurServices"
        Effect   = "Allow"
        Action   = ["ecs:TagResource"]
        Resource = [for s in local.services : "${local.ecs}:service/${var.name_prefix}/${var.name_prefix}-${s}"]
      },
      {
        # a shell in a running program would show its secrets
        Sid       = "NoShellInAProgram"
        Effect    = "Deny"
        Action    = ["ecs:UpdateService"]
        Resource  = "*"
        Condition = { Bool = { "ecs:enable-execute-command" = "true" } }
      },
      {
        Sid       = "GiveTheTasksTheirOwnRoles"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = flatten([for t in local.services : ["${local.iam_role}-${t}-start", "${local.iam_role}-${t}-task"]])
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
        StringLike = {
          "${local.issuer}:ref"              = each.value
          "${local.issuer}:job_workflow_ref" = [for r in each.value : "${local.repository}/.github/workflows/${local.workflow_files[each.key]}@${r}"]
        }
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

# Our own KMS keys (M15-D4). One key per kind of data, so that one can be closed without the others.
# Nobody uses a key directly: the policy lets this account use it only through the AWS service that holds the data
# (kms:ViaService), and only where an IAM policy of the role allows it as well.

locals {
  # the AWS services through which each key may be used
  services = {
    database = ["rds", "backup"]
    secrets  = ["secretsmanager", "rds"] # rds: the master password that RDS makes
    files    = ["s3"]
    logs     = ["sns", "logs"]
    registry = ["ecr"]
  }
  descriptions = {
    database = "database, its snapshots and backups"
    secrets  = "entries in Secrets Manager"
    files    = "files bucket"
    logs     = "log groups and the alarm topic"
    registry = "container images"
  }
  recovery_names = toset(["database", "secrets", "registry"])
  root           = "arn:aws:iam::${var.account_id}:root"

  # Managing a key: only this account, where IAM allows it. Not one action here reads or writes data.
  administration = {
    Sid       = "AccountManagesTheKey"
    Effect    = "Allow"
    Principal = { AWS = local.root }
    Action = [
      "kms:CancelKeyDeletion", "kms:CreateAlias", "kms:DeleteAlias", "kms:DescribeKey", "kms:DisableKey", "kms:EnableKey",
      "kms:EnableKeyRotation", "kms:GetKeyPolicy", "kms:GetKeyRotationStatus", "kms:ListAliases", "kms:ListGrants",
      "kms:ListKeyPolicies", "kms:ListKeyRotations", "kms:ListResourceTags", "kms:PutKeyPolicy", "kms:RetireGrant",
      "kms:RevokeGrant", "kms:RotateKeyOnDemand", "kms:ScheduleKeyDeletion", "kms:TagResource", "kms:UntagResource",
      "kms:UpdateAlias", "kms:UpdateKeyDescription",
    ]
    Resource = "*"
  }

  use = {
    for name, services in local.services : name => [
      {
        Sid       = "UseThroughTheServiceOnly"
        Effect    = "Allow"
        Principal = { AWS = local.root }
        Action    = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = flatten([for r in [var.region, var.recovery_region] : [for s in services : "${s}.${r}.amazonaws.com"]]) } }
      },
      {
        Sid       = "GrantsForTheServiceOnly"
        Effect    = "Allow"
        Principal = { AWS = local.root }
        Action    = ["kms:CreateGrant"]
        Resource  = "*"
        Condition = {
          StringEquals = { "kms:ViaService" = flatten([for r in [var.region, var.recovery_region] : [for s in services : "${s}.${r}.amazonaws.com"]]) }
          Bool         = { "kms:GrantIsForAWSResource" = "true" }
        }
      },
    ]
  }

  # CloudWatch writes the logs, and publishes an alarm to the encrypted topic, in its own name.
  logs_service = [
    {
      Sid       = "CloudWatchLogsOfThisAccount"
      Effect    = "Allow"
      Principal = { Service = "logs.${var.region}.amazonaws.com" }
      Action    = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
      Resource  = "*"
      Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:${var.region}:${var.account_id}:log-group:*" } }
    },
    {
      Sid       = "AlarmsOfThisAccount"
      Effect    = "Allow"
      Principal = { Service = "cloudwatch.amazonaws.com" }
      Action    = ["kms:Decrypt", "kms:GenerateDataKey*"]
      Resource  = "*"
      Condition = { StringEquals = { "aws:SourceAccount" = var.account_id } }
    },
    {
      # The message about a failed deployment. No condition: "Adding the aws:SourceAccount, aws:SourceArn ... is not supported for
      # EventBridge-to-encrypted topics" (docs.aws.amazon.com/sns/latest/dg/sns-key-management.html, read 2026-12-26).
      Sid       = "EventBridgeToTheAlarmTopic"
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
      Resource  = "*"
    },
  ]

  # AWS Backup, "Encryption for a backup copy to a different account": the key of an RDS database must be shared with the
  # account that receives the copy. The backup account can read the copies it makes; it cannot manage this key.
  backup_statements = [
    {
      Sid       = "BackupAccountSeesTheKey"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${var.backup_account_id}:root" }
      Action    = ["kms:DescribeKey"]
      Resource  = "*"
    },
    {
      Sid       = "BackupAccountCopiesThroughTheServiceOnly"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${var.backup_account_id}:root" }
      Action    = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
      Resource  = "*"
      Condition = { StringLike = { "kms:ViaService" = ["backup.*.amazonaws.com", "rds.*.amazonaws.com"] } }
    },
    {
      Sid       = "BackupAccountGrantsForTheServiceOnly"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${var.backup_account_id}:root" }
      Action    = ["kms:CreateGrant"]
      Resource  = "*"
      Condition = {
        StringLike = { "kms:ViaService" = ["backup.*.amazonaws.com", "rds.*.amazonaws.com"] }
        Bool       = { "kms:GrantIsForAWSResource" = "true" }
      }
    },
  ]

  # jsonencode per statement keeps statements of different shape in one list
  extra = {
    database = [for s in local.backup_statements : jsonencode(s) if var.backup_account_id != ""]
    logs     = [for s in local.logs_service : jsonencode(s)]
  }
  policies = {
    for name, statements in local.use : name => jsonencode({
      Version = "2012-10-17"
      Statement = concat(
        [local.administration],
        [for s in statements : s],
        [for s in lookup(local.extra, name, []) : jsondecode(s)],
      )
    })
  }
}

resource "aws_kms_key" "main" {
  for_each = local.services

  region                  = var.region
  description             = "${var.name_prefix}: ${local.descriptions[each.key]}"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = local.policies[each.key]
  tags                    = merge(var.tags, { Name = "${var.name_prefix}-${each.key}" })

  # a deleted key makes everything encrypted with it unreadable for ever
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "main" {
  for_each = local.services

  region        = var.region
  name          = "alias/${var.name_prefix}-${each.key}"
  target_key_id = aws_kms_key.main[each.key].key_id
}

# Hyderabad: a key works only in its own region, so the copies there need keys of their own.
resource "aws_kms_key" "recovery" {
  for_each = local.recovery_names

  region                  = var.recovery_region
  description             = "${var.name_prefix}: ${local.descriptions[each.key]} (copies)"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = local.policies[each.key]
  tags                    = merge(var.tags, { Name = "${var.name_prefix}-${each.key}" })

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "recovery" {
  for_each = local.recovery_names

  region        = var.recovery_region
  name          = "alias/${var.name_prefix}-${each.key}"
  target_key_id = aws_kms_key.recovery[each.key].key_id
}

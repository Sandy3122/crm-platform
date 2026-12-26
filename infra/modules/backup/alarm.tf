# In the backup account: a mail when somebody touches the lock, the vault or a key, also when AWS refused it. EventBridge gets these
# calls from CloudTrail, so the trail of the organization must cover this account and region (modules/organization).

locals {
  watched_calls = [
    "DeleteBackupVault",
    "DeleteBackupVaultAccessPolicy",
    "DeleteBackupVaultLockConfiguration",
    "DeleteRecoveryPoint",
    "DisableKey",
    "DisassociateRecoveryPoint",
    "PutBackupVaultAccessPolicy",
    "PutBackupVaultLockConfiguration",
    "PutKeyPolicy",
    "ScheduleKeyDeletion",
    "UpdateRecoveryPointLifecycle",
  ]
}

resource "aws_cloudwatch_event_rule" "guard" {
  count = local.is_source ? 0 : 1

  name        = "${var.name_prefix}-vault-guard"
  description = "Somebody touches the lock, the vault or its key"
  tags        = var.tags

  event_pattern = jsonencode({
    source      = ["aws.backup", "aws.kms"]
    detail-type = ["AWS API Call via CloudTrail"]
    detail      = { eventName = local.watched_calls }
  })
}

# A key of its own: with the key of the vault, disabling that key would also silence the alarm about it.
resource "aws_kms_key" "alarm" {
  count = local.is_source ? 0 : 1

  description             = "${var.name_prefix}: alarm topic of the vault"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = var.tags

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountManagesTheKey"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${split(":", coalesce(var.break_glass_role_arn, "::::"))[4]}:root" }
        Action = [
          "kms:CancelKeyDeletion", "kms:DescribeKey", "kms:DisableKey", "kms:EnableKey", "kms:EnableKeyRotation", "kms:GetKeyPolicy",
          "kms:GetKeyRotationStatus", "kms:ListGrants", "kms:ListKeyPolicies", "kms:ListResourceTags", "kms:PutKeyPolicy",
          "kms:ScheduleKeyDeletion", "kms:TagResource", "kms:UntagResource", "kms:UpdateKeyDescription",
        ]
        Resource = "*"
      },
      {
        Sid       = "EventBridgeWritesToTheTopic" # AWS supports no source condition here
        Effect    = "Allow"
        Principal = { Service = "events.amazonaws.com" }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey*"]
        Resource  = "*"
      },
    ]
  })
}

resource "aws_sns_topic" "guard" {
  count = local.is_source ? 0 : 1

  name              = "${var.name_prefix}-vault-guard"
  kms_master_key_id = aws_kms_key.alarm[0].arn
  tags              = var.tags
}

resource "aws_sns_topic_policy" "guard" {
  count = local.is_source ? 0 : 1

  arn = aws_sns_topic.guard[0].arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "OnlyTheGuardRulePublishes"
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.guard[0].arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.guard[0].arn } }
    }]
  })
}

resource "aws_cloudwatch_event_target" "guard" {
  count = local.is_source ? 0 : 1

  rule = aws_cloudwatch_event_rule.guard[0].name
  arn  = aws_sns_topic.guard[0].arn

  depends_on = [aws_sns_topic_policy.guard]
}

resource "aws_sns_topic_subscription" "guard" {
  for_each = local.is_source ? toset([]) : toset(var.alarm_emails)

  topic_arn = aws_sns_topic.guard[0].arn
  protocol  = "email"
  endpoint  = each.value
}

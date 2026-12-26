# Copies of the database outside its own server (M15-D10, PADR-058 B). One module, two sides:
#   source  in the account of the database: automated backups to Hyderabad (any moment of 35 days), and one snapshot a day into
#           the vault of the backup account
#   vault   in the backup account, Hyderabad: the locked vault
#
# What this module cannot do alone:
#   - The management account must switch cross-account backup on (aws_backup_global_settings, isCrossAccountBackupEnabled).
#   - An RDS snapshot stays encrypted with the key of the database until it is copied, and AWS Backup makes the copy with its
#     service role in the backup account. So the policy of the database key must let that account use it (keys: backup_account_id).

locals {
  is_source = var.side == "source"

  # The longest life of any copy: how long an erased person can remain in one (PADR-058 C).
  copy_retention_days = 35

  # AWS Backup removes expired copies as this role. Only the service itself can take it on.
  expiry_role_arn = local.is_source || var.break_glass_role_arn == null ? null : format(
    "arn:aws:iam::%s:role/aws-service-role/backup.amazonaws.com/AWSServiceRoleForBackup", split(":", var.break_glass_role_arn)[4]
  )
}

resource "aws_backup_vault" "this" {
  name        = "${var.name_prefix}-database"
  kms_key_arn = var.vault_kms_key_arn
  tags        = var.tags

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = !local.is_source || (var.database_instance_arn != null && var.database_kms_key_arn != null)
      error_message = "side = source needs database_instance_arn and database_kms_key_arn."
    }

    precondition {
      condition     = !local.is_source || var.environment != "production" || (var.destination_vault_arn != null && var.replica_kms_key_arn != null)
      error_message = "Production needs both copies: destination_vault_arn and replica_kms_key_arn."
    }

    precondition {
      condition     = local.is_source || (length(var.source_account_ids) > 0 && var.break_glass_role_arn != null && length(var.alarm_emails) > 0)
      error_message = "side = vault needs source_account_ids, break_glass_role_arn and alarm_emails."
    }
  }
}

# ---- source: automated backups to Hyderabad ----

resource "aws_db_instance_automated_backups_replication" "recovery" {
  count = local.is_source && var.replica_kms_key_arn != null ? 1 : 0

  region                 = var.recovery_region
  source_db_instance_arn = var.database_instance_arn
  kms_key_id             = var.replica_kms_key_arn
  retention_period       = local.copy_retention_days

  lifecycle {
    prevent_destroy = true
  }
}

# ---- source: the daily snapshot and its copy ----

data "aws_iam_policy_document" "assume" {
  count = local.is_source ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

# The RDS part of the AWS policy AWSBackupServiceRolePolicyForBackup, narrowed to this database. The AWS policy covers every service.
data "aws_iam_policy_document" "backup" {
  count = local.is_source ? 1 : 0

  # Reading only: these calls cannot be narrowed to one database.
  statement {
    sid       = "ReadDatabasesAndSnapshots"
    actions   = ["rds:DescribeDBInstances", "rds:DescribeDBSnapshots", "rds:ListTagsForResource", "tag:GetResources"]
    resources = ["*"]
  }

  statement {
    sid       = "MakeSnapshots"
    actions   = ["rds:AddTagsToResource", "rds:CopyDBSnapshot", "rds:CreateDBSnapshot"]
    resources = [var.database_instance_arn, "arn:aws:rds:*:*:snapshot:*"]
  }

  statement {
    sid       = "ShareAndExpireItsOwnSnapshots"
    actions   = ["rds:DeleteDBSnapshot", "rds:ModifyDBSnapshotAttribute"]
    resources = ["arn:aws:rds:*:*:snapshot:awsbackup:*"]
  }

  statement {
    sid       = "IntoOurVaultsOnly"
    actions   = ["backup:CopyIntoBackupVault", "backup:DescribeBackupVault"]
    resources = compact([aws_backup_vault.this.arn, var.destination_vault_arn])
  }

  # A recovery point of RDS is a snapshot, so its ARN does not name the vault.
  statement {
    sid       = "CopyOut"
    actions   = ["backup:CopyFromBackupVault"]
    resources = ["*"]
  }

  statement {
    sid       = "TagRecoveryPoints"
    actions   = ["backup:TagResource"]
    resources = ["arn:aws:backup:*:*:recovery-point:*"]

    condition {
      test     = "StringEquals"
      variable = "aws:PrincipalAccount"
      values   = ["$${aws:ResourceAccount}"]
    }
  }

  statement {
    sid       = "LookAtOurKeys"
    actions   = ["kms:DescribeKey"]
    resources = distinct(compact([var.database_kms_key_arn, var.vault_kms_key_arn]))
  }

  statement {
    sid       = "LetTheServiceUseOurKeys"
    actions   = ["kms:CreateGrant"]
    resources = distinct(compact([var.database_kms_key_arn, var.vault_kms_key_arn]))

    condition {
      test     = "Bool"
      variable = "kms:GrantIsForAWSResource"
      values   = ["true"]
    }
  }
}

resource "aws_iam_role" "backup" {
  count = local.is_source ? 1 : 0

  name               = "${var.name_prefix}-backup"
  description        = "AWS Backup: the daily snapshot of the database and its copy"
  assume_role_policy = data.aws_iam_policy_document.assume[0].json
  tags               = var.tags
}

resource "aws_iam_role_policy" "backup" {
  count = local.is_source ? 1 : 0

  name   = "database-snapshots"
  role   = aws_iam_role.backup[0].id
  policy = data.aws_iam_policy_document.backup[0].json
}

resource "aws_backup_plan" "daily" {
  count = local.is_source ? 1 : 0

  name = "${var.name_prefix}-database-daily"
  tags = var.tags

  rule {
    rule_name           = "daily-snapshot"
    target_vault_name   = aws_backup_vault.this.name
    schedule            = var.schedule
    start_window        = 60
    completion_window   = 480
    recovery_point_tags = var.tags

    # Never true: AWS Backup would take over the backup window of RDS (PADR-058 B).
    enable_continuous_backup = false

    lifecycle {
      delete_after = var.local_retention_days
    }

    dynamic "copy_action" {
      for_each = var.destination_vault_arn == null ? [] : [var.destination_vault_arn]

      content {
        destination_vault_arn = copy_action.value

        lifecycle {
          delete_after = local.copy_retention_days
        }
      }
    }
  }
}

resource "aws_backup_selection" "database" {
  count = local.is_source ? 1 : 0

  name         = "database"
  plan_id      = aws_backup_plan.daily[0].id
  iam_role_arn = aws_iam_role.backup[0].arn
  resources    = [var.database_instance_arn]

  depends_on = [aws_iam_role_policy.backup]
}

# ---- vault: only copies come in, and nothing leaves before its time ----

# Without changeable_for_days this is governance mode: people with the right can still take the lock away. With it, it would be
# compliance mode, which nobody can undo; that is the owner's decision at the production gate (PADR-058 B).
resource "aws_backup_vault_lock_configuration" "governance" {
  count = local.is_source ? 0 : 1

  backup_vault_name  = aws_backup_vault.this.name
  min_retention_days = local.copy_retention_days
  max_retention_days = local.copy_retention_days
}

data "aws_iam_policy_document" "vault" {
  count = local.is_source ? 0 : 1

  statement {
    sid       = "OnlyOurAccountsCopyIn"
    actions   = ["backup:CopyIntoBackupVault"]
    resources = ["*"] # in the policy of a vault: this vault

    principals {
      type        = "AWS"
      identifiers = [for id in var.source_account_ids : "arn:aws:iam::${id}:root"]
    }
  }

  # In governance mode an administrator could take the lock away. The policy of the vault is guarded too, or this statement could
  # simply be removed first.
  statement {
    sid    = "OnlyBreakGlassWeakensTheVault"
    effect = "Deny"
    actions = [
      "backup:DeleteBackupVault",
      "backup:DeleteBackupVaultAccessPolicy",
      "backup:DeleteBackupVaultLockConfiguration",
      "backup:DisassociateRecoveryPoint",
      "backup:PutBackupVaultAccessPolicy",
      "backup:PutBackupVaultLockConfiguration",
      "backup:UpdateRecoveryPointLifecycle",
    ]
    resources = ["*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = compact([var.break_glass_role_arn])
    }
  }

  # Without the exception for the service, copies could stay longer than 35 days (PADR-058 C).
  statement {
    sid       = "OnlyBreakGlassAndExpiryDeleteCopies"
    effect    = "Deny"
    actions   = ["backup:DeleteRecoveryPoint"]
    resources = ["*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = compact([var.break_glass_role_arn, local.expiry_role_arn])
    }
  }
}

resource "aws_backup_vault_policy" "vault" {
  count = local.is_source ? 0 : 1

  backup_vault_name = aws_backup_vault.this.name
  policy            = data.aws_iam_policy_document.vault[0].json

  depends_on = [aws_backup_vault_lock_configuration.governance] # the policy closes the lock settings
}

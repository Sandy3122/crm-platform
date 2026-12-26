# Plan only, with a made-up provider: no account, no credentials, no call to AWS.
mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

variables {
  name_prefix           = "crm-live"
  environment           = "production"
  side                  = "source"
  vault_kms_key_arn     = "arn:aws:kms:ap-south-1:111111111111:key/made-up-database"
  database_kms_key_arn  = "arn:aws:kms:ap-south-1:111111111111:key/made-up-database"
  database_instance_arn = "arn:aws:rds:ap-south-1:111111111111:db:crm-live-postgres"
  destination_vault_arn = "arn:aws:backup:ap-south-2:222222222222:backup-vault:crm-live-database"
  replica_kms_key_arn   = "arn:aws:kms:ap-south-2:111111111111:key/made-up-replica"
}

run "live_has_both_copies" {
  command = plan

  assert {
    condition = (
      aws_db_instance_automated_backups_replication.recovery[0].region == "ap-south-2" &&
      aws_db_instance_automated_backups_replication.recovery[0].retention_period == 35 &&
      aws_db_instance_automated_backups_replication.recovery[0].kms_key_id == var.replica_kms_key_arn
    )
    error_message = "Automated backups go to Hyderabad, 35 days, with our own key."
  }

  assert {
    condition = (
      one(one(aws_backup_plan.daily[0].rule).copy_action).destination_vault_arn == var.destination_vault_arn &&
      one(one(one(aws_backup_plan.daily[0].rule).copy_action).lifecycle).delete_after == 35
    )
    error_message = "The daily snapshot goes to the backup account for 35 days."
  }

  assert {
    condition     = !one(aws_backup_plan.daily[0].rule).enable_continuous_backup
    error_message = "Snapshots only: a continuous rule takes over the backups of RDS."
  }

  assert {
    condition     = toset(aws_backup_selection.database[0].resources) == toset([var.database_instance_arn])
    error_message = "The plan covers exactly our database."
  }

  assert {
    condition     = length(aws_backup_vault_lock_configuration.governance) == 0 && length(aws_backup_vault_policy.vault) == 0
    error_message = "Lock and vault policy belong to the backup account."
  }
}

run "live_without_backup_account_is_refused" {
  command = plan

  variables {
    destination_vault_arn = null
  }

  expect_failures = [aws_backup_vault.this]
}

run "live_without_hyderabad_is_refused" {
  command = plan

  variables {
    replica_kms_key_arn = null
  }

  expect_failures = [aws_backup_vault.this]
}

run "nonproduction_may_go_without_copies" {
  command = plan

  variables {
    environment           = "nonproduction"
    destination_vault_arn = null
    replica_kms_key_arn   = null
  }

  assert {
    condition     = length(aws_db_instance_automated_backups_replication.recovery) == 0 && length(one(aws_backup_plan.daily[0].rule).copy_action) == 0
    error_message = "No copy without a place for it."
  }
}

run "locked_vault_in_the_backup_account" {
  command = plan

  variables {
    side                  = "vault"
    vault_kms_key_arn     = "arn:aws:kms:ap-south-2:222222222222:key/made-up-backup"
    source_account_ids    = ["111111111111"]
    break_glass_role_arn  = "arn:aws:iam::222222222222:role/crm-break-glass"
    alarm_emails          = ["ops@example.com"]
    database_instance_arn = null
    database_kms_key_arn  = null
    destination_vault_arn = null
    replica_kms_key_arn   = null
  }

  assert {
    condition = (
      aws_backup_vault_lock_configuration.governance[0].min_retention_days == 35 &&
      aws_backup_vault_lock_configuration.governance[0].max_retention_days == 35
    )
    error_message = "Every copy stays exactly 35 days."
  }

  assert {
    condition     = aws_backup_vault_lock_configuration.governance[0].changeable_for_days == null
    error_message = "Governance mode only: compliance mode can never be undone."
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.vault[0].statement : s if s.effect != "Deny"]).actions) == toset(["backup:CopyIntoBackupVault"]) &&
      toset(one(one([for s in data.aws_iam_policy_document.vault[0].statement : s if s.effect != "Deny"]).principals).identifiers) == toset(["arn:aws:iam::111111111111:root"])
    )
    error_message = "Only the named accounts may copy in, and do nothing else."
  }

  # Removing a copy, the lock or this policy is refused to everybody but the break-glass role.
  assert {
    condition = alltrue([
      for action in [
        "backup:DeleteRecoveryPoint", "backup:UpdateRecoveryPointLifecycle", "backup:DeleteBackupVaultLockConfiguration",
        "backup:PutBackupVaultLockConfiguration", "backup:PutBackupVaultAccessPolicy", "backup:DeleteBackupVaultAccessPolicy",
        ] : anytrue([
          for s in data.aws_iam_policy_document.vault[0].statement :
          contains(s.actions, action) && one(s.principals).identifiers == toset(["*"]) && one(s.condition).test == "ArnNotEquals" &&
          one(s.condition).variable == "aws:PrincipalArn" && contains(one(s.condition).values, "arn:aws:iam::222222222222:role/crm-break-glass")
          if s.effect == "Deny"
      ])
    ])
    error_message = "An administrator of the backup account can weaken the vault."
  }

  # The service role may delete (expired copies), and do nothing else of the guarded calls.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.vault[0].statement :
      length(one(s.condition).values) == (contains(s.actions, "backup:DeleteRecoveryPoint") ? 2 : 1) if s.effect == "Deny"
      ]) && anytrue([
      for s in data.aws_iam_policy_document.vault[0].statement :
      contains(one(s.condition).values, "arn:aws:iam::222222222222:role/aws-service-role/backup.amazonaws.com/AWSServiceRoleForBackup")
      if s.effect == "Deny" && toset(s.actions) == toset(["backup:DeleteRecoveryPoint"])
    ])
    error_message = "Expired copies must go after 35 days, and only they."
  }

  assert {
    condition = length(setsubtract(
      ["DeleteBackupVaultLockConfiguration", "PutBackupVaultLockConfiguration", "PutBackupVaultAccessPolicy", "ScheduleKeyDeletion", "DisableKey", "PutKeyPolicy"],
      jsondecode(aws_cloudwatch_event_rule.guard[0].event_pattern).detail.eventName
    )) == 0 && length(aws_cloudwatch_event_target.guard) == 1 && length(aws_sns_topic_subscription.guard) == 1
    error_message = "A change of the lock or a key must be told to a person."
  }

  assert {
    condition     = length(aws_backup_plan.daily) == 0 && length(aws_iam_role.backup) == 0
    error_message = "The backup account runs no plan."
  }
}

# `terraform test` cannot try prevent_destroy, so this reads the file.
run "hyderabad_copy_is_not_deleted_by_accident" {
  command = plan

  assert {
    condition     = length(aws_db_instance_automated_backups_replication.recovery) == 1 && can(regex("\"recovery\" \\{[^}]*prevent_destroy = true", file("main.tf")))
    error_message = "The Hyderabad copy has lost prevent_destroy."
  }
}

run "vault_without_break_glass_or_alarm_is_refused" {
  command = plan

  variables {
    side               = "vault"
    source_account_ids = ["111111111111"]
  }

  expect_failures = [aws_backup_vault.this]
}

run "vault_without_named_accounts_is_refused" {
  command = plan

  variables {
    side                 = "vault"
    break_glass_role_arn = "arn:aws:iam::222222222222:role/crm-break-glass"
    alarm_emails         = ["ops@example.com"]
  }

  expect_failures = [aws_backup_vault.this]
}

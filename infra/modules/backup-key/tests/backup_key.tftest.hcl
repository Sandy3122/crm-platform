mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "ap-south-2" }
  }
}

variables {
  name_prefix = "crm-live"
  account_id  = "333333333333"

  break_glass_role_arn = "arn:aws:iam::333333333333:role/crm-break-glass"
}

run "only_the_backup_account_uses_the_key" {
  command = plan

  assert {
    condition     = alltrue([for s in jsondecode(aws_kms_key.vault.policy).Statement : s.Principal.AWS == "arn:aws:iam::333333333333:root" if s.Effect == "Allow"])
    error_message = "Another account, or a service in its own name, may use the key of the vault."
  }
  assert {
    condition     = aws_kms_key.vault.deletion_window_in_days == 30 && aws_kms_key.vault.enable_key_rotation
    error_message = "The key can be deleted fast or never changes."
  }
}

run "only_break_glass_ends_the_key" {
  command = plan

  assert {
    condition = one([
      for s in jsondecode(aws_kms_key.vault.policy).Statement :
      toset(s.Action) == toset(["kms:DisableKey", "kms:PutKeyPolicy", "kms:ScheduleKeyDeletion"]) &&
      s.Principal.AWS == "*" && s.Resource == "*" &&
      s.Condition.ArnNotEquals["aws:PrincipalArn"] == "arn:aws:iam::333333333333:role/crm-break-glass"
      if s.Effect == "Deny"
    ])
    error_message = "Somebody else than the break-glass role can delete, disable or re-policy the key."
  }
}

run "a_wildcard_role_is_refused" {
  command = plan

  variables {
    break_glass_role_arn = "arn:aws:iam::333333333333:role/*"
  }

  expect_failures = [var.break_glass_role_arn]
}

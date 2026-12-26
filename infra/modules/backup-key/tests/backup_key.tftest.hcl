mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "ap-south-2" }
  }
}

variables {
  name_prefix = "crm-live"
  account_id  = "333333333333"
}

run "only_the_backup_account_uses_the_key" {
  command = plan

  assert {
    condition     = alltrue([for s in jsondecode(aws_kms_key.vault.policy).Statement : s.Principal == { AWS = "arn:aws:iam::333333333333:root" }])
    error_message = "Another account, or a service in its own name, may use the key of the vault."
  }
  assert {
    condition     = aws_kms_key.vault.deletion_window_in_days == 30 && aws_kms_key.vault.enable_key_rotation
    error_message = "The key can be deleted fast or never changes."
  }
}

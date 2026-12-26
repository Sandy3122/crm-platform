mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "222222222222" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

variables {
  account_id              = "222222222222"
  domain_name             = "app.example.com"
  mail_domain             = "example.com"
  sender_address          = "no-reply@example.com"
  operator_issuers        = "https://operators.example.com"
  alarm_email_addresses   = ["owner@example.com"]
  database_instance_class = "db.t4g.medium"
  service_token_key_id    = "key-1"
  backup_account_id       = "333333333333"
  backup_vault_arn        = "arn:aws:backup:ap-south-2:333333333333:backup-vault:crm-live-database"
}

run "first_apply_without_programs" {
  command = plan
}

run "programs_running" {
  command = plan
  variables {
    certificate_validated  = true
    services_enabled       = true
    bootstrap_image_digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333"
    image_digests = {
      app = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
      web = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
      ops = "sha256:3333333333333333333333333333333333333333333333333333333333333333"
    }
  }
}

run "programs_before_the_certificate_are_refused" {
  command = plan
  variables {
    services_enabled       = true
    bootstrap_image_digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333"
  }
  expect_failures = [var.services_enabled]
}

run "production_without_a_backup_account_is_refused" {
  command = plan
  variables {
    backup_vault_arn = null
  }
  expect_failures = [var.backup_vault_arn]
}

run "production_has_a_second_zone_and_copies" {
  command = plan

  assert {
    condition     = local.database_multi_az && local.database_copies && !local.database_auto_minor_upgrade && local.api_count >= 2
    error_message = "Production needs a second database zone, both copies and two copies of the API."
  }
}

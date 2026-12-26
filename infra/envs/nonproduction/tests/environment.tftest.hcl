mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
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
  account_id              = "111111111111"
  domain_name             = "staging.example.com"
  mail_domain             = "example.com"
  sender_address          = "no-reply@example.com"
  operator_issuers        = "https://operators.example.com"
  alarm_email_addresses   = ["owner@example.com"]
  database_instance_class = "db.t4g.medium"
  service_token_key_id    = "key-1"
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

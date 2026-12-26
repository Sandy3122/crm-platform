mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }
}

override_resource {
  target          = aws_sesv2_email_identity.this
  override_during = plan
  values = {
    arn = "arn:aws:ses:ap-south-1:111111111111:identity/mail.example.com"
    dkim_signing_attributes = {
      tokens = ["one", "two", "three"]
    }
  }
}

override_resource {
  target          = aws_sesv2_configuration_set.this
  override_during = plan
  values          = { arn = "arn:aws:ses:ap-south-1:111111111111:configuration-set/crm-test-mail" }
}

variables {
  name_prefix    = "crm-test"
  environment    = "nonproduction"
  mail_domain    = "mail.example.com"
  sender_address = "no-reply@mail.example.com"
  key_arns       = { secrets = "arn:aws:kms:ap-south-1:111111111111:key/secrets" }
}

run "the_user_can_only_send_as_our_sender" {
  command = plan

  assert {
    condition = alltrue([for s in jsondecode(aws_iam_group_policy.smtp.policy).Statement : (
      s.Action == "ses:SendRawEmail" &&
      !contains(flatten([s.Resource]), "*") &&
      s.Condition.StringEquals["ses:FromAddress"] == "no-reply@mail.example.com"
    )])
    error_message = "The SMTP user may do nothing but send, as our sender only."
  }
}

run "mail_is_encrypted_and_the_secret_is_kept" {
  command = plan

  assert {
    condition     = aws_sesv2_configuration_set.this.delivery_options[0].tls_policy == "REQUIRE"
    error_message = "Mail is not delivered without TLS."
  }
  assert {
    condition     = aws_secretsmanager_secret.smtp.kms_key_id == var.key_arns.secrets && aws_secretsmanager_secret.smtp.recovery_window_in_days == 30
    error_message = "The SMTP secret is encrypted with our key and can be brought back for 30 days."
  }
}

run "records_for_the_dns" {
  command = plan

  assert {
    condition     = length(output.dns_records) == 6 && output.dns_records[0].value == "one.dkim.amazonses.com"
    error_message = "Three DKIM records, MX, SPF and DMARC."
  }
  assert {
    condition     = output.smtp_host == "email-smtp.ap-south-1.amazonaws.com"
    error_message = "Mail goes through Mumbai."
  }
}

run "a_sender_of_another_domain_is_refused" {
  command = plan

  variables {
    sender_address = "no-reply@other.example.com"
  }

  expect_failures = [var.sender_address]
}

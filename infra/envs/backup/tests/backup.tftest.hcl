mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-south-2" }
  }
}

variables {
  account_id            = "333333333333"
  production_account_id = "222222222222"
  break_glass_role_arn  = "arn:aws:iam::333333333333:role/crm-break-glass"
  alarm_emails          = ["owner@example.com"]
}

run "the_vault_can_be_planned" {
  command = plan
}

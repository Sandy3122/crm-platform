mock_provider "aws" {}

variables {
  account_id            = "111111111111"
  name_prefix           = "crm-np"
  monthly_limit_usd     = 100
  budget_alert_emails   = ["owner@example.com"]
  github_subject_prefix = "repo:example-owner@123/example-repo@456"
}

run "an_account_with_programs" {
  command = plan

  assert {
    condition     = keys(module.github_roles) == ["crm-np"]
    error_message = "GitHub cannot reach the non-production account."
  }
}

run "github_never_reaches_the_backup_account" {
  command = plan
  variables {
    account_id  = "333333333333"
    name_prefix = "crm-bak"
  }

  assert {
    condition     = length(module.github_roles) == 0
    error_message = "GitHub got a role in the backup account."
  }
}

mock_provider "aws" {}

variables {
  name_prefix       = "crm-np"
  monthly_limit_usd = 100
  alert_emails      = ["owner@example.com"]
}

run "somebody_is_told_before_the_limit" {
  command = plan

  assert {
    condition = anytrue([
      for n in aws_budgets_budget.month.notification : n.threshold < 100 && n.notification_type == "ACTUAL" && length(n.subscriber_email_addresses) > 0
    ])
    error_message = "Nobody is told before the limit is reached."
  }
}

run "no_address_is_refused" {
  command = plan
  variables {
    alert_emails = []
  }
  expect_failures = [var.alert_emails]
}

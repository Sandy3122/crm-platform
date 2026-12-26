mock_provider "aws" {}

variables {
  management_account_id = "000000000000"
  account_ids           = { nonproduction = "111111111111", production = "222222222222", backup = "333333333333" }
}

run "region_rule_starts_in_nonproduction" {
  command = plan

  assert {
    condition     = output.region_rule_on == toset(["nonproduction"])
    error_message = "The region rule must be tried in non-production first."
  }
}

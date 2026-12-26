mock_provider "aws" {}

variables {
  name_prefix           = "crm-org"
  management_account_id = "000000000000"
  account_ids           = { nonproduction = "111111111111", production = "222222222222", backup = "333333333333" }
}

run "only_two_regions_and_the_named_exceptions" {
  command = plan

  assert {
    condition     = jsondecode(aws_organizations_policy.regions.content).Statement[0].Condition.StringNotEquals["aws:RequestedRegion"] == ["ap-south-1", "ap-south-2"]
    error_message = "The region rule allows another region."
  }
  # nothing that holds customer data may be an exception
  assert {
    condition = alltrue([
      for a in jsondecode(aws_organizations_policy.regions.content).Statement[0].NotAction :
      !contains(["*", "s3:*", "rds:*", "ec2:*", "ecs:*", "ecr:*", "secretsmanager:*", "kms:*", "logs:*", "backup:*", "bedrock:*", "ses:*"], a)
    ])
    error_message = "A service that holds data is an exception of the region rule."
  }
  assert {
    condition     = length(aws_organizations_policy.regions.content) <= 10240 && length(aws_organizations_policy.base.content) <= 10240
    error_message = "A rule is longer than AWS accepts."
  }
}

run "region_rule_starts_in_nonproduction" {
  command = plan

  assert {
    condition     = keys(aws_organizations_policy_attachment.regions) == ["nonproduction"] && length(aws_organizations_policy_attachment.base) == 3
    error_message = "The region rule must be tried in non-production first; the base rule holds everywhere."
  }
}

run "nobody_leaves_or_stops_the_trail" {
  command = plan

  assert {
    condition = alltrue([
      for a in ["organizations:LeaveOrganization", "cloudtrail:StopLogging", "cloudtrail:DeleteTrail", "iam:CreateAccessKey"] :
      strcontains(aws_organizations_policy.base.content, a)
    ])
    error_message = "The base rule misses a refusal."
  }
  assert {
    condition     = aws_cloudtrail.this.is_organization_trail && aws_cloudtrail.this.is_multi_region_trail && aws_cloudtrail.this.enable_log_file_validation
    error_message = "The trail does not cover every account and region, or can be changed unseen."
  }
  assert {
    condition     = contains(aws_organizations_organization.this.aws_service_access_principals, "sso.amazonaws.com")
    error_message = "This would switch the sign-ins of all people off."
  }
}

run "one_account_for_two_is_refused" {
  command = plan
  variables {
    account_ids = { nonproduction = "111111111111", production = "111111111111", backup = "333333333333" }
  }
  expect_failures = [var.account_ids]
}

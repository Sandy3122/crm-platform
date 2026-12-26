mock_provider "aws" {}

variables {
  name_prefix           = "crm-org"
  management_account_id = "000000000000"
  account_ids           = { nonproduction = "111111111111", production = "222222222222", backup = "333333333333" }
  smtp_user_names       = { nonproduction = "crm-np-smtp", production = "crm-live-smtp" }
  break_glass_role_arn  = "arn:aws:iam::333333333333:role/crm-break-glass"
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
    condition     = length(aws_organizations_policy.regions.content) <= 10240 && length(aws_organizations_policy.base.content) <= 10240 && length(aws_organizations_policy.backup.content) <= 10240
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

run "the_mail_user_is_the_only_one_with_a_key_and_only_sends" {
  command = plan

  assert {
    condition = toset(one([
      for s in jsondecode(aws_organizations_policy.base.content).Statement : s.NotResource if s.Sid == "NoLongLivedKeys"
    ])) == toset(["arn:aws:iam::111111111111:user/crm-np-smtp", "arn:aws:iam::222222222222:user/crm-live-smtp"])
    error_message = "Somebody else than the two mail users can get a long-lived key."
  }
  assert {
    condition = one([
      for s in jsondecode(aws_organizations_policy.base.content).Statement :
      join(",", s.NotAction) == "ses:SendRawEmail" && length(s.Condition.ArnEquals["aws:PrincipalArn"]) == 2 if s.Sid == "TheMailUserOnlySendsMail"
    ])
    error_message = "The mail user could do more than send mail."
  }
  assert {
    condition = alltrue([
      for a in ["iam:AttachUserPolicy", "iam:PutUserPolicy", "iam:AddUserToGroup"] : strcontains(aws_organizations_policy.base.content, a)
    ])
    error_message = "Further rights can be given to a user."
  }
}

run "only_break_glass_loses_the_copies" {
  command = plan

  assert {
    condition     = aws_organizations_policy_attachment.backup.target_id == "333333333333"
    error_message = "The rule does not stand on the backup account."
  }
  assert {
    condition = one([
      for s in jsondecode(aws_organizations_policy.backup.content).Statement :
      s.Effect == "Deny" && s.Resource == "*" && s.Condition.ArnNotEquals["aws:PrincipalArn"] == var.break_glass_role_arn
      && length(setsubtract([
        "backup:DeleteRecoveryPoint", "backup:UpdateRecoveryPointLifecycle", "backup:DeleteBackupVaultLockConfiguration",
        "backup:PutBackupVaultLockConfiguration", "kms:ScheduleKeyDeletion", "kms:DisableKey", "kms:PutKeyPolicy",
      ], s.Action)) == 0
      if s.Sid == "OnlyBreakGlassTouchesTheCopies"
    ])
    error_message = "An administrator of the backup account can lose the copies."
  }
  assert {
    condition = one([
      for s in jsondecode(aws_organizations_policy.backup.content).Statement :
      s.Effect == "Deny" && s.Resource == var.break_glass_role_arn && s.Condition.ArnNotEquals["aws:PrincipalArn"] == var.break_glass_role_arn
      && length(setsubtract(["iam:UpdateAssumeRolePolicy", "iam:AttachRolePolicy", "iam:PutRolePolicy", "iam:DeleteRole"], s.Action)) == 0
      if s.Sid == "NobodyElseChangesBreakGlass"
    ])
    error_message = "An administrator of the backup account can take the break-glass role over."
  }
}

run "break_glass_of_another_account_is_refused" {
  command = plan
  variables {
    break_glass_role_arn = "arn:aws:iam::222222222222:role/crm-break-glass"
  }
  expect_failures = [var.break_glass_role_arn]
}

run "one_account_for_two_is_refused" {
  command = plan
  variables {
    account_ids = { nonproduction = "111111111111", production = "111111111111", backup = "333333333333" }
  }
  expect_failures = [var.account_ids]
}

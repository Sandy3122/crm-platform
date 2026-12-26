# The rules above every account (M15-D2, PADR-055 D). Applied in the main account.
# The organization and the accounts are made by hand (owner list, items 2 and 3) and the organization is then imported: README.

locals {
  regions = ["ap-south-1", "ap-south-2"]

  # Services that have one address for the whole world, mostly in us-east-1. Without an exception the region rule stops them.
  # The list is the part we need of the AWS example "Deny access to AWS based on the requested AWS Region"
  # (docs.aws.amazon.com/controltower/latest/controlreference/primary-region-deny-policy.html, read 2026-12-26).
  # Left out on purpose, although AWS names them: kms, acm, wafv2, config, cloudfront (we use them in our regions, or not at all).
  global_actions = [
    "account:*",                      # contact data, switching a region on
    "aws-portal:*",                   # bills
    "billing:*",                      # bills
    "budgets:*",                      # the monthly budget
    "ce:*",                           # costs
    "cloudtrail:LookupEvents",        # the events of the global services are shown in us-east-1
    "consolidatedbilling:*",          # bills
    "freetier:*",                     # bills
    "health:*",                       # AWS's own messages about faults
    "iam:*",                          # roles
    "organizations:*",                # reading the organization; leaving it is refused below
    "payments:*",                     # bills
    "pricing:*",                      # prices
    "route53:*",                      # DNS, should it be here one day
    "s3:GetAccountPublicAccessBlock", # the console asks in another region
    "s3:ListAllMyBuckets",            # one list for the whole world
    "s3:PutAccountPublicAccessBlock",
    "sts:*",     # the global sign-in address
    "support:*", # support cases
    "tax:*",     # bills
    "trustedadvisor:*",
  ]

  region_rule = {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "OnlyMumbaiAndHyderabad"
      Effect    = "Deny"
      NotAction = local.global_actions
      Resource  = "*"
      # a request without a region of its own (for example Bedrock's global profiles, "unspecified") is refused as well
      Condition = { StringNotEquals = { "aws:RequestedRegion" = local.regions } }
    }]
  }

  # The user that sends mail (modules/mail): the only one in the organization that may have a long-lived key.
  smtp_users  = [for name, user in var.smtp_user_names : "arn:aws:iam::${var.account_ids[name]}:user/${user}"]
  smtp_groups = [for name, user in var.smtp_user_names : "arn:aws:iam::${var.account_ids[name]}:group/${user}"]

  # In the backup account an administrator is not enough to lose the copies. The vault and its key say the same in their own policies
  # (modules/backup, backup-key); this rule stands outside the account. It does not bind the service-linked role with which AWS
  # Backup removes expired copies (docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps.html, read 2026-12-26).
  backup_rule = {
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "OnlyBreakGlassTouchesTheCopies"
        Effect = "Deny"
        Action = [
          "backup:DeleteBackupVault", "backup:DeleteBackupVaultAccessPolicy", "backup:DeleteBackupVaultLockConfiguration",
          "backup:DeleteRecoveryPoint", "backup:DisassociateRecoveryPoint", "backup:DisassociateRecoveryPointFromParent",
          "backup:PutBackupVaultAccessPolicy", "backup:PutBackupVaultLockConfiguration", "backup:UpdateRecoveryPointLifecycle",
          "kms:DisableKey", "kms:PutKeyPolicy", "kms:ScheduleKeyDeletion",
        ]
        Resource  = "*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.break_glass_role_arn } }
      },
      {
        # Or an administrator would open the role for themselves, or delete it and make it again. The role must therefore be
        # complete before this rule is applied.
        Sid    = "NobodyElseChangesBreakGlass"
        Effect = "Deny"
        Action = [
          "iam:AttachRolePolicy", "iam:DeleteRole", "iam:DeleteRolePermissionsBoundary", "iam:DeleteRolePolicy", "iam:DetachRolePolicy",
          "iam:PutRolePermissionsBoundary", "iam:PutRolePolicy", "iam:UpdateAssumeRolePolicy", "iam:UpdateRole",
        ]
        Resource  = var.break_glass_role_arn
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = var.break_glass_role_arn } }
      },
    ]
  }

  base_rule = {
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "StayInTheOrganization"
        Effect   = "Deny"
        Action   = ["organizations:LeaveOrganization"]
        Resource = "*"
      },
      {
        Sid      = "KeepTheAuditTrail"
        Effect   = "Deny"
        Action   = ["cloudtrail:DeleteTrail", "cloudtrail:PutEventSelectors", "cloudtrail:StopLogging", "cloudtrail:UpdateTrail"]
        Resource = "*"
      },
      {
        Sid       = "NoWorkAsRoot"
        Effect    = "Deny"
        Action    = "*"
        Resource  = "*"
        Condition = { ArnLike = { "aws:PrincipalArn" = "arn:aws:iam::*:root" } }
      },
      {
        # GitHub and people come with short-lived roles. The one exception is the user that may only send mail (modules/mail).
        Sid         = "NoLongLivedKeys"
        Effect      = "Deny"
        Action      = ["iam:CreateAccessKey"]
        NotResource = local.smtp_users
      },
      {
        # holds whatever policy or group somebody gives that user
        Sid       = "TheMailUserOnlySendsMail"
        Effect    = "Deny"
        NotAction = ["ses:SendRawEmail"]
        Resource  = "*"
        Condition = { ArnEquals = { "aws:PrincipalArn" = local.smtp_users } }
      },
      {
        Sid      = "NoPolicyOnAUser"
        Effect   = "Deny"
        Action   = ["iam:AttachUserPolicy", "iam:PutUserPolicy"]
        Resource = "*"
      },
      {
        Sid         = "NoGroupButTheOneOfTheMailUser"
        Effect      = "Deny"
        Action      = ["iam:AddUserToGroup"]
        NotResource = local.smtp_groups
      },
      {
        Sid      = "NoPasswordUsers"
        Effect   = "Deny"
        Action   = ["iam:CreateLoginProfile"]
        Resource = "*"
      },
    ]
  }

  trail_name   = "${var.name_prefix}-trail"
  trail_arn    = "arn:aws:cloudtrail:ap-south-1:${var.management_account_id}:trail/${local.trail_name}"
  trail_bucket = "${var.name_prefix}-trail-${var.management_account_id}"
}

resource "aws_organizations_organization" "this" {
  feature_set          = "ALL"
  enabled_policy_types = ["SERVICE_CONTROL_POLICY"]
  # what is missing here is switched off: IAM Identity Center (sso) carries the sign-ins of all people
  aws_service_access_principals = ["backup.amazonaws.com", "cloudtrail.amazonaws.com", "sso.amazonaws.com"]

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_organizations_policy" "base" {
  name        = "${var.name_prefix}-base"
  description = "Stay in the organization, keep the audit trail, no root, no long-lived keys"
  type        = "SERVICE_CONTROL_POLICY"
  content     = jsonencode(local.base_rule)
  tags        = var.tags

  depends_on = [aws_organizations_organization.this]
}

resource "aws_organizations_policy" "regions" {
  name        = "${var.name_prefix}-regions"
  description = "Only Mumbai and Hyderabad, but for the services that have no region"
  type        = "SERVICE_CONTROL_POLICY"
  content     = jsonencode(local.region_rule)
  tags        = var.tags

  depends_on = [aws_organizations_organization.this]
}

resource "aws_organizations_policy" "backup" {
  name        = "${var.name_prefix}-backup"
  description = "Nobody but the break-glass role removes copies, the lock of the vault or its key"
  type        = "SERVICE_CONTROL_POLICY"
  content     = jsonencode(local.backup_rule)
  tags        = var.tags

  depends_on = [aws_organizations_organization.this]
}

resource "aws_organizations_policy_attachment" "backup" {
  policy_id = aws_organizations_policy.backup.id
  target_id = var.account_ids.backup
}

resource "aws_organizations_policy_attachment" "base" {
  for_each = var.account_ids

  policy_id = aws_organizations_policy.base.id
  target_id = each.value
}

resource "aws_organizations_policy_attachment" "regions" {
  for_each = { for name, id in var.account_ids : name => id if contains(var.region_rule_on, name) }

  policy_id = aws_organizations_policy.regions.id
  target_id = each.value
}

# Copies of backups from one account into another need this switch in the main account (modules/backup).
resource "aws_backup_global_settings" "this" {
  global_settings = {
    isCrossAccountBackupEnabled = "true"
  }

  depends_on = [aws_organizations_organization.this]
}

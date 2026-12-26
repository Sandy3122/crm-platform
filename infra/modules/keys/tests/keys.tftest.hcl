mock_provider "aws" {}

variables {
  name_prefix = "crm-np"
  environment = "nonproduction"
  account_id  = "111111111111"
}

run "every_key_is_kept_and_turned" {
  command = plan

  assert {
    condition     = length(aws_kms_key.main) == 5 && length(aws_kms_key.recovery) == 3
    error_message = "Five keys in Mumbai, three in Hyderabad."
  }
  assert {
    condition     = alltrue([for k in concat(values(aws_kms_key.main), values(aws_kms_key.recovery)) : k.enable_key_rotation && k.deletion_window_in_days == 30])
    error_message = "A key does not rotate or can be deleted fast."
  }
  assert {
    condition     = alltrue([for k in values(aws_kms_key.recovery) : k.region == "ap-south-2"])
    error_message = "A key of the copies is not in Hyderabad."
  }
}

run "nobody_uses_a_key_around_the_service" {
  command = plan

  # every statement that can read or write data names a service principal or carries kms:ViaService
  assert {
    condition = alltrue(flatten([
      for k in concat(values(aws_kms_key.main), values(aws_kms_key.recovery)) : [
        for s in jsondecode(k.policy).Statement :
        can(s.Principal.Service) || can(s.Condition.StringEquals["kms:ViaService"]) || can(s.Condition.StringLike["kms:ViaService"])
        if anytrue([for a in s.Action : length(regexall("Decrypt|Encrypt|GenerateDataKey|CreateGrant", a)) > 0])
      ]
    ]))
    error_message = "A key can be used without going through its AWS service."
  }
  assert {
    condition     = alltrue([for k in values(aws_kms_key.main) : !strcontains(k.policy, "kms:*") && !strcontains(k.policy, "\"AWS\":\"*\"")])
    error_message = "A key policy allows everything or everybody."
  }
}

run "no_other_account_without_a_backup_account" {
  command = plan

  assert {
    condition     = !strcontains(aws_kms_key.main["database"].policy, "222222222222")
    error_message = "Another account may use the database key."
  }
}

run "backup_account_reaches_the_database_key_only" {
  command = plan
  variables {
    backup_account_id = "222222222222"
  }

  assert {
    condition     = strcontains(aws_kms_key.main["database"].policy, "arn:aws:iam::222222222222:root")
    error_message = "The backup account cannot copy the snapshots."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_kms_key.main["database"].policy).Statement : can(s.Condition.StringLike["kms:ViaService"])
      if can(regex("222222222222", s.Principal.AWS)) && s.Action != ["kms:DescribeKey"]
    ])
    error_message = "The backup account can use our key around the backup service."
  }
  assert {
    condition     = alltrue([for n in ["secrets", "files", "logs", "registry"] : !strcontains(aws_kms_key.main[n].policy, "222222222222")])
    error_message = "The backup account may use a key other than the one of the database."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_kms_key.main["database"].policy).Statement :
      !anytrue([for a in s.Action : length(regexall("Put|Schedule|Disable|Revoke", a)) > 0])
      if can(regex("222222222222", s.Principal.AWS))
    ])
    error_message = "The backup account can manage our key."
  }
}

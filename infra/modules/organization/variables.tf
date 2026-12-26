variable "name_prefix" {
  description = "Short prefix of every name in the main account, for example crm-org."
  type        = string
}

variable "management_account_id" {
  description = "The main account. It pays and runs no program. Organization rules do not bind it."
  type        = string
}

variable "account_ids" {
  description = "The three member accounts."
  type        = object({ nonproduction = string, production = string, backup = string })

  validation {
    condition     = length(distinct(values(var.account_ids))) == 3
    error_message = "Production, non-production and backup are three different accounts."
  }
}

variable "region_rule_on" {
  description = "Where the region rule holds. Non-production first (M15-D2); production and backup after it was tried there."
  type        = set(string)
  default     = ["nonproduction"]

  validation {
    condition     = length(setsubtract(var.region_rule_on, ["nonproduction", "production", "backup"])) == 0
    error_message = "region_rule_on names nonproduction, production or backup."
  }
}

variable "trail_days" {
  description = "How long the audit trail is kept."
  type        = number
  default     = 400

  validation {
    condition     = var.trail_days >= 365
    error_message = "Keep the audit trail for a year at least."
  }
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}

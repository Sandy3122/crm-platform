variable "management_account_id" {
  description = "The main account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.management_account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "account_ids" {
  description = "The numbers of the three member accounts."
  type        = object({ nonproduction = string, production = string, backup = string })
}

variable "region_rule_on" {
  description = "Where the region rule holds. First only nonproduction; the other two after it was tried there."
  type        = set(string)
  default     = ["nonproduction"]
}

variable "break_glass_role_arn" {
  description = "The one role of the backup account that may remove copies, the lock of the vault or its key. The same value in envs/organization and envs/backup."
  type        = string
}

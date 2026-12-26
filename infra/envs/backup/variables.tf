variable "account_id" {
  description = "The backup account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "production_account_id" {
  description = "The account whose copies the vault takes."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.production_account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "break_glass_role_arn" {
  description = "The one role of the backup account that may remove copies, the lock of the vault or its key. The same value in envs/organization and envs/backup."
  type        = string

  validation {
    condition     = startswith(var.break_glass_role_arn, "arn:aws:iam::${var.account_id}:role/")
    error_message = "break_glass_role_arn is a role of the backup account."
  }
}

variable "alarm_emails" {
  description = "Who gets a mail when somebody touches the vault, its lock or its key."
  type        = list(string)

  validation {
    condition     = length(var.alarm_emails) > 0
    error_message = "Name at least one person, or an alarm tells nobody."
  }
}

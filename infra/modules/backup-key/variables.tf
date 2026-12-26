variable "name_prefix" {
  description = "Short prefix of every name, for example crm-live."
  type        = string
}

variable "account_id" {
  description = "The backup account. No other account may use this key."
  type        = string
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}

variable "break_glass_role_arn" {
  description = "The one role of the backup account that may delete, disable or re-policy this key. It must make the key as well: AWS refuses a key policy that locks out the caller."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:role/[^*?]+$", var.break_glass_role_arn))
    error_message = "break_glass_role_arn must be the ARN of one role, without wildcards."
  }
}

variable "name_prefix" {
  description = "Short prefix of every name in this account."
  type        = string
}

variable "monthly_limit_usd" {
  description = "The monthly limit in US dollars. It sends messages; it stops nothing."
  type        = number

  validation {
    condition     = var.monthly_limit_usd > 0
    error_message = "The limit is more than 0."
  }
}

variable "alert_emails" {
  description = "Who gets the messages. From a git-ignored file, never from the repository."
  type        = list(string)

  validation {
    condition     = length(var.alert_emails) >= 1 && length(var.alert_emails) <= 10
    error_message = "Name 1 to 10 addresses: a budget that tells nobody is no alarm."
  }
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}

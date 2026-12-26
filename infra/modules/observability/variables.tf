variable "name_prefix" {
  description = "Start of every name, for example crm-np."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix must be 3 to 20 lowercase letters, digits and dashes."
  }
}

variable "environment" {
  description = "nonproduction or production."
  type        = string

  validation {
    condition     = contains(["nonproduction", "production"], var.environment)
    error_message = "environment must be nonproduction or production."
  }
}

variable "tags" {
  description = "Tags on every resource."
  type        = map(string)
  default     = {}
}

variable "log_retention_days" {
  description = "PADR-059 F: 30 days, never beyond the 35 days of the erasure lag."
  type        = number
  default     = 30

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30], var.log_retention_days)
    error_message = "log_retention_days must be 1, 3, 5, 7, 14 or 30: every log has an end, before the 35 days of the erasure lag."
  }
}

variable "key_arns" {
  description = "From the keys module; only logs is used here (log groups and the alarm topic)."
  type        = object({ logs = string })
}

variable "alarm_email_addresses" {
  description = "Who gets the alarms. Each person confirms once by the mail AWS sends. Never in the repository: from TF_VAR_ or a git-ignored file."
  type        = set(string)
  default     = []
}

# --- what the alarms look at: plain names and suffixes --------------------------------------------------------------------------

variable "services_enabled" {
  description = "As in the services module. false: no alarm on a program that is not meant to run yet."
  type        = bool
  default     = false
}

variable "cluster_name" {
  type = string
}

variable "service_names" {
  type = object({ api = string, web = string, worker = string })
}

variable "alb_arn_suffix" {
  type = string
}

variable "target_group_arn_suffixes" {
  type = object({ api = string, web = string })
}

variable "database_instance_id" {
  type = string
}

variable "database_storage_alarm_gib" {
  description = "Free storage below which somebody is called."
  type        = number
  default     = 5
}

variable "database_log_group_name" {
  description = "The PostgreSQL log group of the database, when it is exported to CloudWatch with log_connections on. Needed, with the user name, for the alarm on logins of the master user (runbook A2)."
  type        = string
  default     = null
}

variable "database_master_username" {
  type    = string
  default = null
}

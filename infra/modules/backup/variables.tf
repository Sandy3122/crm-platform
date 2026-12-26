variable "name_prefix" {
  description = "Start of every name, for example crm-np."
  type        = string
}

variable "environment" {
  description = "nonproduction or production. In the backup account: the environment whose copies the vault holds."
  type        = string

  validation {
    condition     = contains(["nonproduction", "production"], var.environment)
    error_message = "environment must be nonproduction or production."
  }
}

variable "tags" {
  description = "Tags for every resource of this module."
  type        = map(string)
  default     = {}
}

variable "side" {
  description = "source: in the account that has the database. vault: in the backup account, with a provider in Hyderabad."
  type        = string

  validation {
    condition     = contains(["source", "vault"], var.side)
    error_message = "side must be source or vault."
  }
}

variable "vault_kms_key_arn" {
  description = "Our own key for the vault, in the same account and region as the vault. source: key_arns.database. vault: a key production cannot use."
  type        = string
  nullable    = false
}

# ---- side = source ----

variable "database_instance_arn" {
  description = "database: instance_arn."
  type        = string
  default     = null
}

variable "database_kms_key_arn" {
  description = "keys: key_arns.database."
  type        = string
  default     = null
}

variable "destination_vault_arn" {
  description = "vault_arns.backup_account of the backup account. Production needs it. null: nothing is copied there."
  type        = string
  default     = null
}

variable "recovery_region" {
  description = "Region of the copied automated backups."
  type        = string
  default     = "ap-south-2"
}

variable "replica_kms_key_arn" {
  description = "keys: recovery_key_arns.database. Production needs it. null: nothing is copied to the recovery region."
  type        = string
  default     = null
}

variable "schedule" {
  description = "Start of the daily job, UTC. 22:45 is 04:15 in India: after the backup and maintenance windows of modules/database."
  type        = string
  default     = "cron(45 22 * * ? *)"
}

variable "local_retention_days" {
  description = "How long the snapshot stays beside the database. Short: the 35 days are in the automated backups and in the backup account."
  type        = number
  default     = 7

  validation {
    condition     = var.local_retention_days >= 2 && var.local_retention_days <= 35
    error_message = "local_retention_days must be 2 to 35 (PADR-058 C)."
  }
}

# ---- side = vault ----

variable "source_account_ids" {
  description = "Accounts that may copy into the vault. From the environment or a git-ignored file, never written here."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for id in var.source_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "An account number has 12 digits."
  }
}

variable "break_glass_role_arn" {
  description = "The one role of the backup account that may delete copies early or change the lock and the policy of the vault."
  type        = string
  default     = null

  validation {
    condition     = var.break_glass_role_arn == null || can(regex("^arn:aws:iam::[0-9]{12}:role/[^*?]+$", var.break_glass_role_arn))
    error_message = "break_glass_role_arn must be the ARN of one role, without wildcards."
  }
}

variable "alarm_emails" {
  description = "Who is told when somebody touches the lock, the vault or its key. Each one confirms the mail of AWS once. From a git-ignored file, never written here."
  type        = list(string)
  default     = []
}

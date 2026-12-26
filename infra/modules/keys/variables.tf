variable "name_prefix" {
  description = "Short prefix of every name, for example crm-np or crm-live."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix: 3 to 20 lowercase letters, digits and dashes."
  }
}

variable "environment" {
  description = "nonproduction or production."
  type        = string

  validation {
    condition     = contains(["nonproduction", "production"], var.environment)
    error_message = "environment is nonproduction or production."
  }
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}

variable "account_id" {
  description = "The account that owns the keys."
  type        = string
}

variable "region" {
  description = "The main region."
  type        = string
  default     = "ap-south-1"
}

variable "recovery_region" {
  description = "The region of the copies."
  type        = string
  default     = "ap-south-2"
}

variable "backup_account_id" {
  description = "The backup account. AWS Backup can copy an RDS snapshot to another account only when that account may use the database key. Empty: no other account may."
  type        = string
  default     = ""

  validation {
    condition     = var.backup_account_id == "" || can(regex("^[0-9]{12}$", var.backup_account_id))
    error_message = "backup_account_id is an account number of 12 digits, or empty."
  }
}

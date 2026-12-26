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

variable "bucket_name" {
  description = "Name of the bucket (CRM_FILES_S3_BUCKET). Bucket names are shared by all AWS customers, so the environment adds the account number."
  type        = string
}

variable "kms_key_arn" {
  description = "Our key for files (keys.key_arns.files)."
  type        = string
}

variable "old_version_days" {
  description = "Days until a removed or replaced file is really gone. The program removes an export after 30 days, so 30 plus this must stay within the 35 days of PADR-058 C."
  type        = number
  default     = 5

  validation {
    condition     = var.old_version_days >= 1 && var.old_version_days <= 5
    error_message = "old_version_days is 1 to 5: an export may live 35 days in all, and the program keeps it 30."
  }
}

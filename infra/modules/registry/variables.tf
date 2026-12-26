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

variable "kms_key_arn" {
  description = "Our key for images in the main region (keys.key_arns.registry)."
  type        = string
}

variable "recovery_kms_key_arn" {
  description = "Our key for images in the recovery region (keys.recovery_key_arns.registry)."
  type        = string
}

variable "account_id" {
  description = "The account of the registry; the copies go to the same account."
  type        = string
}

variable "recovery_region" {
  description = "Every image is copied to this region."
  type        = string
  default     = "ap-south-2"
}

variable "kept_images" {
  description = "How many tagged images stay. A rollback needs the old ones."
  type        = number
  default     = 50

  validation {
    condition     = var.kept_images >= 20
    error_message = "Keep at least 20 images, or a rollback finds none."
  }
}

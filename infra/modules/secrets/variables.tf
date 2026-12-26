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
  description = "Our key for secrets in the main region (keys.key_arns.secrets)."
  type        = string
}

variable "recovery_kms_key_arn" {
  description = "Our key for secrets in the recovery region (keys.recovery_key_arns.secrets)."
  type        = string
}

variable "recovery_region" {
  description = "Every entry is copied to this region."
  type        = string
  default     = "ap-south-2"
}

variable "optional_names" {
  description = "Entries for features that are switched on later. Name one only when its value will be put in before the next deployment: a container does not start while an entry it reads is empty."
  type        = set(string)
  default     = []

  validation {
    condition = length(setsubtract(var.optional_names, [
      "CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS", "CRM_META_APP_SECRET", "CRM_META_VERIFY_TOKEN", "CRM_GOOGLE_OAUTH_CLIENT_SECRET",
    ])) == 0
    error_message = "optional_names: only settings that src/platform/config/index.ts reads as secrets."
  }
}

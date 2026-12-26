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

variable "mail_domain" {
  description = "The domain mail is sent from (the part after the @ of the sender)."
  type        = string
}

variable "sender_address" {
  description = "The one sender (CRM_SMTP_FROM), an address of mail_domain. The SMTP user can send as nobody else."
  type        = string

  validation {
    condition     = endswith(var.sender_address, "@${var.mail_domain}")
    error_message = "sender_address must be an address of mail_domain."
  }
}

variable "dmarc_policy" {
  description = "What other mail servers do with mail that pretends to be from this domain: none (only watch), quarantine or reject."
  type        = string
  default     = "none"

  validation {
    condition     = contains(["none", "quarantine", "reject"], var.dmarc_policy)
    error_message = "dmarc_policy must be none, quarantine or reject."
  }
}

variable "key_arns" {
  description = "From the keys module; only secrets is used here."
  type        = object({ secrets = string })
}

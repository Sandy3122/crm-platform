# Values that name an account, an address or a person. They come from terraform.tfvars (git-ignored) or TF_VAR_...

variable "account_id" {
  description = "The account of this environment."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "backup_account_id" {
  description = "The backup account. Needed where copies are made (production)."
  type        = string
  default     = ""

  validation {
    condition     = !local.database_copies || can(regex("^[0-9]{12}$", var.backup_account_id))
    error_message = "This environment copies its database: backup_account_id is needed."
  }
}

variable "backup_vault_arn" {
  description = "Output backup_vault_arn of envs/backup. Needed where copies are made (production)."
  type        = string
  default     = null

  validation {
    condition     = !local.database_copies || var.backup_vault_arn != null
    error_message = "This environment copies its database: apply envs/backup first and give its backup_vault_arn."
  }
}

variable "domain_name" {
  description = "The one public host name of the staff app and the API."
  type        = string
}

variable "mail_domain" {
  description = "The domain mail is sent from."
  type        = string
}

variable "sender_address" {
  description = "The sender of sign-in codes and invites (CRM_SMTP_FROM), an address of mail_domain."
  type        = string
}

variable "operator_issuers" {
  description = "CRM_OPERATOR_ISSUERS: https addresses, comma-separated."
  type        = string
}

variable "alarm_email_addresses" {
  description = "Who gets the alarms."
  type        = set(string)

  validation {
    condition     = length(var.alarm_email_addresses) > 0
    error_message = "Name at least one person, or an alarm tells nobody."
  }
}

variable "database_instance_class" {
  description = "Size of the database, for example db.t4g.medium. No default: first ask AWS which sizes exist for our PostgreSQL version in this region (README, \"Before the first apply\")."
  type        = string
}

variable "service_token_key_id" {
  description = "CRM_SERVICE_TOKEN_SIGNING_KEY_KID: the name of the signing key, not the key."
  type        = string
}

# --- the steps of the first run (README) ---

variable "certificate_validated" {
  description = "true once the DNS records of the certificate are in place."
  type        = bool
  default     = false
}

variable "services_enabled" {
  description = "true once the images are pushed, every secret has a value, and the bootstrap and the migration are done."
  type        = bool
  default     = false

  validation {
    condition     = !var.services_enabled || var.certificate_validated
    error_message = "The programs need the load balancer: certificate_validated comes first."
  }
}

variable "image_digests" {
  description = "The images to run, by digest. The zeros are a placeholder until the first push; services do not start with them."
  type        = object({ app = string, web = string, ops = string })
  default = {
    app = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    web = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    ops = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }
}

variable "operator_image_digest" {
  description = "The ops image of the two tasks a person starts (ops, bootstrap). Only a person changes it, so a deployment never touches them; migrate follows image_digests.ops. null: the ops image of image_digests, for the first steps only."
  type        = string
  default     = null

  validation {
    condition     = !var.services_enabled || var.operator_image_digest != null
    error_message = "Fix operator_image_digest before the programs run, or GitHub's deploy role is refused at the next version."
  }
}

variable "secrets_revision" {
  description = "Change this text after a secret got a new value, so that the programs start again and read it."
  type        = string
  default     = "1"
}

# --- features that are switched on later ---

variable "optional_secret_entries" {
  description = "Entries to make in Secrets Manager for a later feature, for example CRM_META_APP_SECRET. First the entry, then its value, then optional_secret_names."
  type        = set(string)
  default     = []
}

variable "optional_secret_names" {
  description = "Those of optional_secret_entries that have a value: the programs read them. A program does not start while one is empty."
  type        = set(string)
  default     = []

  validation {
    condition     = length(setsubtract(var.optional_secret_names, var.optional_secret_entries)) == 0
    error_message = "A name in optional_secret_names has no entry in optional_secret_entries."
  }
}

variable "extra_environment" {
  description = "Further settings that are no secret, for example CRM_META_APP_ID."
  type        = map(string)
  default     = {}
}

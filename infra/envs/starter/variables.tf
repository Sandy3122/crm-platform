# The starter (PADR-104): one business's first real use, in one account, at the lowest cost that keeps the rules.
# Real values stand in terraform.tfvars (git-ignored); terraform.tfvars.example shows made-up ones.

variable "account_id" {
  description = "The one AWS account this environment may change."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "domain_name" {
  description = "The address of the CRM (a subdomain whose DNS is delegated to the Route 53 zone made here). The console is ops.<this>."
  type        = string
}

variable "sender_local_part" {
  description = "The part before the @ of the one sender address; the domain is domain_name."
  type        = string
  default     = "no-reply"
}

variable "alarm_email_addresses" {
  description = "Who gets the alarms. Each address confirms its subscription once, from the e-mail AWS sends."
  type        = list(string)
}

variable "instance_type" {
  description = "The one server (ARM). t4g.small: 2 vCPU, 2 GiB, plus 2 GiB swap. Next steps: t4g.medium, t4g.large."
  type        = string
  default     = "t4g.small"
}

variable "database_instance_class" {
  description = "RDS size. db.t4g.micro (1 GiB) for one business; next steps db.t4g.small, db.t4g.medium (PADR-055 E triggers)."
  type        = string
  default     = "db.t4g.micro"
}

variable "database_storage_gib" {
  description = "Starting disk of the database; RDS grows it by itself up to five times this."
  type        = number
  default     = 20
}

variable "service_token_key_id" {
  description = "kid of CRM_SERVICE_TOKEN_SIGNING_KEY (CRM_SERVICE_TOKEN_SIGNING_KEY_KID)."
  type        = string
}

variable "signup_daily_cap" {
  description = "CRM_SIGNUP_DAILY_CAP: 0 keeps self-serve signup closed (businesses are made by an operator)."
  type        = number
  default     = 0
}

variable "services_enabled" {
  description = "false on the first apply (no image yet): everything but the running programs. true once the images are pushed and the database is set up."
  type        = bool
  default     = false
}

variable "image_digests" {
  description = "sha256 digests of the four images: app (API and worker), web, ops (operator tasks and migrations), edge (HTTPS and the console files)."
  type = object({
    app  = string
    web  = string
    ops  = string
    edge = string
  })
  default = null
  validation {
    condition     = var.image_digests == null || alltrue([for d in values(var.image_digests) : can(regex("^sha256:[0-9a-f]{64}$", d))])
    error_message = "Each digest is sha256:<64 hex>."
  }
}

variable "secrets_revision" {
  description = "Any other text makes ECS start every program again, so that it reads a changed secret (secrets are read at start only)."
  type        = string
  default     = "1"
}
